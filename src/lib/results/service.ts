import { prisma } from "@/lib/db";
import {
  auditStatement,
  BatchConstraintError,
  BatchGuardError,
  execute,
  guard,
  jsonColumnValue,
  guardClaimed,
  jsonTextSql,
  newToken,
  runBatch,
  table,
  type BatchStatement,
} from "@/lib/batch";
import { Prisma } from "@prisma/client";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { validateResultValue } from "./matching";
import { resultValueCount, storedResultValues } from "./values";
import {
  canCorrectInDrawStatus,
  correctionInvalidatesSettlement,
  shouldApproveCorrectionOnProposal,
  shouldApproveResultOnEntry,
} from "./policy";

/**
 * คำสั่งล้าง Settlement หลังผลรางวัลถูกแก้ (เฉพาะงวดที่คำนวณแล้ว)
 *
 * จองแถวงวดด้วยสถานะที่อ่านมา แล้วดึงกลับไปรอคำนวณใหม่ ถ้าระหว่างนั้นงวดถูกปิดบัญชีไปแล้ว
 * (approveSettlement จองแถวงวดเดียวกัน) การจองไม่สำเร็จและทั้ง batch ย้อน ผลที่แก้จึงไม่ถูกอนุมัติ
 * หลังปิดบัญชีโดยไม่มีใครรู้ จำนวน Settlement ที่ถูกล้างนับใน SQL ตอนเขียน audit
 */
function invalidateSettlementStatements(actor: Actor, draw: { id: string; status: string }, now: Date): BatchStatement[] {
  if (!correctionInvalidatesSettlement(draw.status)) return [];
  const token = newToken();
  return [
    execute(Prisma.sql`
      UPDATE ${table("draws")} SET "status" = 'RESULT_PENDING', "writeToken" = ${token}, "updatedAt" = ${now}
       WHERE "id" = ${draw.id} AND "status" = 'SETTLED'`),
    guardClaimed("draws", draw.id, token),
    execute(Prisma.sql`
      UPDATE ${table("settlements")}
         SET "status" = 'DRAFT', "reconciledById" = NULL, "reconciledAt" = NULL, "approvedById" = NULL, "approvedAt" = NULL
       WHERE "drawId" = ${draw.id}`),
    auditStatement({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "UPDATE",
      entityType: "Draw",
      entityId: draw.id,
      before: { status: "SETTLED" },
      after: jsonTextSql([
        `{"status":"RESULT_PENDING","settlementsReset":`,
        Prisma.sql`CAST((SELECT COUNT(*) FROM ${table("settlements")} WHERE "drawId" = ${draw.id}) AS TEXT)`,
        "}",
      ]),
      reason: "ผลรางวัลถูกแก้หลังคำนวณ ต้องคำนวณและตรวจสอบยอดใหม่",
    }, now),
  ];
}

/** แถวผลรางวัลใหม่ หนึ่งคำสั่ง values เป็น Json (อาร์เรย์ของข้อความ) ทั้ง Postgres และ D1 */
function insertResultStatement(row: {
  id: string; organizationId: string; drawId: string; prizeTypeId: string; value: string; values: string[];
  version: number; approved: boolean; makerId: string; now: Date;
}): BatchStatement {
  return execute(Prisma.sql`
    INSERT INTO ${table("results")}
      ("id", "organizationId", "drawId", "prizeTypeId", "value", "values", "version", "status", "makerId", "enteredAt", "checkerId", "checkedAt")
    VALUES (${row.id}, ${row.organizationId}, ${row.drawId}, ${row.prizeTypeId}, ${row.value}, ${jsonColumnValue(row.values)},
            CAST(${row.version} AS INTEGER), ${Prisma.raw(row.approved ? "'APPROVED'" : "'DRAFT'")}, ${row.makerId}, ${row.now},
            ${row.approved ? row.makerId : null}, ${row.approved ? row.now : null})`);
}

/** version ล่าสุดของรางวัลยังเป็นค่าที่อ่านมา (ไม่มีคำขออื่นเพิ่ม version ระหว่างนั้น) */
function latestVersionIs(drawId: string, prizeTypeId: string, version: number): BatchStatement {
  return guard("result-version", Prisma.sql`
    COALESCE((SELECT MAX("version") FROM ${table("results")} WHERE "drawId" = ${drawId} AND "prizeTypeId" = ${prizeTypeId}), 0) = ${version}`);
}

/**
 * ลงผลรางวัลแบบ One-step review
 *
 * Admin/Owner บันทึกและยืนยันผลในครั้งเดียว ลดขั้นตอนตรวจซ้ำ
 * ฟังก์ชัน approve/reject ยังรองรับ DRAFT เก่าที่อาจค้างจากระบบเวอร์ชันก่อน
 */

export async function listResults(actor: Actor, drawId: string) {
  requirePermission(actor, "bill.viewOwn");

  const draw = await prisma.draw.findFirst({
    where: { id: drawId, ...orgScope(actor) },
    select: { id: true, name: true, status: true, cutoffAt: true, lotteryType: true, officialNumber: true, drawDate: true, resultAt: true },
  });
  if (!draw) throw new NotFoundError("ไม่พบรอบ");

  const [prizeTypes, results] = await Promise.all([
    prisma.prizeType.findMany({
      where: {
        ...orgScope(actor),
        // แสดงเฉพาะรางวัลของประเภทหวยของงวดนี้ หวยลาวไม่ต้องลงผลรางวัลหวยไทย
        lotteryType: draw.lotteryType,
        // เลขสลับเป็นเพียงปุ่มช่วยสร้างเลขของตัวบน ไม่ใช่ผลรางวัลแยก
        code: { notIn: [10, 11] },
        OR: [
          { isActive: true },
          // ประเภทที่ปิดรับใหม่แล้วยังต้องแสดง หากงวดนี้มีบิลหรือผลเดิมอยู่
          // เพื่อให้ตรวจผลบิลค้างและเปิดดูประวัติย้อนหลังได้ครบ
          { billItems: { some: { bill: { drawId: draw.id, status: { notIn: ["DRAFT", "CANCELLED"] } } } } },
          { results: { some: { drawId: draw.id } } },
        ],
      },
      orderBy: { code: "asc" },
      select: {
        id: true,
        code: true,
        name: true,
        digits: true,
        resultDigits: true,
        matchRule: true,
      },
    }),
    prisma.result.findMany({
      where: { drawId: draw.id, ...orgScope(actor) },
      orderBy: [{ prizeTypeId: "asc" }, { version: "desc" }],
      select: {
        id: true,
        prizeTypeId: true,
        value: true,
        values: true,
        version: true,
        status: true,
        rejectReason: true,
        maker: { select: { id: true, displayName: true } },
        checker: { select: { displayName: true } },
        enteredAt: true,
        checkedAt: true,
      },
    }),
  ]);

  // แสดงเฉพาะ version ล่าสุดของแต่ละประเภทรางวัล
  const latest = new Map<string, (typeof results)[number]>();
  // ผลที่มีผลบังคับอยู่จริง ซึ่งอาจไม่ใช่ version ล่าสุดเมื่อมีคำขอแก้ค้างอยู่
  // หน้าจอต้องแยกสองอย่างนี้ ไม่งั้นคำขอแก้ที่ยังไม่อนุมัติจะทำให้ช่องกรอกผลเปิดอีกครั้ง
  const approved = new Map<string, (typeof results)[number]>();
  for (const r of results) {
    if (!latest.has(r.prizeTypeId)) latest.set(r.prizeTypeId, r);
    if (r.status === "APPROVED" && !approved.has(r.prizeTypeId)) {
      approved.set(r.prizeTypeId, r);
    }
  }

  return {
    draw,
    prizeTypes,
    latestByPrizeType: latest,
    approvedByPrizeType: approved,
  };
}

export type BatchResultInput = { prizeTypeId: string; value?: string; values?: string[] };

/** บันทึกผลหลายรางวัลใน transaction เดียว — ถ้าแถวใดผิดจะไม่บันทึกทุกแถว */
export async function enterResultsBatch(
  actor: Actor,
  input: { drawId: string; results: BatchResultInput[] },
): Promise<{ autoApproved: boolean; count: number }> {
  requirePermission(actor, "result.enter");

  if (input.results.length === 0) throw new ValidationError("กรุณากรอกผลอย่างน้อย 1 รายการ");
  if (input.results.length > 50) throw new ValidationError("บันทึกผลได้ไม่เกิน 50 รายการต่อครั้ง");
  const prizeTypeIds = input.results.map((result) => result.prizeTypeId);
  if (new Set(prizeTypeIds).size !== prizeTypeIds.length) {
    throw new ValidationError("มีประเภทรางวัลซ้ำในคำขอ");
  }

  const [draw, prizeType] = await Promise.all([
    prisma.draw.findFirst({
      where: { id: input.drawId, ...orgScope(actor) },
      select: { id: true, status: true, lotteryType: true },
    }),
    prisma.prizeType.findMany({
      where: { id: { in: prizeTypeIds }, ...orgScope(actor) },
      select: {
        id: true,
        code: true,
        lotteryType: true,
        digits: true,
        resultDigits: true,
        matchRule: true,
        isActive: true,
        // ประเภทที่เพิ่งปิดใช้งานยังต้องลงผลได้ หากงวดนี้มีบิลเก่าที่แทงไว้แล้ว
        billItems: {
          where: {
            bill: {
              drawId: input.drawId,
              status: { notIn: ["DRAFT", "CANCELLED"] },
            },
          },
          take: 1,
          select: { id: true },
        },
      },
    }),
  ]);

  if (!draw) throw new NotFoundError("ไม่พบรอบ");
  if (prizeType.length !== input.results.length) throw new NotFoundError("ไม่พบประเภทรางวัลบางรายการ");

  // ลงผลได้เฉพาะรอบที่ปิดรับแล้ว เพื่อไม่ให้ผลรั่วก่อนปิดรับ
  if (draw.status !== "LOCKED" && draw.status !== "RESULT_PENDING") {
    throw new ConflictError("ลงผลได้เฉพาะรอบที่ปิดรับแล้วและยังไม่ปิดบัญชี");
  }

  const prizeTypeById = new Map(prizeType.map((item) => [item.id, item]));
  const validated = input.results.map((result) => {
    const type = prizeTypeById.get(result.prizeTypeId);
    if (!type) throw new NotFoundError("ไม่พบประเภทรางวัล");
    if (type.code === 10 || type.code === 11) {
      throw new ValidationError("เลขสลับเป็นตัวช่วยกรอกเลขตัวบน ไม่ต้องลงผลรางวัลแยก");
    }
    if (type.lotteryType !== draw.lotteryType) throw new ValidationError(`รางวัล ${type.code} ไม่ใช่รางวัลของงวดประเภทนี้`);
    if (!type.isActive && type.billItems.length === 0) {
      throw new ConflictError(`รางวัล ${type.code} ถูกปิดใช้งานแล้ว`);
    }
    const values = (result.values ?? [result.value ?? ""]).map((value) => value.trim()).filter(Boolean);
    const requiredCount = resultValueCount(type.code);
    if (values.length !== requiredCount) {
      throw new ValidationError(`รางวัล ${type.code}: ต้องกรอกเลขที่ออก ${requiredCount} เลข`);
    }
    if (new Set(values).size !== values.length) {
      throw new ValidationError(`รางวัล ${type.code}: เลขที่ออกต้องไม่ซ้ำกัน`);
    }
    for (const value of values) {
      const problem = validateResultValue({
        value,
        digits: type.digits,
        resultDigits: type.resultDigits,
        matchRule: type.matchRule,
      });
      if (problem) throw new ValidationError(`รางวัล ${type.code}: ${problem}`);
    }
    return { prizeTypeId: type.id, value: values[0]!, values };
  });

  /*
   * batch เดียว (Phase 3): version ล่าสุดที่อ่านมาต้องยังเป็นล่าสุด และยังไม่มีผลที่อนุมัติแล้ว ณ ตอนเขียน
   * บันทึกพร้อมกันสองคำขอ คำขอหลังถูกย้อนทั้งก้อน (guard หรือ unique ของ version) ไม่มีผลซ้อน
   */
  const autoApproved = shouldApproveResultOnEntry(actor.role);
  const now = new Date();
  const previousRows = await prisma.result.findMany({
    where: { drawId: draw.id, prizeTypeId: { in: validated.map((result) => result.prizeTypeId) } },
    orderBy: { version: "desc" },
    select: { prizeTypeId: true, version: true, status: true, value: true, values: true },
  });
  const approvedAlready = (prizeTypeId: string) => previousRows.some((row) => row.prizeTypeId === prizeTypeId && row.status === "APPROVED");
  // การกรอกผลใช้สำหรับผลที่ยังไม่ประกาศเท่านั้น ผลที่อนุมัติแล้วถูกใช้คำนวณเงินไปแล้ว ต้องแก้ผ่านเส้นทางเฉพาะ
  // ตรวจทุก version ไม่ใช่เฉพาะตัวล่าสุด มิฉะนั้นคำขอแก้ผลที่ยังเป็น DRAFT จะกลายเป็นช่องให้กรอกผลทับ
  const alreadyApprovedError = () => new ConflictError("มีผลบางรางวัลได้รับการอนุมัติแล้ว กรุณาใช้เมนูแก้ผลที่ประกาศแล้ว");
  if (validated.some((result) => approvedAlready(result.prizeTypeId))) throw alreadyApprovedError();

  const statements: BatchStatement[] = [
    guard("draw-accepts-results", Prisma.sql`EXISTS (SELECT 1 FROM ${table("draws")} d WHERE d."id" = ${draw.id} AND d."status" IN ('LOCKED', 'RESULT_PENDING'))`),
  ];
  for (const result of validated) {
    const previous = previousRows.find((row) => row.prizeTypeId === result.prizeTypeId);
    const id = newToken();
    const version = (previous?.version ?? 0) + 1;
    statements.push(
      latestVersionIs(draw.id, result.prizeTypeId, previous?.version ?? 0),
      guard("no-approved-result", Prisma.sql`NOT EXISTS (SELECT 1 FROM ${table("results")} WHERE "drawId" = ${draw.id} AND "prizeTypeId" = ${result.prizeTypeId} AND "status" = 'APPROVED')`),
      insertResultStatement({ id, organizationId: actor.organizationId, drawId: draw.id, prizeTypeId: result.prizeTypeId, value: result.value, values: result.values, version, approved: autoApproved, makerId: actor.userId, now }),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "CREATE",
        entityType: "Result",
        entityId: id,
        before: previous ? { values: storedResultValues(previous), version: previous.version } : undefined,
        after: { values: result.values, version, status: autoApproved ? "APPROVED" : "DRAFT" },
      }, now),
      ...(autoApproved ? [auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "APPROVE",
        entityType: "Result",
        entityId: id,
        before: { status: previous?.status ?? null, previousVersion: previous?.version ?? null },
        after: { status: "APPROVED", values: result.values, version },
        reason: "บันทึกและยืนยันผลในขั้นตอนเดียว",
      }, now)] : []),
    );
  }
  // งวดที่ปิดรับแล้วเข้าสู่ช่วงรอผล (ถ้ายังไม่ใช่) เงื่อนไขในคำสั่งเองจึงไม่ต้องมี guard
  statements.push(execute(Prisma.sql`
    UPDATE ${table("draws")} SET "status" = 'RESULT_PENDING', "updatedAt" = ${now} WHERE "id" = ${draw.id} AND "status" = 'LOCKED'`));

  try {
    await runBatch(statements);
  } catch (error) {
    if (error instanceof BatchGuardError || (error instanceof BatchConstraintError && error.constraint === "results_drawId_prizeTypeId_version_key")) {
      const approvedNow = await prisma.result.count({
        where: { drawId: draw.id, prizeTypeId: { in: validated.map((result) => result.prizeTypeId) }, status: "APPROVED" },
      });
      if (approvedNow > 0) throw alreadyApprovedError();
      throw new ConflictError("มีการบันทึกผลของรางวัลนี้พร้อมกัน หรืองวดเปลี่ยนสถานะ กรุณาโหลดหน้าใหม่แล้วตรวจอีกครั้ง");
    }
    throw error;
  }
  return { autoApproved, count: validated.length };
}

/** รองรับ Action เดิมที่บันทึกทีละรางวัล โดยใช้ transaction path เดียวกับ batch */
export async function enterResult(
  actor: Actor,
  input: { drawId: string; prizeTypeId: string; value: string },
): Promise<{ autoApproved: boolean }> {
  const result = await enterResultsBatch(actor, {
    drawId: input.drawId,
    results: [{ prizeTypeId: input.prizeTypeId, values: [input.value] }],
  });
  return { autoApproved: result.autoApproved };
}

/**
 * เสนอแก้ผลรางวัลที่ประกาศไปแล้ว (LOT-36)
 *
 * ไม่เขียนทับผลเดิมและไม่ลบทิ้ง แต่สร้าง version ถัดไปเพื่อเก็บประวัติ
 * Admin สร้าง DRAFT โดยผลเดิมยังมีผลจนกว่า Owner จะอนุมัติ
 * Owner สร้างผล APPROVED และใช้ผลใหม่ทันที
 *
 * Admin สร้างคำขอ DRAFT เพื่อรอ Owner อนุมัติ ส่วน Owner อนุมัติทันที
 */
export async function proposeResultCorrection(
  actor: Actor,
  input: { drawId: string; prizeTypeId: string; value?: string; values?: string[]; reason: string },
): Promise<{ resultId: string; version: number; autoApproved: boolean }> {
  requirePermission(actor, "result.proposeCorrection");

  const reason = input.reason.trim();
  if (reason === "") throw new ValidationError("ต้องระบุเหตุผลที่ขอแก้ผลรางวัล");

  const [draw, prizeType] = await Promise.all([
    prisma.draw.findFirst({
      where: { id: input.drawId, ...orgScope(actor) },
      select: { id: true, status: true },
    }),
    prisma.prizeType.findFirst({
      where: { id: input.prizeTypeId, ...orgScope(actor) },
      select: { id: true, code: true, digits: true, resultDigits: true, matchRule: true },
    }),
  ]);

  if (!draw) throw new NotFoundError("ไม่พบรอบ");
  if (!prizeType) throw new NotFoundError("ไม่พบประเภทรางวัล");
  if (!canCorrectInDrawStatus(draw.status)) {
    throw new ConflictError("รอบนี้ปิดบัญชีแล้ว แก้ผลรางวัลไม่ได้");
  }

  const values = (input.values ?? [input.value ?? ""]).map((value) => value.trim()).filter(Boolean);
  const requiredCount = resultValueCount(prizeType.code);
  if (values.length !== requiredCount) {
    throw new ValidationError(`รางวัล ${prizeType.code}: ต้องกรอกเลขที่ออก ${requiredCount} เลข`);
  }
  if (new Set(values).size !== values.length) {
    throw new ValidationError(`รางวัล ${prizeType.code}: เลขที่ออกต้องไม่ซ้ำกัน`);
  }
  for (const value of values) {
    const problem = validateResultValue({
      value,
      digits: prizeType.digits,
      resultDigits: prizeType.resultDigits,
      matchRule: prizeType.matchRule,
    });
    if (problem) throw new ValidationError(`รางวัล ${prizeType.code}: ${problem}`);
  }
  const value = values[0]!;

  const [pending, approved, newest] = await Promise.all([
    prisma.result.findFirst({
      where: { drawId: draw.id, prizeTypeId: prizeType.id, status: "DRAFT" },
      select: { id: true },
    }),
    // ผลที่มีผลบังคับอยู่ขณะนี้ — ไม่ใช่ version ล่าสุด เพราะ version ล่าสุดอาจเป็นคำขอที่เพิ่งถูกตีกลับไป
    prisma.result.findFirst({
      where: { drawId: draw.id, prizeTypeId: prizeType.id, status: "APPROVED" },
      orderBy: { version: "desc" },
      select: { id: true, version: true, value: true, values: true },
    }),
    prisma.result.findFirst({
      where: { drawId: draw.id, prizeTypeId: prizeType.id },
      orderBy: { version: "desc" },
      select: { version: true },
    }),
  ]);

  if (pending) {
    throw new ConflictError("มีคำขอแก้ผลของรางวัลนี้ค้างอยู่แล้ว รอการอนุมัติหรือตีกลับก่อน");
  }
  if (!approved || !newest) {
    throw new ConflictError("รางวัลนี้ยังไม่มีผลที่อนุมัติแล้ว ใช้การลงผลตามปกติแทน");
  }
  const approvedValues = storedResultValues(approved);
  if (approvedValues.length === values.length && approvedValues.every((item, index) => item === values[index])) {
    throw new ValidationError("ค่าที่เสนอตรงกับผลเดิม ไม่มีอะไรต้องแก้");
  }
  const previous = { version: newest.version, values: approvedValues };

  const autoApproved = shouldApproveCorrectionOnProposal(actor.role);
  const now = new Date();
  const id = newToken();
  const version = previous.version + 1;
  /*
   * batch เดียว (Phase 3): ไม่มีคำขอแก้ค้าง version ล่าสุดยังเป็นค่าที่อ่านมา และงวดยังแก้ผลได้
   * ณ ตอนเขียน ถ้า Owner แก้และอนุมัติทันที การล้าง Settlement อยู่ในก้อนเดียวกัน
   */
  try {
    await runBatch([
      guard("no-pending-correction", Prisma.sql`NOT EXISTS (SELECT 1 FROM ${table("results")} WHERE "drawId" = ${draw.id} AND "prizeTypeId" = ${prizeType.id} AND "status" = 'DRAFT')`),
      latestVersionIs(draw.id, prizeType.id, previous.version),
      guard("draw-correctable", Prisma.sql`EXISTS (SELECT 1 FROM ${table("draws")} d WHERE d."id" = ${draw.id} AND d."status" <> 'CLOSED')`),
      insertResultStatement({ id, organizationId: actor.organizationId, drawId: draw.id, prizeTypeId: prizeType.id, value, values, version, approved: autoApproved, makerId: actor.userId, now }),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "CREATE",
        entityType: "Result",
        entityId: id,
        before: { values: previous.values, version: previous.version, status: "APPROVED" },
        after: { values, version, status: autoApproved ? "APPROVED" : "DRAFT" },
        reason: autoApproved
          ? `Owner แก้ผลที่ประกาศแล้วและให้มีผลทันที: ${reason}`
          : `เสนอแก้ผลที่ประกาศแล้ว: ${reason}`,
      }, now),
      ...(autoApproved ? [
        ...invalidateSettlementStatements(actor, draw, now),
        auditStatement({
          organizationId: actor.organizationId,
          actorId: actor.userId,
          requestId: actor.requestId,
          ipAddress: actor.ipAddress,
          action: "APPROVE",
          entityType: "Result",
          entityId: id,
          before: { status: "DRAFT", supersedes: { values: previous.values, version: approved.version } },
          after: { status: "APPROVED", values, version },
          reason: `Owner แก้ผลและอนุมัติทันที: ${reason}`,
        }, now),
      ] : []),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError || (error instanceof BatchConstraintError && error.constraint === "results_drawId_prizeTypeId_version_key")) {
      throw new ConflictError("ผลรางวัลหรือสถานะงวดเปลี่ยนระหว่างเสนอแก้ กรุณาโหลดหน้าใหม่แล้วตรวจอีกครั้ง");
    }
    throw error;
  }
  return { resultId: id, version, autoApproved };
}

export async function approveResult(actor: Actor, resultId: string): Promise<void> {
  requirePermission(actor, "result.approve");

  const result = await prisma.result.findFirst({
    where: { id: resultId, ...orgScope(actor) },
    select: { id: true, status: true, makerId: true, value: true, values: true, version: true, drawId: true, prizeTypeId: true },
  });

  if (!result) throw new NotFoundError("ไม่พบผลรางวัล");
  // รองรับ retry และปุ่มจากหน้าที่เปิดค้างก่อนระบบเปลี่ยนเป็น one-step
  if (result.status === "APPROVED") return;
  if (result.status !== "DRAFT") throw new ConflictError("ผลนี้ถูกตรวจไปแล้ว");

  // version แรกคือการลงผลครั้งแรก ซึ่งจบในขั้นตอนเดียวได้
  // version ที่สูงกว่าและยังเป็น DRAFT คือคำขอแก้ของ Admin หรือข้อมูลค้างจากรุ่นก่อน
  const superseded = result.version > 1
    ? await prisma.result.findFirst({
      where: { drawId: result.drawId, prizeTypeId: result.prizeTypeId, status: "APPROVED", version: { lt: result.version } },
      orderBy: { version: "desc" },
      select: { id: true, value: true, values: true, version: true },
    })
    : null;

  let draw: { id: string; status: string } | null = null;
  const makerMayApprove = shouldApproveCorrectionOnProposal(actor.role);
  if (superseded) {
    requirePermission(actor, "result.approveCorrection");
    if (result.makerId === actor.userId && !makerMayApprove) {
      throw new ForbiddenError("ผู้เสนอแก้ผลกับผู้อนุมัติต้องไม่ใช่คนเดียวกัน");
    }
    draw = await prisma.draw.findUniqueOrThrow({ where: { id: result.drawId }, select: { id: true, status: true } });
    if (!canCorrectInDrawStatus(draw.status)) {
      throw new ConflictError("รอบนี้ปิดบัญชีแล้ว แก้ผลรางวัลไม่ได้");
    }
  }

  /*
   * batch เดียว (Phase 3)
   *
   * จองผลด้วยการเปลี่ยนสถานะแบบมีเงื่อนไข อนุมัติกับตีกลับผลเดียวกันพร้อมกันจึงสำเร็จได้ทางเดียว
   * กติกาผู้เสนอกับผู้อนุมัติต้องไม่ใช่คนเดียวกันอยู่ใน WHERE ด้วย ไม่ใช่แค่ตรวจตอนอ่าน
   * ถ้าเป็นการแก้ผลที่ประกาศแล้ว การล้าง Settlement (จองแถวงวด) อยู่ในก้อนเดียวกัน
   */
  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("results")} SET "status" = 'APPROVED', "checkerId" = ${actor.userId}, "checkedAt" = ${now}, "writeToken" = ${token}
         WHERE "id" = ${result.id} AND "status" = 'DRAFT'
           ${superseded && !makerMayApprove ? Prisma.sql`AND "makerId" <> ${actor.userId}` : Prisma.empty}`),
      guardClaimed("results", result.id, token),
      ...(superseded && draw ? invalidateSettlementStatements(actor, draw, now) : []),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "APPROVE",
        entityType: "Result",
        entityId: result.id,
        before: superseded
          ? { status: "DRAFT", supersedes: { values: storedResultValues(superseded), version: superseded.version } }
          : { status: "DRAFT" },
        after: { status: "APPROVED", values: storedResultValues(result), version: result.version },
        reason: superseded ? "อนุมัติการแก้ผลที่ประกาศแล้ว" : undefined,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.result.findUniqueOrThrow({ where: { id: result.id }, select: { status: true } });
    // คำขอซ้ำที่แข่งกัน: อีกคำขออนุมัติไปแล้ว ถือว่าสำเร็จเหมือนกดซ้ำตามลำดับ
    if (current.status === "APPROVED") return;
    throw new ConflictError(current.status === "DRAFT" ? "งวดนี้ปิดบัญชีระหว่างอนุมัติ แก้ผลรางวัลไม่ได้" : "ผลนี้ถูกตรวจไปแล้ว");
  }
}

export async function rejectResult(actor: Actor, resultId: string, reason: string): Promise<void> {
  requirePermission(actor, "result.approve");

  const trimmed = reason.trim();
  if (trimmed === "") throw new ValidationError("ต้องระบุเหตุผลที่ตีกลับ");

  const result = await prisma.result.findFirst({
    where: { id: resultId, ...orgScope(actor) },
    select: { id: true, status: true },
  });
  if (!result) throw new NotFoundError("ไม่พบผลรางวัล");
  // ตีกลับซ้ำ (กดซ้ำ เน็ตส่งซ้ำ) ถือว่าสำเร็จ ไม่ตอบ error ทั้งที่ผลถูกตีกลับไปแล้ว
  if (result.status === "REJECTED") return;
  if (result.status !== "DRAFT") throw new ConflictError("ผลนี้ถูกตรวจไปแล้ว");

  // batch เดียว: จองด้วยการเปลี่ยนสถานะแบบมีเงื่อนไข เหตุผลเดียวกับ approveResult
  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("results")}
           SET "status" = 'REJECTED', "checkerId" = ${actor.userId}, "checkedAt" = ${now}, "rejectReason" = ${trimmed}, "writeToken" = ${token}
         WHERE "id" = ${result.id} AND "status" = 'DRAFT'`),
      guardClaimed("results", result.id, token),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "REJECT",
        entityType: "Result",
        entityId: result.id,
        before: { status: "DRAFT" },
        after: { status: "REJECTED" },
        reason: trimmed,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.result.findUniqueOrThrow({ where: { id: result.id }, select: { status: true } });
    if (current.status === "REJECTED") return;
    throw new ConflictError("ผลนี้ถูกตรวจไปแล้ว");
  }
}
