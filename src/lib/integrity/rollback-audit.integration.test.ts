import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { Prisma, type AuditEvent } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import type { Actor } from "@/lib/auth/context";
import {
  confirmBill,
  createDraftBill,
  placeBill,
  placeSlip,
  replaceDraftItems,
  softDeleteBillBeforeCutoff,
  updateBillBeforeCutoff,
  type ItemInput,
} from "@/lib/bills/service";
import { deleteDrawPermanently, lockDraw, lockDrawManually } from "@/lib/draws/service";
import { reconcileNumberUsage } from "@/lib/draws/number-usage";
import {
  approveResult,
  enterResult,
  enterResultsBatch,
  proposeResultCorrection,
  rejectResult,
} from "@/lib/results/service";
import { approveSettlement, calculateSettlement, reconcileSettlement } from "@/lib/settlement/service";
import { toBangkokDateTimeLocal } from "@/lib/draws/schedule";
import { LAO_PRIZE_TYPES } from "@/lib/lao/rules";
import { createLaoDraws } from "@/lib/lao/service";
import type { PrivateObjectStorage } from "@/lib/storage/types";
import { moneyDecimal, toRateE4, toSatang } from "@/lib/money";

/**
 * Phase 4 — rollback ของทุกธุรกรรมเงิน และความครบถ้วนของ AuditEvent
 *
 * ทำไมต้องมีไฟล์นี้
 *   Phase 3 ย้ายธุรกรรมจาก interactive transaction ไปเป็น batch ทีละตัว ระหว่างนี้มีสองเส้นทาง
 *   อยู่ร่วมกัน ถ้าจุดใดเขียนนอกก้อน (เช่นเขียนก่อนเปิด transaction หรือแยกเป็นหลาย transaction)
 *   ธุรกรรมที่ล้มกลางทางจะทิ้งข้อมูลครึ่งเดียวไว้ ซึ่งคือเงินที่คลาดเคลื่อน (กฎข้อ 1)
 *   เทสเดิมพิสูจน์เฉพาะทางที่ล้มเพราะ guard หรือ constraint ที่รู้จัก ไม่ได้พิสูจน์ว่า "ล้มตรงไหนก็ย้อนหมด"
 *
 * วิธีฉีดความล้มเหลว
 *   ทุก service ส่ง actor.requestId ลง AuditEvent และ audit เป็นการเขียนท้ายสุดของเกือบทุกธุรกรรม
 *   trigger บน audit_events ใน schema ของเทสนี้เท่านั้น ล้มการเขียน audit ลำดับที่ N ของ requestId
 *   "p4-fault-inject@N" ("p4-fault-inject" เฉย ๆ = ลำดับแรก) แล้วเทียบลายนิ้วมือของทุกตารางธุรกิจ
 *   ก่อนกับหลัง ต้องเท่ากันทุกไบต์
 *
 *   ทุกเทสมีกลุ่มควบคุมเชิงบวก: เรียกซ้ำด้วย "@N+1" ต้องสำเร็จ ลายนิ้วมือต้องเปลี่ยน และต้องมี audit
 *   ของ requestId นั้นครบ N รายการพอดี ข้อหลังพิสูจน์ว่า N คือ audit ตัวสุดท้ายจริง ไม่ใช่เดาเอา
 *   ถ้าไม่มีกลุ่มควบคุม เทสที่ล้มด้วยเหตุผลอื่นก่อนเขียนอะไรเลยก็ผ่านได้โดยไม่พิสูจน์อะไร
 *
 * ทุกเทสตรวจด้วยว่า error ที่ได้มาจาก trigger จริง ไม่ใช่ ValidationError ที่ล้มก่อนเริ่มเขียน
 */

let f: Fixtures;
let schema: string;

const FAULT = "p4-fault-inject";
const faultAt = (n: number) => `${FAULT}@${n}`;
const DRAW_FAULT_NAME = "p4-fault-draw";

/** ตารางธุรกิจทั้งหมดที่ธุรกรรมเงินแตะได้ รวม batch_guards ที่ต้องว่างเสมอ */
const BUSINESS_TABLES = [
  "bills",
  "bill_items",
  "bill_item_winning_prizes",
  "number_usage",
  "agent_bill_counters",
  "draws",
  "results",
  "settlements",
  "audit_events",
  "restricted_numbers",
  "number_cap_overrides",
  "bill_payments",
  "bill_attachments",
  "agents",
  "prize_types",
  "users",
  "agent_commission_payments",
  "batch_guards",
] as const;

const qualified = (name: string) => `"${schema}"."${name}"`;

beforeAll(async () => {
  schema = new URL(process.env.DATABASE_URL!).searchParams.get("schema")!;
  // ด่านเดียวกับ fixtures: trigger ต้องไม่หลุดไปอยู่ใน schema ที่ไม่ใช่ของเทส
  if (!/^integration_test[A-Za-z0-9_]*$/.test(schema)) throw new Error(`schema ของเทสไม่ถูกต้อง: ${schema}`);

  /*
   * นับ audit ของ requestId เดียวกันที่มองเห็นได้ (รวมแถวที่ transaction เดียวกันเพิ่งเขียนแต่ยังไม่ commit)
   * ล้มเมื่อถึงลำดับที่กำหนด requestId ของเทสใช้ครั้งเดียวต่อการเรียก แถวที่ commit แล้วจึงมีเฉพาะ
   * กรณี calculateSettlement คู่งวดลาวที่แยก transaction ซึ่งเป็นสิ่งที่ต้องการให้เห็นพอดี
   */
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION ${qualified("p4_fault_inject")}() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      nth integer;
      seen integer;
    BEGIN
      nth := CASE WHEN NEW."requestId" = '${FAULT}' THEN 1 ELSE split_part(NEW."requestId", '@', 2)::integer END;
      SELECT count(*) INTO seen FROM ${qualified("audit_events")} WHERE "requestId" = NEW."requestId";
      IF seen + 1 >= nth THEN
        RAISE EXCEPTION 'p4-fault-injected audit #% (% %)', seen + 1, NEW."action", NEW."entityType";
      END IF;
      RETURN NEW;
    END
    $$`);
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS p4_fault_inject ON ${qualified("audit_events")}`);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER p4_fault_inject BEFORE INSERT ON ${qualified("audit_events")}
    FOR EACH ROW WHEN (NEW."requestId" = '${FAULT}' OR NEW."requestId" LIKE '${FAULT}@%')
    EXECUTE FUNCTION ${qualified("p4_fault_inject")}()`);

  /*
   * enterResultsBatch เขียนสถานะงวดหลัง audit จึงต้องมีจุดฉีดที่การเขียนนั้นด้วย
   * ผูกกับชื่องวดแทน requestId เพราะตาราง draws ไม่มี requestId ใช้เฉพาะงวดที่เทสตั้งชื่อนี้
   */
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION ${qualified("p4_fault_draw")}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'p4-fault-injected draw status % -> %', OLD."status", NEW."status";
    END
    $$`);
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS p4_fault_draw ON ${qualified("draws")}`);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER p4_fault_draw BEFORE UPDATE ON ${qualified("draws")}
    FOR EACH ROW WHEN (NEW."name" = '${DRAW_FAULT_NAME}' AND NEW."status" IS DISTINCT FROM OLD."status")
    EXECUTE FUNCTION ${qualified("p4_fault_draw")}()`);
});

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS p4_fault_inject ON ${qualified("audit_events")}`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${qualified("p4_fault_inject")}()`);
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS p4_fault_draw ON ${qualified("draws")}`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${qualified("p4_fault_draw")}()`);
  await prisma.$disconnect();
});

beforeEach(async () => {
  f = await freshFixtures();
});

/**
 * ลายนิ้วมือของทุกตารางธุรกิจ: md5 ของทุกแถวทุกคอลัมน์เรียงตามข้อความ
 * คืนเป็นรายตารางเพื่อให้ diff บอกได้ทันทีว่าตารางไหนมีของหลุด
 */
async function databaseFingerprint(): Promise<Record<string, string>> {
  const rows = await prisma.$queryRawUnsafe<{ name: string; digest: string }[]>(
    BUSINESS_TABLES.map((name) => `
      SELECT '${name}' AS name, md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) || ':' || count(*) AS digest
        FROM ${qualified(name)} t`).join(" UNION ALL "),
  );
  return Object.fromEntries(rows.map((row) => [row.name, row.digest]));
}

/** ข้อความทั้งหมดของ error รวม cause และ meta ที่ adapter ซ้อนไว้ (แบบเดียวกับ batch.ts) */
function errorText(error: unknown, depth = 0): string {
  if (depth > 6 || error === null || error === undefined) return "";
  if (typeof error !== "object") return String(error);
  const record = error as { message?: unknown; cause?: unknown; meta?: unknown };
  return [
    typeof record.message === "string" ? record.message : "",
    record.meta ? JSON.stringify(record.meta) : "",
    errorText(record.cause, depth + 1),
  ].join(" ");
}

/** ต้องล้มด้วย trigger ของเทสนี้ ไม่ใช่ล้มเพราะเหตุอื่นก่อนเขียน */
async function expectInjectedFault(promise: Promise<unknown>, marker: string): Promise<void> {
  const outcome = await promise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, text: errorText(error) }),
  );
  expect(outcome.ok, "ธุรกรรมต้องล้มเพราะ trigger ที่ฉีด").toBe(false);
  if (!outcome.ok) expect(outcome.text).toContain(marker);
}

const as = (actor: Actor, requestId: string): Actor => ({ ...actor, requestId });
const item = (prizeTypeId: string, number: string, stake: string): ItemInput => ({ prizeTypeId, number, stake });
const top = (number: string, stake: string) => item(f.prizeTypes.threeTop.id, number, stake);
const tod = (number: string, stake: string) => item(f.prizeTypes.threeTod.id, number, stake);
const run1 = (number: string, stake: string) => item(f.prizeTypes.runTop.id, number, stake);

async function draft(actor: Actor, items: ItemInput[], title = "ลูกค้าทดสอบ", drawId = f.draw.id): Promise<string> {
  const { billId } = await createDraftBill(actor, { drawId, title });
  await replaceDraftItems(actor, billId, items);
  return billId;
}

async function confirmed(actor: Actor, items: ItemInput[], title = "ลูกค้าทดสอบ"): Promise<string> {
  const billId = await draft(actor, items, title);
  await confirmBill(actor, billId);
  return billId;
}

/** งวดที่มีบิลยืนยันแล้วจากสอง Agent (รวมโต๊ดและวิ่ง) และบิลร่างหนึ่งใบ */
async function populatedDraw(): Promise<{ bills: string[]; draftId: string }> {
  const bills = [
    await confirmed(f.actors.AGENT1, [top("123", "100"), tod("321", "50"), run1("1", "20")], "ลูกค้า ก"),
    await confirmed(f.actors.AGENT2, [top("123", "40"), tod("456", "30")], "ลูกค้า ข"),
  ];
  const draftId = await draft(f.actors.AGENT1, [top("777", "10")], "ร่างค้าง");
  return { bills, draftId };
}

async function lockedWithResults(): Promise<void> {
  await populatedDraw();
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  await enterResultsBatch(f.actors.ADMIN, {
    drawId: f.draw.id,
    results: [
      { prizeTypeId: f.prizeTypes.threeTop.id, value: "123" },
      { prizeTypeId: f.prizeTypes.threeTod.id, value: "123" },
      { prizeTypeId: f.prizeTypes.runTop.id, value: "123" },
    ],
  });
}

async function settledDraw(): Promise<void> {
  await lockedWithResults();
  await calculateSettlement(f.actors.ADMIN, f.draw.id);
}

/** Admin เสนอแก้ผล 3 ตัวบน ได้ผลรุ่นใหม่สถานะ DRAFT */
async function pendingCorrection(): Promise<string> {
  const { resultId } = await proposeResultCorrection(f.actors.ADMIN, {
    drawId: f.draw.id,
    prizeTypeId: f.prizeTypes.threeTop.id,
    value: "456",
    reason: "กรอกผิด",
  });
  return resultId;
}

async function setupLao(): Promise<{ lao: string; laoSet: string; pt: Record<number, string> }> {
  for (const prize of LAO_PRIZE_TYPES) {
    await prisma.prizeType.create({
      data: {
        organizationId: f.org.id,
        code: prize.code,
        name: prize.name,
        digits: prize.digits,
        matchRule: prize.matchRule,
        lotteryType: prize.lotteryType,
        payoutRate: toRateE4(new Prisma.Decimal(prize.payoutRate)),
        isActive: prize.isActive,
      },
    });
  }
  const rows = await prisma.prizeType.findMany({ where: { organizationId: f.org.id, code: { gte: 100 } } });
  const date = new Date(Date.now() + 7 * 86_400_000);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
  const { drawIds } = await createLaoDraws(f.actors.ADMIN, {
    drawDate: date.toISOString().slice(0, 10),
    opensAt: toBangkokDateTimeLocal(new Date(Date.now() - 3_600_000)),
    cutoffAt: toBangkokDateTimeLocal(new Date(Date.now() + 3_600_000)),
    lotteryTypes: ["LAO", "LAO_SET"],
  });
  return { lao: drawIds[0]!, laoSet: drawIds[1]!, pt: Object.fromEntries(rows.map((row) => [row.code, row.id])) };
}

/** คู่งวดลาวที่มีบิลทั้งสองฝั่ง ปิดรับแล้ว และมีผลอนุมัติแล้วทั้งสองฝั่ง */
async function laoPairReadyToSettle() {
  const lao = await setupLao();
  await placeSlip(f.actors.AGENT1, {
    title: "ลูกค้าลาว",
    parts: [
      { drawId: lao.lao, items: [item(lao.pt[101]!, "234", "10")] },
      { drawId: lao.laoSet, items: [item(lao.pt[201]!, "1234", "30")] },
    ],
  });
  await lockDrawManually(f.actors.ADMIN, lao.lao);
  await enterResult(f.actors.ADMIN, { drawId: lao.lao, prizeTypeId: lao.pt[101]!, value: "234" });
  await enterResult(f.actors.ADMIN, { drawId: lao.laoSet, prizeTypeId: lao.pt[201]!, value: "1234" });
  return lao;
}

const noopStorage: PrivateObjectStorage = {
  upload: async () => undefined,
  delete: async () => undefined,
  getObjectMetadata: async () => ({ size: 0, contentType: undefined, metadata: {} }),
  download: async () => Buffer.alloc(0),
  getSignedUrl: async () => "https://example.test/evidence",
  objectExists: async () => false,
};

type FaultCase = {
  name: string;
  /** จำนวน audit ทั้งหมดที่ธุรกรรมเขียน กลุ่มควบคุมยืนยันตัวเลขนี้ จึงรู้ว่า audit ลำดับนี้คือการเขียนท้ายสุด */
  audits: number;
  /** เตรียมสถานะด้วย requestId ปกติ แล้วคืนตัวเรียกธุรกรรมที่รับ requestId */
  prepare: () => Promise<(requestId: string) => Promise<unknown>>;
};

const cases: FaultCase[] = [
  {
    name: "confirmBill (batch) ไม่จำกัดเพดาน",
    audits: 1,
    prepare: async () => {
      await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: null } });
      const billId = await draft(f.actors.AGENT1, [top("123", "100"), tod("321", "25")]);
      return (rid) => confirmBill(as(f.actors.AGENT1, rid), billId);
    },
  },
  {
    // ทางที่เขียนมากที่สุด: ยอดต่อเลขที่มีอยู่แล้ว (ON CONFLICT) เพดานเฉพาะเลข และเลขอั้นที่ลดอัตรา
    name: "confirmBill (batch) มีเพดานต่อเลข เพดานเฉพาะเลข และเลขอั้น",
    audits: 1,
    prepare: async () => {
      await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: toSatang("1000") } });
      await prisma.numberCapOverride.create({
        data: { organizationId: f.org.id, drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "555", cap: toSatang("300"), createdById: f.users.admin.id },
      });
      await prisma.restrictedNumber.create({
        data: { organizationId: f.org.id, drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "123", kind: "REDUCED_RATE", payoutRate: toRateE4("450"), createdById: f.users.admin.id },
      });
      await confirmed(f.actors.AGENT2, [top("123", "200"), top("555", "100"), tod("213", "10")]);
      const billId = await draft(f.actors.AGENT1, [top("123", "100"), top("555", "150"), tod("132", "20"), run1("5", "5")]);
      return (rid) => confirmBill(as(f.actors.AGENT1, rid), billId);
    },
  },
  {
    name: "placeBill สร้างและยืนยันในครั้งเดียว",
    audits: 2,
    prepare: async () => {
      await confirmed(f.actors.AGENT2, [top("123", "10")]);
      return (rid) => placeBill(as(f.actors.AGENT1, rid), { drawId: f.draw.id, title: "โพย", items: [top("123", "100"), tod("321", "20")] });
    },
  },
  {
    // บิลหลายประเภทหวย: ตัวนับเลขบิลร่วมหลายงวด บิลย่อยสองใบ audit สี่รายการ ต้องย้อนทั้งหมด
    name: "placeSlip หลายประเภทหวย (ลาว + ลาวชุด)",
    audits: 4,
    prepare: async () => {
      const lao = await setupLao();
      await placeSlip(f.actors.AGENT1, { title: "บิลก่อนหน้า", parts: [{ drawId: lao.lao, items: [item(lao.pt[101]!, "123", "10")] }] });
      return (rid) => placeSlip(as(f.actors.AGENT1, rid), {
        title: "ลูกค้าหลายหวย",
        parts: [
          { drawId: lao.lao, items: [item(lao.pt[101]!, "123", "10"), item(lao.pt[102]!, "321", "5")] },
          { drawId: lao.laoSet, items: [item(lao.pt[201]!, "1234", "30")] },
        ],
      });
    },
  },
  {
    name: "replaceDraftItems แทนรายการบิลร่าง",
    audits: 1,
    prepare: async () => {
      const billId = await draft(f.actors.AGENT1, [top("123", "100"), tod("321", "20")]);
      return (rid) => replaceDraftItems(as(f.actors.AGENT1, rid), billId, [top("999", "40"), run1("9", "5")]);
    },
  },
  {
    // แก้บิลที่ยืนยันแล้ว: คืนยอดเลขชุดเก่า จองชุดใหม่ ลบและสร้างรายการ ทั้งหมดต้องย้อนพร้อมกัน
    name: "updateBillBeforeCutoff แก้บิลที่ยืนยันแล้ว (คืนยอดเก่า + จองยอดใหม่)",
    audits: 1,
    prepare: async () => {
      await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: toSatang("1000") } });
      await confirmed(f.actors.AGENT2, [top("123", "50"), top("456", "50")]);
      const billId = await confirmed(f.actors.AGENT1, [top("123", "100"), tod("321", "20")]);
      return (rid) => updateBillBeforeCutoff(as(f.actors.AGENT1, rid), billId, { title: "แก้แล้ว", items: [top("456", "120"), tod("213", "30"), run1("4", "10")] });
    },
  },
  {
    name: "softDeleteBillBeforeCutoff (batch) ลบบิลที่ยืนยันแล้ว",
    audits: 1,
    prepare: async () => {
      await confirmed(f.actors.AGENT2, [top("123", "30")]);
      const billId = await confirmed(f.actors.AGENT1, [top("123", "100"), tod("321", "20")]);
      return (rid) => softDeleteBillBeforeCutoff(as(f.actors.ADMIN, rid), billId);
    },
  },
  {
    // ปิดงวด + ล็อกบิลยืนยัน + ยกเลิกบิลร่าง สามการเขียนก่อน audit
    name: "lockDraw",
    audits: 1,
    prepare: async () => {
      await populatedDraw();
      return (rid) => lockDraw(f.draw.id, { actorId: f.users.admin.id, reason: "ทดสอบ", requestId: rid });
    },
  },
  {
    name: "lockDrawManually",
    audits: 1,
    prepare: async () => {
      await populatedDraw();
      return (rid) => lockDrawManually(as(f.actors.ADMIN, rid), f.draw.id);
    },
  },
  {
    name: "enterResult ผลเดียว (บันทึก + อนุมัติในขั้นเดียว)",
    audits: 2,
    prepare: async () => {
      await populatedDraw();
      await lockDrawManually(f.actors.ADMIN, f.draw.id);
      return (rid) => enterResult(as(f.actors.ADMIN, rid), { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "123" });
    },
  },
  {
    name: "enterResultsBatch สามรางวัล",
    audits: 6,
    prepare: async () => {
      await populatedDraw();
      await lockDrawManually(f.actors.ADMIN, f.draw.id);
      return (rid) => enterResultsBatch(as(f.actors.ADMIN, rid), {
        drawId: f.draw.id,
        results: [
          { prizeTypeId: f.prizeTypes.threeTop.id, value: "123" },
          { prizeTypeId: f.prizeTypes.threeTod.id, value: "123" },
          { prizeTypeId: f.prizeTypes.runTop.id, value: "123" },
        ],
      });
    },
  },
  {
    name: "proposeResultCorrection โดย Admin (สร้างคำขอ DRAFT)",
    audits: 1,
    prepare: async () => {
      await lockedWithResults();
      return (rid) => proposeResultCorrection(as(f.actors.ADMIN, rid), { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "456", reason: "กรอกผิด" });
    },
  },
  {
    // Owner แก้ผลบนงวดที่คำนวณแล้ว: สร้างผลใหม่ ล้างสถานะ settlement ดึงงวดกลับ แล้ว audit สามรายการ
    name: "proposeResultCorrection โดย Owner บนงวดที่คำนวณแล้ว (มีผลทันที)",
    audits: 3,
    prepare: async () => {
      await settledDraw();
      const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
      await reconcileSettlement(f.actors.ADMIN, settlement.id);
      return (rid) => proposeResultCorrection(as(f.actors.OWNER, rid), { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "456", reason: "กรอกผิด" });
    },
  },
  {
    name: "approveResult อนุมัติคำขอแก้ผลบนงวดที่คำนวณแล้ว",
    audits: 2,
    prepare: async () => {
      await settledDraw();
      const resultId = await pendingCorrection();
      return (rid) => approveResult(as(f.actors.OWNER, rid), resultId);
    },
  },
  {
    name: "rejectResult ตีกลับคำขอแก้ผล",
    audits: 1,
    prepare: async () => {
      await lockedWithResults();
      const resultId = await pendingCorrection();
      return (rid) => rejectResult(as(f.actors.OWNER, rid), resultId, "ไม่ถูกต้อง");
    },
  },
  {
    // เขียนผลรายรายการ ledger รางวัล สถานะบิล settlement และสถานะงวด ก่อน audit
    name: "calculateSettlement ครั้งแรก",
    audits: 1,
    prepare: async () => {
      await lockedWithResults();
      return (rid) => calculateSettlement(as(f.actors.ADMIN, rid), f.draw.id);
    },
  },
  {
    // คำนวณซ้ำหลังแก้ผล: upsert ทับ settlement ที่มีอยู่และล้างสถานะการตรวจ
    name: "calculateSettlement คำนวณซ้ำหลังแก้ผล",
    audits: 1,
    prepare: async () => {
      await settledDraw();
      const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
      await reconcileSettlement(f.actors.ADMIN, settlement.id);
      await proposeResultCorrection(f.actors.OWNER, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "456", reason: "กรอกผิด" });
      return (rid) => calculateSettlement(as(f.actors.ADMIN, rid), f.draw.id);
    },
  },
  {
    name: "reconcileSettlement",
    audits: 1,
    prepare: async () => {
      await settledDraw();
      const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
      return (rid) => reconcileSettlement(as(f.actors.ADMIN, rid), settlement.id);
    },
  },
  {
    name: "approveSettlement ปิดบัญชีงวด",
    audits: 1,
    prepare: async () => {
      await settledDraw();
      return (rid) => approveSettlement(as(f.actors.OWNER, rid), f.draw.id);
    },
  },
  {
    // ลบงวดที่มีทุกอย่าง: บิล รายการ ledger ผล settlement เลขอั้น เพดานเฉพาะเลข ยอดต่อเลข หลักฐาน
    name: "deleteDrawPermanently งวดที่คำนวณแล้วพร้อมข้อมูลลูกครบทุกชนิด",
    audits: 1,
    prepare: async () => {
      await prisma.restrictedNumber.create({
        data: { organizationId: f.org.id, drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "999", kind: "CLOSED", createdById: f.users.admin.id },
      });
      await prisma.numberCapOverride.create({
        data: { organizationId: f.org.id, drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "555", cap: toSatang("300"), createdById: f.users.admin.id },
      });
      await settledDraw();
      const bill = await prisma.bill.findFirstOrThrow({ where: { drawId: f.draw.id, status: "SETTLED" } });
      await prisma.billAttachment.create({
        data: {
          organizationId: f.org.id,
          billId: bill.id,
          type: "ORDER_EVIDENCE",
          storageKey: `tests/${bill.id}/p4.jpg`,
          originalName: "p4.jpg",
          mimeType: "image/jpeg",
          fileSize: 128,
          checksum: `p4-${bill.id}`,
          uploadedById: f.users.admin.id,
        },
      });
      return (rid) => deleteDrawPermanently(as(f.actors.OWNER, rid), f.draw.id, noopStorage);
    },
  },
];

describe("A. ฉีดความล้มเหลวที่การเขียนท้ายสุด ต้องไม่เหลืออะไรของธุรกรรมนั้น", () => {
  for (const faultCase of cases) {
    test(faultCase.name, async () => {
      const operation = await faultCase.prepare();
      const before = await databaseFingerprint();

      await expectInjectedFault(operation(faultAt(faultCase.audits)), `p4-fault-injected audit #${faultCase.audits}`);
      expect(await databaseFingerprint()).toEqual(before);

      // ล้มที่ audit แรกด้วย (ธุรกรรมที่เขียน audit หลายรายการ) ครึ่งแรกของงานต้องย้อนเช่นกัน
      if (faultCase.audits > 1) {
        await expectInjectedFault(operation(FAULT), "p4-fault-injected audit #1");
        expect(await databaseFingerprint()).toEqual(before);
      }

      // กลุ่มควบคุม: ธุรกรรมเดียวกันโดยไม่ล้มต้องเปลี่ยนข้อมูลจริง และเขียน audit ครบตามจำนวนที่สมมติ
      const control = faultAt(faultCase.audits + 1);
      await operation(control);
      expect(await databaseFingerprint()).not.toEqual(before);
      expect(await prisma.auditEvent.count({ where: { requestId: control } })).toBe(faultCase.audits);
      // ยอดต่อเลขที่สะสมต้องตรงกับรายการบิลจริงหลังทั้งหมดนี้
      expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
    });
  }

  /*
   * enterResultsBatch เปลี่ยนงวดเป็น RESULT_PENDING หลัง audit ทุกรายการ การเขียนท้ายสุดจริงจึงเป็น
   * แถวงวด ไม่ใช่ audit ฉีดที่แถวงวดแทน แล้วผลทุกรางวัลกับ audit ทั้งหกต้องย้อนตาม
   */
  test("enterResultsBatch ล้มที่การเปลี่ยนสถานะงวด (เขียนหลัง audit) ผลและ audit ทุกรายการย้อน", async () => {
    await populatedDraw();
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await prisma.draw.update({ where: { id: f.draw.id }, data: { name: DRAW_FAULT_NAME } });
    const before = await databaseFingerprint();

    await expectInjectedFault(
      enterResultsBatch(f.actors.ADMIN, {
        drawId: f.draw.id,
        results: [
          { prizeTypeId: f.prizeTypes.threeTop.id, value: "123" },
          { prizeTypeId: f.prizeTypes.threeTod.id, value: "123" },
        ],
      }),
      "p4-fault-injected draw status LOCKED -> RESULT_PENDING",
    );
    expect(await databaseFingerprint()).toEqual(before);
  });

  /*
   * resolveAgentId สร้าง Agent ภายในให้ Owner/Admin ใน transaction ของตัวเอง ก่อน transaction หลักของ
   * placeSlip ถ้าบิลล้มหลังจากนั้น Agent และ audit CREATE ของมันค้างอยู่ ทั้งที่ไม่มีบิลเกิดขึ้น
   * ไม่ใช่เงินโดยตรง แต่ขัดกับความตั้งใจในโค้ด ("ไม่ให้คำขอที่ผิดทิ้งข้อมูลส่วนเกินไว้")
   * และกลายเป็นคนละ batch เมื่อย้ายไป D1 ถ้าไม่รวมเข้าก้อนเดียวกัน
   */
  test("placeBill โดย Owner แทนผู้ใช้ที่ยังไม่มี Agent: ล้มที่ audit สุดท้ายแล้วไม่มี Agent ค้าง (Phase 3 รวมการสร้าง Agent เข้า batch เดียวกับบิล)", async () => {
    const before = await databaseFingerprint();
    // audit สามรายการ: CREATE Agent (transaction แยก) · CREATE Bill · CONFIRM Bill
    await expectInjectedFault(
      placeBill(as(f.actors.OWNER, faultAt(3)), { drawId: f.draw.id, title: "แทนผู้ดูแล", representativeUserId: f.users.admin.id, items: [top("123", "10")] }),
      "p4-fault-injected audit #3",
    );
    expect(await databaseFingerprint()).toEqual(before);
  });

  /*
   * คู่งวดลาว: เดิม calculateSettlement / approveSettlement วนเรียกทีละงวด แต่ละงวดเป็น transaction ของ
   * ตัวเอง งวดที่สองล้มแล้วงวดแรกคำนวณ/ปิดบัญชีไปแล้ว ผู้ใช้ได้ error แต่ข้อมูลเงินเปลี่ยนไปครึ่งคู่
   * แก้แล้ว (hotfix e9d5e65): ทั้งคู่อยู่ใน transaction เดียว
   */
  test("calculateSettlement คู่งวดลาว: งวดที่สองล้ม งวดแรกไม่ถูกคำนวณค้างไว้", async () => {
    const lao = await laoPairReadyToSettle();
    const before = await databaseFingerprint();
    await expectInjectedFault(calculateSettlement(as(f.actors.ADMIN, faultAt(2)), lao.lao), "p4-fault-injected audit #2");
    expect(await databaseFingerprint()).toEqual(before);
  });

  test("approveSettlement คู่งวดลาว: งวดที่สองล้ม งวดแรกไม่ถูกปิดบัญชีค้างไว้", async () => {
    const lao = await laoPairReadyToSettle();
    await calculateSettlement(f.actors.ADMIN, lao.lao);
    const before = await databaseFingerprint();
    await expectInjectedFault(approveSettlement(as(f.actors.OWNER, faultAt(2)), lao.lao), "p4-fault-injected audit #2");
    expect(await databaseFingerprint()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// B. ความครบถ้วนของ AuditEvent
// ---------------------------------------------------------------------------

type ExpectedAudit = { action: AuditEvent["action"]; entityType: string; entityId: string };

let step = 0;

/**
 * เรียกหนึ่งครั้งด้วย requestId เฉพาะตัว แล้วคืน audit ที่เกิดใหม่ทั้งหมด
 * ทุก audit ใหม่ต้องมี requestId ของการเรียกนี้ ซึ่งเป็นหลักฐานว่าเทคนิคฉีดใน A ใช้ได้กับทุก service
 */
async function audited<T>(run: (requestId: string) => Promise<T>): Promise<{ value: T; audits: AuditEvent[] }> {
  step += 1;
  const requestId = `p4-life-${step}`;
  const known = new Set((await prisma.auditEvent.findMany({ select: { id: true } })).map((row) => row.id));
  const value = await run(requestId);
  const audits = (await prisma.auditEvent.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).filter((row) => !known.has(row.id));
  for (const audit of audits) expect(audit.requestId, `${audit.action} ${audit.entityType}`).toBe(requestId);
  return { value, audits };
}

const auditKey = (audit: ExpectedAudit) => `${audit.action} ${audit.entityType} ${audit.entityId}`;

function expectExactly(audits: AuditEvent[], expected: ExpectedAudit[]): void {
  expect(audits.map(auditKey).sort()).toEqual(expected.map(auditKey).sort());
}

/**
 * วงจรเต็มหนึ่งงวด ตรวจทุกการเรียกที่เปลี่ยนสถานะว่าได้ audit ตรงตามที่ควรเป๊ะ ๆ ไม่ขาดไม่เกิน
 * ธุรกรรมที่ทำหลายอย่างในครั้งเดียว (placeBill, ลงผลแบบขั้นเดียว) ระบุครบทุกรายการที่คาด
 */
async function runLifecycle() {
  const A1 = f.actors.AGENT1;
  const A2 = f.actors.AGENT2;
  const bills: Record<string, string> = {};

  const created = await audited((rid) => createDraftBill(as(A1, rid), { drawId: f.draw.id, title: "ลูกค้า ก" }));
  bills.b1 = created.value.billId;
  expectExactly(created.audits, [{ action: "CREATE", entityType: "Bill", entityId: bills.b1 }]);

  const replaced = await audited((rid) => replaceDraftItems(as(A1, rid), bills.b1!, [top("123", "100.50"), tod("321", "50"), run1("1", "20")]));
  expectExactly(replaced.audits, [{ action: "UPDATE", entityType: "Bill", entityId: bills.b1 }]);

  const confirmedB1 = await audited((rid) => confirmBill(as(A1, rid), bills.b1!));
  expectExactly(confirmedB1.audits, [{ action: "CONFIRM", entityType: "Bill", entityId: bills.b1 }]);

  const placed = await audited((rid) => placeBill(as(A2, rid), { drawId: f.draw.id, title: "ลูกค้า ข", items: [tod("231", "30"), top("789", "10.25")] }));
  bills.b2 = placed.value.billId;
  expectExactly(placed.audits, [
    { action: "CREATE", entityType: "Bill", entityId: bills.b2 },
    { action: "CONFIRM", entityType: "Bill", entityId: bills.b2 },
  ]);

  const placed3 = await audited((rid) => placeBill(as(A1, rid), { drawId: f.draw.id, title: "ลูกค้า ค", items: [top("555", "40")] }));
  bills.b3 = placed3.value.billId;
  expectExactly(placed3.audits, [
    { action: "CREATE", entityType: "Bill", entityId: bills.b3 },
    { action: "CONFIRM", entityType: "Bill", entityId: bills.b3 },
  ]);

  const edited = await audited((rid) => updateBillBeforeCutoff(as(A1, rid), bills.b3!, { title: "ลูกค้า ค แก้", items: [top("556", "45"), tod("213", "15")] }));
  expectExactly(edited.audits, [{ action: "UPDATE", entityType: "Bill", entityId: bills.b3 }]);

  const placed4 = await audited((rid) => placeBill(as(A1, rid), { drawId: f.draw.id, title: "ลูกค้า ง", items: [top("999", "25")] }));
  bills.b4 = placed4.value.billId;
  const deleted = await audited((rid) => softDeleteBillBeforeCutoff(as(f.actors.ADMIN, rid), bills.b4!));
  expectExactly(deleted.audits, [{ action: "DELETE", entityType: "Bill", entityId: bills.b4 }]);

  // บิลร่างที่ค้างจนปิดงวด ถูกยกเลิกโดย lockDraw
  const created5 = await audited((rid) => createDraftBill(as(A2, rid), { drawId: f.draw.id, title: "ร่างค้าง" }));
  bills.b5 = created5.value.billId;
  await audited((rid) => replaceDraftItems(as(A2, rid), bills.b5!, [top("444", "10")]));

  const locked = await audited((rid) => lockDrawManually(as(f.actors.ADMIN, rid), f.draw.id));
  expectExactly(locked.audits, [{ action: "LOCK", entityType: "Draw", entityId: f.draw.id }]);

  const entered = await audited((rid) => enterResultsBatch(as(f.actors.ADMIN, rid), {
    drawId: f.draw.id,
    results: [
      { prizeTypeId: f.prizeTypes.threeTop.id, value: "123" },
      { prizeTypeId: f.prizeTypes.threeTod.id, value: "123" },
      { prizeTypeId: f.prizeTypes.runTop.id, value: "123" },
    ],
  }));
  const resultIds = (await prisma.result.findMany({ where: { drawId: f.draw.id }, select: { id: true } })).map((row) => row.id);
  expect(resultIds).toHaveLength(3);
  expectExactly(entered.audits, resultIds.flatMap((id) => [
    { action: "CREATE" as const, entityType: "Result", entityId: id },
    { action: "APPROVE" as const, entityType: "Result", entityId: id },
  ]));

  const proposed = await audited((rid) => proposeResultCorrection(as(f.actors.ADMIN, rid), { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "789", reason: "กรอกผิด" }));
  expectExactly(proposed.audits, [{ action: "CREATE", entityType: "Result", entityId: proposed.value.resultId }]);
  const rejected = await audited((rid) => rejectResult(as(f.actors.OWNER, rid), proposed.value.resultId, "ไม่ถูกต้อง"));
  expectExactly(rejected.audits, [{ action: "REJECT", entityType: "Result", entityId: proposed.value.resultId }]);

  const proposedAgain = await audited((rid) => proposeResultCorrection(as(f.actors.ADMIN, rid), { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "789", reason: "กรอกผิดจริง" }));
  const approved = await audited((rid) => approveResult(as(f.actors.OWNER, rid), proposedAgain.value.resultId));
  expectExactly(approved.audits, [{ action: "APPROVE", entityType: "Result", entityId: proposedAgain.value.resultId }]);

  const calculated = await audited((rid) => calculateSettlement(as(f.actors.ADMIN, rid), f.draw.id));
  expectExactly(calculated.audits, [{ action: "UPDATE", entityType: "Draw", entityId: f.draw.id }]);

  const settlements = await prisma.settlement.findMany({ where: { drawId: f.draw.id }, orderBy: { agentId: "asc" } });
  expect(settlements).toHaveLength(2);
  for (const settlement of settlements) {
    const reconciled = await audited((rid) => reconcileSettlement(as(f.actors.ADMIN, rid), settlement.id));
    expectExactly(reconciled.audits, [{ action: "UPDATE", entityType: "Settlement", entityId: settlement.id }]);
  }

  const closed = await audited((rid) => approveSettlement(as(f.actors.OWNER, rid), f.draw.id));
  expectExactly(closed.audits, [{ action: "APPROVE", entityType: "Draw", entityId: f.draw.id }]);

  return { bills };
}

const MONEY_KEY = /stake|payout|total|gross|net|commission|amount|price/i;
const BAHT_TEXT = /^-?\d+\.\d{2}$/;

type Violation = { audit: string; path: string; value: unknown; rule: string };

const describeAudit = (audit: AuditEvent) => `${audit.action} ${audit.entityType} ${audit.entityId}`;

/** ทุกคีย์ที่ชื่อเป็นเงิน ทุกชั้นของ JSON ต้องเป็นข้อความบาทสองตำแหน่งหรือ null */
function moneyViolations(audit: AuditEvent, side: "before" | "after"): Violation[] {
  const violations: Violation[] = [];
  const walk = (value: unknown, path: string) => {
    if (Array.isArray(value)) {
      value.forEach((child, index) => walk(child, `${path}[${index}]`));
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (MONEY_KEY.test(key) && child !== null && !(typeof child === "string" && BAHT_TEXT.test(child))) {
        violations.push({ audit: describeAudit(audit), path: childPath, value: child, rule: "เงินต้องเป็นข้อความบาท เช่น \"125.50\"" });
      }
      walk(child, childPath);
    }
  };
  walk(audit[side], side);
  return violations;
}

/** ชนิด JSON ของค่า ใช้เทียบว่าคีย์ชื่อเดียวกันมีความหมาย (หน่วย/ชนิด) เดียวกัน */
function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string" && BAHT_TEXT.test(value)) return "baht-text";
  return typeof value;
}

function flatten(value: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value === null || typeof value !== "object") return out;
  const entries = Array.isArray(value) ? value.map((child) => ["[]", child] as const) : Object.entries(value as Record<string, unknown>);
  for (const [key, child] of entries) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Array.isArray(child) && child !== null && typeof child === "object") {
      for (const [inner, innerValue] of flatten(child, path)) out.set(inner, innerValue);
    } else if (Array.isArray(child)) {
      out.set(path, child);
      for (const [inner, innerValue] of flatten(child, path)) out.set(inner, innerValue);
    } else {
      out.set(path, child);
    }
  }
  return out;
}

describe("B. ความครบถ้วนของ AuditEvent", () => {
  test("1. วงจรเต็มหนึ่งงวด: ทุกการเรียกที่เปลี่ยนสถานะได้ audit ตรงตามคาด ไม่ขาดไม่เกิน", async () => {
    await runLifecycle();
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    expect(draw.status).toBe("CLOSED");
  });

  test("2. ทุก audit: องค์กรถูก ผู้กระทำมีจริง เวลาไม่อยู่ในอนาคต JSON เป็น object และเงินเป็นข้อความบาท", async () => {
    await runLifecycle();
    const audits = await prisma.auditEvent.findMany();
    const users = new Set((await prisma.user.findMany({ select: { id: true } })).map((row) => row.id));
    expect(audits.length).toBeGreaterThan(20);

    const now = Date.now();
    const violations: Violation[] = [];
    for (const audit of audits) {
      const name = describeAudit(audit);
      if (audit.organizationId !== f.org.id) violations.push({ audit: name, path: "organizationId", value: audit.organizationId, rule: "ต้องเป็นองค์กรของผู้กระทำ" });
      if (audit.actorId === null || !users.has(audit.actorId)) violations.push({ audit: name, path: "actorId", value: audit.actorId, rule: "ต้องอ้างถึงผู้ใช้ที่มีอยู่" });
      // เผื่อ 2 วินาทีสำหรับนาฬิกาเครื่องกับเวลาที่ใส่ใน batch
      if (audit.createdAt.getTime() > now + 2_000) violations.push({ audit: name, path: "createdAt", value: audit.createdAt.toISOString(), rule: "ต้องไม่อยู่ในอนาคต" });
      for (const side of ["before", "after"] as const) {
        const value = audit[side];
        if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
          violations.push({ audit: name, path: side, value, rule: "ต้องเป็น JSON object หรือ null" });
        }
        violations.push(...moneyViolations(audit, side));
      }
    }
    expect(violations).toEqual([]);
  });

  /*
   * กฎข้อ 6 (field collision): คีย์ชื่อเดียวกันต้องหมายถึงสิ่งเดียวกัน ทั้งระหว่าง before กับ after ของ audit
   * เดียวกัน และระหว่าง audit ต่างรายการของ entity ชนิดเดียวกัน เช่น totalStake ต้องไม่เป็นตัวเลขสตางค์ใน
   * รายการหนึ่งแล้วเป็นข้อความบาทในอีกรายการ ข้อความบาทกับตัวเลขถือว่าคนละชนิด
   */
  test("3. ไม่มี field collision: คีย์เดียวกันมีชนิดและหน่วยเดียวกันทั้งใน before/after และข้าม audit", async () => {
    await runLifecycle();
    const audits = await prisma.auditEvent.findMany();
    const typesByKey = new Map<string, Set<string>>();
    const collisions: string[] = [];
    for (const audit of audits) {
      const before = flatten(audit.before);
      const after = flatten(audit.after);
      for (const [path, value] of before) {
        if (!after.has(path)) continue;
        const a = jsonType(value);
        const b = jsonType(after.get(path));
        if (a !== "null" && b !== "null" && a !== b) collisions.push(`${describeAudit(audit)}: ${path} before=${a} after=${b}`);
      }
      for (const [path, value] of [...before, ...after]) {
        const key = `${audit.entityType}.${path}`;
        const type = jsonType(value);
        if (type === "null") continue;
        // ข้อความทั่วไปที่บังเอิญดูเหมือนเงิน (เช่นเลข 3 หลัก) ไม่เข้า BAHT_TEXT อยู่แล้ว จึงแยกชนิดได้ชัด
        typesByKey.set(key, (typesByKey.get(key) ?? new Set()).add(type));
      }
    }
    for (const [key, types] of typesByKey) {
      if (types.size > 1) collisions.push(`${key}: ${[...types].join(" / ")}`);
    }
    expect(collisions).toEqual([]);
  });

  /*
   * สถานะสุดท้ายของบิลต้องอธิบายได้จาก audit โดยไล่ audit ตามเวลา: audit ของบิลเอง (CREATE = DRAFT,
   * CONFIRM/DELETE ตาม after.status) แล้วตามด้วย audit ระดับงวดที่เปลี่ยนบิลทั้งงวด (LOCK ล็อกบิลยืนยัน
   * และยกเลิกร่าง, คำนวณ Settlement เปลี่ยนบิลที่ล็อกเป็น SETTLED) จำนวนใน LOCK ต้องตรงกับที่ไล่ได้
   */
  test("4. สถานะสุดท้ายของทุกบิลอธิบายได้จาก audit ของบิลและ audit ระดับงวด", async () => {
    const { bills } = await runLifecycle();
    const audits = await prisma.auditEvent.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const billIds = new Set(Object.values(bills));
    const replay = new Map<string, string>();

    for (const audit of audits) {
      const after = (audit.after ?? {}) as Record<string, unknown>;
      if (audit.entityType === "Bill" && billIds.has(audit.entityId)) {
        if (typeof after.status === "string") replay.set(audit.entityId, after.status);
        else if (audit.action === "CREATE") replay.set(audit.entityId, "DRAFT");
      }
      if (audit.entityType === "Draw" && audit.entityId === f.draw.id) {
        if (audit.action === "LOCK") {
          let lockedCount = 0;
          let cancelledCount = 0;
          for (const [billId, status] of replay) {
            if (status === "CONFIRMED") { replay.set(billId, "LOCKED"); lockedCount += 1; }
            if (status === "DRAFT") { replay.set(billId, "CANCELLED"); cancelledCount += 1; }
          }
          expect(after).toMatchObject({ billsLocked: lockedCount, draftsCancelled: cancelledCount });
        }
        if (audit.action === "UPDATE" && after.status === "SETTLED") {
          for (const [billId, status] of replay) if (status === "LOCKED") replay.set(billId, "SETTLED");
        }
      }
    }

    const current = await prisma.bill.findMany({ where: { id: { in: [...billIds] } }, select: { id: true, status: true } });
    expect(Object.fromEntries(current.map((bill) => [bill.id, bill.status]))).toEqual(Object.fromEntries(replay));
    // ยอดของบิลที่เหลือต้องตรงกับยอดใน audit ล่าสุดที่บันทึก totalStake ของบิลนั้น
    for (const billId of billIds) {
      const lastWithTotal = [...audits].reverse().find((audit) => audit.entityType === "Bill" && audit.entityId === billId
        && typeof (audit.after as Record<string, unknown> | null)?.totalStake === "string");
      if (!lastWithTotal) continue;
      const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId } });
      expect((lastWithTotal.after as Record<string, unknown>).totalStake).toBe(moneyDecimal(bill.totalStake).toFixed(2));
    }
  });

  /*
   * ข้อกำหนด: ประวัติของบิลแต่ละใบอธิบายสถานะปัจจุบันได้
   * lockDraw (CONFIRMED → LOCKED, DRAFT → CANCELLED) และ calculateSettlement (LOCKED → SETTLED) เปลี่ยนบิลทั้งงวด
   * ใน batch เดียวและเขียน audit ระดับงวดรายการเดียว ไม่มี audit รายบิล (ตัดสินใจไว้: ไม่เขียนรายบิลเพราะงวดหนึ่งมีหลายพันบิล)
   * audit ระดับงวดจึงต้องระบุ id ของบิลที่เปลี่ยน (lockedBillIds / cancelledBillIds / settledBillIds)
   * สถานะล่าสุดของบิล = เหตุการณ์ล่าสุดที่อ้างถึงบิลนั้น ทั้ง audit ของบิลเองและ audit ระดับงวดที่มี id บิลอยู่ในรายการ
   */
  test("4b. audit ล่าสุดที่อ้างถึงบิล (รายบิลหรือรายการ id ใน audit ระดับงวด) ตรงกับสถานะปัจจุบันของบิล", async () => {
    const { bills } = await runLifecycle();
    const draw = f.draw;
    const drawAudits = await prisma.auditEvent.findMany({ where: { entityType: "Draw", entityId: draw.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const lockAudit = drawAudits.find((audit) => audit.action === "LOCK");
    expect((lockAudit?.after as Record<string, unknown> | undefined)?.lockedBillIds).toBeInstanceOf(Array);
    const settleAudit = drawAudits.find((audit) => (audit.after as Record<string, unknown> | null)?.status === "SETTLED");
    expect((settleAudit?.after as Record<string, unknown> | undefined)?.settledBillIds).toBeInstanceOf(Array);

    const mismatches: string[] = [];
    for (const billId of Object.values(bills)) {
      const events: { createdAt: Date; id: string; status: string }[] = [];
      const billAudits = await prisma.auditEvent.findMany({ where: { entityType: "Bill", entityId: billId } });
      for (const audit of billAudits) {
        const status = (audit.after as Record<string, unknown> | null)?.status;
        if (typeof status === "string") events.push({ createdAt: audit.createdAt, id: audit.id, status });
      }
      for (const audit of drawAudits) {
        const after = (audit.after ?? {}) as Record<string, unknown>;
        const listed = (key: string) => Array.isArray(after[key]) && (after[key] as unknown[]).includes(billId);
        if (listed("lockedBillIds")) events.push({ createdAt: audit.createdAt, id: audit.id, status: "LOCKED" });
        if (listed("cancelledBillIds")) events.push({ createdAt: audit.createdAt, id: audit.id, status: "CANCELLED" });
        if (listed("settledBillIds")) events.push({ createdAt: audit.createdAt, id: audit.id, status: "SETTLED" });
      }
      events.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      const recorded = events.at(-1)?.status;
      const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId } });
      if (recorded !== bill.status) mismatches.push(`${billId}: audit=${String(recorded)} จริง=${bill.status}`);
    }
    expect(mismatches).toEqual([]);
  });
});
