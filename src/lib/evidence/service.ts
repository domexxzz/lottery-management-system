import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { AttachmentStatus, AttachmentType, PaymentVerificationStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { TxClient } from "@/lib/audit";
import { auditStatement, BatchGuardError, chunked, enumLiteral, execute, guard, runBatch, newToken, table, type BatchStatement } from "@/lib/batch";
import { billScope, requirePermission, type Actor } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { getStorageConfig } from "@/lib/storage/config";
import { getStorageProvider } from "@/lib/storage/provider";
import type { PrivateObjectStorage } from "@/lib/storage/types";
import { validateAndProcessEvidenceImage } from "./image";
import { canAddEvidence, canManageDraftEvidence, canReplaceRejectedEvidence, canReviewEvidence } from "./policy";

export type PaymentInput = {
  amount: string;
  paidAt?: string;
  paymentMethod?: string;
  bankName?: string;
  transactionReference?: string;
  note?: string;
};

export type UploadEvidenceInput = {
  type: AttachmentType;
  fileName: string;
  declaredMimeType: string;
  bytes: Buffer;
  idempotencyKey: string;
  replacesId?: string;
  payment?: PaymentInput;
};

function cleanOptional(value: string | undefined, max: number): string | null {
  const clean = value?.trim();
  if (!clean) return null;
  if (clean.length > max) throw new ValidationError(`ข้อมูลต้องไม่เกิน ${max} ตัวอักษร`);
  return clean;
}

function paymentData(input: PaymentInput) {
  let amount: Prisma.Decimal;
  try {
    amount = new Prisma.Decimal(input.amount);
  } catch {
    throw new ValidationError("จำนวนเงินที่ชำระไม่ถูกต้อง");
  }
  if (amount.lte(0)) throw new ValidationError("จำนวนเงินที่ชำระต้องมากกว่า 0");
  const paidAt = input.paidAt?.trim() ? new Date(input.paidAt) : new Date();
  if (Number.isNaN(paidAt.getTime())) throw new ValidationError("วันและเวลาชำระไม่ถูกต้อง");
  if (paidAt.getTime() > Date.now() + 5 * 60_000) throw new ValidationError("วันและเวลาชำระต้องไม่อยู่ในอนาคต");
  const paymentMethod = input.paymentMethod?.trim() || "ไม่ระบุ";
  if (paymentMethod.length > 80) throw new ValidationError("ช่องทางการชำระเงินต้องไม่เกิน 80 ตัวอักษร");
  return {
    amount,
    paidAt,
    paymentMethod,
    bankName: cleanOptional(input.bankName, 120),
    transactionReference: cleanOptional(input.transactionReference, 120),
    note: cleanOptional(input.note, 500),
  };
}

function safeOriginalName(fileName: string): string {
  const clean = basename(fileName.replaceAll("\\", "/")).replace(/[\r\n]/g, "_").slice(0, 180);
  return clean || "evidence-image";
}

function attachmentDto(row: {
  id: string;
  type: AttachmentType;
  originalName: string;
  mimeType: string;
  fileSize: number;
  status: AttachmentStatus;
  rejectionReason: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  replacesId: string | null;
  replacedBy?: { id: string } | null;
  uploadedBy?: { displayName: string } | null;
  verifiedBy?: { displayName: string } | null;
}, duplicateCount = 1) {
  return {
    id: row.id,
    type: row.type,
    originalName: row.originalName,
    mimeType: row.mimeType,
    fileSize: row.fileSize,
    status: row.status,
    rejectionReason: row.rejectionReason,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    replacesId: row.replacesId,
    replacedById: row.replacedBy?.id ?? null,
    duplicateCount,
    uploadedBy: row.uploadedBy?.displayName ?? null,
    verifiedBy: row.verifiedBy?.displayName ?? null,
  };
}

async function visibleBill(actor: Actor, billId: string) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: { id: true, organizationId: true, agentId: true, drawId: true, status: true },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");
  return bill;
}

/*
 * ตัวช่วย SQL ของ batch หลักฐาน (Phase 3)
 *
 * ทุก batch ที่เขียนหลักฐานหรือข้อมูลการชำระของบิล เริ่มด้วยการล็อกแถวบิล (lockBillStatement)
 * ตาราง bill_attachments และ bill_payments ไม่มี writeToken ให้จอง ถ้าไม่ล็อก guard ที่ตามมา
 * เป็นแค่การอ่าน ซึ่งบน Postgres ไม่กันอีกคำขอที่อ่านพร้อมกัน (สองคนแนบรูปพร้อมกันจะเห็นว่ายังไม่เต็ม
 * ทั้งคู่ สองคนตรวจพร้อมกันจะเขียน Audit ซ้อน) เมื่อทุกเส้นทางล็อกแถวบิลก่อน คำขอที่มาทีหลังจะรอ
 * แล้ว guard ของมันเห็นผลของคำขอแรกแล้ว (ดูหัวไฟล์ batch.ts เรื่อง READ COMMITTED)
 * การยืนยันบิลและการปิดงวดแก้แถวบิลเหมือนกัน จึงไม่สลับลำดับกับการเขียนหลักฐานของบิลเดียวกัน
 *
 * ไม่แตะ writeToken ของบิล เพราะ writeToken หมายถึง "รายการเลขในบิลเปลี่ยน" การแนบรูปไม่ได้เปลี่ยน
 * รายการ ถ้าเปลี่ยนโทเคน ร่างที่ Agent เปิดค้างไว้จะยืนยันไม่ได้โดยไม่มีเหตุ updatedAt ก็คงค่าเดิม
 */
function lockBillStatement(billId: string): BatchStatement {
  return execute(Prisma.sql`UPDATE ${table("bills")} SET "updatedAt" = "updatedAt" WHERE "id" = ${billId}`);
}

/**
 * หลักฐาน "ที่ใช้อยู่" ของแถว alias a: ยังไม่มีแถวอื่นมาแทน (ไม่มี replacesId ชี้มา)
 * นิยามเดียวกับ evidenceReadySql ใน bills/service.ts และ replacedBy: null ของ Prisma
 */
function activeSql(): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (SELECT 1 FROM ${table("bill_attachments")} r WHERE r."replacesId" = a."id")`;
}

/**
 * การเขียนชนกับ unique constraint (idempotencyKey, storageKey, replacesId หรือเลขอ้างอิงการชำระ)
 *
 * runBatch ส่งต่อ error ของ raw SQL ตามที่ adapter ให้มา ซึ่งไม่ใช่ P2002 ของ Prisma Client
 * จึงดูจากรหัส SQLSTATE 23505 (Postgres) หรือข้อความ UNIQUE constraint failed (SQLite/D1) ในทุกชั้นของ error
 */
function isUniqueViolation(error: unknown, depth = 0): boolean {
  if (depth > 5 || error === null || typeof error !== "object") return false;
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return true;
  const record = error as { message?: unknown; code?: unknown; meta?: unknown; cause?: unknown };
  const text = `${typeof record.message === "string" ? record.message : ""} ${String(record.code ?? "")} ${record.meta ? JSON.stringify(record.meta) : ""}`;
  if (/23505|unique constraint|UniqueConstraintViolation/i.test(text)) return true;
  return isUniqueViolation(record.cause, depth + 1);
}

const attachmentInclude = { uploadedBy: { select: { displayName: true } }, verifiedBy: { select: { displayName: true } } } as const;

/**
 * แถวที่บันทึกไว้แล้วด้วย Upload token นี้ (คำขอซ้ำ) คืน null ถ้ายังไม่มี
 * ใช้ทั้งก่อนอัปโหลดและหลัง batch ถูกย้อน เพราะคำขอซ้ำที่ส่งพร้อมกันจะชนกันที่ batch ไม่ใช่ที่ด่านแรก
 */
async function idempotentAttachment(actor: Actor, billId: string, idempotencyKey: string) {
  const idempotent = await prisma.billAttachment.findUnique({ where: { idempotencyKey }, include: attachmentInclude });
  if (!idempotent) return null;
  if (idempotent.organizationId !== actor.organizationId || idempotent.billId !== billId) throw new ConflictError("Upload token ถูกใช้งานแล้ว");
  const duplicateCount = await countDuplicates(actor, idempotent.checksum);
  return attachmentDto(idempotent, duplicateCount);
}

export async function uploadBillAttachment(
  actor: Actor,
  billId: string,
  input: UploadEvidenceInput,
  storage: PrivateObjectStorage = getStorageProvider(),
) {
  requirePermission(actor, "evidence.upload");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.idempotencyKey)) {
    throw new ValidationError("Upload token ไม่ถูกต้อง");
  }

  const idempotent = await idempotentAttachment(actor, billId, input.idempotencyKey);
  if (idempotent) return idempotent;

  const { bill, replacement, maxFilesPerBill } = await checkUploadAllowed(actor, billId, input);
  const processed = await validateAndProcessEvidenceImage({
    bytes: input.bytes,
    fileName: input.fileName,
    declaredMimeType: input.declaredMimeType,
  });

  // นามสกุลตามเนื้อไฟล์จริง ไม่ fix เป็น .webp แล้ว เพราะการแปลงฟอร์แมตย้ายไป
  // ทำที่เบราว์เซอร์ ไฟล์ที่ยิง API ตรงจึงยังเป็น jpg หรือ png ได้ (ดู image.ts)
  const storageKey = `organizations/${bill.organizationId}/draws/${bill.drawId}/bills/${bill.id}/${randomUUID()}.${processed.extension}`;
  await storage.upload({
    key: storageKey,
    body: processed.body,
    contentType: processed.mimeType,
    metadata: { checksum: processed.originalChecksum, uploader: actor.userId },
  });

  const id = newToken();
  try {
    const stored = await storage.getObjectMetadata(storageKey);
    if (stored.size !== processed.body.length) throw new Error("ขนาด Object หลัง Upload ไม่ตรงกับไฟล์ที่ประมวลผล");

    /*
     * batch เดียว (Phase 3): ไฟล์อยู่ใน Storage แล้ว เหลือ metadata กับ Audit ที่ต้องเกิดพร้อมกัน
     *
     *   1. ล็อกแถวบิล ให้คำขอแนบรูปของบิลเดียวกันเข้าทีละคำขอ
     *   2. สถานะบิลยังรับหลักฐาน (กฎเดียวกับ canAddEvidence / canReplaceRejectedEvidence ใน policy.ts)
     *      ตรวจใหม่ ณ ตอนเขียน เพราะบิลอาจถูกปิดรับหรือปิดบัญชีระหว่างประมวลผลรูป
     *   3. ไฟล์เดิมที่จะเปลี่ยนยังถูกตีกลับและยังไม่มีไฟล์อื่นมาแทน
     *   4. ใส่แถวใหม่ แถวแทนที่และการ "เลิกใช้" ไฟล์เดิมคือแถวเดียวกัน (replacesId) จึงเปลี่ยนพร้อมกันเสมอ
     *      Upload token ซ้ำชน unique ของ idempotencyKey ทั้ง batch ย้อน
     *   5. จำนวนรูปที่ใช้อยู่ยังไม่เกินเพดาน นับหลังใส่แถวใหม่ (คำขอที่สองที่รอล็อกในข้อ 1 จะเห็นแถวของคำขอแรก)
     *   6. Audit
     *
     * ไม่มีการเขียน bill_payments แล้ว: ด่านด้านบนปฏิเสธ PAYMENT_EVIDENCE ก่อนถึงตรงนี้เสมอ
     * (เส้นทาง upsert ข้อมูลการชำระเดิมเข้าไม่ถึงตั้งแต่เลิกรับสลิป) ข้อมูลการชำระที่แนบมากับ
     * หลักฐานประเภทอื่นยังถูกตรวจรูปแบบและเลขอ้างอิงซ้ำเหมือนเดิม แต่ไม่ถูกบันทึก เหมือนเดิม
     */
    const now = new Date();
    const bills = table("bills");
    const attachments = table("bill_attachments");
    await runBatch([
      lockBillStatement(bill.id),
      guard("evidence-bill-accepts-upload", Prisma.sql`EXISTS (
        SELECT 1 FROM ${bills} b
         WHERE b."id" = ${bill.id} AND b."organizationId" = ${bill.organizationId}
           AND ${replacement ? Prisma.sql`b."status" NOT IN ('SETTLED', 'CANCELLED')` : Prisma.sql`b."status" IN ('DRAFT', 'CONFIRMED')`})`),
      ...(replacement ? [guard("evidence-replaces-active-rejected", Prisma.sql`EXISTS (
        SELECT 1 FROM ${attachments} a
         WHERE a."id" = ${replacement.id} AND a."billId" = ${bill.id} AND a."organizationId" = ${bill.organizationId}
           AND a."type" = ${enumLiteral(AttachmentType, replacement.type)} AND a."status" = 'REJECTED' AND ${activeSql()})`)] : []),
      execute(Prisma.sql`
        INSERT INTO ${attachments}
          ("id", "organizationId", "billId", "paymentId", "type", "storageKey", "originalName", "mimeType", "fileSize",
           "checksum", "idempotencyKey", "uploadedById", "status", "replacesId", "createdAt", "updatedAt")
        VALUES (${id}, ${bill.organizationId}, ${bill.id}, NULL, ${enumLiteral(AttachmentType, input.type)}, ${storageKey},
                ${safeOriginalName(input.fileName)}, ${processed.mimeType}, CAST(${processed.body.length} AS INTEGER),
                ${processed.originalChecksum}, ${input.idempotencyKey}, ${actor.userId}, 'PENDING', ${replacement?.id ?? null}, ${now}, ${now})`),
      ...(replacement ? [] : [guard("evidence-max-files", Prisma.sql`
        (SELECT COUNT(*) FROM ${attachments} a WHERE a."billId" = ${bill.id} AND ${activeSql()}) <= CAST(${maxFilesPerBill} AS INTEGER)`)]),
      auditStatement({
        organizationId: bill.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: replacement ? "FILE_REPLACED" : "FILE_UPLOADED",
        entityType: "BillAttachment",
        entityId: id,
        before: replacement ? { attachmentId: replacement.id, status: replacement.status } : undefined,
        after: { billId: bill.id, type: input.type, status: "PENDING", checksum: processed.originalChecksum },
      }, now),
    ]);
  } catch (error) {
    // batch ไม่ได้ commit แถวที่ชี้ไฟล์นี้จึงไม่มี ลบไฟล์ทิ้งเพื่อไม่ให้มีไฟล์กำพร้าใน Storage
    try {
      await storage.delete(storageKey);
    } catch (cleanupError) {
      console.error("Failed to clean orphaned evidence object", { storageKey, cleanupError });
    }
    if (error instanceof BatchGuardError || isUniqueViolation(error)) {
      // คำขอซ้ำที่ส่งพร้อมกัน (กดซ้ำ เน็ตหลุดแล้วส่งใหม่): อีกคำขอบันทึกไปแล้ว คืนแถวนั้นเหมือนคำขอซ้ำตามลำดับ
      const retried = await idempotentAttachment(actor, billId, input.idempotencyKey);
      if (retried) return retried;
      if (error instanceof BatchGuardError) {
        // เงื่อนไขเปลี่ยนระหว่างอัปโหลด ตรวจใหม่เพื่อบอกเหตุผลจริง (บิลปิดรับ รูปเต็ม ไฟล์เดิมถูกเปลี่ยนไปแล้ว)
        await checkUploadAllowed(actor, billId, input);
        throw new ConflictError("หลักฐานของบิลนี้ถูกแก้ไขพร้อมกัน กรุณาลองใหม่");
      }
      throw new ConflictError("คำขออัปโหลดหรือข้อมูลการชำระเงินนี้ถูกบันทึกแล้ว");
    }
    throw error;
  }

  // อ่านหลัง batch commit แล้ว และอยู่นอก try ด้านบน: ถ้าอ่านพลาด ห้ามลบไฟล์ของแถวที่บันทึกแล้ว
  const created = await prisma.billAttachment.findUniqueOrThrow({ where: { id }, include: attachmentInclude });
  const duplicateCount = await countDuplicates(actor, created.checksum);
  return attachmentDto(created, duplicateCount);
}

/**
 * ด่านตรวจก่อนอัปโหลด อ่านนอก batch เพื่อให้ข้อความ error อ่านรู้เรื่อง
 * ใช้ตัดสินความถูกต้องไม่ได้ (batch ตรวจซ้ำใน SQL) แต่เรียกซ้ำหลัง batch ถูกย้อนเพื่อหาเหตุผล
 */
async function checkUploadAllowed(actor: Actor, billId: string, input: UploadEvidenceInput) {
  const bill = await visibleBill(actor, billId);
  const replacement = input.replacesId
    ? await prisma.billAttachment.findFirst({
        where: { id: input.replacesId, billId: bill.id, organizationId: bill.organizationId, replacedBy: null },
        select: { id: true, type: true, status: true },
      })
    : null;

  if (input.replacesId && !replacement) throw new NotFoundError("ไม่พบหลักฐานเดิมที่ต้องการเปลี่ยน");
  if (replacement) {
    if (replacement.type !== input.type) throw new ValidationError("ไฟล์ใหม่ต้องเป็นหลักฐานประเภทเดิม");
    if (!canReplaceRejectedEvidence({ role: actor.role, billStatus: bill.status, attachmentStatus: replacement.status })) {
      throw new ConflictError("เปลี่ยนได้เฉพาะหลักฐานที่ถูกตีกลับและบิลยังไม่ปิดบัญชี");
    }
  } else if (!canAddEvidence({ role: actor.role, billStatus: bill.status })) {
    throw new ConflictError("เพิ่มหลักฐานใหม่ได้เฉพาะบิลที่ยังไม่ปิดรับ");
  }

  const config = getStorageConfig();
  const activeCount = await prisma.billAttachment.count({ where: { billId: bill.id, replacedBy: null } });
  if (!replacement && activeCount >= config.maxFilesPerBill) {
    throw new ValidationError(`แนบรูปได้รวมไม่เกิน ${config.maxFilesPerBill} รูปต่อบิล`);
  }

  /*
   * รับเฉพาะหลักฐานการสั่งซื้อ
   *
   * ด่านนี้อยู่ฝั่งเซิร์ฟเวอร์ เพราะเอาปุ่มออกจากหน้าจออย่างเดียวไม่ได้ปิดทาง
   * ใครยิง API ตรงก็ยังแนบสลิปได้อยู่ดี
   *
   * แถวเก่าที่เป็น PAYMENT_EVIDENCE ยังอยู่ในฐานข้อมูลและยังเปิดดูย้อนหลังได้
   * ไม่ลบทิ้ง เพราะเป็นหลักฐานของบิลที่ปิดไปแล้ว
   */
  if (input.type === "PAYMENT_EVIDENCE") {
    throw new ValidationError("ระบบรับเฉพาะหลักฐานการสั่งซื้อ ไม่รับสลิปการชำระเงินแล้ว");
  }
  const parsedPayment = input.payment ? paymentData(input.payment) : null;
  if (parsedPayment?.transactionReference) {
    const reusedReference = await prisma.billPayment.findFirst({
      where: {
        organizationId: bill.organizationId,
        transactionReference: parsedPayment.transactionReference,
        billId: { not: bill.id },
      },
      select: { id: true },
    });
    if (reusedReference) throw new ConflictError("หมายเลขอ้างอิงการชำระเงินนี้เคยถูกใช้แล้ว กรุณาตรวจสอบ");
  }
  return { bill, replacement, maxFilesPerBill: config.maxFilesPerBill };
}

/**
 * ขอบเขตการนับรูปซ้ำ
 *
 * ทุกเส้นทางต้องใช้ตัวเดียวกัน ไม่งั้นรูปใบเดียวกันได้ตัวเลขต่างกันตามว่า
 * ผู้ใช้เห็นมันตอนอัปโหลดหรือตอนเปิดหน้าใหม่ และ Agent จะรู้ว่ามีตัวแทน
 * คนอื่นถือรูปเดียวกันอยู่ ทั้งที่มองข้ามตัวแทนไม่ได้
 *
 * ใช้ billScope แทนการเขียนเงื่อนไข agentId เอง เพราะเป็นตัวที่ระบบใช้ร่วมกัน
 * และมีเทสคุมอยู่แล้ว การคัดลอกเงื่อนไขไปไว้หลายที่คือสาเหตุที่มันเพี้ยนกัน
 */
function duplicateScope(actor: Actor): Prisma.BillAttachmentWhereInput {
  return { organizationId: actor.organizationId, bill: billScope(actor) };
}

/** จำนวนรูปที่ checksum ตรงกัน เฉพาะในขอบเขตที่ผู้ใช้คนนี้มองเห็น */
async function countDuplicates(actor: Actor, checksum: string): Promise<number> {
  return prisma.billAttachment.count({ where: { ...duplicateScope(actor), checksum } });
}

export async function listBillAttachments(actor: Actor, billId: string) {
  requirePermission(actor, "evidence.view");
  await visibleBill(actor, billId);
  const rows = await prisma.billAttachment.findMany({
    where: { billId, organizationId: actor.organizationId },
    orderBy: { createdAt: "asc" },
    include: { uploadedBy: { select: { displayName: true } }, verifiedBy: { select: { displayName: true } }, replacedBy: { select: { id: true } } },
  });
  const checksums = [...new Set(rows.map((row) => row.checksum))];
  const counts = checksums.length === 0 ? [] : await prisma.billAttachment.groupBy({
    by: ["checksum"],
    where: { ...duplicateScope(actor), checksum: { in: checksums } },
    _count: { _all: true },
  });
  const countByChecksum = new Map(counts.map((row) => [row.checksum, row._count._all]));
  return rows.map((row) => attachmentDto(row, countByChecksum.get(row.checksum) ?? 1));
}

/** ประวัติรูปที่มี checksum เดียวกัน โดยไม่ส่ง checksum หรือ storageKey ออกไปยัง client */
export async function duplicateEvidenceHistory(actor: Actor, attachmentId: string) {
  const attachment = await attachmentForActor(actor, attachmentId);
  return prisma.billAttachment.findMany({
    where: { ...duplicateScope(actor), checksum: attachment.checksum },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      type: true,
      status: true,
      originalName: true,
      createdAt: true,
      uploadedBy: { select: { displayName: true } },
      bill: { select: { id: true, drawSequence: true, title: true, agent: { select: { code: true, name: true } } } },
    },
  });
}

async function attachmentForActor(actor: Actor, attachmentId: string) {
  requirePermission(actor, "evidence.view");
  const attachment = await prisma.billAttachment.findFirst({
    where: { id: attachmentId, organizationId: actor.organizationId },
    include: { bill: { select: { id: true, agentId: true, status: true } } },
  });
  if (!attachment || (actor.role === "AGENT" && attachment.bill.agentId !== actor.agentId)) {
    throw new NotFoundError("ไม่พบหลักฐาน");
  }
  return attachment;
}

export async function signedAttachmentUrl(
  actor: Actor,
  attachmentId: string,
  disposition: "inline" | "attachment",
  storage: PrivateObjectStorage = getStorageProvider(),
): Promise<string> {
  const attachment = await attachmentForActor(actor, attachmentId);
  if (!(await storage.objectExists(attachment.storageKey))) throw new NotFoundError("ไม่พบไฟล์หลักฐานใน Storage");
  return storage.getSignedUrl({ key: attachment.storageKey, fileName: attachment.originalName, disposition });
}

export async function deleteDraftAttachment(
  actor: Actor,
  attachmentId: string,
  storage: PrivateObjectStorage = getStorageProvider(),
): Promise<void> {
  const { attachment, ownerDelete } = await loadDeletableAttachment(actor, attachmentId);

  /*
   * batch เดียว (Phase 3)
   *
   *   1. ล็อกแถวบิล ลบพร้อมการยืนยันบิลหรือการแนบไฟล์แทนของบิลเดียวกันไม่ได้
   *   2. ล็อกแถวหลักฐานก่อนแถวที่อ้างถึงมัน ลำดับเดียวกับการลบตามอายุ (retention.ts) ไม่ให้รอกันเป็นวง
   *   3. ตรวจใหม่ ณ ตอนเขียน: แถวยังอยู่ และถ้าไม่ใช่ Owner บิลยังเป็นร่างและยังไม่มีไฟล์อื่นมาแทน
   *      ไม่งั้นบิลที่เพิ่งถูกยืนยันจะเสียหลักฐานที่การยืนยันใช้ตัดสินไปแล้ว
   *   4. ลบแถว (Owner ตัดความสัมพันธ์เวอร์ชันใหม่ก่อน) พร้อม Audit
   * ไฟล์ใน Storage ลบหลัง batch commit เท่านั้น
   */
  const now = new Date();
  const attachments = table("bill_attachments");
  try {
    await runBatch([
      lockBillStatement(attachment.billId),
      execute(Prisma.sql`UPDATE ${attachments} SET "updatedAt" = "updatedAt" WHERE "id" = ${attachment.id}`),
      guard("evidence-deletable", Prisma.sql`EXISTS (
        SELECT 1 FROM ${attachments} a
         WHERE a."id" = ${attachment.id} AND a."organizationId" = ${attachment.organizationId}
         ${ownerDelete ? Prisma.empty : Prisma.sql`
           AND ${activeSql()}
           AND EXISTS (SELECT 1 FROM ${table("bills")} b WHERE b."id" = a."billId" AND b."status" = 'DRAFT')`})`),
      // ตัดความสัมพันธ์เวอร์ชันใหม่ก่อน เพื่อให้ Owner ลบหลักฐานเก่าได้โดยไม่ชน unique FK
      ...(ownerDelete ? [execute(Prisma.sql`UPDATE ${attachments} SET "replacesId" = NULL, "updatedAt" = ${now} WHERE "replacesId" = ${attachment.id}`)] : []),
      execute(Prisma.sql`DELETE FROM ${attachments} WHERE "id" = ${attachment.id}`),
      auditStatement({
        organizationId: attachment.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "FILE_DELETED",
        entityType: "BillAttachment",
        entityId: attachment.id,
        before: { billId: attachment.billId, type: attachment.type, checksum: attachment.checksum },
        reason: ownerDelete ? "Owner ลบหลักฐานถาวร" : "ลบหลักฐานจากบิลร่าง",
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // ลบซ้ำที่แข่งกัน: อีกคำขอลบแถวไปแล้ว (และจะลบไฟล์เอง) ถือว่าสำเร็จ
    // ถ้าแถวยังอยู่ ตรวจใหม่เพื่อบอกเหตุผลจริง (บิลถูกยืนยัน หรือมีไฟล์มาแทนแล้ว)
    try {
      await loadDeletableAttachment(actor, attachmentId);
    } catch (reason) {
      if (reason instanceof NotFoundError) return;
      throw reason;
    }
    throw new ConflictError("หลักฐานถูกแก้ไขระหว่างลบ กรุณาลองใหม่");
  }
  try {
    await storage.delete(attachment.storageKey);
  } catch (error) {
    console.error("Evidence metadata deleted but object cleanup failed", { storageKey: attachment.storageKey, error });
  }
}

/** อ่านและตรวจหลักฐานที่จะลบ ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function loadDeletableAttachment(actor: Actor, attachmentId: string) {
  const ownerDelete = can(actor.role, "evidence.delete");
  if (ownerDelete) requirePermission(actor, "evidence.delete");
  else requirePermission(actor, "evidence.upload");
  const attachment = await attachmentForActor(actor, attachmentId);
  if (!ownerDelete && !canManageDraftEvidence({ role: actor.role, billStatus: attachment.bill.status })) {
    throw new ConflictError("ลบหลักฐานได้เฉพาะตอนบิลยังเป็นร่าง");
  }
  const replaced = await prisma.billAttachment.findFirst({ where: { replacesId: attachment.id }, select: { id: true } });
  if (replaced && !ownerDelete) throw new ConflictError("ลบหลักฐานเวอร์ชันเก่าที่มีไฟล์แทนแล้วไม่ได้");
  return { attachment, ownerDelete };
}

/**
 * สถานะการชำระที่คำนวณจากหลักฐานที่ใช้อยู่ของรายการชำระนั้น ใน SQL ณ ตอนเขียน
 * กฎเดียวกับ paymentStatusFrom: มีใบไหนถูกตีกลับ = REJECTED, ผ่านทุกใบ = VERIFIED, นอกนั้น PENDING
 */
function paymentStatusSql(paymentId: string): Prisma.Sql {
  const attachments = table("bill_attachments");
  return Prisma.sql`CASE
    WHEN EXISTS (SELECT 1 FROM ${attachments} a WHERE a."paymentId" = ${paymentId} AND ${activeSql()} AND a."status" = 'REJECTED') THEN 'REJECTED'
    WHEN NOT EXISTS (SELECT 1 FROM ${attachments} a WHERE a."paymentId" = ${paymentId} AND ${activeSql()} AND a."status" <> 'VERIFIED') THEN 'VERIFIED'
    ELSE 'PENDING' END`;
}

function paymentStatusFrom(statuses: readonly AttachmentStatus[]): PaymentVerificationStatus {
  return statuses.includes("REJECTED")
    ? "REJECTED"
    : statuses.every((status) => status === "VERIFIED")
      ? "VERIFIED"
      : "PENDING";
}

/**
 * guard ว่าสถานะการชำระที่ TS คาดไว้ (จากหลักฐานที่อ่านมา) ตรงกับที่ SQL คำนวณได้ ณ จุดนี้ของ batch
 *
 * batch อ่านค่ากลางทางไม่ได้ จึงต้องรู้ล่วงหน้าว่าจะเขียน Audit ของการชำระหรือไม่ และเป็นการกระทำไหน
 * ถ้าหลักฐานใบอื่นของรายการชำระเปลี่ยนไประหว่างนั้น ค่าที่คาดไว้ผิด ทั้ง batch ย้อนแทนที่จะเขียน Audit ผิด
 */
function paymentStatusGuard(paymentId: string, expected: PaymentVerificationStatus): BatchStatement {
  return guard("evidence-payment-status", Prisma.sql`
    EXISTS (SELECT 1 FROM ${table("bill_payments")} p WHERE p."id" = ${paymentId})
    AND ${paymentStatusSql(paymentId)} = ${enumLiteral(PaymentVerificationStatus, expected)}`);
}

/** อ่านและตรวจหลักฐานที่จะตรวจ ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function loadReviewableAttachment(actor: Actor, attachmentId: string) {
  const attachment = await prisma.billAttachment.findFirst({
    where: { id: attachmentId, organizationId: actor.organizationId, replacedBy: null },
    select: { id: true, billId: true, paymentId: true, type: true, status: true },
  });
  if (!attachment) throw new NotFoundError("ไม่พบหลักฐาน");
  if (attachment.status !== "PENDING") throw new ConflictError("หลักฐานนี้ได้รับการตรวจแล้ว");
  return attachment;
}

export async function reviewAttachment(
  actor: Actor,
  attachmentId: string,
  decision: "VERIFIED" | "REJECTED",
  reason?: string,
): Promise<void> {
  requirePermission(actor, "evidence.review");
  if (!canReviewEvidence(actor.role)) throw new ForbiddenError();
  const rejectionReason = decision === "REJECTED" ? reason?.trim() : undefined;
  if (decision === "REJECTED" && !rejectionReason) throw new ValidationError("กรุณาระบุเหตุผลที่ตีกลับ");
  if (rejectionReason && rejectionReason.length > 500) throw new ValidationError("เหตุผลต้องไม่เกิน 500 ตัวอักษร");

  const attachment = await loadReviewableAttachment(actor, attachmentId);
  const paymentEvidence = attachment.paymentId
    ? await prisma.billAttachment.findMany({ where: { paymentId: attachment.paymentId, replacedBy: null }, select: { id: true, status: true } })
    : [];
  const paymentStatus = paymentStatusFrom(paymentEvidence.map((item) => item.id === attachment.id ? decision : item.status));

  /*
   * batch เดียว (Phase 3)
   *
   *   1. ล็อกแถวบิล ผู้ตรวจสองคนที่กดพร้อมกันจึงเข้าทีละคน
   *   2. หลักฐานยังเป็นใบที่ใช้อยู่และยังรอตรวจ ตรวจใหม่หลังได้ล็อก คนที่สองจึงถูกย้อน ไม่เขียนทับ
   *      ผลของคนแรกหรือเขียน Audit ซ้อน (ของเดิมอ่านแล้วเขียนโดยไม่ล็อก จึงซ้อนกันได้)
   *   3. เขียนผลการตรวจพร้อม Audit
   *   4. หลักฐานที่ผูกกับรายการชำระ (แถวเก่าก่อนเลิกรับสลิป): สถานะการชำระที่คำนวณใน TS ต้องตรงกับ
   *      ที่ SQL คำนวณจากหลักฐานจริง ณ ตอนเขียน แล้วจึงเขียนพร้อม Audit ของการชำระ
   */
  const now = new Date();
  const attachments = table("bill_attachments");
  const paymentStatements: BatchStatement[] = [];
  if (attachment.paymentId) {
    const pending = paymentStatus === "PENDING";
    // Prisma ข้ามฟิลด์ที่เป็น undefined: ตรวจผ่านใบนี้แต่การชำระถูกตีกลับเพราะใบอื่น เหตุผลเดิมจึงคงอยู่
    const paymentReason = paymentStatus === "REJECTED" ? rejectionReason : null;
    paymentStatements.push(
      paymentStatusGuard(attachment.paymentId, paymentStatus),
      execute(Prisma.sql`
        UPDATE ${table("bill_payments")} SET
          "verificationStatus" = ${enumLiteral(PaymentVerificationStatus, paymentStatus)},
          "verifiedById" = ${pending ? null : actor.userId},
          "verifiedAt" = ${pending ? null : now},
          "rejectionReason" = ${paymentReason === undefined ? Prisma.sql`"rejectionReason"` : Prisma.sql`${paymentReason}`},
          "updatedAt" = ${now}
         WHERE "id" = ${attachment.paymentId}`),
      ...(pending ? [] : [auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: paymentStatus === "VERIFIED" ? "PAYMENT_VERIFIED" : "PAYMENT_REJECTED",
        entityType: "BillPayment",
        entityId: attachment.paymentId,
        after: { verificationStatus: paymentStatus },
        reason: rejectionReason,
      }, now)]),
    );
  }

  try {
    await runBatch([
      lockBillStatement(attachment.billId),
      guard("evidence-review-pending", Prisma.sql`EXISTS (
        SELECT 1 FROM ${attachments} a
         WHERE a."id" = ${attachment.id} AND a."organizationId" = ${actor.organizationId} AND a."status" = 'PENDING' AND ${activeSql()})`),
      execute(Prisma.sql`
        UPDATE ${attachments} SET
          "status" = ${enumLiteral(AttachmentStatus, decision)},
          "verifiedById" = ${actor.userId},
          "verifiedAt" = ${now},
          "rejectionReason" = ${rejectionReason ?? null},
          "updatedAt" = ${now}
         WHERE "id" = ${attachment.id}`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: decision === "VERIFIED" ? "FILE_VERIFIED" : "FILE_REJECTED",
        entityType: "BillAttachment",
        entityId: attachment.id,
        before: { status: attachment.status },
        after: { status: decision },
        reason: rejectionReason,
      }, now),
      ...paymentStatements,
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // คำขอซ้ำที่แข่งกัน (ผู้ตรวจคนเดิมกดซ้ำ): ผลที่ต้องการถูกบันทึกแล้ว ถือว่าสำเร็จ
    const current = await prisma.billAttachment.findFirst({
      where: { id: attachmentId, organizationId: actor.organizationId },
      select: { status: true, verifiedById: true, rejectionReason: true },
    });
    if (current?.status === decision && current.verifiedById === actor.userId && current.rejectionReason === (rejectionReason ?? null)) return;
    // ไม่ใช่คำขอซ้ำ ตรวจใหม่เพื่อบอกเหตุผลจริง (ตรวจไปแล้วโดยคนอื่น ถูกแทนที่ หรือถูกลบ)
    await loadReviewableAttachment(actor, attachmentId);
    throw new ConflictError("หลักฐานถูกแก้ไขระหว่างตรวจ กรุณาโหลดหน้าใหม่");
  }
}

/** อ่านและตรวจบิลที่จะยืนยันหลักฐานทั้งบิล ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function loadBillForVerification(actor: Actor, billId: string) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, organizationId: actor.organizationId },
    select: { id: true },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");

  const attachments = await prisma.billAttachment.findMany({
    where: { billId: bill.id, organizationId: actor.organizationId, replacedBy: null },
    select: { id: true, status: true, paymentId: true },
  });
  if (attachments.length === 0) throw new NotFoundError("ไม่พบหลักฐานของบิลนี้");
  if (attachments.some((item) => item.status === "REJECTED")) {
    throw new ConflictError("ยังมีหลักฐานที่ถูกตีกลับ กรุณาให้ Agent แก้ไขก่อนยืนยันทั้งบิล");
  }
  const pending = attachments.filter((item) => item.status === "PENDING");
  if (pending.length === 0) throw new ConflictError("หลักฐานของบิลนี้ได้รับการตรวจแล้ว");
  return { bill, pending };
}

/** ตรวจผ่านหลักฐานที่รอตรวจทั้งหมดของบิลใน batch เดียว */
export async function verifyBillEvidence(actor: Actor, billId: string): Promise<number> {
  requirePermission(actor, "evidence.review");
  if (!canReviewEvidence(actor.role)) throw new ForbiddenError();

  const { bill, pending } = await loadBillForVerification(actor, billId);
  const pendingIds = pending.map((item) => item.id);
  const paymentIds = [...new Set(pending.flatMap((item) => item.paymentId ? [item.paymentId] : []))];
  const paymentEvidence = paymentIds.length === 0 ? [] : await prisma.billAttachment.findMany({
    where: { paymentId: { in: paymentIds }, replacedBy: null },
    select: { id: true, status: true, paymentId: true },
  });
  const pendingSet = new Set(pendingIds);

  /*
   * batch เดียว (Phase 3)
   *
   *   1. ล็อกแถวบิล การตรวจทีละใบ การแนบไฟล์แทน หรือการลบของบิลเดียวกันจึงไม่แทรกกลาง
   *   2. ยังไม่มีหลักฐานที่ใช้อยู่ถูกตีกลับ (ตรวจใหม่หลังได้ล็อก)
   *   3. ตรวจผ่านเฉพาะใบที่อ่านมาและยังรอตรวจ
   *   4. หลังเขียน ต้องไม่เหลือใบที่ใช้อยู่ที่รอตรวจ และใบที่เราตรวจผ่านต้องครบตามที่อ่านมา ไม่งั้นชุดหลักฐาน
   *      เปลี่ยนระหว่างนั้น (มีใบใหม่ หรือใบเดิมถูกลบ) Audit รายใบที่เตรียมไว้จะไม่ตรงความจริง ทั้ง batch ย้อน
   *   5. รายการชำระที่หลักฐานผ่านครบ เขียนสถานะพร้อม Audit โดยมี guard ยืนยันว่าครบจริง ณ ตอนเขียน
   */
  const verifiedAt = new Date();
  const attachments = table("bill_attachments");
  const statements: BatchStatement[] = [
    lockBillStatement(bill.id),
    guard("evidence-bill-no-rejected", Prisma.sql`NOT EXISTS (
      SELECT 1 FROM ${attachments} a
       WHERE a."billId" = ${bill.id} AND a."organizationId" = ${actor.organizationId} AND a."status" = 'REJECTED' AND ${activeSql()})`),
    ...chunked(pendingIds, 1, (ids) => execute(Prisma.sql`
      UPDATE ${attachments} SET "status" = 'VERIFIED', "verifiedById" = ${actor.userId}, "verifiedAt" = ${verifiedAt},
             "rejectionReason" = NULL, "updatedAt" = ${verifiedAt}
       WHERE "id" IN (${Prisma.join(ids)}) AND "billId" = ${bill.id} AND "status" = 'PENDING'`), 4),
    guard("evidence-bill-all-verified", Prisma.sql`
      NOT EXISTS (SELECT 1 FROM ${attachments} a WHERE a."billId" = ${bill.id} AND a."status" = 'PENDING' AND ${activeSql()})
      AND (SELECT COUNT(*) FROM ${attachments} a
            WHERE a."billId" = ${bill.id} AND a."status" = 'VERIFIED' AND a."verifiedById" = ${actor.userId}
              AND a."verifiedAt" = ${verifiedAt}) = CAST(${pendingIds.length} AS INTEGER)`),
    ...pending.map((attachment) => auditStatement({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "FILE_VERIFIED",
      entityType: "BillAttachment",
      entityId: attachment.id,
      before: { status: attachment.status },
      after: { status: "VERIFIED", verifiedAsBill: true },
      reason: "ยืนยันหลักฐานทั้งบิล",
    }, verifiedAt)),
  ];
  for (const paymentId of paymentIds) {
    const statuses = paymentEvidence
      .filter((item) => item.paymentId === paymentId)
      .map((item) => pendingSet.has(item.id) ? "VERIFIED" : item.status);
    const allVerified = statuses.length > 0 && statuses.every((status) => status === "VERIFIED");
    if (!allVerified) {
      // คาดว่ายังไม่ครบ จึงไม่เขียนการชำระ guard ให้แน่ว่ายังไม่ครบจริง ไม่งั้นจะพลาดการบันทึกว่าผ่าน
      statements.push(guard("evidence-payment-not-verified", Prisma.sql`${paymentStatusSql(paymentId)} <> 'VERIFIED'`));
      continue;
    }
    statements.push(
      paymentStatusGuard(paymentId, "VERIFIED"),
      execute(Prisma.sql`
        UPDATE ${table("bill_payments")} SET "verificationStatus" = 'VERIFIED', "verifiedById" = ${actor.userId},
               "verifiedAt" = ${verifiedAt}, "rejectionReason" = NULL, "updatedAt" = ${verifiedAt}
         WHERE "id" = ${paymentId}`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "PAYMENT_VERIFIED",
        entityType: "BillPayment",
        entityId: paymentId,
        after: { verificationStatus: "VERIFIED", verifiedAsBill: true },
        reason: "ยืนยันหลักฐานทั้งบิล",
      }, verifiedAt),
    );
  }

  try {
    await runBatch(statements);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // ตรวจใหม่เพื่อบอกเหตุผลจริง (มีใบถูกตีกลับ ตรวจครบไปแล้ว) ถ้าไม่เจอ แปลว่าชุดหลักฐานเปลี่ยนระหว่างนั้น
    await loadBillForVerification(actor, billId);
    throw new ConflictError("หลักฐานของบิลถูกแก้ไขระหว่างยืนยัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
  return pending.length;
}

/** ตรวจว่ามีหลักฐานที่แก้แล้วให้ส่งตรวจใหม่ ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function assertResubmittable(billId: string): Promise<void> {
  const active = await prisma.billAttachment.findMany({
    where: { billId, replacedBy: null },
    select: { id: true, status: true, replacesId: true },
  });
  if (active.some((item) => item.status === "REJECTED")) throw new ConflictError("ยังมีหลักฐานที่ถูกตีกลับและยังไม่ได้เปลี่ยน");
  if (!active.some((item) => item.status === "PENDING" && item.replacesId !== null)) {
    throw new ConflictError("ไม่มีหลักฐานที่แก้ไขเพื่อส่งตรวจใหม่");
  }
}

export async function resubmitEvidence(actor: Actor, billId: string): Promise<void> {
  requirePermission(actor, "evidence.upload");
  const bill = await visibleBill(actor, billId);
  await assertResubmittable(bill.id);

  // เขียนแค่ Audit แต่ Audit นี้อ้างว่า "หลักฐานแก้ครบแล้ว" จึงตรวจเงื่อนไขซ้ำใน SQL หลังล็อกบิล
  // ไม่ให้บันทึกการส่งตรวจใหม่ทั้งที่มีใบเพิ่งถูกตีกลับพร้อมกัน
  const now = new Date();
  const attachments = table("bill_attachments");
  try {
    await runBatch([
      lockBillStatement(bill.id),
      guard("evidence-resubmittable", Prisma.sql`
        NOT EXISTS (SELECT 1 FROM ${attachments} a WHERE a."billId" = ${bill.id} AND a."status" = 'REJECTED' AND ${activeSql()})
        AND EXISTS (SELECT 1 FROM ${attachments} a WHERE a."billId" = ${bill.id} AND a."status" = 'PENDING' AND a."replacesId" IS NOT NULL AND ${activeSql()})`),
      auditStatement({
        organizationId: bill.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "BILL_SUBMITTED",
        entityType: "Bill",
        entityId: bill.id,
        after: { evidenceResubmitted: true },
        reason: "ส่งหลักฐานที่แก้ไขแล้วเข้าคิวตรวจใหม่",
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    await assertResubmittable(bill.id);
    throw new ConflictError("หลักฐานของบิลถูกแก้ไขพร้อมกัน กรุณาลองใหม่");
  }
}

export async function assertBillEvidenceReady(tx: TxClient, billId: string): Promise<void> {
  const config = getStorageConfig();
  const active = await tx.billAttachment.findMany({
    where: { billId, replacedBy: null },
    select: { type: true, status: true, paymentId: true },
  });
  if (config.requireOrderEvidence && !active.some((item) => item.type === "ORDER_EVIDENCE" && item.status !== "REJECTED")) {
    throw new ValidationError("ต้องแนบหลักฐานการสั่งซื้ออย่างน้อย 1 รูปก่อนยืนยันบิล");
  }
  if (active.some((item) => item.status === "REJECTED")) {
    throw new ValidationError("มีหลักฐานที่ถูกตีกลับ กรุณาเปลี่ยนไฟล์และส่งตรวจใหม่");
  }
  if (active.some((item) => item.type === "PAYMENT_EVIDENCE" && item.paymentId === null)) {
    throw new ValidationError("หลักฐานการชำระเงินยังไม่มีข้อมูลการชำระที่สมบูรณ์");
  }
}

export async function evidenceHistory(actor: Actor, billId: string) {
  await visibleBill(actor, billId);
  const attachments = await prisma.billAttachment.findMany({
    where: { billId, organizationId: actor.organizationId },
    select: { id: true, paymentId: true },
  });
  const ids = attachments.flatMap((item) => [item.id, ...(item.paymentId ? [item.paymentId] : [])]);
  return prisma.auditEvent.findMany({
    where: {
      organizationId: actor.organizationId,
      OR: [
        { entityType: "Bill", entityId: billId, action: "BILL_SUBMITTED" },
        { entityType: { in: ["BillAttachment", "BillPayment"] }, entityId: { in: ids } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      action: true,
      entityType: true,
      entityId: true,
      reason: true,
      createdAt: true,
      actor: { select: { displayName: true, role: true } },
    },
  });
}

export async function listEvidenceReviewQueue(
  actor: Actor,
  filter: { query?: string; status?: AttachmentStatus; statuses?: readonly AttachmentStatus[]; type?: AttachmentType; drawIds?: string[]; dateFrom?: Date; dateTo?: Date; page?: number; pageSize?: number },
) {
  requirePermission(actor, "evidence.review");
  if (!canReviewEvidence(actor.role)) throw new ForbiddenError();
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(10, filter.pageSize ?? 25));
  const billWhere: Prisma.BillWhereInput = {
    ...(filter.drawIds === undefined ? {} : { drawId: { in: filter.drawIds } }),
    ...(filter.query ? {
      OR: [
        { billNumber: { contains: filter.query, mode: "insensitive" } },
        { title: { contains: filter.query, mode: "insensitive" } },
        { agent: { code: { contains: filter.query, mode: "insensitive" } } },
        { agent: { name: { contains: filter.query, mode: "insensitive" } } },
      ],
    } : {}),
  };
  const where: Prisma.BillAttachmentWhereInput = {
    organizationId: actor.organizationId,
    replacedBy: null,
    ...(filter.status
      ? { status: filter.status }
      : filter.statuses && filter.statuses.length > 0
        ? { status: { in: [...filter.statuses] } }
        : {}),
    ...(filter.type ? { type: filter.type } : {}),
    ...((filter.dateFrom || filter.dateTo) ? { createdAt: { ...(filter.dateFrom ? { gte: filter.dateFrom } : {}), ...(filter.dateTo ? { lte: filter.dateTo } : {}) } } : {}),
    ...(filter.drawIds !== undefined || filter.query ? { bill: billWhere } : {}),
  };
  // แบ่งหน้าตามบิล ไม่ใช่ตามไฟล์ เพื่อไม่ให้หลักฐานของบิลเดียวกันถูกแยกคนละหน้า
  const billGroups = await prisma.billAttachment.groupBy({
    by: ["billId"],
    where,
    _min: { createdAt: true },
    orderBy: { _min: { createdAt: "asc" } },
  });
  const total = billGroups.length;
  const pageBillIds = billGroups
    .slice((page - 1) * pageSize, page * pageSize)
    .map((group) => group.billId);
  const billOrder = new Map(pageBillIds.map((billId, index) => [billId, index]));
  const items = pageBillIds.length === 0 ? [] : await prisma.billAttachment.findMany({
      where: { AND: [where, { billId: { in: pageBillIds } }] },
      orderBy: [{ createdAt: "asc" }],
      select: {
      id: true,
      type: true,
      originalName: true,
      checksum: true,
      fileSize: true,
      status: true,
      rejectionReason: true,
      createdAt: true,
      verifiedAt: true,
      bill: { select: { id: true, drawSequence: true, title: true, status: true, totalStake: true, agent: { select: { code: true, name: true } }, draw: { select: { name: true } } } },
      uploadedBy: { select: { displayName: true } },
      verifiedBy: { select: { displayName: true } },
      payment: { select: { amount: true, paidAt: true, paymentMethod: true, bankName: true, transactionReference: true, note: true, verificationStatus: true } },
      },
    });
  items.sort((a, b) => (billOrder.get(a.bill.id) ?? 0) - (billOrder.get(b.bill.id) ?? 0) || a.createdAt.getTime() - b.createdAt.getTime());
  const checksums = [...new Set(items.map((item) => item.checksum))];
  const duplicateGroups = checksums.length === 0 ? [] : await prisma.billAttachment.groupBy({
    by: ["checksum"],
    where: { organizationId: actor.organizationId, checksum: { in: checksums } },
    _count: { _all: true },
  });
  const duplicateCountByChecksum = new Map(duplicateGroups.map((row) => [row.checksum, row._count._all]));
  return { items: items.map((item) => ({ ...item, duplicateCount: duplicateCountByChecksum.get(item.checksum) ?? 1 })), total, page, pageSize };
}
