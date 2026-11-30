import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { SQL_DIALECT } from "@/lib/sql-dialect";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { confirmBill, createDraftBill, replaceDraftItems, softDeleteBillBeforeCutoff } from "./service";
import { lockDraw } from "@/lib/draws/service";
import { reconcileNumberUsage } from "@/lib/draws/number-usage";
import { BillItemsRejectedError } from "@/lib/errors";
import { toSatang } from "@/lib/money";

/**
 * ยืนยันบิลแบบ batch (Phase 3) เมื่อมีหลายคำขอแข่งกันจริงบน Postgres
 *
 * ทุกเทสในไฟล์นี้เป็นช่องโหว่ที่มีอยู่จริงในเส้นทางเดิม (interactive transaction ที่
 * READ COMMITTED ไม่ได้ล็อกอะไร) หรือเป็นสิ่งที่ batch ต้องรับประกันแทน transaction
 * ตรวจที่ผลลัพธ์สุดท้ายในฐานข้อมูล (invariant) ไม่ใช่ลำดับเวลา เพราะลำดับที่คำขอ
 * แข่งกันกำหนดไม่ได้ ผลที่ถูกต้องต้องจริงทุกลำดับ
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const bet = (number: string, stake: string) => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake });

async function draft(title: string, items: { prizeTypeId: string; number: string; stake: string }[], actor = f.actors.AGENT1) {
  const { billId } = await createDraftBill(actor, { drawId: f.draw.id, title });
  await replaceDraftItems(actor, billId, items);
  return billId;
}

const confirmAudits = (billId: string) => prisma.auditEvent.count({ where: { entityType: "Bill", entityId: billId, action: "CONFIRM" } });

describe("ยืนยันบิลใบเดียวพร้อมกันหลายครั้ง", () => {
  test("ได้เลขบิลเดียว audit เดียว ยอดต่อเลขนับครั้งเดียว และไม่กินเลขลำดับ", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: toSatang("1000") } });
    const billId = await draft("กดซ้ำ", [bet("123", "100"), bet("456", "50")]);

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => confirmBill(f.actors.AGENT1, billId)));

    const fulfilled = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    // คำขอที่แพ้ต้องได้คำตอบเดิม ไม่ใช่ error ให้ผู้ใช้ไปสร้างบิลซ้ำ
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(new Set(fulfilled.map((result) => result.billNumber)).size).toBe(1);
    expect(fulfilled[0]!.drawSequence).toBe(1);
    expect(await confirmAudits(billId)).toBe(1);
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);

    // บิลถัดไปได้เลข 2 แปลว่าคำขอที่แพ้ไม่ได้กินเลขลำดับทิ้ง
    const next = await draft("บิลถัดไป", [bet("789", "10")]);
    expect((await confirmBill(f.actors.AGENT1, next)).drawSequence).toBe(2);
  });
});

describe("วงเงินของ Agent", () => {
  test("สองบิลยืนยันพร้อมกันรวมกันเกินวงเงิน ผ่านได้ใบเดียว", async () => {
    await prisma.agent.update({ where: { id: f.agents.agent1.id }, data: { creditLimit: toSatang("150") } });
    const first = await draft("ใบแรก", [bet("111", "100")]);
    const second = await draft("ใบสอง", [bet("222", "100")]);

    const results = await Promise.allSettled([confirmBill(f.actors.AGENT1, first), confirmBill(f.actors.AGENT1, second)]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const statuses = await prisma.bill.findMany({ where: { id: { in: [first, second] } }, select: { status: true } });
    expect(statuses.map((row) => row.status).sort()).toEqual(["CONFIRMED", "DRAFT"]);
    const committed = await prisma.bill.aggregate({ where: { agentId: f.agents.agent1.id, status: "CONFIRMED" }, _sum: { totalStake: true } });
    expect(committed._sum.totalStake).toBeLessThanOrEqual(toSatang("150"));
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
  });
});

describe("เพดานต่อเลข", () => {
  test("สองบิลแข่งกันจนเกินเพดาน ใบที่แพ้ย้อนทั้งใบ ไม่เหลือร่องรอย", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: toSatang("100") } });
    const first = await draft("ใบแรก", [bet("123", "60"), bet("555", "10")]);
    const second = await draft("ใบสอง", [bet("123", "60"), bet("666", "10")]);

    const results = await Promise.allSettled([confirmBill(f.actors.AGENT1, first), confirmBill(f.actors.AGENT1, second)]);

    const rejected = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toBeInstanceOf(BillItemsRejectedError);

    const loserId = results[0]!.status === "rejected" ? first : second;
    const loser = await prisma.bill.findUniqueOrThrow({ where: { id: loserId } });
    // ไม่มีอะไรของใบที่แพ้หลุดไปครึ่งทาง: สถานะ เลขบิล audit และยอดของเลขอื่นในใบเดียวกัน
    expect(loser).toMatchObject({ status: "DRAFT", billNumber: null, drawSequence: null });
    expect(await confirmAudits(loserId)).toBe(0);
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
    const usage = await prisma.numberUsage.findMany({ where: { drawId: f.draw.id }, orderBy: { number: "asc" } });
    expect(usage.map((row) => [row.number, row.usedStake])).toEqual(
      loserId === first ? [["123", toSatang("60")], ["666", toSatang("10")]] : [["123", toSatang("60")], ["555", toSatang("10")]],
    );

    // ใบที่แพ้ไม่ได้กินเลขลำดับ บิลถัดไปต่อเลขได้ไม่มีช่องว่าง
    const next = await draft("บิลถัดไป", [bet("789", "10")]);
    expect((await confirmBill(f.actors.AGENT1, next)).drawSequence).toBe(2);
  });
});

describe("แข่งกับการเปลี่ยนแปลงอื่น", () => {
  /*
   * ยืนยันพร้อมกับแก้รายการ: ถ้ายืนยันชนะ รายการที่ถูกยืนยันต้องเป็นชุดที่ยอดต่อเลข
   * และยอดรวมบิลนับไว้ตรงกัน ไม่ใช่ยืนยันชุดเก่าแต่รายการกลายเป็นชุดใหม่
   */
  test("ยืนยันพร้อมกับแก้รายการบิลร่าง ยอดต่อเลขและยอดรวมตรงกับรายการจริงเสมอ", async () => {
    for (let round = 0; round < 8; round += 1) {
      const billId = await draft(`รอบ ${round}`, [bet("123", "10")]);
      await Promise.allSettled([
        confirmBill(f.actors.AGENT1, billId),
        replaceDraftItems(f.actors.AGENT1, billId, [bet("999", "40"), bet("888", "5")]),
      ]);
      const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, include: { items: true } });
      expect(bill.totalStake).toBe(bill.items.reduce((sum, item) => sum + item.stake, 0n));
    }
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
  });

  /*
   * บันทึกรายการบิลร่างซ้ำพร้อมกัน (กดบันทึกรัว ๆ) ทำให้รายการซ้อนกันได้ เพราะ replaceDraftItems
   * ยังไม่ได้ย้ายเป็น batch (Phase 3) และเส้นทางนี้มีอยู่บน production ด้วย
   * เทสนี้ล็อกด่านที่กันไม่ให้ความเสียหายกลายเป็นเงิน: บิลที่รายการซ้อนกันยืนยันไม่ได้
   * เพราะ validateBill ปฏิเสธรายการซ้ำ ยอดที่ซ้อนจึงไม่ถูกนับเป็นยอดขายหรือยอดต่อเลข
   */
  test("รายการที่ซ้อนกันจากการบันทึกซ้ำพร้อมกัน ยืนยันไม่ได้ และไม่ถูกนับเป็นยอด", async () => {
    const billId = await draft("บันทึกรัว", [bet("123", "10")]);
    await Promise.allSettled(Array.from({ length: 5 }, () => replaceDraftItems(f.actors.AGENT1, billId, [bet("456", "30")])));

    const items = await prisma.billItem.count({ where: { billId } });
    if (items === 1) {
      // หลัง Phase 3 ย้าย replaceDraftItems แล้ว รายการต้องไม่ซ้อน และยืนยันได้ด้วยยอดจริงยอดเดียว
      expect((await confirmBill(f.actors.AGENT1, billId)).totalStake).toBe("30.00");
      return;
    }
    // ระหว่างนี้รายการซ้อนกันได้จริง ต้องยืนยันไม่ได้ และไม่มีอะไรถูกนับ
    await expect(confirmBill(f.actors.AGENT1, billId)).rejects.toThrow(/ซ้ำกับรายการก่อนหน้า/);
    expect((await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).status).toBe("DRAFT");
    expect(await prisma.numberUsage.count({ where: { drawId: f.draw.id } })).toBe(0);
    expect(await confirmAudits(billId)).toBe(0);
  });

  test("ยืนยันพร้อมกับปิดงวด ไม่มีบิลที่ยืนยันค้างอยู่ในงวดที่ปิดแล้ว", async () => {
    const bills = await Promise.all([draft("ก", [bet("111", "10")]), draft("ข", [bet("222", "10")]), draft("ค", [bet("333", "10")])]);

    await Promise.allSettled([
      ...bills.map((billId) => confirmBill(f.actors.AGENT1, billId)),
      lockDraw(f.draw.id, { actorId: f.users.admin.id, reason: "ทดสอบ" }),
    ]);

    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    expect(draw.status).toBe("LOCKED");
    const stranded = await prisma.bill.count({ where: { drawId: f.draw.id, status: "CONFIRMED" } });
    expect(stranded).toBe(0);
  });

  test("ลบบิลพร้อมกันหลายครั้ง คืนยอดต่อเลขครั้งเดียว", async () => {
    const billId = await draft("ลบซ้ำ", [bet("123", "100")]);
    await confirmBill(f.actors.AGENT1, billId);

    await Promise.allSettled(Array.from({ length: 3 }, () => softDeleteBillBeforeCutoff(f.actors.AGENT1, billId)));

    const usage = await prisma.numberUsage.findMany({ where: { drawId: f.draw.id } });
    expect(usage.every((row) => row.usedStake >= 0n)).toBe(true);
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
    expect(await prisma.auditEvent.count({ where: { entityId: billId, action: "DELETE" } })).toBe(1);
  });

  /*
   * แถวเก่าที่ยอดเกินเพดานอยู่แล้ว (เพดานถูกลดหลังรับยอด ก่อนมี constraint) ต้องยังลบบิลได้
   * constraint ถูกเพิ่มแบบ NOT VALID จึงไม่ตรวจแถวเดิม แต่ตรวจตอนแถวถูกแก้ การคืนยอดต้องผ่าน
   */
  // เฉพาะ Postgres: จำลองแถวเก่าที่เกินเพดานด้วย DDL ของ Postgres (constraint แบบ NOT VALID)
  // บน D1 แถวแบบนี้เกิดไม่ได้ SQLite ตรวจ CHECK ทุกแถวที่ใส่ และตัวคัดลอกข้อมูลปฏิเสธแถวที่เกินเพดาน
  test.skipIf(SQL_DIALECT === "sqlite")("ลบบิลได้แม้ยอดของเลขนั้นเกินเพดานที่ถูกลดลงภายหลัง", async () => {
    const billId = await draft("เพดานถูกลด", [bet("123", "100")]);
    await confirmBill(f.actors.AGENT1, billId);

    // จำลองข้อมูลก่อนมี constraint: ปิด constraint ชั่วคราว ตั้งเพดานต่ำกว่ายอด แล้วเปิดกลับแบบ NOT VALID
    const usage = `"${new URL(process.env.DATABASE_URL!).searchParams.get("schema")}"."number_usage"`;
    await prisma.$executeRawUnsafe(`ALTER TABLE ${usage} DROP CONSTRAINT "number_usage_within_cap"`);
    try {
      await prisma.numberUsage.updateMany({ where: { drawId: f.draw.id, number: "123" }, data: { capStake: toSatang("50") } });
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${usage} ADD CONSTRAINT "number_usage_within_cap" CHECK ("capStake" IS NULL OR "usedStake" <= "capStake") NOT VALID`);
    }

    await softDeleteBillBeforeCutoff(f.actors.AGENT1, billId);

    expect((await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).status).toBe("CANCELLED");
    expect(await reconcileNumberUsage(prisma, { drawId: f.draw.id })).toEqual([]);
  });
});
