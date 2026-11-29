import { afterAll, beforeEach, describe, expect, test } from "vitest";
import type { BillStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { Actor } from "@/lib/auth/context";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  confirmBill,
  createDraftBill,
  replaceDraftItems,
  softDeleteBillBeforeCutoff,
  updateBillBeforeCutoff,
  type ItemInput,
} from "@/lib/bills/service";
import { lockDraw } from "@/lib/draws/service";
import { reconcileNumberUsage } from "@/lib/draws/number-usage";
import { normalizedNumber } from "@/lib/bills/betting";
import { BillItemsRejectedError } from "@/lib/errors";
import { moneyDecimal, toSatang, toRateE4 } from "@/lib/money";

/**
 * Phase 4 — invariant ของเงินเมื่อมีคำขอจำนวนมากแข่งกันจริงบน Postgres
 *
 * ไฟล์อื่นพิสูจน์การแข่งกันทีละคู่ (สองบิล ห้าบิล ยืนยันซ้ำใบเดียว) ไฟล์นี้ยิงหลายสิบคำขอ
 * พร้อมกันจากหลาย Agent และผสมการกระทำต่างชนิด (ยืนยัน ลบ แก้ ปิดงวด) เพราะช่องโหว่
 * ของ READ COMMITTED มักโผล่เมื่อคิวยาวพอให้คำสั่งของคำขอหนึ่งไปแทรกกลางอีกคำขอ
 *
 * ทุกเทสตรวจที่สถานะสุดท้ายในฐานข้อมูล ไม่ตรวจลำดับเวลา เพราะลำดับที่คำขอแข่งกัน
 * กำหนดไม่ได้ ผลที่ถูกต้องต้องจริงทุกลำดับ ตัวตรวจหลักคือ:
 *   - reconcileNumberUsage ว่าง = ยอดสะสมต่อเลขตรงกับรายการของบิลที่มีผลผูกพันจริง
 *   - ยอดที่ยืนยันแล้วต่อเลขไม่เกินเพดาน (นับจาก bill_items ไม่ใช่จากตัวนับ)
 *   - totalStake ของทุกบิลเท่ากับผลรวมรายการของบิลนั้น
 *
 * เทสที่ขึ้นต้นด้วย "[Phase 3 ยังไม่ย้าย]" คือช่องโหว่จริงของเส้นทางที่ยังใช้
 * interactive transaction (updateBillBeforeCutoff) ใช้ test.fails เพื่อบันทึกว่าพังอยู่
 * พอย้ายเส้นทางนั้นเป็น batch แล้ว vitest จะฟ้องว่า "ผ่านแล้ว" ให้เปลี่ยนกลับเป็น test
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** สถานะที่ถือว่ามีผลผูกพันและถูกนับในยอดต่อเลข นิยามเดียวกับ reconcileNumberUsage */
const COUNTED: BillStatus[] = ["CONFIRMED", "LOCKED", "SETTLED"];

const top = (number: string, stake: string): ItemInput => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake });
const tod = (number: string, stake: string): ItemInput => ({ prizeTypeId: f.prizeTypes.threeTod.id, number, stake });

async function draft(actor: Actor, title: string, items: ItemInput[]): Promise<string> {
  const { billId } = await createDraftBill(actor, { drawId: f.draw.id, title });
  await replaceDraftItems(actor, billId, items);
  return billId;
}

/** สร้างบิลแล้วยืนยันทันที ใช้ตั้งสภาพก่อนแข่ง (ทำทีละใบ ไม่ได้แข่ง) */
async function confirmed(actor: Actor, title: string, items: ItemInput[]): Promise<string> {
  const billId = await draft(actor, title, items);
  await confirmBill(actor, billId);
  return billId;
}

/** Agent คนที่สามขึ้นไป fixtures มีให้สองคน แต่ตัวนับเลขบิลต้องพิสูจน์ว่าแยกกันจริงเมื่อมีหลายคน */
async function extraAgent(code: string): Promise<{ actor: Actor; agentId: string }> {
  const user = await prisma.user.create({
    data: {
      organizationId: f.org.id,
      login: code.toLowerCase(),
      displayName: `ตัวแทน ${code}`,
      passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$notarealhash$notarealhash",
      role: "AGENT",
      mustChangePassword: false,
    },
  });
  const agent = await prisma.agent.create({
    data: { organizationId: f.org.id, code, name: `ตัวแทน ${code}`, commissionRate: toRateE4("20"), userId: user.id },
  });
  return {
    agentId: agent.id,
    actor: { ...f.actors.AGENT1, userId: user.id, displayName: user.displayName, agentId: agent.id },
  };
}

async function setNumberCap(baht: string | null) {
  await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: baht === null ? null : toSatang(baht) } });
}

/** ยอดที่บิลซึ่งมีผลผูกพันแทงไว้ต่อ (ประเภท, เลข normalize) หน่วยสตางค์ — ความจริงจาก bill_items */
async function committedByNumber(): Promise<Map<string, bigint>> {
  const rows = await prisma.billItem.groupBy({
    by: ["prizeTypeId", "numberKey"],
    where: { bill: { drawId: f.draw.id, status: { in: COUNTED } } },
    _sum: { stake: true },
  });
  return new Map(rows.map((row) => [`${row.prizeTypeId}:${row.numberKey}`, row._sum.stake ?? 0n]));
}

/** ด่านร่วมของทุกเทส: ตัวนับตรงกับรายการจริง ไม่ติดลบ และยอดรวมบิลตรงกับรายการ */
async function assertLedgerConsistent(label: string) {
  const drift = await reconcileNumberUsage(prisma, { drawId: f.draw.id });
  expect(drift, `${label}: ยอดสะสมต่อเลขไม่ตรงกับรายการจริง`).toEqual([]);

  const negative = await prisma.numberUsage.findMany({ where: { drawId: f.draw.id, usedStake: { lt: 0n } } });
  expect(negative, `${label}: ยอดสะสมติดลบ`).toEqual([]);

  const bills = await prisma.bill.findMany({ where: { drawId: f.draw.id }, include: { items: { select: { stake: true } } } });
  const mismatched = bills
    .filter((bill) => bill.totalStake !== bill.items.reduce((sum, item) => sum + item.stake, 0n))
    .map((bill) => `${bill.title}: totalStake ${moneyDecimal(bill.totalStake).toFixed(2)}`);
  expect(mismatched, `${label}: totalStake ไม่เท่ากับผลรวมรายการ`).toEqual([]);
}

/** ยอดที่ยืนยันแล้วต่อเลขต้องไม่เกินเพดาน override ทับเพดานงวดตามคีย์ */
async function assertWithinCap(label: string, cap: bigint, overrides: ReadonlyMap<string, bigint> = new Map()) {
  const over = [...(await committedByNumber())]
    .filter(([key, used]) => used > (overrides.get(key) ?? cap))
    .map(([key, used]) => `${key} = ${moneyDecimal(used).toFixed(2)}`);
  expect(over, `${label}: ยอดที่ยืนยันแล้วเกินเพดาน`).toEqual([]);
}

const rejectedReasons = (results: PromiseSettledResult<unknown>[]) =>
  results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));

describe("ยืนยันบิลจำนวนมากจากหลาย Agent พร้อมกัน", () => {
  /*
   * 24 คำขอต่อคิวกันที่แถวงวด (คำสั่งแรกของ batch) ถ้าลำดับคำสั่งผิด ตัวนับเลขบิลจะ
   * อ่านค่าเดียวกันแล้วออกเลขซ้ำ หรือคำขอที่ถูกย้อนจะกินเลขทิ้งจนเลขกระโดด
   * ทุกบิลแทงเลขเดียวกัน (ตรง 123 และโต๊ดที่สลับหลักต่างกัน) เพื่อให้ทุกคำขอชนกัน
   * ที่แถว number_usage เดียวกันด้วย ไม่ใช่แค่ที่ตัวนับเลขบิล
   */
  test("3 Agent × 8 บิล: เลขลำดับครบ 1..8 ไม่ซ้ำไม่ข้าม เลขบิลไม่ซ้ำ audit ครั้งเดียว ยอดต่อเลขตรง", async () => {
    await setNumberCap(null);
    const third = await extraAgent("A003");
    const agents = [
      { actor: f.actors.AGENT1, agentId: f.agents.agent1.id },
      { actor: f.actors.AGENT2, agentId: f.agents.agent2.id },
      third,
    ];
    const perAgent = 8;
    const todOrders = ["123", "321", "213", "132"];

    const drafts = await Promise.all(agents.flatMap(({ actor, agentId }) =>
      Array.from({ length: perAgent }, async (_, i) => ({
        agentId,
        actor,
        billId: await draft(actor, `${agentId}-${i}`, [top("123", "10"), tod(todOrders[i % todOrders.length]!, "5")]),
      }))));

    const results = await Promise.allSettled(drafts.map(({ actor, billId }) => confirmBill(actor, billId)));
    expect(rejectedReasons(results)).toEqual([]);

    const ids = drafts.map((row) => row.billId);
    const bills = await prisma.bill.findMany({ where: { id: { in: ids } } });
    expect(bills.filter((bill) => bill.status !== "CONFIRMED")).toEqual([]);
    expect(new Set(bills.map((bill) => bill.billNumber)).size).toBe(ids.length);

    for (const { agentId } of agents) {
      const sequences = bills.filter((bill) => bill.agentId === agentId).map((bill) => bill.drawSequence!).sort((a, b) => a - b);
      expect(sequences, `เลขลำดับของ ${agentId}`).toEqual(Array.from({ length: perAgent }, (_, i) => i + 1));
      const counter = await prisma.agentBillCounter.findUniqueOrThrow({ where: { agentId_period: { agentId, period: `draw:${f.draw.id}` } } });
      expect(counter.lastSequence, `ตัวนับของ ${agentId}`).toBe(Math.max(...sequences));
    }

    // คำตอบที่ผู้ใช้ได้ต้องตรงกับที่ฐานข้อมูลเก็บ ไม่ใช่เลขของคำขออื่น
    const answered = results.map((result) => (result.status === "fulfilled" ? result.value.billNumber : null));
    expect(answered).toEqual(ids.map((id) => bills.find((bill) => bill.id === id)!.billNumber));

    const audits = await prisma.auditEvent.findMany({ where: { entityType: "Bill", action: "CONFIRM", entityId: { in: ids } }, select: { entityId: true } });
    const auditCount = new Map<string, number>();
    for (const audit of audits) auditCount.set(audit.entityId, (auditCount.get(audit.entityId) ?? 0) + 1);
    expect(ids.filter((id) => auditCount.get(id) !== 1)).toEqual([]);

    // โต๊ดสี่แบบสลับหลักต้องรวมเป็นแถวเดียว ไม่ใช่สี่แถว
    const usage = await prisma.numberUsage.findMany({ where: { drawId: f.draw.id }, orderBy: [{ prizeTypeId: "asc" }, { number: "asc" }] });
    expect(usage.map((row) => [row.prizeTypeId, row.number, row.usedStake, row.itemCount]).sort()).toEqual([
      [f.prizeTypes.threeTop.id, "123", toSatang("240"), 24],
      [f.prizeTypes.threeTod.id, "123", toSatang("120"), 24],
    ].sort());
    await assertLedgerConsistent("หลังยืนยัน 24 บิล");
  });
});

describe("เพดานต่อเลขเมื่อยิงพร้อมกันจำนวนมาก", () => {
  /*
   * 15 บิลแทงโต๊ด 123 ในลำดับหลักต่างกัน (123/321/213) ใบละ 20 บาท เพดาน 100 บาท
   * ผ่านได้ไม่เกิน 5 ใบ บิล 8 ใบแรกแทงตรง 777 ด้วย ซึ่งมีเพดานเฉพาะเลข 30 บาท (ผ่านได้ 3 ใบ)
   * และทุกใบมีเลขเฉพาะตัวอีกหนึ่งเลข เพื่อจับว่าบิลที่ถูกปฏิเสธไม่ได้ทิ้งยอดของเลขอื่นไว้ครึ่งทาง
   */
  test("โต๊ดสลับหลักแชร์ตัวนับเดียว ไม่เกินเพดานงวดและเพดานเฉพาะเลข ใบที่แพ้ไม่เหลือร่องรอย", async () => {
    await setNumberCap("100");
    await prisma.numberCapOverride.create({
      data: { organizationId: f.org.id, drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "777", cap: toSatang("30"), createdById: f.users.owner.id },
    });
    const orders = ["123", "321", "213"];
    const own = (i: number) => String(500 + i);

    const billIds = await Promise.all(Array.from({ length: 15 }, (_, i) => draft(f.actors.AGENT1, `โต๊ด ${i}`, [
      tod(orders[i % orders.length]!, "20"),
      top(own(i), "10"),
      ...(i < 8 ? [top("777", "10")] : []),
    ])));

    const results = await Promise.allSettled(billIds.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    const capOverrides = new Map([[`${f.prizeTypes.threeTop.id}:777`, toSatang("30")]]);
    await assertWithinCap("หลังยิง 15 บิล", toSatang("100"), capOverrides);
    await assertLedgerConsistent("หลังยิง 15 บิล");

    const committed = await committedByNumber();
    const todUsed = committed.get(`${f.prizeTypes.threeTod.id}:123`) ?? 0n;
    /*
     * บิล 7 ใบที่ไม่มี 777 ถูกปฏิเสธได้เพราะโต๊ดเต็มเท่านั้น และผ่านได้ไม่เกิน 5 ใบ จึงมีอย่างน้อย
     * 2 ใบถูกปฏิเสธเพราะโต๊ดเต็ม แปลว่าเพดานโต๊ดต้องถูกใช้ครบ 100 พอดี ถ้าน้อยกว่าคือการจอง
     * ที่ถูกย้อนไปแล้วยังกินเพดานไว้ (ปฏิเสธบิลทั้งที่เลขยังว่าง)
     */
    expect(todUsed).toBe(toSatang("100"));
    expect(committed.get(`${f.prizeTypes.threeTop.id}:777`) ?? 0n).toBeLessThanOrEqual(toSatang("30"));

    const bills = await prisma.bill.findMany({ where: { id: { in: billIds } } });
    const confirmedIds = new Set(bills.filter((bill) => bill.status === "CONFIRMED").map((bill) => bill.id));
    expect(confirmedIds.size).toBe(5);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(confirmedIds.size);

    for (const [index, result] of results.entries()) {
      const billId = billIds[index]!;
      if (result.status === "fulfilled") {
        expect(confirmedIds.has(billId)).toBe(true);
        continue;
      }
      const bill = bills.find((row) => row.id === billId)!;
      expect(bill).toMatchObject({ status: "DRAFT", billNumber: null, drawSequence: null });
      expect(await prisma.auditEvent.count({ where: { entityId: billId, action: "CONFIRM" } })).toBe(0);
      // เลขเฉพาะตัวของใบที่แพ้ต้องไม่มียอดค้าง ถ้ามีแปลว่าจองไปครึ่งใบแล้วไม่ย้อน
      const ownUsage = await prisma.numberUsage.findFirst({ where: { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: own(index) } });
      expect(ownUsage?.usedStake ?? 0n, `ยอดค้างของเลข ${own(index)}`).toBe(0n);

      // ผู้ใช้ต้องรู้ว่าเลขไหนเต็ม ด้วยเลขเต็มสามหลักที่อยู่ในบิลจริง ไม่ใช่ข้อความทั่วไป
      const error = result.reason as unknown;
      expect(error).toBeInstanceOf(BillItemsRejectedError);
      const rejected = (error as BillItemsRejectedError).rejected;
      expect(rejected.length).toBeGreaterThan(0);
      const billKeys = new Set([
        `${f.prizeTypes.threeTod.id}:123`,
        `${f.prizeTypes.threeTop.id}:777`,
      ]);
      for (const item of rejected) {
        expect(item.number).toMatch(/^\d{3}$/);
        const matchRule = item.prizeTypeId === f.prizeTypes.threeTod.id ? "PERMUTATION" : "EXACT";
        expect(billKeys.has(`${item.prizeTypeId}:${normalizedNumber(item.number, matchRule)}`), `เลขที่ถูกปฏิเสธ ${item.number}`).toBe(true);
        expect((error as Error).message).toContain(item.number);
      }
    }
  });
});

describe("ยืนยัน ลบ และแก้บิลพร้อมกันบนเลขเดียวกันใต้เพดาน", () => {
  /*
   * ห้าบิลที่ยืนยันแล้วกินเพดานเลขนั้นเต็ม แล้วพร้อมกัน: ลบสองใบ (คืนยอด) แก้สองใบ
   * (ลดยอดหนึ่ง เพิ่มยอดหนึ่ง) และยืนยันบิลใหม่สี่ใบที่แย่งยอดที่ถูกคืน ทำสามรอบบนเลขต่างกัน
   * แก้กับลบเป็นคนละบิลกัน (กรณีบิลเดียวกันอยู่ในกลุ่มถัดไป) จึงต้องผ่านแม้เส้นทางแก้บิล
   * ยังเป็น interactive transaction เพราะต่างคนต่างล็อกแถว number_usage ก่อนเขียน
   */
  test("ยอดสะสมตรงกับรายการ ไม่ติดลบ ไม่เกินเพดาน และยอดรวมบิลตรงกับรายการทุกใบ", async () => {
    await setNumberCap("100");
    for (const number of ["123", "456", "789"]) {
      const base = await Promise.all([0, 1, 2, 3, 4].map((i) => confirmed(f.actors.AGENT1, `ฐาน ${number}-${i}`, [top(number, "20")])));
      const fresh = await Promise.all([0, 1, 2, 3].map((i) => draft(f.actors.AGENT2, `ใหม่ ${number}-${i}`, [top(number, "20")])));

      await Promise.allSettled([
        softDeleteBillBeforeCutoff(f.actors.AGENT1, base[0]!),
        ...fresh.slice(0, 2).map((billId) => confirmBill(f.actors.AGENT2, billId)),
        updateBillBeforeCutoff(f.actors.AGENT1, base[2]!, { title: `แก้ลด ${number}`, items: [top(number, "10")] }),
        softDeleteBillBeforeCutoff(f.actors.AGENT1, base[1]!),
        updateBillBeforeCutoff(f.actors.AGENT1, base[3]!, { title: `แก้เพิ่ม ${number}`, items: [top(number, "30")] }),
        ...fresh.slice(2).map((billId) => confirmBill(f.actors.AGENT2, billId)),
      ]);

      await assertLedgerConsistent(`รอบเลข ${number}`);
      await assertWithinCap(`รอบเลข ${number}`, toSatang("100"));
    }
  });
});

describe("วงเงินของ Agent เมื่อยืนยันพร้อมกันหลายใบ", () => {
  /*
   * วงเงินตรวจใน SQL ของคำสั่งจองบิล (SUM ของบิลอื่น) ซึ่งเห็นบิลที่ commit แล้วเท่านั้น
   * ถ้าคำขอไม่ต่อคิวกันที่แถวงวดก่อน ทุกใบจะเห็นยอดเดิมแล้วผ่านหมด
   * สอง Agent ยิงพร้อมกันเพื่อพิสูจน์ด้วยว่าวงเงินของคนหนึ่งไม่ไปกินของอีกคน
   */
  test("วงเงิน 250 กับ 6 บิลใบละ 100 ผ่านพอดี 2 ใบต่อ Agent ที่เหลือยังเป็นร่าง", async () => {
    await prisma.agent.updateMany({ where: { id: { in: [f.agents.agent1.id, f.agents.agent2.id] } }, data: { creditLimit: toSatang("250") } });
    const bills = await Promise.all([
      ...Array.from({ length: 6 }, async (_, i) => ({ actor: f.actors.AGENT1, billId: await draft(f.actors.AGENT1, `ก${i}`, [top(String(100 + i), "100")]) })),
      ...Array.from({ length: 6 }, async (_, i) => ({ actor: f.actors.AGENT2, billId: await draft(f.actors.AGENT2, `ข${i}`, [top(String(200 + i), "100")]) })),
    ]);

    await Promise.allSettled(bills.map(({ actor, billId }) => confirmBill(actor, billId)));

    for (const agentId of [f.agents.agent1.id, f.agents.agent2.id]) {
      const rows = await prisma.bill.findMany({ where: { agentId, drawId: f.draw.id } });
      const committed = rows.filter((bill) => COUNTED.includes(bill.status));
      const sum = committed.reduce((total, bill) => total + bill.totalStake, 0n);
      expect(sum, `ยอดผูกพันของ ${agentId} = ${moneyDecimal(sum).toFixed(2)}`).toBeLessThanOrEqual(toSatang("250"));
      // คิวที่แถวงวดทำให้ตัดสินทีละใบ จึงต้องผ่านพอดีสองใบ น้อยกว่านั้นคือปฏิเสธทั้งที่วงเงินยังพอ
      expect(committed).toHaveLength(2);
      expect(rows.filter((bill) => !COUNTED.includes(bill.status)).every((bill) => bill.status === "DRAFT" && bill.billNumber === null)).toBe(true);
      expect(committed.map((bill) => bill.drawSequence).sort()).toEqual([1, 2]);
    }
    await assertLedgerConsistent("หลังยิงชนวงเงิน");
  });
});

describe("ยืนยันจำนวนมากแข่งกับการปิดงวด", () => {
  /*
   * lockDraw ปิดแถวงวดก่อนแตะบิล ส่วนการยืนยันแตะแถวงวดเป็นคำสั่งแรก ทั้งสองฝั่งจึงต่อคิว
   * ที่แถวเดียวกัน ถ้าลำดับนี้เพี้ยน บิลที่ยืนยันระหว่างนั้นจะค้างเป็น CONFIRMED ในงวดที่ปิดแล้ว
   * ซึ่งแปลว่าแก้หรือลบได้หลังปิดรับ และไม่ถูกนับตอนออกผล
   */
  test("20 บิลแข่งกับ lockDraw: ไม่มีบิล CONFIRMED ค้างในงวดที่ปิด และ audit นับบิลที่ล็อกตรง", async () => {
    await setNumberCap(null);
    const bills = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const actor = i % 2 === 0 ? f.actors.AGENT1 : f.actors.AGENT2;
      return { actor, billId: await draft(actor, `ปิดงวด ${i}`, [top("123", "10"), tod(i % 2 === 0 ? "321" : "213", "5")]) };
    }));

    const confirms = bills.map(({ actor, billId }) => confirmBill(actor, billId));
    const lock = lockDraw(f.draw.id, { actorId: f.users.admin.id, reason: "ทดสอบแข่งกับการยืนยัน" });
    const [lockResult] = await Promise.allSettled([lock, ...confirms]);
    expect(lockResult!.status).toBe("fulfilled");

    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("LOCKED");
    const rows = await prisma.bill.findMany({ where: { drawId: f.draw.id } });
    expect(rows.filter((bill) => bill.status === "CONFIRMED")).toEqual([]);
    const unexpected = rows.filter((bill) => !["LOCKED", "CANCELLED", "DRAFT"].includes(bill.status));
    expect(unexpected).toEqual([]);
    // บิลที่ล็อกต้องเป็นบิลที่ยืนยันสำเร็จครบชุด ส่วนบิลที่ไม่ได้ยืนยันต้องไม่มีเลขบิล
    expect(rows.filter((bill) => bill.status === "LOCKED" && bill.billNumber === null)).toEqual([]);
    expect(rows.filter((bill) => bill.status !== "LOCKED" && bill.billNumber !== null)).toEqual([]);

    const lockAudit = await prisma.auditEvent.findFirstOrThrow({ where: { entityType: "Draw", entityId: f.draw.id, action: "LOCK" } });
    expect((lockAudit.after as { billsLocked: number }).billsLocked).toBe(rows.filter((bill) => bill.status === "LOCKED").length);
    await assertLedgerConsistent("หลังปิดงวดระหว่างยืนยัน");
  });
});

describe("แก้บิลเดียวกันพร้อมกัน และแก้แข่งกับลบ", () => {
  /*
   * updateBillBeforeCutoff ยังเป็น interactive transaction ที่อ่านบิลโดยไม่ล็อกและไม่ตรวจ
   * writeToken ตอนเขียน (HANDOFF Phase 3 "Update Bill Items" ยังไม่ย้าย) สองคำขอบนบิลเดียวกัน
   * อ่านรายการชุดเก่าชุดเดียวกัน แล้วต่างคนต่างคืนยอดชุดเก่า
   *
   * ทั้งสองเทสพัง 3/3 รอบที่รัน และพังครบทั้ง 6 เลขในทุกรอบ (ไม่ใช่ flaky) แก้ได้ด้วยการย้าย
   * updateBillBeforeCutoff เป็น batch ที่จองบิลด้วย status + writeToken ที่อ่านมา ตามแผนใน HANDOFF
   */

  /*
   * ที่เห็นจริง: บิลยืนยันแล้ว 50 บาท สองคำขอแก้เป็น 30 และ 40 พร้อมกัน ทั้งคู่อ่านรายการ 50
   * คำขอแรกคืน 50 จอง 30 แล้ว commit คำขอที่สองรอล็อกแถว number_usage แล้วคืน 50 ซ้ำ (ทั้งที่
   * รายการตอนนั้นคือ 30) จอง 40 ยอดสะสม = 50 − 50 + 30 − 50 + 40 = 20 บาท แต่รายการจริงเป็น
   * 40 (หรือ 30 ถ้าอีกฝั่งชนะ) reconcile ได้ counter 2000 สตางค์ ต่อ actual 4000/3000 ทุกเลข
   * ผลคือเพดานรับเลขนั้นเพิ่มได้อีก 20 บาทเกินจริง — เพดานต่อเลขทะลุได้ด้วยการกดแก้ซ้อน
   */
  test.fails("[Phase 3 ยังไม่ย้าย] แก้บิลที่ยืนยันแล้วใบเดียวกันพร้อมกันสองคำขอ ยอดสะสมยังตรงกับรายการ", async () => {
    await setNumberCap("100");
    for (const number of ["123", "456", "789", "147", "258", "369"]) {
      const billId = await confirmed(f.actors.AGENT1, `แก้ซ้อน ${number}`, [top(number, "50")]);
      await Promise.allSettled([
        updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: `แก้ซ้อน ${number} ก`, items: [top(number, "30")] }),
        updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: `แก้ซ้อน ${number} ข`, items: [top(number, "40")] }),
      ]);
    }
    await assertLedgerConsistent("หลังแก้ซ้อน");
    await assertWithinCap("หลังแก้ซ้อน", toSatang("100"));
  });

  /*
   * ที่เห็นจริง: บิลยืนยันแล้ว 50 บาท แก้เป็น 30 พร้อมกับลบ batch ลบจองบิลสำเร็จ (CANCELLED)
   * และคืน 50 ระหว่างที่การแก้ยังอ่านข้อมูลอยู่ จากนั้นการแก้ซึ่งอ่านสถานะ CONFIRMED ไว้แล้วคืน 50
   * ซ้ำและจอง 30 ยอดสะสม = 50 − 50 − 50 + 30 = −20 บาท ขณะที่บิลถูกยกเลิก (ยอดจริง 0)
   * reconcile ได้ counter −2000 สตางค์ ต่อ actual 0 ทุกเลข — ยอดสะสมติดลบ เพดานจึงรับเกินอีก 20 บาท
   * การจองโทเคนของ batch ลบไม่ช่วย เพราะฝั่งแก้ไม่ตรวจสถานะหรือ writeToken ซ้ำตอนเขียน
   */
  test.fails("[Phase 3 ยังไม่ย้าย] แก้บิลแข่งกับลบบิลใบเดียวกัน ยอดสะสมยังตรงกับรายการ", async () => {
    await setNumberCap("100");
    for (const number of ["123", "456", "789", "147", "258", "369"]) {
      const billId = await confirmed(f.actors.AGENT1, `แก้แข่งลบ ${number}`, [top(number, "50")]);
      await Promise.allSettled([
        updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: `แก้แข่งลบ ${number}`, items: [top(number, "30")] }),
        softDeleteBillBeforeCutoff(f.actors.AGENT1, billId),
      ]);
    }
    await assertLedgerConsistent("หลังแก้แข่งลบ");
  });
});
