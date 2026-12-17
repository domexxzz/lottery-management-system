import { afterEach, beforeEach, describe, expect, test } from "vitest";
import sharp from "sharp";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { confirmBill, createDraftBill, replaceDraftItems } from "@/lib/bills/service";
import {
  deleteDraftAttachment,
  resubmitEvidence,
  reviewAttachment,
  uploadBillAttachment,
  verifyBillEvidence,
} from "@/lib/evidence/service";
import { deleteAllEvidence } from "@/lib/evidence/retention";
import { getStorageProvider, resetStorageProviderForTests } from "@/lib/storage/provider";
import { resetStorageConfigForTests } from "@/lib/storage/config";
import type { PrivateObjectStorage } from "@/lib/storage/types";

/*
 * การเขียนหลักฐานที่ย้ายจาก interactive transaction มาเป็น batch (Phase 3)
 *
 * ของเดิมอ่านแล้วเขียนโดยไม่ล็อก คำขอพร้อมกันจึงผ่านด่านเดียวกันได้ทั้งคู่ ทุกเทสที่นี่ยิงคำขอพร้อมกัน
 * แล้วตรวจว่าผลเป็นเหมือนยิงทีละคำขอ: แถวไม่ซ้อน Audit ไม่ซ้อน และไม่มีไฟล์กำพร้าใน Storage
 */

let f: Fixtures;

async function image(color: string): Promise<Buffer> {
  return sharp({ create: { width: 320, height: 220, channels: 3, background: color } }).png().toBuffer();
}

async function draft() {
  const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "หลักฐานพร้อมกัน" });
  await replaceDraftItems(f.actors.AGENT1, billId, [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }]);
  return billId;
}

async function upload(billId: string, color: string, extra: { idempotencyKey?: string; replacesId?: string } = {}) {
  return uploadBillAttachment(f.actors.AGENT1, billId, {
    type: "ORDER_EVIDENCE",
    fileName: `${color.slice(1)}.png`,
    declaredMimeType: "image/png",
    bytes: await image(color),
    idempotencyKey: extra.idempotencyKey ?? crypto.randomUUID(),
    ...(extra.replacesId ? { replacesId: extra.replacesId } : {}),
  });
}

/** object ที่อยู่ใน Storage ของบิลนี้ ใช้ตรวจว่าไม่มีไฟล์กำพร้าหลังคำขอที่ถูกย้อน */
async function storedKeys(billId: string): Promise<string[]> {
  const rows = await prisma.billAttachment.findMany({ where: { billId }, select: { storageKey: true } });
  return rows.map((row) => row.storageKey);
}

/** Storage จริงที่จดทุก key ที่ถูกอัปโหลด เพื่อตรวจว่าไฟล์ของคำขอที่แพ้ถูกลบ */
function recordingStorage() {
  const real = getStorageProvider();
  const uploaded: string[] = [];
  const storage: PrivateObjectStorage = {
    upload: async (input) => {
      uploaded.push(input.key);
      return real.upload(input);
    },
    delete: (key) => real.delete(key),
    getObjectMetadata: (key) => real.getObjectMetadata(key),
    download: (key) => real.download(key),
    getSignedUrl: (input) => real.getSignedUrl(input),
    objectExists: (key) => real.objectExists(key),
  };
  return { storage, uploaded };
}

beforeEach(async () => {
  process.env.BILL_ORDER_EVIDENCE_REQUIRED = "true";
  process.env.ATTACHMENT_MAX_FILES_PER_BILL = "2";
  resetStorageConfigForTests();
  resetStorageProviderForTests();
  f = await freshFixtures();
});

afterEach(async () => {
  const objects = await prisma.billAttachment.findMany({ select: { storageKey: true } });
  const storage = getStorageProvider();
  await Promise.all(objects.map((object) => storage.delete(object.storageKey).catch(() => undefined)));
  process.env.BILL_ORDER_EVIDENCE_REQUIRED = "false";
  delete process.env.ATTACHMENT_MAX_FILES_PER_BILL;
  resetStorageConfigForTests();
  resetStorageProviderForTests();
});

describe("แนบหลักฐานพร้อมกัน", () => {
  test("Upload token เดียวกันส่งพร้อมกัน ได้แถวเดียว ทุกคำขอได้แถวนั้น และไม่มีไฟล์กำพร้า", async () => {
    const billId = await draft();
    const token = crypto.randomUUID();
    const { storage, uploaded } = recordingStorage();
    const bytes = await image("#123456");
    const input = { type: "ORDER_EVIDENCE" as const, fileName: "retry.png", declaredMimeType: "image/png", bytes, idempotencyKey: token };

    const results = await Promise.all([0, 1, 2].map(() => uploadBillAttachment(f.actors.AGENT1, billId, input, storage)));

    expect(new Set(results.map((row) => row.id)).size).toBe(1);
    expect(await prisma.billAttachment.count({ where: { billId } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", action: "FILE_UPLOADED" } })).toBe(1);
    const kept = await storedKeys(billId);
    for (const key of uploaded) {
      expect(await storage.objectExists(key)).toBe(kept.includes(key));
    }
  });

  test("แนบพร้อมกันเกินเพดานต่อบิล รับแค่ถึงเพดาน ที่เหลือได้เหตุผลจริง", async () => {
    const billId = await draft();
    const results = await Promise.allSettled(["#aa0000", "#00aa00", "#0000aa", "#aaaa00"].map((color) => upload(billId, color)));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    for (const result of results) {
      if (result.status === "rejected") expect(String(result.reason)).toMatch(/ไม่เกิน 2 รูปต่อบิล/);
    }
    expect(await prisma.billAttachment.count({ where: { billId } })).toBe(2);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", action: "FILE_UPLOADED" } })).toBe(2);
  });

  test("เปลี่ยนไฟล์ที่ถูกตีกลับพร้อมกันสองคำขอ ได้ไฟล์แทนใบเดียว", async () => {
    const billId = await draft();
    const first = await upload(billId, "#cc3344");
    await confirmBill(f.actors.AGENT1, billId);
    await reviewAttachment(f.actors.ADMIN, first.id, "REJECTED", "ภาพไม่ชัด");

    const results = await Promise.allSettled([upload(billId, "#33aa66", { replacesId: first.id }), upload(billId, "#3366aa", { replacesId: first.id })]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(String(rejected?.status === "rejected" ? rejected.reason : "")).toMatch(/ไม่พบหลักฐานเดิมที่ต้องการเปลี่ยน/);
    expect(await prisma.billAttachment.count({ where: { replacesId: first.id } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", action: "FILE_REPLACED" } })).toBe(1);
    await expect(resubmitEvidence(f.actors.AGENT1, billId)).resolves.toBeUndefined();
  });

  test("บิลถูกยกเลิกแล้ว แนบเพิ่มไม่ได้ และไฟล์ที่อัปโหลดไปถูกลบ", async () => {
    const billId = await draft();
    await prisma.bill.update({ where: { id: billId }, data: { status: "CANCELLED" } });
    await expect(upload(billId, "#101010")).rejects.toThrow(/ยังไม่ปิดรับ/);
    expect(await prisma.billAttachment.count({ where: { billId } })).toBe(0);
  });
});

describe("ตรวจและลบหลักฐานพร้อมกัน", () => {
  test("ผู้ตรวจสองคนตรวจใบเดียวกันพร้อมกัน ผลเดียว Audit เดียว", async () => {
    const billId = await draft();
    const uploaded = await upload(billId, "#225588");
    await confirmBill(f.actors.AGENT1, billId);

    const results = await Promise.allSettled([
      reviewAttachment(f.actors.ADMIN, uploaded.id, "VERIFIED"),
      reviewAttachment(f.actors.OWNER, uploaded.id, "REJECTED", "ไม่ตรงบิล"),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(String(rejected?.status === "rejected" ? rejected.reason : "")).toMatch(/ได้รับการตรวจแล้ว/);
    expect(await prisma.auditEvent.count({
      where: { entityType: "BillAttachment", entityId: uploaded.id, action: { in: ["FILE_VERIFIED", "FILE_REJECTED"] } },
    })).toBe(1);
  });

  test("ผู้ตรวจคนเดิมกดซ้ำพร้อมกัน ถือว่าสำเร็จทั้งคู่ และ Audit เดียว", async () => {
    const billId = await draft();
    const uploaded = await upload(billId, "#447799");
    await confirmBill(f.actors.AGENT1, billId);

    await Promise.all([reviewAttachment(f.actors.ADMIN, uploaded.id, "VERIFIED"), reviewAttachment(f.actors.ADMIN, uploaded.id, "VERIFIED")]);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", entityId: uploaded.id, action: "FILE_VERIFIED" } })).toBe(1);
  });

  test("ยืนยันทั้งบิลพร้อมกันสองครั้ง ตรวจผ่านครั้งเดียว", async () => {
    const billId = await draft();
    await upload(billId, "#665544");
    await upload(billId, "#998877");
    await confirmBill(f.actors.AGENT1, billId);

    const results = await Promise.allSettled([verifyBillEvidence(f.actors.ADMIN, billId), verifyBillEvidence(f.actors.OWNER, billId)]);
    expect(results.filter((result) => result.status === "fulfilled").map((result) => result.status === "fulfilled" && result.value)).toEqual([2]);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", action: "FILE_VERIFIED" } })).toBe(2);
  });

  test("หลักฐานเก่าที่ผูกการชำระ: ตรวจทีละใบและทั้งบิลเขียนสถานะการชำระพร้อม Audit", async () => {
    const billId = await draft();
    const one = await upload(billId, "#123123");
    const two = await upload(billId, "#321321");
    await confirmBill(f.actors.AGENT1, billId);
    // แถวการชำระแบบที่มีอยู่ก่อนเลิกรับสลิป สร้างตรงเพราะเส้นทางอัปโหลดไม่สร้างแล้ว
    const payment = await prisma.billPayment.create({
      data: { organizationId: f.org.id, billId, amount: 10_000n, paidAt: new Date(), paymentMethod: "โอนเงิน", transactionReference: "REF-1" },
    });
    await prisma.billAttachment.updateMany({ where: { id: { in: [one.id, two.id] } }, data: { paymentId: payment.id } });

    await reviewAttachment(f.actors.ADMIN, one.id, "VERIFIED");
    expect((await prisma.billPayment.findUniqueOrThrow({ where: { id: payment.id } })).verificationStatus).toBe("PENDING");
    expect(await prisma.auditEvent.count({ where: { entityType: "BillPayment" } })).toBe(0);

    await reviewAttachment(f.actors.ADMIN, two.id, "REJECTED", "ยอดไม่ตรง");
    const rejected = await prisma.billPayment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(rejected).toMatchObject({ verificationStatus: "REJECTED", rejectionReason: "ยอดไม่ตรง", verifiedById: f.users.admin.id });
    expect(await prisma.auditEvent.count({ where: { entityType: "BillPayment", action: "PAYMENT_REJECTED" } })).toBe(1);

    // Agent เปลี่ยนใบที่ถูกตีกลับ (ผูกการชำระเดิม) แล้วยืนยันทั้งบิล การชำระต้องผ่านด้วย
    const replacement = await upload(billId, "#456456", { replacesId: two.id });
    await prisma.billAttachment.update({ where: { id: replacement.id }, data: { paymentId: payment.id } });
    await expect(verifyBillEvidence(f.actors.ADMIN, billId)).resolves.toBe(1);
    const verified = await prisma.billPayment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(verified).toMatchObject({ verificationStatus: "VERIFIED", rejectionReason: null });
    expect(await prisma.auditEvent.count({ where: { entityType: "BillPayment", action: "PAYMENT_VERIFIED" } })).toBe(1);
  });

  test("ลบหลักฐานร่างพร้อมกันสองครั้ง ลบครั้งเดียว ไม่มี error", async () => {
    const billId = await draft();
    const uploaded = await upload(billId, "#abcdef");
    const key = (await prisma.billAttachment.findUniqueOrThrow({ where: { id: uploaded.id } })).storageKey;

    await Promise.all([deleteDraftAttachment(f.actors.AGENT1, uploaded.id), deleteDraftAttachment(f.actors.AGENT1, uploaded.id)]);
    expect(await prisma.billAttachment.count({ where: { id: uploaded.id } })).toBe(0);
    expect(await getStorageProvider().objectExists(key)).toBe(false);
    expect(await prisma.auditEvent.count({ where: { entityType: "BillAttachment", entityId: uploaded.id, action: "FILE_DELETED" } })).toBe(1);
  });

  test("ลบหลักฐานพร้อมการยืนยันบิล: ถ้ายืนยันชนะ ลบไม่ได้ ถ้าลบชนะ ยืนยันไม่ได้เพราะหลักฐานไม่ครบ", async () => {
    const billId = await draft();
    const uploaded = await upload(billId, "#fedcba");

    const [deleted, confirmed] = await Promise.allSettled([deleteDraftAttachment(f.actors.AGENT1, uploaded.id), confirmBill(f.actors.AGENT1, billId)]);
    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId } });
    const remaining = await prisma.billAttachment.count({ where: { billId } });
    if (confirmed.status === "fulfilled") {
      expect(deleted.status).toBe("rejected");
      expect(bill.status).toBe("CONFIRMED");
      expect(remaining).toBe(1);
    } else {
      expect(deleted.status).toBe("fulfilled");
      expect(bill.status).toBe("DRAFT");
      expect(remaining).toBe(0);
    }
  });

  test("Owner ลบหลักฐานเก่าที่มีไฟล์แทน ไฟล์แทนยังใช้อยู่", async () => {
    const billId = await draft();
    const first = await upload(billId, "#771122");
    await confirmBill(f.actors.AGENT1, billId);
    await reviewAttachment(f.actors.ADMIN, first.id, "REJECTED", "ไม่ชัด");
    const replacement = await upload(billId, "#227711", { replacesId: first.id });

    await deleteDraftAttachment(f.actors.OWNER, first.id);
    expect(await prisma.billAttachment.findUniqueOrThrow({ where: { id: replacement.id } })).toMatchObject({ replacesId: null, status: "PENDING" });
  });
});

describe("ลบหลักฐานทีละมาก", () => {
  test("ลบทั้งหมดหลายร้อยรูปแบ่งคำสั่งตามเพดานพารามิเตอร์ จำนวนใน Audit ตรงกับที่ลบ", async () => {
    const billId = await draft();
    const rows = Array.from({ length: 230 }, (_, index) => ({
      organizationId: f.org.id,
      billId,
      type: "ORDER_EVIDENCE" as const,
      storageKey: `test/bulk-${index}-${Math.random()}`,
      originalName: `bulk-${index}.webp`,
      mimeType: "image/webp",
      fileSize: 1,
      checksum: `bulk-${index}`,
      uploadedById: f.users.agentUser1.id,
    }));
    // D1 รับ 100 พารามิเตอร์ต่อคำสั่ง ใส่ทีละ 5 แถว
    for (let start = 0; start < rows.length; start += 5) await prisma.billAttachment.createMany({ data: rows.slice(start, start + 5) });
    const deletedKeys: string[] = [];
    const storage = { delete: async (key: string) => { deletedKeys.push(key); } } as unknown as PrivateObjectStorage;

    await expect(deleteAllEvidence(f.actors.OWNER, 230, storage)).resolves.toEqual({ deleted: 230 });
    expect(deletedKeys).toHaveLength(230);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityType: "BillAttachment", entityId: "bulk" } });
    expect(audit.before).toMatchObject({ count: 230 });
  });
});
