import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { confirmBill, createDraftBill, replaceDraftItems } from "@/lib/bills/service";
import { lockDrawManually } from "@/lib/draws/service";
import { approveResult, enterResult } from "@/lib/results/service";
import { calculateSettlement } from "@/lib/settlement/service";
import { byAgent, byDraw, byPrizeType, chartMatrix, drawSummary, searchBills } from "@/lib/reports/service";
import { getAgentReport, getSimpleAgentReport } from "@/lib/reports/agent-report";
import { moneyDecimal, sumMoney, toRateE4, toSatang } from "@/lib/money";
import { loadWinningBillsReport } from "@/lib/reports/winning-bills";
import { loadAccountingReport } from "@/lib/reports/accounting";
import { parseAccountingQuery } from "@/lib/reports/accounting-period";
import { parseWinningBillsQuery } from "@/lib/reports/winning-bills-query";

/**
 * รายงานต้องตรงกับ Settlement เสมอ
 *
 * ถ้าวันหนึ่งใครแยกการคำนวณของรายงานออกจาก Settlement ตัวเลขจะเริ่มเพี้ยน
 * test ชุดนี้คือสิ่งที่จับได้
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function settledDraw() {
  const { threeTop, threeTod } = f.prizeTypes;

  const b1 = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "A1 บิลหนึ่ง" });
  await replaceDraftItems(f.actors.AGENT1, b1.billId, [
    { prizeTypeId: threeTop.id, number: "123", stake: "100" },
    { prizeTypeId: threeTod.id, number: "999", stake: "60" },
  ]);
  await confirmBill(f.actors.AGENT1, b1.billId);

  const b2 = await createDraftBill(f.actors.AGENT2, { drawId: f.draw.id, title: "A2 บิลหนึ่ง" });
  await replaceDraftItems(f.actors.AGENT2, b2.billId, [
    { prizeTypeId: threeTop.id, number: "777", stake: "40" },
  ]);
  await confirmBill(f.actors.AGENT2, b2.billId);

  await lockDrawManually(f.actors.ADMIN, f.draw.id);

  for (const v of [
    { prizeTypeId: threeTop.id, value: "123" },
    { prizeTypeId: threeTod.id, value: "123" },
  ]) {
    await enterResult(f.actors.ADMIN, { drawId: f.draw.id, ...v });
  }
  for (const d of await prisma.result.findMany({ where: { drawId: f.draw.id, status: "DRAFT" } })) {
    await approveResult(f.actors.ADMIN, d.id);
  }

  return calculateSettlement(f.actors.ADMIN, f.draw.id);
}

describe("รายงานตรงกับ Settlement", () => {
  test("Dashboard ตรงกับผลรวมของ Settlement ทุกช่อง", async () => {
    const previews = await settledDraw();
    const summary = await drawSummary(f.actors.OWNER, f.draw.id);

    expect(summary.gross.equals(sumMoney(previews.map((p) => p.gross)))).toBe(true);
    expect(summary.payout.equals(sumMoney(previews.map((p) => p.payout)))).toBe(true);
    expect(summary.commission.equals(sumMoney(previews.map((p) => p.commission)))).toBe(true);
    expect(summary.net.equals(sumMoney(previews.map((p) => p.net)))).toBe(true);
    expect(summary.pendingSettlement).toBe(false);
  });

  test("รายงานแยก Agent ตรงกับ Settlement รายราย", async () => {
    const previews = await settledDraw();
    const rows = await byAgent(f.actors.OWNER, f.draw.id);

    const bySettlement = new Map(previews.map((p) => [p.agentCode, p]));
    expect(rows).toHaveLength(previews.length);

    for (const row of rows) {
      const settlement = bySettlement.get(row.agentCode)!;
      expect(row.gross.equals(settlement.gross)).toBe(true);
      expect(row.payout.equals(settlement.payout)).toBe(true);
      expect(row.commission.equals(settlement.commission)).toBe(true);
      expect(row.net.equals(settlement.net)).toBe(true);
    }
  });

  test("ผลรวมแยกตามรางวัลตรงกับยอดรวมของรอบ", async () => {
    await settledDraw();
    const summary = await drawSummary(f.actors.OWNER, f.draw.id);
    const prizes = await byPrizeType(f.actors.OWNER, f.draw.id);

    expect(sumMoney(prizes.map((p) => p.gross)).equals(summary.gross)).toBe(true);
    expect(sumMoney(prizes.map((p) => p.payout)).equals(summary.payout)).toBe(true);
    expect(prizes.reduce((n, p) => n + p.itemCount, 0)).toBe(summary.itemCount);
  });

  test("ข้อมูลกราฟรายงวดตรงกับตัวเลขสรุป", async () => {
    await settledDraw();
    const summary = await drawSummary(f.actors.OWNER, f.draw.id);
    const rows = await byDraw(f.actors.OWNER, f.draw.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.gross.equals(summary.gross)).toBe(true);
    expect(rows[0]!.payout.equals(summary.payout)).toBe(true);
    expect(rows[0]!.commission.equals(summary.commission)).toBe(true);
    expect(rows[0]!.net.equals(summary.net)).toBe(true);
    expect(rows[0]!.itemCount).toBe(summary.itemCount);
  });

  test("นับจำนวนผู้ถูกรางวัลต่อประเภทได้ถูกต้อง", async () => {
    await settledDraw();
    const prizes = await byPrizeType(f.actors.OWNER, f.draw.id);
    const byCode = new Map(prizes.map((p) => [p.code, p]));

    // 3 ตัวบน: A1 แทง 123 ถูก · A2 แทง 777 ไม่ถูก
    expect(byCode.get(1)!.itemCount).toBe(2);
    expect(byCode.get(1)!.winnerCount).toBe(1);

    // 3 ตัวโต๊ด: A1 แทง 999 ไม่ใช่โต๊ดของ 123
    expect(byCode.get(2)!.winnerCount).toBe(0);
  });

  test("Agent เห็นรายงานรายงวดและเฉพาะบิลถูกรางวัลของตนเอง", async () => {
    await settledDraw();

    const report = await getAgentReport(f.actors.AGENT1, { drawId: f.draw.id, view: "winners" });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ drawId: f.draw.id, billCount: 1, winnerCount: 1 });
    expect(report.rows[0]!.commission?.greaterThan(0)).toBe(true);
    expect(report.bills).toHaveLength(1);
    expect(report.bills[0]).toMatchObject({ title: "A1 บิลหนึ่ง" });
    expect(moneyDecimal(report.bills[0]!.totalPayout).greaterThan(0)).toBe(true);

    const otherAgent = await getAgentReport(f.actors.AGENT2, { drawId: f.draw.id, view: "winners" });
    expect(otherAgent.bills).toHaveLength(0);
  });

  test("หน้าบิลถูกรางวัลแสดง Agent เลข ประเภทรางวัล ยอดจ่าย และค่าคอมครบ", async () => {
    await settledDraw();
    const report = await loadWinningBillsReport(f.actors.OWNER, parseWinningBillsQuery({ draws: f.draw.id }));

    expect(report.totalBills).toBe(1);
    expect(report.totals.payout).toBeGreaterThan(0);
    expect(report.totals.commission).toBeGreaterThan(0);
    expect(report.agents).toHaveLength(1);
    expect(report.agents[0]).toMatchObject({ code: f.agents.agent1.code, billCount: 1 });
    expect(report.agents[0]!.bills[0]!.prizes).toEqual(expect.arrayContaining([
      expect.objectContaining({ number: "123", label: f.prizeTypes.threeTop.name }),
    ]));
  });

  test("รายงาน Agent แสดงยอดขาย จ่ายรางวัล ค่าคอม และบิลถูกรางวัลของตน", async () => {
    await settledDraw();

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    expect(report.rounds).toHaveLength(1);
    const round = report.rounds.find((item) => item.drawId === f.draw.id);
    expect(round).toMatchObject({ billCount: 1, winnerCount: 1, commissionFinal: true });
    expect(round?.gross.greaterThan(0)).toBe(true);
    expect(round?.payout.greaterThan(0)).toBe(true);
    expect(round?.commission.greaterThan(0)).toBe(true);
    expect(report.totals.gross.equals(round!.gross)).toBe(true);
    expect(report.totals.payout.equals(round!.payout)).toBe(true);
    expect(report.totals.commission.equals(round!.commission)).toBe(true);
    expect(report.selectedDrawId).toBe("");
    expect(report.winners).toHaveLength(1);
    expect(report.winners[0]).toMatchObject({ title: "A1 บิลหนึ่ง" });

    const won = await getSimpleAgentReport(f.actors.AGENT1, f.draw.id, "WON");
    expect(won.billHistory.counts).toMatchObject({ all: 1, won: 1, lost: 0, pending: 0 });
    expect(won.billHistory.rows).toHaveLength(1);
    expect(won.billHistory.rows[0]).toMatchObject({ title: "A1 บิลหนึ่ง", status: "SETTLED" });
    const lost = await getSimpleAgentReport(f.actors.AGENT1, f.draw.id, "LOST");
    expect(lost.billHistory.rows).toHaveLength(0);

    const selected = await getSimpleAgentReport(f.actors.AGENT1, f.draw.id);
    expect(selected.selectedDrawId).toBe(f.draw.id);
    expect(selected.rounds[0]?.drawId).toBe(f.draw.id);
    expect(selected.drawOptions.some((draw) => draw.id === f.draw.id)).toBe(true);
  });

  test("ตัวกรองประเภท งวด และช่วงวันที่ใช้กับยอดรวมและรายการบิลชุดเดียวกัน", async () => {
    await settledDraw();
    const laoDay = new Date(f.draw.drawDate!.getTime() + 32 * 86_400_000).toISOString().slice(0, 10);
    const laoDraw = await prisma.draw.create({
      data: {
        organizationId: f.org.id, name: "งวดลาวทดสอบ", lotteryType: "LAO", drawDate: new Date(`${laoDay}T00:00:00.000Z`),
        opensAt: new Date(`${laoDay}T00:00:00.000Z`), cutoffAt: new Date(`${laoDay}T12:00:00.000Z`), status: "CLOSED",
      },
    });
    await prisma.bill.create({
      data: {
        organizationId: f.org.id, agentId: f.agents.agent1.id, drawId: laoDraw.id,
        billNumber: "AGENT-LAO-001", title: "บิลลาว", status: "SETTLED", totalStake: toSatang("50"), totalPayout: toSatang("5"),
        createdById: f.users.agentUser1.id, confirmedAt: new Date(),
      },
    });
    await prisma.settlement.create({
      data: {
        organizationId: f.org.id, drawId: laoDraw.id, agentId: f.agents.agent1.id,
        gross: toSatang("50"), payout: toSatang("5"), commission: toSatang("10"), net: toSatang("35"), commissionRateSnapshot: toRateE4("20"), status: "APPROVED",
      },
    });

    const all = await getSimpleAgentReport(f.actors.AGENT1);
    expect(all.rounds).toHaveLength(2);
    expect(all.billHistory.counts.all).toBe(2);
    expect(all.totals.gross.equals(all.rounds[0]!.gross.plus(all.rounds[1]!.gross))).toBe(true);
    expect(all.totals.payout.equals(all.rounds[0]!.payout.plus(all.rounds[1]!.payout))).toBe(true);
    expect(all.totals.commission.equals(all.rounds[0]!.commission.plus(all.rounds[1]!.commission))).toBe(true);

    const thai = await getSimpleAgentReport(f.actors.AGENT1, undefined, "ALL", 1, { lottery: "THAI_GOVERNMENT" });
    expect(thai.rounds).toHaveLength(1);
    expect(thai.billHistory.rows[0]?.title).toBe("A1 บิลหนึ่ง");
    const lao = await getSimpleAgentReport(f.actors.AGENT1, undefined, "ALL", 1, { lottery: "LAO_COMBINED", dateFrom: laoDay, dateTo: laoDay });
    expect(lao.rounds).toHaveLength(1);
    expect(lao.totals.gross.toFixed(2)).toBe("50.00");
    expect(lao.totals.payout.toFixed(2)).toBe("5.00");
    expect(lao.totals.commission.toFixed(2)).toBe("10.00");
    expect(lao.billHistory.rows.map((bill) => bill.title)).toEqual(["บิลลาว"]);
    const selected = await getSimpleAgentReport(f.actors.AGENT1, laoDraw.id);
    expect(selected.selectedDrawId).toBe(laoDraw.id);
    expect(selected.billHistory.counts.all).toBe(1);
  });

  test("ตัวกรองทุกรอบรวมยอดและ Settlement ของ Agent จากหลายรอบ", async () => {
    await settledDraw();
    const firstSummary = await drawSummary(f.actors.OWNER, f.draw.id);
    const secondDraw = await prisma.draw.create({
      data: {
        organizationId: f.org.id,
        name: "งวดทดสอบรอบสอง",
        opensAt: new Date("2026-01-01T00:00:00.000Z"),
        cutoffAt: new Date("2026-01-02T00:00:00.000Z"),
        status: "CLOSED",
      },
    });
    await prisma.bill.create({
      data: {
        organizationId: f.org.id,
        agentId: f.agents.agent1.id,
        drawId: secondDraw.id,
        billNumber: "ALL-SECOND-001",
        title: "ลูกค้ารอบสอง",
        status: "SETTLED",
        totalStake: toSatang("50"),
        totalPayout: toSatang("5"),
        createdById: f.users.agentUser1.id,
        confirmedAt: new Date(),
      },
    });
    await prisma.settlement.create({
      data: {
        organizationId: f.org.id,
        drawId: secondDraw.id,
        agentId: f.agents.agent1.id,
        gross: toSatang("50"),
        payout: toSatang("5"),
        commission: toSatang("10"),
        net: toSatang("35"),
        commissionRateSnapshot: toRateE4("20"),
        status: "APPROVED",
      },
    });

    const summary = await drawSummary(f.actors.OWNER);
    const agents = await byAgent(f.actors.OWNER);
    const agent1 = agents.find((row) => row.agentId === f.agents.agent1.id)!;

    expect(summary.drawId).toBe("all");
    expect(summary.drawName).toBe("ทุกรอบ");
    expect(summary.gross.equals(firstSummary.gross.plus(50))).toBe(true);
    expect(summary.payout.equals(firstSummary.payout.plus(5))).toBe(true);
    expect(summary.commission.equals(firstSummary.commission.plus(10))).toBe(true);
    expect(summary.net.equals(firstSummary.net.plus(35))).toBe(true);
    expect(agent1.gross.greaterThanOrEqualTo(50)).toBe(true);
    expect(agent1.commission.greaterThanOrEqualTo(10)).toBe(true);
  });
});

describe("รอบที่ยังไม่คำนวณ", () => {
  test("ขึ้นสถานะรอคำนวณ และยอดจ่ายยังเป็นศูนย์", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ยังไม่คำนวณ",
    });
    await replaceDraftItems(f.actors.AGENT1, billId, [
      { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "100" },
    ]);
    await confirmBill(f.actors.AGENT1, billId);

    const summary = await drawSummary(f.actors.OWNER, f.draw.id);

    expect(summary.pendingSettlement).toBe(true);
    expect(summary.gross.toFixed(2)).toBe("100.00");
    expect(summary.payout.toFixed(2)).toBe("0.00");
  });
});

describe("Custom Chart Matrix", () => {
  test("กรองงวดและ Agent ที่ฐานข้อมูล พร้อมใช้ cache สำหรับคำขอซ้ำ", async () => {
    const first = await prisma.bill.create({
      data: {
        organizationId: f.org.id,
        agentId: f.agents.agent1.id,
        drawId: f.draw.id,
        billNumber: `MATRIX-A-${f.draw.id}`,
        title: "Matrix Agent 1",
        status: "CONFIRMED",
        totalStake: toSatang("125"),
        totalPayout: toSatang("0"),
        createdById: f.users.agentUser1.id,
        confirmedAt: new Date(),
      },
    });
    await prisma.billItem.create({
      data: {
        organizationId: f.org.id,
        billId: first.id,
        prizeTypeId: f.prizeTypes.threeTop.id,
        number: "123",
        numberKey: "123",
        stake: toSatang("125"),
        payoutRateSnapshot: toRateE4("650"),
      },
    });
    await prisma.bill.create({
      data: {
        organizationId: f.org.id,
        agentId: f.agents.agent2.id,
        drawId: f.draw.id,
        billNumber: `MATRIX-B-${f.draw.id}`,
        title: "Matrix Agent 2",
        status: "CONFIRMED",
        totalStake: toSatang("75"),
        totalPayout: toSatang("0"),
        createdById: f.users.agentUser2.id,
        confirmedAt: new Date(),
      },
    });

    const filters = { drawIds: [f.draw.id], agentIds: [f.agents.agent1.id] };
    const cold = await chartMatrix(f.actors.OWNER, filters);
    const warm = await chartMatrix(f.actors.OWNER, filters);

    expect(cold.rows).toHaveLength(1);
    expect(cold.rows[0]).toMatchObject({ drawId: f.draw.id, agentId: f.agents.agent1.id, gross: 125, bills: 1, items: 1 });
    expect(cold.meta).toMatchObject({ drawCount: 1, rowCount: 1, cacheHit: false, truncated: false });
    expect(warm.rows).toEqual(cold.rows);
    expect(warm.meta.cacheHit).toBe(true);
  });
});

describe("ค้นหาบิล", () => {
  beforeEach(async () => {
    for (const title of ["ลูกค้า สมชาย", "ลูกค้า สมหญิง"]) {
      const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
      await replaceDraftItems(f.actors.AGENT1, billId, [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" },
      ]);
      await confirmBill(f.actors.AGENT1, billId);
    }
  });

  test("ค้นตามชื่อบิลได้", async () => {
    const found = await searchBills(f.actors.ADMIN, { query: "สมชาย" });
    expect(found).toHaveLength(1);
    expect(found[0]!.title).toBe("ลูกค้า สมชาย");
  });

  test("ค้นตามเลขบิลได้", async () => {
    const all = await searchBills(f.actors.ADMIN, {});
    const target = all[0]!.billNumber!;
    const found = await searchBills(f.actors.ADMIN, { query: target });
    expect(found).toHaveLength(1);
    expect(found[0]!.billNumber).toBe(target);
  });

  test("กรองตามสถานะได้", async () => {
    expect(await searchBills(f.actors.ADMIN, { status: "CONFIRMED" })).toHaveLength(2);
    expect(await searchBills(f.actors.ADMIN, { status: "CANCELLED" })).toHaveLength(0);
  });

  test("Agent ระบุ agentId ของคนอื่นแล้วยังไม่เห็นข้อมูลคนอื่น", async () => {
    const found = await searchBills(f.actors.AGENT1, { agentId: f.agents.agent2.id });
    // ตัวกรองถูกเพิกเฉยเพราะไม่มีสิทธิ์ และ billScope ยังจำกัดที่บิลของตนเอง
    expect(found).toHaveLength(2);
    expect(found.every((b) => b.agent.code === "A001")).toBe(true);
  });
});

describe("Agent เห็นเป้าโปรโมชั่นของตัวเอง", () => {
  /** ตั้งโปรโมชั่นให้ครอบวันของงวดทดสอบซึ่งเป็นวันนี้เสมอ */
  async function promotionCoveringToday(minGross: string) {
    const today = new Date(new Date().getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    await prisma.agent.update({
      where: { id: f.agents.agent1.id },
      data: {
        commissionPromotionStartsOn: new Date(`${today}T00:00:00.000Z`),
        commissionPromotionEndsOn: new Date(`${today}T00:00:00.000Z`),
        commissionPromotionThaiMinGross: toSatang(minGross),
        commissionPromotionThaiRate: toRateE4("40"),
      },
    });
  }

  async function sell(stake: string) {
    const bill = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า" });
    await replaceDraftItems(f.actors.AGENT1, bill.billId, [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake }]);
    await confirmBill(f.actors.AGENT1, bill.billId);
  }

  test("บอกว่าขาดอีกเท่าไหร่ถึงจะได้เรตพิเศษ", async () => {
    await promotionCoveringToday("1000");
    await sell("400");

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    expect(report.promotionProgress).toHaveLength(1);
    const target = report.promotionProgress[0]!;
    expect(moneyDecimal(target.gross).toFixed(2)).toBe("400.00");
    expect(target.minGross.toFixed(2)).toBe("1000.00");
    expect(target.remaining.toFixed(2)).toBe("600.00");
    expect(target.reached).toBe(false);
    expect(target.promotionRate.toString()).toBe("40");
    expect(target.baseRate.toString()).toBe("25");
  });

  test("ถึงเป้าแล้วบอกว่าถึงแล้ว และยอดที่ขาดเป็นศูนย์ ไม่ใช่ติดลบ", async () => {
    await promotionCoveringToday("600");
    await sell("800");

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    const target = report.promotionProgress[0]!;
    expect(target.reached).toBe(true);
    expect(target.remaining.toFixed(2)).toBe("0.00");
  });

  test("ค่าคอมประมาณการของงวดที่ยังไม่ปิดบัญชีคิดเรตโปรโมชั่นด้วย ไม่ใช่เรตปกติเสมอ", async () => {
    await promotionCoveringToday("600");
    await sell("800");

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    const round = report.rounds.find((item) => item.drawId === f.draw.id)!;
    expect(round.commissionFinal).toBe(false);
    expect(round.promotionApplied).toBe(true);
    expect(round.commissionRate.toString()).toBe("40");
    // 800 × 40% ไม่ใช่ 800 × 25%
    expect(round.commission.toFixed(2)).toBe("320.00");
  });

  test("ไม่มีโปรโมชั่นก็ไม่มีเป้าให้ไล่ และค่าคอมใช้เรตปกติ", async () => {
    await sell("800");

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    expect(report.promotion.state).toBe("NONE");
    expect(report.promotionProgress).toHaveLength(0);
    expect(report.rounds.find((item) => item.drawId === f.draw.id)!.commission.toFixed(2)).toBe("200.00");
  });

  test("งวดที่ปิดรับไปแล้วไม่ขึ้นเป็นเป้า เพราะเพิ่มยอดไม่ได้อีก", async () => {
    await promotionCoveringToday("1000");
    await sell("400");
    await lockDrawManually(f.actors.ADMIN, f.draw.id);

    const report = await getSimpleAgentReport(f.actors.AGENT1);
    expect(report.promotionProgress).toHaveLength(0);
  });
});

describe("ทุกหน้าที่แสดงค่าคอมต้องคิดโปรโมชั่นเหมือนกัน", () => {
  async function promotionCoveringToday(minGross: string, rate: string) {
    const today = new Date(new Date().getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    await prisma.agent.update({
      where: { id: f.agents.agent1.id },
      data: {
        commissionPromotionStartsOn: new Date(`${today}T00:00:00.000Z`),
        commissionPromotionEndsOn: new Date(`${today}T00:00:00.000Z`),
        commissionPromotionThaiMinGross: toSatang(minGross),
        commissionPromotionThaiRate: toRateE4(rate),
      },
    });
  }

  async function sell(stake: string) {
    const bill = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า" });
    await replaceDraftItems(f.actors.AGENT1, bill.billId, [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake }]);
    await confirmBill(f.actors.AGENT1, bill.billId);
  }

  test("สมุดบัญชีคิดเรตโปรโมชั่นให้งวดที่ยังไม่ปิดบัญชี และบอกว่าเข้าโปรฯ", async () => {
    await promotionCoveringToday("600", "40");
    await sell("800");

    const accounting = await loadAccountingReport(f.actors.OWNER, parseAccountingQuery({ period: "draw" }));
    const line = accounting.draws.flatMap((draw) => draw.agents).find((row) => row.agentId === f.agents.agent1.id)!;
    expect(line.promotionApplied).toBe(true);
    expect(line.commissionRate).toBe(40);
    expect(line.baseCommissionRate).toBe(25);
    // 800 × 40% ไม่ใช่ 800 × 25%
    expect(line.commission).toBe(320);
  });

  test("ยอดไม่ถึงเกณฑ์ สมุดบัญชียังใช้เรตปกติและไม่บอกว่าเข้าโปรฯ", async () => {
    await promotionCoveringToday("600", "40");
    await sell("400");

    const accounting = await loadAccountingReport(f.actors.OWNER, parseAccountingQuery({ period: "draw" }));
    const line = accounting.draws.flatMap((draw) => draw.agents).find((row) => row.agentId === f.agents.agent1.id)!;
    expect(line.promotionApplied).toBe(false);
    expect(line.commissionRate).toBe(25);
    expect(line.commission).toBe(100);
  });
});
