import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { table } from "@/lib/batch";
import { SQL_DIALECT } from "@/lib/sql-dialect";
import type { AuditAction, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  confirmBill,
  createDraftBill,
  placeBill,
  placeSlip,
  replaceDraftItems,
  softDeleteBillBeforeCutoff,
  updateBillBeforeCutoff,
} from "@/lib/bills/service";
import { deleteDrawPermanently, lockDraw, lockDrawManually } from "@/lib/draws/service";
import { reconcileNumberUsage } from "@/lib/draws/number-usage";
import { approveResult, enterResult, proposeResultCorrection, rejectResult } from "@/lib/results/service";
import { approveSettlement, calculateSettlement, reconcileSettlement } from "@/lib/settlement/service";
import { markAgentCommissionPaid } from "@/lib/reports/commission-payment";
import { commissionDrawDateKey } from "@/lib/reports/commission-period";
import { ConflictError } from "@/lib/errors";
import { moneyDecimal, toSatang } from "@/lib/money";

/*
 * hotfix 69bdb97 แก้ 10 ข้อในไฟล์นี้ที่เคยเป็น test.fails (ปิดงวด ลบงวด อนุมัติ/ตีกลับผล ตรวจยอด
 * ปิดบัญชี และบันทึกจ่ายค่าคอม) คอมเมนต์ "พังทุกครั้ง" เหนือเทสเหล่านั้นบันทึกอาการเดิมไว้
 */
/**
 * Phase 4 — คำขอซ้ำ (กดสองครั้ง เน็ตหลุดแล้วลองใหม่ เบราว์เซอร์ส่งซ้ำ) ทุกธุรกรรมเงิน
 *
 * กฎจากเจ้าของระบบ (HANDOFF ข้อ 7): ทุก financial operation ต้อง idempotent
 * คำขอซ้ำต้องได้ผลเหมือนคำขอเดียว คือ
 *   - ได้คำตอบเดิม หรือคำตอบ "ทำไปแล้ว" ที่เป็นความสำเร็จ ไม่ใช่ error ที่ทำให้ผู้ใช้
 *     เข้าใจว่าล้มเหลวทั้งที่สำเร็จแล้ว (แล้วไปทำซ้ำเอง เช่นสร้างบิลใหม่)
 *   - ไม่มีผลข้างเคียงรอบสอง
 *   - AuditEvent หนึ่งรายการต่อการเปลี่ยนสถานะจริงหนึ่งครั้ง
 *
 * ต่อยอดจาก idempotency.integration.test.ts (Phase 2a) ซึ่งตรวจทีละช่อง สองแบบที่เพิ่มคือ
 *   1. ตามลำดับ: เทียบ "ลายนิ้วมือ" ของทุกตารางธุรกิจหลังครั้งที่หนึ่งกับครั้งที่สอง
 *      ถ้ามีอะไรเปลี่ยนแม้แต่คอลัมน์เดียวจะเห็นทันทีว่าตารางไหน ไม่ต้องเดาว่าควรตรวจช่องไหน
 *      คอลัมน์ที่เปลี่ยนได้อย่างชอบธรรมระบุไว้ทีละเทสพร้อมเหตุผล
 *   2. พร้อมกัน: ยิงคำขอเดียวกัน 3–5 ครั้งด้วย Promise.allSettled แล้วตรวจ invariant
 *      ไม่ใช่ลำดับเวลา เพราะลำดับที่คำขอแข่งกันกำหนดไม่ได้ ผลที่ถูกต้องต้องจริงทุกลำดับ
 *
 * กดซ้ำตามลำดับด้วยข้อมูลเดิม: ข้อมูลเงินต้องไม่เปลี่ยน แต่ audit เขียนทุกครั้งที่กด (ตัดสินใจ 2026-11-30)
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/* ---------------------------------------------------------------- เครื่องมือ */

const bet = (number: string, stake: string) => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake });

async function draft(title: string, items: ReturnType<typeof bet>[], actor = f.actors.AGENT1) {
  const { billId } = await createDraftBill(actor, { drawId: f.draw.id, title });
  await replaceDraftItems(actor, billId, items);
  return billId;
}

async function confirmed(title: string, items: ReturnType<typeof bet>[]) {
  const billId = await draft(title, items);
  await confirmBill(f.actors.AGENT1, billId);
  return billId;
}

const audits = (entityId: string, action: AuditAction, where: Prisma.AuditEventWhereInput = {}) =>
  prisma.auditEvent.count({ where: { entityId, action, ...where } });

function testSchema(): string {
  const schema = new URL(process.env.DATABASE_URL!).searchParams.get("schema");
  if (!schema?.startsWith("integration_test")) throw new Error("ต้องรันใน schema integration_test เท่านั้น");
  return schema;
}

/** ตารางที่ไม่ใช่ข้อมูลธุรกิจ sessions เปลี่ยนตามการเข้าใช้งาน ไม่เกี่ยวกับธุรกรรมที่ทดสอบ */
const NON_BUSINESS_TABLES = new Set(["sessions", "_prisma_migrations"]);

type FingerprintOptions = {
  /** ตารางที่ไม่นำมาเทียบ (ใช้เมื่อเทสอื่นในไฟล์ตรวจตารางนั้นแยกไว้แล้ว) */
  skipTables?: readonly string[];
  /** คอลัมน์ที่เปลี่ยนได้อย่างชอบธรรมระหว่างครั้งที่หนึ่งกับสอง ต่อตาราง */
  ignoreColumns?: Readonly<Record<string, readonly string[]>>;
};

/**
 * ลายนิ้วมือของทุกตารางธุรกิจ: จำนวนแถวกับ md5 ของทุกแถวเรียงลำดับแน่นอน
 *
 * อ่านรายชื่อตารางจากฐานข้อมูลเอง (information_schema / sqlite_master) ไม่ใช่รายการที่เขียนมือ ตารางใหม่ที่ใครเพิ่มภายหลัง
 * จึงถูกเทียบด้วยโดยอัตโนมัติ คืนเป็น object ต่อตาราง toEqual จึงชี้ได้ว่าตารางไหนเปลี่ยน
 * ลบคอลัมน์ที่ยกเว้นออกก่อน hash เพื่อให้ยกเว้นเฉพาะคอลัมน์ ไม่ใช่ทั้งตาราง
 * hash ใน TS จึงใช้ได้ทั้ง Postgres และ D1 (npm run test:d1) การเทียบเกิดในฐานเดียวกันเสมอ ชนิดที่ไดรเวอร์คืนจึงไม่ต้องตรงข้ามฐาน
 */
async function fingerprint(options: FingerprintOptions = {}): Promise<Record<string, string>> {
  const tables = SQL_DIALECT === "sqlite"
    ? await prisma.$queryRaw<{ name: string }[]>`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" NOT LIKE '_cf_%' ORDER BY "name"`
    : await prisma.$queryRaw<{ name: string }[]>`
        SELECT table_name AS name FROM information_schema.tables
         WHERE table_schema = ${testSchema()} AND table_type = 'BASE TABLE'
         ORDER BY table_name`;
  const result: Record<string, string> = {};
  for (const { name } of tables) {
    if (NON_BUSINESS_TABLES.has(name) || options.skipTables?.includes(name)) continue;
    const ignored = new Set(options.ignoreColumns?.[name] ?? []);
    if (!/^[a-z_]+$/.test(name)) throw new Error(`ชื่อไม่ถูกต้อง: ${name}`);
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM ${table(name).sql} t`);
    const texts = rows.map((row) => JSON.stringify(Object.keys(row).filter((key) => !ignored.has(key)).sort()
      .map((key) => [key, row[key] instanceof Date ? (row[key] as Date).toISOString() : typeof row[key] === "bigint" ? String(row[key]) : row[key]])));
    texts.sort();
    result[name] = `${rows.length}:${createHash("md5").update(texts.join("|")).digest("hex")}`;
  }
  return result;
}

function settled<T>(results: PromiseSettledResult<T>[]) {
  return {
    values: results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
    errors: results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : [])),
  };
}

const describeError = (error: unknown) => (error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error));

/**
 * คำขอที่แพ้การแข่งได้ error แบบเดียวที่ยอมรับได้: ConflictError ที่บอกสถานะ
 * error ภายใน (Prisma P2002/P2025, deadlock, BatchGuardError) หรือ "ไม่พบ" อ่านแล้วเหมือน
 * ระบบพังหรือข้อมูลหาย ซึ่งผู้ใช้จะลองใหม่หรือทำซ้ำเองด้วยมือ
 */
function expectOnlyConflicts(errors: unknown[]) {
  expect(errors.filter((error) => !(error instanceof ConflictError)).map(describeError)).toEqual([]);
}

/** ยอดสะสมต่อเลขตรงกับรายการจริง และไม่มีเลขไหนติดลบ (ติดลบ = เพดานรับเกินจริงได้) */
async function expectUsageConsistent(drawId = f.draw.id) {
  const negative = await prisma.numberUsage.findMany({ where: { drawId, usedStake: { lt: 0n } }, select: { number: true, usedStake: true } });
  expect(negative).toEqual([]);
  expect(await reconcileNumberUsage(prisma, { drawId })).toEqual([]);
}

/** ยอดรวมบิลต้องเท่ากับผลรวมรายการจริง และรายการไม่ถูกใส่ซ้ำ */
async function expectBillMatchesItems(billId: string, expectedItems: number) {
  const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, include: { items: true } });
  expect(bill.items).toHaveLength(expectedItems);
  expect(bill.totalStake).toBe(bill.items.reduce((sum, item) => sum + item.stake, 0n));
}

/** บิลใบถัดไปได้เลขลำดับต่อเนื่อง แปลว่าคำขอซ้ำไม่ได้กินเลขลำดับทิ้ง */
async function expectNextSequence(expected: number) {
  const next = await draft("บิลถัดไป", [bet("321", "10")]);
  expect((await confirmBill(f.actors.AGENT1, next)).drawSequence).toBe(expected);
}

/* ------------------------------------------------------------- แทงเลข / บิล */

describe("placeBill ด้วย submissionKey เดิม", () => {
  const input = () => ({ drawId: f.draw.id, title: "ลูกค้ากดซ้ำ", items: [bet("123", "100")], submissionKey: "dup-key-1" });

  test("ตามลำดับ: ได้บิลเดิมพร้อมธง duplicate และไม่มีแถวไหนเปลี่ยน", async () => {
    const first = await placeBill(f.actors.AGENT1, input());
    const before = await fingerprint();
    const second = await placeBill(f.actors.AGENT1, input());

    // ธง duplicate คือคำตอบ "ทำไปแล้ว" ที่หน้าจอใช้บอกผู้ใช้ ส่วนอื่นต้องเหมือนเดิมทุกช่อง
    expect(second).toEqual({ ...first, duplicate: true });
    expect(await fingerprint()).toEqual(before);
    expect(await audits(first.billId, "CONFIRM")).toBe(1);
    await expectNextSequence(2);
  });

  test("พร้อมกัน 5 ครั้ง: บิลเดียว audit เดียว ไม่กินเลขลำดับ ทุกคำขอได้บิลเดิม", async () => {
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => placeBill(f.actors.AGENT1, input())));

    const { values, errors } = settled(results);
    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => value.billId)).size).toBe(1);
    expect(new Set(values.map((value) => value.billNumber)).size).toBe(1);
    expect(await prisma.bill.count()).toBe(1);
    const billId = values[0]!.billId;
    expect(await audits(billId, "CREATE")).toBe(1);
    expect(await audits(billId, "CONFIRM")).toBe(1);
    await expectUsageConsistent();
    await expectBillMatchesItems(billId, 1);
    await expectNextSequence(2);
  });

  /*
   * บิลหลายประเภทหวยจองเลขลำดับเดียวร่วมกันทุกงวด (reserveDrawSequence) ก่อนสร้างบิลย่อย
   * คำขอที่แพ้ต้องย้อนตัวนับของทุกงวด ไม่ใช่เฉพาะงวดแรก
   */
  test("placeSlip สองงวดพร้อมกัน 5 ครั้ง: ได้ชุดบิลเดียว และไม่กินเลขลำดับของงวดไหน", async () => {
    const draw2 = await prisma.draw.create({
      data: {
        organizationId: f.org.id,
        name: "งวดทดสอบสอง",
        drawDate: f.draw.drawDate,
        opensAt: f.draw.opensAt,
        cutoffAt: f.draw.cutoffAt,
        status: "OPEN",
      },
    });
    const slip = () => placeSlip(f.actors.AGENT1, {
      title: "ลูกค้าหลายงวด",
      submissionKey: "dup-slip-1",
      parts: [{ drawId: f.draw.id, items: [bet("123", "10")] }, { drawId: draw2.id, items: [bet("456", "20")] }],
    });

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 5 }, slip)));

    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => JSON.stringify(value.bills))).size).toBe(1);
    expect(new Set(values.map((value) => value.drawSequence))).toEqual(new Set([1]));
    expect(await prisma.bill.count()).toBe(2);
    expect(await prisma.auditEvent.count({ where: { entityType: "Bill", action: "CONFIRM" } })).toBe(2);
    await expectUsageConsistent(f.draw.id);
    await expectUsageConsistent(draw2.id);
    await expectNextSequence(2);
    const nextInDraw2 = await placeBill(f.actors.AGENT1, { drawId: draw2.id, title: "งวดสองใบถัดไป", items: [bet("789", "10")] });
    expect(nextInDraw2.drawSequence).toBe(2);
  });
});

describe("confirmBill", () => {
  test("ตามลำดับ: คำตอบเดิมและไม่มีแถวไหนเปลี่ยน", async () => {
    const billId = await draft("กดยืนยันซ้ำ", [bet("123", "100"), bet("456", "50")]);

    const first = await confirmBill(f.actors.AGENT1, billId);
    const before = await fingerprint();
    const second = await confirmBill(f.actors.AGENT1, billId);

    expect(second).toEqual(first);
    expect(await fingerprint()).toEqual(before);
    expect(await audits(billId, "CONFIRM")).toBe(1);
    await expectNextSequence(2);
  });

  test("พร้อมกัน 5 ครั้ง: ทุกคำขอได้เลขบิลเดียวกัน audit เดียว ยอดต่อเลขนับครั้งเดียว", async () => {
    const billId = await draft("กดรัว", [bet("123", "100"), bet("456", "50")]);

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 5 }, () => confirmBill(f.actors.AGENT1, billId))));

    // ConflictError "บิลถูกแก้ไขระหว่างยืนยัน" ก็ไม่ยอมรับ เพราะบิลยืนยันแล้วจริง ผู้ใช้จะยืนยันซ้ำหรือทำบิลใหม่
    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => JSON.stringify(value))).size).toBe(1);
    expect(await audits(billId, "CONFIRM")).toBe(1);
    await expectUsageConsistent();
    await expectBillMatchesItems(billId, 2);
    await expectNextSequence(2);
  });
});

describe("replaceDraftItems", () => {
  const items = () => [bet("123", "10"), bet("456", "20")];

  /*
   * ยกเว้น: replaceDraftItems แทนที่รายการยกชุด (ลบแล้วสร้างใหม่) โดยออกแบบ รายการจึงได้ id
   * และ createdAt ใหม่ทุกครั้ง และ bills.writeToken ต้องเปลี่ยนทุกครั้งที่เขียนรายการ
   * (HANDOFF Phase 3) เพื่อให้การยืนยันที่อ่านรายการชุดเก่าจองบิลไม่สำเร็จ
   * audit_events แยกไปตรวจในเทสถัดไป
   */
  test("ตามลำดับ: เนื้อหารายการและยอดเงินเหมือนเดิมทุกช่อง", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ร่าง" });
    const options = {
      skipTables: ["audit_events"],
      ignoreColumns: { bill_items: ["id", "createdAt"], bills: ["writeToken", "updatedAt"] },
    };

    await replaceDraftItems(f.actors.AGENT1, billId, items());
    const before = await fingerprint(options);
    await expect(replaceDraftItems(f.actors.AGENT1, billId, items())).resolves.toBeUndefined();

    expect(await fingerprint(options)).toEqual(before);
    await expectBillMatchesItems(billId, 2);
  });

  /*
   * แทนที่ด้วยชุดเดิมสองครั้ง ได้ audit "แก้ไขรายการในบิลร่าง" สองรายการ
   * ตัดสินใจแล้ว (2026-11-30): กดซ้ำด้วยข้อมูลเดิมยังเขียน audit ทุกครั้ง เพราะผู้ใช้กดจริง ประวัติต้องบอกว่ามีคนสั่งกี่ครั้ง
   * ข้อมูลเงินไม่เปลี่ยน (เทสตามลำดับด้านบนเทียบทุกช่องแล้ว) เทสนี้ล็อกพฤติกรรมนี้ไว้ว่าหนึ่งการกดได้หนึ่ง audit ไม่ขาดไม่เกิน
   */
  test("ตามลำดับ: แทนที่ด้วยชุดเดิมสองครั้งได้ audit หนึ่งรายการต่อการกด", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ร่าง" });
    await replaceDraftItems(f.actors.AGENT1, billId, items());
    await replaceDraftItems(f.actors.AGENT1, billId, items());

    expect(await audits(billId, "UPDATE")).toBe(2);
  });

  /*
   * แก้แล้ว (hotfix e9d5e65): จองแถวบิลด้วย UPDATE ... WHERE status = DRAFT เป็นคำสั่งแรก
   * เดิมพังทุกครั้ง (3/3): ทั้ง 5 คำขอสำเร็จ แต่บิลมีรายการ 10 แถว (ชุดเดียวกันซ้ำ 5 ชุด)
   * ขณะที่ bills.totalStake ยังเป็น 30 บาท แต่ผลรวมรายการจริงเป็น 150 บาท และมี audit UPDATE 5 รายการ
   *
   * ทำไม: replaceDraftItems (bills/service.ts) เป็น interactive transaction ที่ไม่จองแถวบิลก่อน
   * deleteMany ของคำขอหลังรอล็อกแถวรายการชุดเก่าที่คำขอแรกลบ พอคำขอแรก commit แถวเหล่านั้น
   * หายไปแล้ว แต่รายการชุดใหม่ของคำขอแรกไม่อยู่ใน snapshot ของคำสั่งนั้นจึงไม่ถูกลบ แล้ว
   * createMany ของคำขอหลังก็ใส่ชุดของตัวเองเพิ่ม บิลแบบนี้ยืนยันไม่ได้เพราะ validateBill ปฏิเสธรายการซ้ำ
   * (เทสใน bills/confirm-batch) ยอดที่ซ้อนจึงไม่เคยกลายเป็นเงิน แต่บิลร่างค้างอยู่ในสภาพที่ผิด
   */
  test("พร้อมกัน 5 ครั้ง: รายการไม่ถูกใส่ซ้ำ และยอดรวมบิลตรงกับรายการ", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ร่างกดรัว" });

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 5 }, () => replaceDraftItems(f.actors.AGENT1, billId, items()))));

    expectOnlyConflicts(errors);
    // ถ้ารายการซ้ำ การยืนยันจะนับเงินเดิมพันสองเท่าของที่ลูกค้าแทงจริง
    await expectBillMatchesItems(billId, 2);
    const result = await confirmBill(f.actors.AGENT1, billId);
    expect(result.totalStake).toBe("30.00");
    await expectUsageConsistent();
  });
});

describe("updateBillBeforeCutoff บนบิลที่ยืนยันแล้ว (แก้แบบเดิมซ้ำ)", () => {
  const edit = () => ({ title: "ลูกค้าแก้รายการ", items: [bet("456", "50"), bet("789", "20")] });

  /*
   * ยกเว้น: รายการถูกลบและสร้างใหม่ (id, createdAt ใหม่) โทเคนบิลต้องเปลี่ยนทุกครั้งที่เขียน
   * รายการ และ number_usage.updatedAt เปลี่ยนเพราะการแก้คืนยอดชุดเก่าแล้วจองชุดใหม่ ซึ่งได้
   * ยอดเท่าเดิม ตัวเลขทุกช่องของ number_usage (usedStake itemCount capStake) ยังถูกเทียบ
   */
  test("ตามลำดับ: รายการ ยอดเงิน และยอดต่อเลขเหมือนเดิมทุกช่อง", async () => {
    const billId = await confirmed("ลูกค้า", [bet("123", "100")]);
    const options = {
      skipTables: ["audit_events"],
      ignoreColumns: { bill_items: ["id", "createdAt"], bills: ["writeToken", "updatedAt"], number_usage: ["updatedAt"] },
    };

    await updateBillBeforeCutoff(f.actors.AGENT1, billId, edit());
    const before = await fingerprint(options);
    await expect(updateBillBeforeCutoff(f.actors.AGENT1, billId, edit())).resolves.toBeUndefined();

    expect(await fingerprint(options)).toEqual(before);
    await expectBillMatchesItems(billId, 2);
    await expectUsageConsistent();
    await expectNextSequence(2);
  });

  /*
   * แก้แบบเดิมสองครั้ง ได้ audit UPDATE "แก้ไขบิลก่อนปิดรับ" สองรายการ
   * ตัดสินใจแล้ว (2026-11-30): กดซ้ำด้วยข้อมูลเดิมยังเขียน audit ทุกครั้ง เพราะผู้ใช้กดจริง ประวัติต้องบอกว่ามีคนสั่งกี่ครั้ง
   * ข้อมูลเงินไม่เปลี่ยน (เทสตามลำดับด้านบนเทียบทุกช่องแล้ว) เทสนี้ล็อกพฤติกรรมนี้ไว้ว่าหนึ่งการกดได้หนึ่ง audit ไม่ขาดไม่เกิน
   */
  test("ตามลำดับ: แก้แบบเดิมสองครั้งได้ audit หนึ่งรายการต่อการกด", async () => {
    const billId = await confirmed("ลูกค้า", [bet("123", "100")]);
    await updateBillBeforeCutoff(f.actors.AGENT1, billId, edit());
    await updateBillBeforeCutoff(f.actors.AGENT1, billId, edit());

    expect(await audits(billId, "UPDATE", { reason: "แก้ไขบิลก่อนปิดรับ" })).toBe(2);
  });

  /*
   * พังทุกครั้ง (3/3): ทั้ง 3 คำขอสำเร็จ รายการในบิลถูกต้อง (2 แถว 70 บาท) แต่ยอดต่อเลข
   * เพี้ยน: เลข 123 (ชุดเก่า 100 บาท) usedStake = -200 บาท itemCount = -2 · เลข 456 = 150 บาท
   * (จริง 50) · เลข 789 = 60 บาท (จริง 20) และมี audit "แก้ไขบิลก่อนปิดรับ" 3 รายการ
   *
   * ทำไม: updateBillBeforeCutoff (bills/service.ts) อ่านรายการชุดเก่าใน interactive transaction
   * ที่ READ COMMITTED โดยไม่จองแถวบิล ทุกคำขออ่านชุดเก่าชุดเดียวกัน แล้วคืนยอดชุดเก่าและ
   * จองยอดชุดใหม่ซ้ำคนละรอบ ยอดติดลบทำให้เพดานเลข 123 รับเกินจริง 200 บาท และเลข 456/789
   * ถูกนับเกินจนอาจปฏิเสธบิลของลูกค้าคนอื่นว่าเลขเต็ม
   */
  test("พร้อมกัน 3 ครั้ง: คืนยอดชุดเก่าครั้งเดียว จองชุดใหม่ครั้งเดียว", async () => {
    const billId = await confirmed("ลูกค้า", [bet("123", "100")]);

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => updateBillBeforeCutoff(f.actors.AGENT1, billId, edit()))));

    expectOnlyConflicts(errors);
    await expectUsageConsistent();
    await expectBillMatchesItems(billId, 2);
    await expectNextSequence(2);
  });
});

describe("softDeleteBillBeforeCutoff", () => {
  test("ตามลำดับ: ไม่มีแถวไหนเปลี่ยนรอบสอง", async () => {
    const billId = await confirmed("ลบซ้ำ", [bet("123", "100")]);

    await softDeleteBillBeforeCutoff(f.actors.AGENT1, billId);
    const before = await fingerprint();
    await expect(softDeleteBillBeforeCutoff(f.actors.AGENT1, billId)).resolves.toBeUndefined();

    expect(await fingerprint()).toEqual(before);
    expect(await audits(billId, "DELETE")).toBe(1);
    await expectUsageConsistent();
    await expectNextSequence(2);
  });

  test("พร้อมกัน 5 ครั้ง: ทุกคำขอสำเร็จ คืนยอดครั้งเดียว audit เดียว", async () => {
    const billId = await confirmed("ลบรัว", [bet("123", "100"), bet("456", "40")]);

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 5 }, () => softDeleteBillBeforeCutoff(f.actors.AGENT1, billId))));

    // ลบซ้ำตามลำดับถือว่าสำเร็จ คำขอที่แข่งกันจึงต้องสำเร็จเหมือนกัน ไม่ใช่ "บิลถูกแก้ไขระหว่างลบ"
    expect(errors.map(describeError)).toEqual([]);
    expect(await audits(billId, "DELETE")).toBe(1);
    expect((await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).status).toBe("CANCELLED");
    await expectUsageConsistent();
    // บิลที่ลบยังถือเลขลำดับ 1 ไว้ (เลขที่ออกแล้วไม่นำกลับมาใช้) ใบถัดไปจึงได้ 2
    await expectNextSequence(2);
  });
});

/* ------------------------------------------------------------------- งวด */

describe("lockDraw", () => {
  const lock = () => lockDraw(f.draw.id, { actorId: f.users.admin.id, reason: "ปิดงวดทดสอบ" });

  async function drawWithBills() {
    await confirmed("ยืนยันแล้ว", [bet("123", "100")]);
    await draft("ร่างค้าง", [bet("456", "10")]);
  }

  test("ตามลำดับ: รอบสองไม่เปลี่ยนแถวไหน และ audit การปิดงวดมีรายการเดียว", async () => {
    await drawWithBills();
    await lock();
    const before = await fingerprint();

    await lock().catch(() => undefined);

    expect(await fingerprint()).toEqual(before);
    expect(await audits(f.draw.id, "LOCK")).toBe(1);
  });

  /*
   * รอบสองโยน ConflictError "งวด ... ไม่ได้อยู่ในสถานะเปิดรับ" ทั้งที่งวดถูกปิดสำเร็จแล้ว
   * (draws/service.ts lockDrawInTransaction ตรวจ status !== "OPEN" แล้วโยนทันที ไม่แยก
   * กรณีที่ปิดไปแล้ว) ผู้ดูแลที่กดซ้ำหลังเน็ตหลุดจะเห็นว่าปิดงวดไม่สำเร็จ
   */
  test("ตามลำดับ: ปิดงวดซ้ำได้คำตอบเดิม ไม่ใช่ error", async () => {
    await drawWithBills();
    const first = await lock();

    await expect(lock()).resolves.toEqual(first);
  });

  // เดิมคำขอที่แพ้ได้ ConflictError ตั้งแต่ hotfix 69bdb97 ทุกคำขอได้ผลของการปิดครั้งแรก
  // กติกาเดียวกับการเรียกซ้ำตามลำดับ ผู้ใช้ไม่เห็นข้อความที่อ่านว่าปิดไม่สำเร็จ
  test("พร้อมกัน 5 ครั้ง: ปิดได้ครั้งเดียว audit เดียว บิลล็อกครบ ทุกคำขอได้ผลเดียวกัน", async () => {
    await drawWithBills();

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 5 }, lock)));

    expect(errors).toEqual([]);
    expect(values).toHaveLength(5);
    for (const value of values) expect(value).toMatchObject({ billsLocked: 1, draftsCancelled: 1 });
    expect(await audits(f.draw.id, "LOCK")).toBe(1);
    const statuses = await prisma.bill.groupBy({ by: ["status"], where: { drawId: f.draw.id }, _count: { _all: true } });
    expect(Object.fromEntries(statuses.map((row) => [row.status, row._count._all]))).toEqual({ LOCKED: 1, CANCELLED: 1 });
    await expectUsageConsistent();
  });
});

describe("deleteDrawPermanently", () => {
  test("ตามลำดับ: คำตอบเดิมจาก audit และไม่มีแถวไหนเปลี่ยน", async () => {
    await confirmed("บิลในงวด", [bet("123", "100")]);

    const first = await deleteDrawPermanently(f.actors.OWNER, f.draw.id);
    const before = await fingerprint();
    const second = await deleteDrawPermanently(f.actors.OWNER, f.draw.id);

    expect(second).toEqual(first);
    expect(await fingerprint()).toEqual(before);
    expect(await audits(f.draw.id, "DELETE", { entityType: "Draw" })).toBe(1);
  });

  /*
   * พังทุกครั้ง (3/3): ข้อมูลในฐานถูกต้อง (ลบครบ audit DELETE รายการเดียว) แต่ 2 ใน 3 คำขอ
   * ได้ PrismaClientKnownRequestError "No record was found for a delete" จาก tx.draw.delete
   * (draws/service.ts:470) ผู้ใช้เห็น error ภายในทั้งที่งวดถูกลบถาวรไปแล้ว
   *
   * ทำไม: คำขอที่แพ้อ่านงวดได้ก่อนคำขอแรก commit แล้วรอล็อกตอนลบ พอถึงคิวแถวงวดหายไปแล้ว
   * เส้นทาง "ลบไปแล้ว คืนคำตอบเดิมจาก audit" (previousDrawDeletion) ตรวจแค่ก่อนเปิด transaction
   */
  test("พร้อมกัน 3 ครั้ง: ทุกคำขอได้คำตอบเดียวกัน audit เดียว ไม่เหลือข้อมูลลูก", async () => {
    const billId = await confirmed("บิลในงวด", [bet("123", "100")]);

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => deleteDrawPermanently(f.actors.OWNER, f.draw.id))));

    expect(await audits(f.draw.id, "DELETE", { entityType: "Draw" })).toBe(1);
    expect(await prisma.draw.count({ where: { id: f.draw.id } })).toBe(0);
    expect(await prisma.billItem.count({ where: { billId } })).toBe(0);
    // "ไม่พบงวด" หรือ error ภายในอ่านว่าลบไม่สำเร็จ ทั้งที่งวดและเงินทั้งงวดหายไปแล้วถาวร
    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => JSON.stringify(value))).size).toBe(1);
  });
});

/* --------------------------------------------------------------- ผลรางวัล */

/** งวดที่ปิดแล้ว มีผล 3 ตัวบนที่อนุมัติแล้ว และคำขอแก้ผลจาก ADMIN ที่ยังรออนุมัติ */
async function pendingCorrection(options: { settled: boolean }) {
  await confirmed("ลูกค้า", [bet("123", "100")]);
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  // ADMIN กรอกผลแล้วถูกอนุมัติให้เองตามกติกา จึงคำนวณได้ทันที
  await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "123" });
  if (options.settled) await calculateSettlement(f.actors.ADMIN, f.draw.id);
  const { resultId, autoApproved } = await proposeResultCorrection(f.actors.ADMIN, {
    drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "456", reason: "กรอกผิด",
  });
  expect(autoApproved, "ต้องได้ผลที่ยังรออนุมัติ").toBe(false);
  return resultId;
}

const invalidationAudits = () =>
  audits(f.draw.id, "UPDATE", { entityType: "Draw", reason: "ผลรางวัลถูกแก้หลังคำนวณ ต้องคำนวณและตรวจสอบยอดใหม่" });

describe("approveResult (อนุมัติการแก้ผลหลังคำนวณยอดแล้ว)", () => {
  test("ตามลำดับ: รอบสองไม่เปลี่ยนแถวไหน ไม่ล้างยอดซ้ำ", async () => {
    const resultId = await pendingCorrection({ settled: true });

    await approveResult(f.actors.OWNER, resultId);
    const before = await fingerprint();
    await expect(approveResult(f.actors.OWNER, resultId)).resolves.toBeUndefined();

    expect(await fingerprint()).toEqual(before);
    expect(await audits(resultId, "APPROVE")).toBe(1);
    expect(await invalidationAudits()).toBe(1);
  });

  /*
   * พังทุกครั้ง (3/3): ทั้ง 3 คำขอสำเร็จ แต่มี audit APPROVE ของผลเดียวกัน 3 รายการ และ audit
   * "ผลรางวัลถูกแก้หลังคำนวณ" ของงวด 3 รายการ (ล้าง Settlement และดึงงวดกลับ 3 รอบ)
   * checkerId/checkedAt เป็นของคำขอที่ commit ทีหลังสุด
   *
   * ทำไม: approveResult (results/service.ts) อ่าน status = DRAFT ใน interactive transaction
   * แล้ว update โดยไม่มีเงื่อนไข status ใน WHERE คำขอที่รอล็อกแถวจึงเขียนทับหลังคำขอแรก commit
   */
  test("พร้อมกัน 3 ครั้ง: อนุมัติครั้งเดียว ล้างยอดครั้งเดียว", async () => {
    const resultId = await pendingCorrection({ settled: true });

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => approveResult(f.actors.OWNER, resultId))));

    expect(errors.map(describeError)).toEqual([]);
    expect(await audits(resultId, "APPROVE")).toBe(1);
    expect(await invalidationAudits()).toBe(1);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("RESULT_PENDING");
  });
});

describe("rejectResult", () => {
  const reject = (resultId: string) => rejectResult(f.actors.OWNER, resultId, "ผลเดิมถูกแล้ว");

  test("ตามลำดับ: รอบสองไม่เปลี่ยนแถวไหน audit การตีกลับมีรายการเดียว", async () => {
    const resultId = await pendingCorrection({ settled: false });

    await reject(resultId);
    const before = await fingerprint();
    await reject(resultId).catch(() => undefined);

    expect(await fingerprint()).toEqual(before);
    expect(await audits(resultId, "REJECT")).toBe(1);
  });

  /*
   * รอบสองโยน ConflictError "ผลนี้ถูกตรวจไปแล้ว" (results/service.ts rejectResult ไม่แยกกรณี
   * REJECTED ด้วยเหตุผลเดิม) ต่างจาก approveResult ที่คืนสำเร็จเมื่ออนุมัติไปแล้ว
   */
  test("ตามลำดับ: ตีกลับซ้ำได้ความสำเร็จ ไม่ใช่ error", async () => {
    const resultId = await pendingCorrection({ settled: false });
    await reject(resultId);

    await expect(reject(resultId)).resolves.toBeUndefined();
  });

  /*
   * พังทุกครั้ง (3/3): ทั้ง 3 คำขอสำเร็จ (ตรงข้ามกับการเรียกซ้ำตามลำดับที่ได้ error) แต่มี audit
   * REJECT ของผลเดียวกัน 3 รายการ และ checkedAt เป็นของคำขอที่ commit ทีหลังสุด
   * ทำไม: rejectResult ตรวจ status = DRAFT ตอนอ่าน แล้ว update โดยไม่มีเงื่อนไข status ใน WHERE
   */
  test("พร้อมกัน 3 ครั้ง: ตีกลับครั้งเดียว audit เดียว", async () => {
    const resultId = await pendingCorrection({ settled: false });

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => reject(resultId))));

    expectOnlyConflicts(errors);
    expect(await audits(resultId, "REJECT")).toBe(1);
    expect((await prisma.result.findUniqueOrThrow({ where: { id: resultId } })).status).toBe("REJECTED");
  });
});

/* ------------------------------------------------------------ Settlement */

/** บิลสองใบสอง Agent ปิดงวด และผลที่อนุมัติแล้วซึ่งทำให้ใบของ agent1 ถูกรางวัล */
async function readyToSettle() {
  await confirmed("ลูกค้าถูกรางวัล", [bet("123", "100")]);
  const other = await draft("ลูกค้า agent2", [bet("555", "40")], f.actors.AGENT2);
  await confirmBill(f.actors.AGENT2, other);
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "123" });
}

const calculationAudits = () => audits(f.draw.id, "UPDATE", { entityType: "Draw", reason: "คำนวณ Settlement" });

/** ยอดที่ถูกต้องของชุดข้อมูล readyToSettle: 100 × 900 = 90,000 บาท คอม 25% และ 20% */
async function expectSettlementMoney() {
  const rows = await prisma.settlement.findMany({ where: { drawId: f.draw.id }, orderBy: { agentId: "asc" } });
  const byAgent = new Map(rows.map((row) => [row.agentId, row]));
  expect(rows).toHaveLength(2);
  expect(byAgent.get(f.agents.agent1.id)).toMatchObject({
    gross: toSatang("100"), payout: toSatang("90000"), commission: toSatang("25"), net: toSatang("-89925"),
  });
  expect(byAgent.get(f.agents.agent2.id)).toMatchObject({
    gross: toSatang("40"), payout: toSatang("0"), commission: toSatang("8"), net: toSatang("32"),
  });
  const payout = await prisma.bill.aggregate({ where: { drawId: f.draw.id }, _sum: { totalPayout: true } });
  expect(moneyDecimal(payout._sum.totalPayout ?? 0n).toFixed(2)).toBe("90000.00");
}

describe("calculateSettlement", () => {
  /*
   * ยกเว้น: calculateSettlement ออกแบบให้ "คำนวณใหม่" ได้ จึงเขียนเวลาคำนวณล่าสุด
   * (settlements.calculatedAt) ใหม่ และ updateMany แตะ updatedAt ของบิลและงวด ledger รางวัล
   * (bill_item_winning_prizes) ถูกลบแล้วสร้างใหม่ทั้งชุดจึงได้ id และเวลาใหม่ ตัวเลขเงินทุกช่อง
   * ยังถูกเทียบ audit_events แยกไปตรวจในเทสถัดไป
   */
  test("ตามลำดับ: ตัวเลขที่คืนและยอดเงินทุกช่องเหมือนเดิม", async () => {
    await readyToSettle();
    const options = {
      skipTables: ["audit_events"],
      ignoreColumns: {
        settlements: ["calculatedAt"],
        bills: ["updatedAt"],
        // writeToken ของงวดเปลี่ยนทุกครั้งที่จองงวดใน batch (Phase 3) เป็นกลไก ไม่ใช่ข้อมูลที่เปลี่ยน
        draws: ["updatedAt", "writeToken"],
        bill_item_winning_prizes: ["id", "createdAt", "updatedAt"],
      },
    };

    const first = await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const before = await fingerprint(options);
    const second = await calculateSettlement(f.actors.ADMIN, f.draw.id);

    expect(second).toEqual(first);
    expect(await fingerprint(options)).toEqual(before);
    await expectSettlementMoney();
  });

  /*
   * คำนวณซ้ำที่ได้ผลเดิม ได้ audit "คำนวณ Settlement" สองรายการ (รอบสอง before.status = SETTLED)
   * ตัดสินใจแล้ว (2026-11-30): กดซ้ำด้วยข้อมูลเดิมยังเขียน audit ทุกครั้ง เพราะผู้ใช้กดจริง ประวัติต้องบอกว่ามีคนสั่งกี่ครั้ง
   * ข้อมูลเงินไม่เปลี่ยน (เทสตามลำดับด้านบนเทียบทุกช่องแล้ว) เทสนี้ล็อกพฤติกรรมนี้ไว้ว่าหนึ่งการกดได้หนึ่ง audit ไม่ขาดไม่เกิน
   */
  test("ตามลำดับ: คำนวณซ้ำที่ได้ผลเดิมได้ audit หนึ่งรายการต่อการกด", async () => {
    await readyToSettle();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await calculateSettlement(f.actors.ADMIN, f.draw.id);

    expect(await calculationAudits()).toBe(2);
  });

  /*
   * ผ่าน: คำขอต่อคิวกันที่ล็อกแถว bill_items แล้วเขียนตัวเลขชุดเดียวกันทับ ยอดเงินจึงถูกต้อง
   * audit "คำนวณ Settlement" ได้หนึ่งรายการต่อคำขอที่สำเร็จ ตามที่ตัดสินใจไว้ในเทสตามลำดับด้านบน
   * คำขอที่แพ้การจองงวดแล้วพบว่าผลตรงกับที่ต้องการจะคืนผลเดิมโดยไม่เขียนซ้ำ จึงตรวจแค่ว่ามีอย่างน้อยหนึ่งรายการ
   */
  test("พร้อมกัน 3 ครั้ง: ทุกคำขอได้ตัวเลขเดียวกัน Settlement ไม่ซ้ำ ยอดไม่ถูกนับซ้ำ", async () => {
    await readyToSettle();

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => calculateSettlement(f.actors.ADMIN, f.draw.id))));

    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => JSON.stringify(value))).size).toBe(1);
    await expectSettlementMoney();
    // ledger รางวัลย่อย (bill_item_winning_prizes) ใช้เฉพาะหวยลาวชุด หวยไทยตัดสินที่ bill_items
    expect(await prisma.billItem.count({ where: { isWinner: true } })).toBe(1);
    expect(await calculationAudits()).toBeGreaterThanOrEqual(1);
  });
});

describe("reconcileSettlement", () => {
  async function calculated() {
    await readyToSettle();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    return prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id, agentId: f.agents.agent1.id } });
  }

  test("ตามลำดับ: รอบสองไม่เปลี่ยนแถวไหน audit การตรวจยอดมีรายการเดียว", async () => {
    const settlement = await calculated();

    await reconcileSettlement(f.actors.ADMIN, settlement.id);
    const before = await fingerprint();
    await reconcileSettlement(f.actors.ADMIN, settlement.id).catch(() => undefined);

    expect(await fingerprint()).toEqual(before);
    expect(await audits(settlement.id, "UPDATE", { entityType: "Settlement" })).toBe(1);
  });

  /*
   * รอบสองโยน ConflictError "รายการนี้ตรวจสอบยอดไปแล้ว" (settlement/service.ts
   * reconcileSettlement ตรวจ status !== "DRAFT" แล้วโยน ไม่แยกกรณี RECONCILED แล้ว)
   */
  test("ตามลำดับ: ตรวจยอดซ้ำได้ความสำเร็จ ไม่ใช่ error", async () => {
    const settlement = await calculated();
    await reconcileSettlement(f.actors.ADMIN, settlement.id);

    await expect(reconcileSettlement(f.actors.ADMIN, settlement.id)).resolves.toBeUndefined();
  });

  /*
   * พังทุกครั้ง (3/3): ทั้ง 3 คำขอสำเร็จ แต่มี audit "ตรวจสอบยอดแล้ว" ของ Settlement เดียวกัน
   * 3 รายการ และ reconciledAt เป็นของคำขอที่ commit ทีหลังสุด (ตรงกับช่องโหว่ใน HANDOFF Phase 3)
   * ทำไม: reconcileSettlement ตรวจ status = DRAFT ตอนอ่าน แล้ว update โดยไม่มีเงื่อนไข status
   */
  test("พร้อมกัน 3 ครั้ง: ตรวจยอดครั้งเดียว audit เดียว", async () => {
    const settlement = await calculated();

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => reconcileSettlement(f.actors.ADMIN, settlement.id))));

    expectOnlyConflicts(errors);
    expect(await audits(settlement.id, "UPDATE", { entityType: "Settlement" })).toBe(1);
  });
});

describe("approveSettlement", () => {
  test("ตามลำดับ: รอบสองไม่เปลี่ยนแถวไหน", async () => {
    await readyToSettle();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);

    await approveSettlement(f.actors.OWNER, f.draw.id);
    const before = await fingerprint();
    await expect(approveSettlement(f.actors.OWNER, f.draw.id)).resolves.toBeUndefined();

    expect(await fingerprint()).toEqual(before);
    expect(await audits(f.draw.id, "APPROVE", { entityType: "Draw" })).toBe(1);
  });

  /*
   * พังทุกครั้ง (3/3): ทั้ง 3 คำขอสำเร็จ แต่มี audit "อนุมัติปิดบัญชีรอบ" ของงวดเดียวกัน
   * 3 รายการ แต่ละรายการบอกว่าเปลี่ยนจาก SETTLED เป็น CLOSED และ approvedAt/closedAt
   * เป็นของคำขอที่ commit ทีหลังสุด
   * ทำไม: approveSettlement ข้ามงวดที่ CLOSED แล้วเฉพาะตอนอ่านก่อนเปิด transaction และใน
   * approveSettlementSingle ไม่มีเงื่อนไข status ใน WHERE ของ updateMany/update
   */
  test("พร้อมกัน 3 ครั้ง: ปิดบัญชีครั้งเดียว audit เดียว ผู้อนุมัติและเวลาไม่ถูกเขียนทับ", async () => {
    await readyToSettle();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);

    const { errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => approveSettlement(f.actors.OWNER, f.draw.id))));

    expect(errors.map(describeError)).toEqual([]);
    expect(await audits(f.draw.id, "APPROVE", { entityType: "Draw" })).toBe(1);
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    expect(draw.status).toBe("CLOSED");
    const approvedAt = await prisma.settlement.findMany({ where: { drawId: f.draw.id }, select: { approvedAt: true } });
    // เวลาอนุมัติของทุกแถวต้องเป็นเวลาเดียวกับที่ปิดงวด คือมาจากการอนุมัติครั้งเดียว
    expect(new Set(approvedAt.map((row) => row.approvedAt?.getTime()))).toEqual(new Set([draw.closedAt?.getTime()]));
  });
});

/* --------------------------------------------------------- จ่ายค่าคอม */

describe("markAgentCommissionPaid (บันทึกการจ่ายค่าคอม)", () => {
  async function monthWithSettlement() {
    await readyToSettle();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    return commissionDrawDateKey(f.draw.drawDate ?? f.draw.cutoffAt).slice(0, 7);
  }

  const mark = (month: string) => markAgentCommissionPaid(f.actors.OWNER, { agentId: f.agents.agent1.id, month });

  test("ตามลำดับ: แถวเดียว ยอด snapshot เท่าเดิม", async () => {
    const month = await monthWithSettlement();

    const first = await mark(month);
    const second = await mark(month);

    expect(second.id).toBe(first.id);
    expect(await prisma.agentCommissionPayment.count()).toBe(1);
    expect(moneyDecimal(second.totalCommissionSnapshot).toFixed(2)).toBe("25.00");
    expect(second.totalCommissionSnapshot).toBe(first.totalCommissionSnapshot);
  });

  /*
   * รอบสองเขียน paidAt เป็นเวลาของคำขอซ้ำ (หลักฐานว่าจ่ายเมื่อไรถูกเขียนทับ) และเขียน
   * AuditEvent UPDATE อีกรายการที่ยอดเท่าเดิม reports/commission-payment.ts
   * markAgentCommissionPaid upsert ฝั่ง update เขียนทุกช่องโดยไม่เทียบกับของเดิม
   * (การทำเครื่องหมายใหม่เมื่อยอดเปลี่ยนเป็นความตั้งใจ ดู commission-payment.integration.test.ts
   * แต่คำขอซ้ำที่ยอดเท่าเดิมไม่ควรเปลี่ยนอะไร)
   */
  test("ตามลำดับ: กดซ้ำด้วยยอดเดิมไม่เขียนทับเวลาจ่าย และไม่เขียน audit เพิ่ม", async () => {
    const month = await monthWithSettlement();
    const first = await mark(month);
    const before = await fingerprint();
    await mark(month);

    expect(await fingerprint()).toEqual(before);
    expect(await prisma.auditEvent.count({ where: { entityId: first.id } })).toBe(1);
  });

  /* ผ่าน: upsert ของ Prisma ลงเป็น INSERT ... ON CONFLICT ของ Postgres จึงไม่เกิดแถวซ้ำ */
  test("พร้อมกัน 3 ครั้ง: แถวเดียว ทุกคำขอได้แถวเดียวกัน ยอดถูกต้อง", async () => {
    const month = await monthWithSettlement();

    const { values, errors } = settled(await Promise.allSettled(Array.from({ length: 3 }, () => mark(month))));

    expect(errors.map(describeError)).toEqual([]);
    expect(new Set(values.map((value) => value.id)).size).toBe(1);
    expect(await prisma.agentCommissionPayment.count()).toBe(1);
    const stored = await prisma.agentCommissionPayment.findFirstOrThrow();
    expect(moneyDecimal(stored.totalCommissionSnapshot).toFixed(2)).toBe("25.00");
  });

  /*
   * พังทุกครั้ง (3/3): มี audit CREATE ของการจ่ายค่าคอมรายการเดียวกัน 3 รายการ ทุกรายการ before
   * ว่าง ประวัติจึงอ่านว่าบันทึกการจ่ายใหม่สามครั้ง ทั้งที่มีแถวเดียว (paidAt เป็นของคำขอที่
   * เขียนทีหลังสุด) ต่างจากเทสตามลำดับที่ได้ UPDATE เพิ่ม: ที่นี่ทุกคำขออ่าน before ก่อนแถวมี
   * (commission-payment.ts อ่าน findUnique แล้ว upsert แยกกันใน interactive transaction)
   * ธุรกรรมนี้ไม่อยู่ในตาราง 8 ธุรกรรมของ Phase 3 ใน HANDOFF ต้องเพิ่มเข้าแผน
   */
  test("พร้อมกัน 3 ครั้ง: audit การบันทึกจ่ายค่าคอมรายการเดียว", async () => {
    const month = await monthWithSettlement();

    await Promise.allSettled(Array.from({ length: 3 }, () => mark(month)));

    const payment = await prisma.agentCommissionPayment.findFirstOrThrow();
    expect(await prisma.auditEvent.count({ where: { entityType: "AgentCommissionPayment", entityId: payment.id } })).toBe(1);
  });
});
