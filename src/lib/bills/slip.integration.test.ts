import { beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { toBangkokDateTimeLocal } from "@/lib/draws/schedule";
import { addRestriction } from "@/lib/draws/restrictions";
import { BillItemsRejectedError } from "@/lib/errors";
import { LAO_PRIZE_TYPES } from "@/lib/lao/rules";
import { createLaoDraws } from "@/lib/lao/service";
import { loadManagementDashboard } from "@/lib/dashboard/management";
import { getSlipBills, recentSlips } from "./slips";
import { addItemsToSlip, exportBetBills, getBill, listBetBills, placeBill, placeSlip, slipVersion, softDeleteBillBeforeCutoff } from "./service";
import { moneyDecimal, toRateE4, toSatang } from "@/lib/money";

/**
 * บิลเดียวหลายประเภทหวย: ผู้ใช้เห็นบิลเดียว (เลขบิลเดียว) ระบบเก็บบิลย่อยต่องวด
 */
let f: Fixtures;
let lao: string;
let laoSet: string;
let pt: Record<number, string>;

function nextWeekday(): string {
  const date = new Date(Date.now() + 7 * 86_400_000);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

beforeEach(async () => {
  f = await freshFixtures();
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
  pt = Object.fromEntries((await prisma.prizeType.findMany({ where: { organizationId: f.org.id, code: { gte: 100 } } })).map((row) => [row.code, row.id]));
  const { drawIds } = await createLaoDraws(f.actors.ADMIN, {
    drawDate: nextWeekday(),
    opensAt: toBangkokDateTimeLocal(new Date(Date.now() - 3_600_000)),
    cutoffAt: toBangkokDateTimeLocal(new Date(Date.now() + 3_600_000)),
    lotteryTypes: ["LAO", "LAO_SET"],
  });
  lao = drawIds[0]!;
  laoSet = drawIds[1]!;
});

const bet = (prizeTypeId: string, number: string, stake: string) => ({ prizeTypeId, number, stake });

describe("บิลเดียวหลายประเภทหวย", () => {
  test("หวยลาว + หวยลาวชุด: ได้เลขบิลเดียว เก็บแยกต่องวด ส่วนที่สองชี้ไปใบหลัก", async () => {
    const placed = await placeSlip(f.actors.AGENT1, {
      title: "ลูกค้าหลายหวย",
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10")] },
        { drawId: laoSet, items: [bet(pt[201]!, "1234", "30")] },
      ],
    });

    expect(placed.bills).toHaveLength(2);
    const bills = await prisma.bill.findMany({ where: { id: { in: placed.bills.map((row) => row.billId) } }, orderBy: { createdAt: "asc" } });
    const [primary, secondary] = bills;
    expect(primary!.drawId).toBe(lao);
    expect(secondary!.drawId).toBe(laoSet);
    expect(primary!.slipId).toBeNull();
    expect(secondary!.slipId).toBe(primary!.id);
    expect(placed.slipId).toBe(primary!.id);
    // เลขบิลที่ผู้ใช้เห็นเป็นเลขเดียวกัน ตัวนับเดินแค่ครั้งเดียว
    expect(primary!.drawSequence).toBe(1);
    expect(secondary!.drawSequence).toBe(1);
    expect(bills.every((bill) => bill.status === "CONFIRMED" && bill.title === "ลูกค้าหลายหวย")).toBe(true);
    // เลขภายในยังแยกตามประเภทหวย
    expect(primary!.billNumber).not.toBe(secondary!.billNumber);

    const next = await placeBill(f.actors.AGENT1, { drawId: lao, title: "ใบถัดไป", items: [bet(pt[101]!, "456", "10")] });
    expect(next.drawSequence).toBe(2);
  });

  test("หวยรัฐบาล + หวยลาว ในบิลเดียว", async () => {
    const placed = await placeSlip(f.actors.AGENT1, {
      title: "รัฐบาลกับลาว",
      parts: [
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "777", "20")] },
        { drawId: lao, items: [bet(pt[101]!, "777", "20")] },
      ],
    });
    const bills = await prisma.bill.findMany({ where: { id: { in: placed.bills.map((row) => row.billId) } } });
    expect(new Set(bills.map((bill) => bill.drawSequence))).toEqual(new Set([1]));
    expect(bills.map((bill) => moneyDecimal(bill.totalStake).toFixed(2)).sort()).toEqual(["20.00", "20.00"]);
  });

  test("บิลหลายงวดใช้เลขเดียวกัน และบิลถัดไปของแต่ละงวดเดินเลขต่อ", async () => {
    for (let index = 0; index < 3; index += 1) {
      await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: `ไทย ${index}`, items: [bet(f.prizeTypes.threeTop.id, "123", "10")] });
    }
    const laoOnly = await placeBill(f.actors.AGENT1, { drawId: lao, title: "ลาว 1", items: [bet(pt[101]!, "123", "10")] });
    expect(laoOnly.drawSequence).toBe(1);

    const mixed = await placeSlip(f.actors.AGENT1, {
      title: "ไทยกับลาว",
      parts: [
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "456", "10")] },
        { drawId: lao, items: [bet(pt[101]!, "456", "10")] },
      ],
    });
    const mixedRows = await prisma.bill.findMany({ where: { id: { in: mixed.bills.map((part) => part.billId) } }, select: { drawSequence: true } });
    expect(new Set(mixedRows.map((part) => part.drawSequence))).toEqual(new Set([4]));

    const nextThai = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ไทยถัดไป", items: [bet(f.prizeTypes.threeTop.id, "789", "10")] });
    const nextLao = await placeBill(f.actors.AGENT1, { drawId: lao, title: "ลาวถัดไป", items: [bet(pt[101]!, "789", "10")] });
    const otherAgent = await placeBill(f.actors.AGENT2, { drawId: lao, title: "Agent อื่น", items: [bet(pt[101]!, "789", "10")] });
    expect([nextThai.drawSequence, nextLao.drawSequence, otherAgent.drawSequence]).toEqual([5, 5, 1]);
  });

  test("หวยรัฐบาล + หวยลาว + หวยลาวชุด อยู่ในบิลเดียวและเลขบิลเดียวกัน", async () => {
    const placed = await placeSlip(f.actors.AGENT1, {
      title: "ครบทุกประเภทหวย",
      parts: [
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "789", "20")] },
        { drawId: lao, items: [bet(pt[101]!, "789", "20")] },
        { drawId: laoSet, items: [bet(pt[201]!, "6789", "30")] },
      ],
    });

    expect(placed.bills).toHaveLength(3);
    const bills = await prisma.bill.findMany({
      where: { id: { in: placed.bills.map((row) => row.billId) } },
      orderBy: { createdAt: "asc" },
      include: { draw: { select: { lotteryType: true } } },
    });
    expect(new Set(bills.map((bill) => bill.draw.lotteryType))).toEqual(new Set(["THAI_GOVERNMENT", "LAO", "LAO_SET"]));
    expect(new Set(bills.map((bill) => bill.drawSequence))).toEqual(new Set([1]));
    expect(bills[0]!.slipId).toBeNull();
    expect(bills.slice(1).every((bill) => bill.slipId === bills[0]!.id)).toBe(true);
    expect(bills.reduce((sum, bill) => sum + Number(moneyDecimal(bill.totalStake)), 0)).toBe(70);

    const history = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 5 });
    expect(history.total).toBe(1);
    expect(history.counts.ALL).toBe(1);
    expect(history.bills).toHaveLength(1);
    expect(history.bills[0]!.id).toBe(placed.slipId);
    expect(history.bills[0]!.parts).toHaveLength(3);
    expect(new Set(history.bills[0]!.parts.map((part) => part.draw.lotteryType))).toEqual(new Set(["THAI_GOVERNMENT", "LAO", "LAO_SET"]));
    expect(history.bills[0]!.totalStake.toFixed(2)).toBe("70.00");
    expect(history.bills[0]!._count.items).toBe(3);
    const exported = await exportBetBills(f.actors.AGENT1, { tab: "ALL" });
    expect(exported).toHaveLength(1);
    expect(exported[0]!.parts).toHaveLength(3);

    const thaiOnly = await listBetBills(f.actors.AGENT1, { tab: "ALL", lotteryType: "THAI_GOVERNMENT" });
    expect(thaiOnly.total).toBe(1);
    expect(thaiOnly.bills[0]!.parts).toHaveLength(3);
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ใบถัดไป", items: [bet(f.prizeTypes.threeTop.id, "456", "10")] });
    const pageOne = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 1, pageSize: 1 });
    const pageTwo = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 2, pageSize: 1 });
    expect(pageOne.total).toBe(2);
    expect(pageOne.pageCount).toBe(2);
    expect(pageOne.bills[0]!.id).not.toBe(pageTwo.bills[0]!.id);

    await prisma.bill.update({ where: { id: bills[0]!.id }, data: { status: "SETTLED", totalPayout: toSatang("100")} });
    const wonHistory = await listBetBills(f.actors.AGENT1, { tab: "WON" });
    expect(wonHistory.total).toBe(1);
    expect(wonHistory.bills[0]!.id).toBe(placed.slipId);
    expect(wonHistory.bills[0]!.totalPayout.toFixed(2)).toBe("100.00");
    expect(wonHistory.bills[0]!.parts).toHaveLength(3);
  });

  test("ประเภทรางวัลต้องตรงกับงวดของส่วนนั้น ใส่รางวัลหวยลาวในงวดหวยรัฐบาลไม่ได้", async () => {
    await expect(placeSlip(f.actors.AGENT1, {
      title: "ผิดงวด",
      parts: [{ drawId: f.draw.id, items: [bet(pt[101]!, "123", "10")] }],
    })).rejects.toThrow();
    expect(await prisma.bill.count()).toBe(0);
  });

  test("เลขเต็มในส่วนใดส่วนหนึ่ง: ทั้งบิลไม่ถูกสร้าง และบอกเลขที่รับไม่ได้", async () => {
    await addRestriction(f.actors.ADMIN, { drawId: laoSet, prizeTypeId: pt[201]!, number: "9999", kind: "CLOSED" });
    const error = await placeSlip(f.actors.AGENT1, {
      title: "ลูกค้า",
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10")] },
        { drawId: laoSet, items: [bet(pt[201]!, "9999", "30")] },
      ],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BillItemsRejectedError);
    expect((error as BillItemsRejectedError).rejected).toEqual([expect.objectContaining({ prizeTypeId: pt[201], number: "9999" })]);
    expect(await prisma.bill.count()).toBe(0);
    // ไม่มีการออกเลขบิลค้างไว้ บิลถัดไปยังเป็นบิล 1
    const next = await placeBill(f.actors.AGENT1, { drawId: lao, title: "ใบถัดไป", items: [bet(pt[101]!, "456", "10")] });
    expect(next.drawSequence).toBe(1);
  });

  test("ส่งซ้ำด้วยรหัสเดิมได้บิลเดิมทุกส่วน ไม่สร้างเพิ่ม", async () => {
    const input = {
      title: "กดซ้ำ",
      submissionKey: "slip-key-0123456789abcdef",
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10")] },
        { drawId: laoSet, items: [bet(pt[201]!, "1234", "30")] },
      ],
    };
    const first = await placeSlip(f.actors.AGENT1, input);
    const again = await placeSlip(f.actors.AGENT1, input);

    expect(again.duplicate).toBe(true);
    expect(again.bills.map((row) => row.billId)).toEqual(first.bills.map((row) => row.billId));
    expect(again.slipId).toBe(first.slipId);
    expect(await prisma.bill.count()).toBe(2);
  });
});

describe("หน้าที่แสดงบิลนับบิลหลายประเภทหวยเป็นใบเดียว", () => {
  const threeLotteries = (title: string) => placeSlip(f.actors.AGENT1, {
    title,
    parts: [
      { drawId: lao, items: [bet(pt[101]!, "123", "10")] },
      { drawId: laoSet, items: [bet(pt[201]!, "1234", "30")] },
      { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "456", "20"), bet(f.prizeTypes.threeTop.id, "456", "20")] },
    ],
  });
  const agentScope = () => ({ organizationId: f.org.id, agentId: f.agents.agent1.id });

  test("บิลล่าสุดได้หนึ่งแถวต่อหนึ่งใบ ยอดและจำนวนรายการรวมทุกประเภท แม้กรองงวดเดียว", async () => {
    const mixed = await threeLotteries("ไทยลาวรวมกัน");
    await placeSlip(f.actors.AGENT1, { title: "ลาวอย่างเดียว", parts: [{ drawId: lao, items: [bet(pt[101]!, "999", "5")] }] });

    const slips = await recentSlips(f.org.id, agentScope(), 5);
    expect(slips.map((slip) => slip.title)).toEqual(["ลาวอย่างเดียว", "ไทยลาวรวมกัน"]);
    expect(slips[1]).toMatchObject({ id: mixed.slipId, drawSequence: 1, status: "CONFIRMED", totalStake: 8000n, _count: { items: 4 } });
    expect(slips[1]!.parts.map((part) => part.draw.lotteryType)).toEqual(["THAI_GOVERNMENT", "LAO", "LAO_SET"]);

    // งวดหวยลาวชุดอยู่ในส่วนรองของบิล ต้องได้ทั้งใบและลิงก์ไปใบหลัก
    const byDraw = await recentSlips(f.org.id, { ...agentScope(), drawId: laoSet }, 5);
    expect(byDraw.map((slip) => [slip.id, slip.totalStake])).toEqual([[mixed.slipId, 8000n]]);
  });

  test("ขอกี่ใบได้เท่านั้น แม้ทุกใบมีครบสามประเภท", async () => {
    for (let index = 0; index < 4; index += 1) await threeLotteries(`ใบที่ ${index}`);
    expect((await recentSlips(f.org.id, agentScope(), 3)).map((slip) => slip.title)).toEqual(["ใบที่ 3", "ใบที่ 2", "ใบที่ 1"]);
    const dashboard = await loadManagementDashboard(f.actors.OWNER, {});
    expect(dashboard.recentBills.map((bill) => bill.parts.length)).toEqual([3, 3, 3, 3]);
  });

  test("สถานะทั้งใบคือส่วนที่คืบหน้าน้อยสุด ส่วนที่ลบแล้วไม่นับยอด", async () => {
    const mixed = await threeLotteries("สถานะต่างกัน");
    const partOf = (drawId: string) => mixed.bills.find((bill) => bill.drawId === drawId)!.billId;
    await prisma.bill.update({ where: { id: partOf(lao) }, data: { status: "SETTLED" } });
    await prisma.bill.update({ where: { id: partOf(laoSet) }, data: { status: "CANCELLED" } });
    const [slip] = await recentSlips(f.org.id, agentScope(), 5);
    expect(slip).toMatchObject({ status: "CONFIRMED", totalStake: 5000n, _count: { items: 3 } });

    // ลบทั้งใบ: ยังแสดงยอดเดิมไว้ดูย้อนหลัง
    await prisma.bill.updateMany({ where: { organizationId: f.org.id }, data: { status: "CANCELLED" } });
    expect((await recentSlips(f.org.id, agentScope(), 5))[0]).toMatchObject({ status: "CANCELLED", totalStake: 8000n });
  });

  test("ใบพิมพ์ได้ครบทุกประเภทไม่ว่าเปิดจากส่วนไหน และ Agent อื่นเปิดไม่ได้", async () => {
    const mixed = await threeLotteries("พิมพ์รวม");
    for (const { billId } of mixed.bills) {
      const slip = await getSlipBills(f.actors.AGENT1, billId);
      expect(slip.primaryId).toBe(mixed.slipId);
      expect(slip.parts.map((part) => [part.draw.lotteryType, part.items.length])).toEqual([["THAI_GOVERNMENT", 2], ["LAO", 1], ["LAO_SET", 1]]);
      await expect(getSlipBills(f.actors.AGENT2, billId)).rejects.toThrow("ไม่พบบิล");
    }
  });
});

describe("เพิ่มรายการเข้าบิลเดิมได้ทุกประเภทหวย", () => {
  const partsOf = async (billId: string) => (await getSlipBills(f.actors.OWNER, billId)).parts;
  const usage = (drawId: string) => prisma.numberUsage.findMany({ where: { drawId } });

  test("บิลหวยลาว เพิ่มไทยและลาวชุด: รวมเป็นใบเดียวเลขบิลเดิม แม้งวดไทยมีบิลเลขเดียวกันอยู่แล้ว", async () => {
    const thaiOnly = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "คนอื่น", items: [bet(f.prizeTypes.threeTop.id, "011", "10")] });
    const { billId, drawSequence } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    expect(drawSequence).toBe(thaiOnly.drawSequence);

    await addItemsToSlip(f.actors.AGENT1, billId, {
      title: "มิ้ว",
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10"), bet(pt[101]!, "456", "20")] },
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "15")] },
        { drawId: laoSet, items: [{ ...bet(pt[201]!, "1234", "30"), quantity: 2 }] },
      ],
    });

    const parts = await partsOf(billId);
    expect(parts.map((part) => [part.draw.lotteryType, part.items.length, part.totalStake, part.status, part.drawSequence, part.title])).toEqual([
      ["THAI_GOVERNMENT", 1, 1_500n, "CONFIRMED", drawSequence, "มิ้ว"],
      ["LAO", 2, 3_000n, "CONFIRMED", drawSequence, "มิ้ว"],
      ["LAO_SET", 1, 6_000n, "CONFIRMED", drawSequence, "มิ้ว"],
    ]);
    expect(parts.filter((part) => part.id !== billId).every((part) => part.slipId === billId)).toBe(true);
    // อัตราจ่ายและยอดต่อเลขถูกบันทึกเหมือนบิลปกติ
    expect(parts[0]!.items[0]!.payoutRateSnapshot).toBeGreaterThan(0n);
    expect((await usage(laoSet)).map((row) => row.usedStake)).toEqual([6_000n]);

    const listed = await listBetBills(f.actors.AGENT1, { tab: "ALL" });
    expect(listed.bills).toHaveLength(2);
    expect(listed.bills.find((bill) => bill.id === billId)?.parts).toHaveLength(3);
    // บิลใหม่ของงวดไทยได้เลขถัดไป ไม่ซ้ำ
    const next = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ถัดไป", items: [bet(f.prizeTypes.threeTop.id, "012", "10")] });
    expect(next.drawSequence).toBe(drawSequence + 1);
  });

  test("เลขบิลสูงกว่าตัวนับของงวดที่เพิ่ม: บิลใหม่ของงวดนั้นต่อจากเลขของบิลนี้", async () => {
    for (const number of ["001", "002"]) await placeBill(f.actors.AGENT1, { drawId: lao, title: "ก่อนหน้า", items: [bet(pt[101]!, number, "10")] });
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    await addItemsToSlip(f.actors.AGENT1, billId, {
      title: "มิ้ว",
      parts: [{ drawId: lao, items: [bet(pt[101]!, "123", "10")] }, { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "10")] }],
    });
    const next = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ถัดไป", items: [bet(f.prizeTypes.threeTop.id, "012", "10")] });
    expect(next.drawSequence).toBe(4);
  });

  test("ส่งซ้ำและส่งพร้อมกันได้ผลครั้งเดียว ยอดต่อเลขไม่ซ้ำ", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    const request = {
      title: "มิ้ว",
      version: slipVersion(await partsOf(billId)),
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10"), bet(pt[101]!, "456", "20")] },
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "15")] },
      ],
    };
    await Promise.all([1, 2, 3].map(() => addItemsToSlip(f.actors.AGENT1, billId, request)));
    await addItemsToSlip(f.actors.AGENT1, billId, request);
    expect((await partsOf(billId)).map((part) => part.items.length)).toEqual([1, 2]);
    expect((await usage(f.draw.id)).map((row) => row.usedStake)).toEqual([1_500n]);
    expect((await usage(lao)).reduce((sum, row) => sum + row.usedStake, 0n)).toBe(3_000n);
  });

  test("เลขเต็มในประเภทใหม่: ไม่มีส่วนใดถูกบันทึก ทั้งแบบตรวจเจอก่อนและแบบชนตอนเขียน", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: toSatang(new Prisma.Decimal(20)) } });
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    const add = (stake: string) => addItemsToSlip(f.actors.AGENT1, billId, {
      title: "มิ้ว",
      parts: [
        { drawId: lao, items: [bet(pt[101]!, "123", "10"), bet(pt[101]!, "456", "20")] },
        { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", stake)] },
      ],
    });
    const error = await add("30").catch((caught) => caught);
    expect(error).toBeInstanceOf(BillItemsRejectedError);
    expect(error.rejected[0]).toMatchObject({ number: "025" });
    expect((await partsOf(billId)).map((part) => part.items.length)).toEqual([1]);
    expect((await usage(lao)).filter((row) => row.usedStake > 0n)).toHaveLength(1);

    // แข่งกับบิลอื่นที่จองเลขเดียวกัน รวมกันต้องไม่เกินเพดาน และฝ่ายที่แพ้ไม่ทิ้งรายการหวยลาวค้าง
    const results = await Promise.allSettled([
      add("15"),
      placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "คู่แข่ง", items: [bet(f.prizeTypes.threeTop.id, "025", "15")] }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const lost = results[0]!.status === "rejected";
    expect((await partsOf(billId)).map((part) => part.items.length)).toEqual(lost ? [1] : [1, 2]);
    expect((await usage(f.draw.id)).reduce((sum, row) => sum + row.usedStake, 0n)).toBe(1_500n);
  });

  test("ประเภทที่ปิดรับแล้วคงเดิม ยังเพิ่มประเภทที่เปิดอยู่ได้ แต่แก้ส่วนที่ปิดไม่ได้", async () => {
    const placed = await placeSlip(f.actors.AGENT1, {
      title: "มิ้ว",
      parts: [{ drawId: lao, items: [bet(pt[101]!, "123", "10")] }, { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "10")] }],
    });
    const billId = placed.bills[0]!.billId;
    await prisma.draw.update({ where: { id: lao }, data: { cutoffAt: new Date(Date.now() - 1_000) } });
    const thai = { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "10"), bet(f.prizeTypes.threeTop.id, "026", "10")] };

    await expect(addItemsToSlip(f.actors.AGENT1, billId, {
      title: "มิ้ว", parts: [thai, { drawId: lao, items: [bet(pt[101]!, "123", "10"), bet(pt[101]!, "124", "10")] }],
    })).rejects.toThrow("ยังเปิดรับ");
    await expect(addItemsToSlip(f.actors.AGENT1, billId, { title: "ชื่อใหม่", parts: [thai] })).rejects.toThrow("เปลี่ยนชื่อลูกค้าไม่ได้");
    expect((await partsOf(billId)).map((part) => part.items.length)).toEqual([1, 1]);

    await addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", parts: [thai, { drawId: laoSet, items: [bet(pt[201]!, "1234", "30")] }] });
    expect((await partsOf(billId)).map((part) => part.items.length)).toEqual([2, 1, 1]);

    await prisma.draw.updateMany({ data: { cutoffAt: new Date(Date.now() - 1_000) } });
    await expect(addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", parts: [thai] })).rejects.toThrow("ปิดรับแล้ว");
  });

  test("ปฏิเสธ: บิลของ Agent อื่น รายการเดิมหาย หน้าเก่า งวดอื่นของประเภทเดิม และงวดที่ปิดรับ", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    const laoItems = { drawId: lao, items: [bet(pt[101]!, "123", "10")] };
    const thai = { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "10")] };
    const version = slipVersion(await partsOf(billId));

    await expect(addItemsToSlip(f.actors.AGENT2, billId, { title: "มิ้ว", parts: [laoItems, thai] })).rejects.toThrow("ไม่พบบิล");
    await expect(addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", parts: [thai] })).rejects.toThrow("หายไป");

    const { drawIds } = await createLaoDraws(f.actors.ADMIN, {
      drawDate: new Date(new Date(nextWeekday()).getTime() + 14 * 86_400_000).toISOString().slice(0, 10),
      opensAt: toBangkokDateTimeLocal(new Date(Date.now() - 3_600_000)),
      cutoffAt: toBangkokDateTimeLocal(new Date(Date.now() + 3_600_000)),
      lotteryTypes: ["LAO"],
    });
    await expect(addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", parts: [laoItems, { drawId: drawIds[0]!, items: laoItems.items }] })).rejects.toThrow("งวดอื่นอยู่แล้ว");

    await addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", version, parts: [{ drawId: lao, items: [...laoItems.items, bet(pt[101]!, "456", "10")] }] });
    // อีกหน้าหนึ่งที่เปิดค้างไว้ก่อนหน้านี้ ต้องไม่ทับเลข 456
    await expect(addItemsToSlip(f.actors.AGENT1, billId, { title: "มิ้ว", version, parts: [{ drawId: lao, items: [...laoItems.items, bet(pt[101]!, "789", "10")] }] })).rejects.toThrow("โหลดหน้าใหม่");
    expect((await getBill(f.actors.AGENT1, billId)).items.map((item) => item.number)).toEqual(["123", "456"]);

    await prisma.draw.update({ where: { id: f.draw.id }, data: { cutoffAt: new Date(Date.now() - 1_000) } });
    await expect(addItemsToSlip(f.actors.AGENT1, billId, {
      title: "มิ้ว", parts: [{ drawId: lao, items: [...laoItems.items, bet(pt[101]!, "456", "10")] }, thai],
    })).rejects.toThrow("หมดเวลา");
    expect(await partsOf(billId)).toHaveLength(1);
  });

  test("ลบประเภทที่เพิ่มแล้วเพิ่มใหม่ได้ และเจ้าของเพิ่มให้บิลของ Agent ได้", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: lao, title: "มิ้ว", items: [bet(pt[101]!, "123", "10")] });
    const request = {
      title: "มิ้ว",
      parts: [{ drawId: lao, items: [bet(pt[101]!, "123", "10")] }, { drawId: f.draw.id, items: [bet(f.prizeTypes.threeTop.id, "025", "10")] }],
    };
    for (let round = 0; round < 3; round += 1) {
      await addItemsToSlip(f.actors.OWNER, billId, request);
      const active = (await partsOf(billId)).filter((part) => part.status !== "CANCELLED");
      expect(active.map((part) => [part.draw.lotteryType, part.agentId])).toEqual([["THAI_GOVERNMENT", f.agents.agent1.id], ["LAO", f.agents.agent1.id]]);
      await softDeleteBillBeforeCutoff(f.actors.OWNER, active[0]!.id);
    }
    expect((await usage(f.draw.id)).every((row) => row.usedStake === 0n)).toBe(true);
  });
});
