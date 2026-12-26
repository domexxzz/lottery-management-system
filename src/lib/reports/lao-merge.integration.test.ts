import { beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { getOrganizationMapData } from "@/lib/agents/organization-map";
import { listAgentCustomers } from "@/lib/agents/customers";
import { groupLotteryParts } from "@/lib/bills/betting";
import { recentSlips } from "@/lib/bills/slips";
import {
  deleteBillItemBeforeCutoff, exportBetBills, listBetBills, placeSlip, restoreDeletedBill,
  softDeleteBillBeforeCutoff, softDeleteBillPartsBeforeCutoff, updateBillPartsBeforeCutoff,
} from "@/lib/bills/service";
import { slipCountsByDraw, slipTallies } from "@/lib/bills/slip-sql";
import { buildOwnerAnalytics } from "@/lib/chat/analytics";
import { runQueryTool } from "@/lib/chat/query-tools";
import { buildReadOnlyBusinessContext } from "@/lib/chat/read-only-context";
import { buildOwnerSnapshot } from "@/lib/chat/snapshot";
import { loadManagementDashboard } from "@/lib/dashboard/management";
import { prisma } from "@/lib/db";
import { countVisibleDraws, mergeLaoDraws, recentVisibleDraws } from "@/lib/draws/family";
import { toBangkokDateTimeLocal } from "@/lib/draws/schedule";
import { deleteDrawPermanently, listDraws, lockDrawManually } from "@/lib/draws/service";
import { LAO_PRIZE_TYPES } from "@/lib/lao/rules";
import { createLaoDraws, enterLaoResult } from "@/lib/lao/service";
import { toRateE4, toSatang } from "@/lib/money";
import { RECONCILIATION_COLUMNS, reconciliationExport } from "@/lib/settlement/export";
import { calculateSettlement } from "@/lib/settlement/service";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { loadAccountingReport } from "./accounting";
import { parseAccountingQuery } from "./accounting-period";
import { getAgentReport, getSimpleAgentReport } from "./agent-report";
import { loadOwnerReport } from "./owner-report";
import { byAgent, byDraw, byPrizeType, chartMatrix, chartMatrixOptions, drawSummary } from "./service";
import { loadWinningBillsReport } from "./winning-bills";
import { parseWinningBillsQuery } from "./winning-bills-query";

/**
 * หวยลาวกับหวยลาวชุดเป็นข้อมูลชุดเดียวกันในทุกหน้าที่แสดงผล
 *
 * ข้างใต้ยังเป็นสองแถวใน draws และบิลหนึ่งใบเป็นสองแถวใน bills ทุกรายงานจึงต้องได้
 * หนึ่งงวด หนึ่งบิล และยอดเงินของทั้งสองฝั่งรวมกัน ไม่ว่าจะเปิดจากฝั่งไหน
 */
let f: Fixtures;
let lao: string;
let laoSet: string;
let pt: Record<number, string>;
let slipId: string;

function nextWeekday(): string {
  const date = new Date(Date.now() + 7 * 86_400_000);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

beforeEach(async () => {
  f = await freshFixtures();
  await prisma.draw.deleteMany({ where: { organizationId: f.org.id, bills: { none: {} } } });
  for (const prize of LAO_PRIZE_TYPES) {
    await prisma.prizeType.create({
      data: {
        organizationId: f.org.id, code: prize.code, name: prize.name, digits: prize.digits, matchRule: prize.matchRule,
        lotteryType: prize.lotteryType, payoutRate: toRateE4(new Prisma.Decimal(prize.payoutRate)), isActive: prize.isActive,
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
  [lao, laoSet] = drawIds as [string, string];
  // ใบเดียวมีทั้งสองแบบ ยอด 10 + 30 = 40 บาท
  const placed = await placeSlip(f.actors.AGENT1, {
    title: "ลูกค้าลาว",
    parts: [
      { drawId: lao, items: [{ prizeTypeId: pt[101]!, number: "234", stake: "10" }] },
      { drawId: laoSet, items: [{ prizeTypeId: pt[201]!, number: "1234", stake: "30" }] },
    ],
  });
  slipId = placed.slipId!;
});

const isLaoDraw = (draw: { name?: string; drawName?: string }) => (draw.name ?? draw.drawName ?? "").startsWith("หวยลาว");

async function settle(sides: string[]) {
  await lockDrawManually(f.actors.ADMIN, lao);
  await enterLaoResult(f.actors.ADMIN, lao, "1234");
  for (const side of sides) await calculateSettlement(f.actors.ADMIN, side);
}

describe("งวดและบิลหวยลาวเป็นหนึ่งเดียว", () => {
  test("จำนวนงวด รายการงวด และจำนวนบิลไม่นับซ้ำ", async () => {
    expect(await countVisibleDraws({ organizationId: f.org.id })).toBe(1);
    const [draw, ...rest] = await recentVisibleDraws(f.org.id, 5);
    expect(rest).toEqual([]);
    expect([...draw!.memberIds].sort()).toEqual([lao, laoSet].sort());
    expect(draw!.name).toMatch(/^หวยลาว \d/);

    const merged = mergeLaoDraws((await listDraws(f.actors.OWNER)) as never);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.billCount).toBe(1);

    expect((await slipTallies({ organizationId: f.org.id })).map((row) => [row.status, row.count])).toEqual([["CONFIRMED", 1]]);
    expect([...(await slipCountsByDraw({ organizationId: f.org.id })).values()]).toEqual([1]);
  });

  test("งวดที่หาเจอฝั่งเดียวยังได้ครบทั้งคู่", async () => {
    const [draw] = await recentVisibleDraws(f.org.id, 1, { lotteryType: "LAO_SET" });
    expect([...draw!.memberIds].sort()).toEqual([lao, laoSet].sort());
    expect(draw!.id).toBe(lao);
  });

  test("รายการบิลและไฟล์ส่งออกมีบิลเดียว", async () => {
    const filter = { tab: "ALL" as const, lotteryTypes: ["LAO", "LAO_SET"] as ("LAO" | "LAO_SET")[] };
    const list = await listBetBills(f.actors.OWNER, filter);
    expect(list.bills).toHaveLength(1);
    expect(list.bills[0]!.parts).toHaveLength(2);
    expect(await exportBetBills(f.actors.OWNER, filter)).toHaveLength(1);
    expect(await recentSlips(f.org.id, { drawId: laoSet }, 5)).toHaveLength(1);
  });

  test("ลบงวดจากฝั่งไหนก็ลบทั้งคู่และนับบิลที่ลบเป็นใบเดียว", async () => {
    const outcome = await deleteDrawPermanently(f.actors.OWNER, laoSet);
    expect(outcome.slipsDeleted).toBe(1);
    expect(await prisma.draw.count({ where: { id: { in: [lao, laoSet] } } })).toBe(0);
    expect(await prisma.bill.count({ where: { organizationId: f.org.id } })).toBe(0);
  });

  test("ลบบิลฝั่งเดียวแล้วยังนับเป็นหนึ่งใบด้วยยอดที่เหลือ", async () => {
    const part = await prisma.bill.findFirstOrThrow({ where: { drawId: laoSet } });
    await softDeleteBillBeforeCutoff(f.actors.AGENT1, part.id);
    const summary = await drawSummary(f.actors.OWNER, lao);
    expect(summary.billCount).toBe(1);
    expect(summary.gross.toFixed(2)).toBe("10.00");
  });
});

describe("แก้ ลบ และดึงกลับบิลหวยลาวทั้งใบ", () => {
  const state = async () => {
    const bills = await prisma.bill.findMany({
      where: { organizationId: f.org.id }, orderBy: { totalStake: "asc" },
      select: { id: true, title: true, status: true, totalStake: true, items: { select: { number: true } } },
    });
    return bills.map((bill) => [bill.title, bill.status, Number(bill.totalStake), bill.items.map((item) => item.number)]);
  };
  const partIds = async () => {
    const bills = await prisma.bill.findMany({ where: { organizationId: f.org.id }, select: { id: true, drawId: true } });
    return { laoPart: bills.find((bill) => bill.drawId === lao)!.id, setPart: bills.find((bill) => bill.drawId === laoSet)!.id };
  };
  const reserved = async () => (await prisma.numberUsage.findMany({ where: { drawId: { in: [lao, laoSet] } } }))
    .reduce((sum, row) => sum + Number(row.usedStake), 0);
  const PLACED = [["ลูกค้าลาว", "CONFIRMED", 1_000, ["234"]], ["ลูกค้าลาว", "CONFIRMED", 3_000, ["1234"]]];

  test("แก้ทั้งสองส่วนพร้อมกัน และถ้าส่วนใดไม่ผ่านจะไม่มีส่วนใดถูกแก้", async () => {
    const { laoPart, setPart } = await partIds();
    const laoItem = { prizeTypeId: pt[101]!, number: "567", stake: "20" };
    await expect(updateBillPartsBeforeCutoff(f.actors.AGENT1, {
      title: "ชื่อใหม่",
      parts: [{ billId: laoPart, items: [laoItem] }, { billId: setPart, items: [{ prizeTypeId: pt[201]!, number: "12", stake: "30" }] }],
    })).rejects.toThrow();
    expect(await state()).toEqual(PLACED);

    await updateBillPartsBeforeCutoff(f.actors.AGENT1, {
      title: "ชื่อใหม่",
      parts: [{ billId: laoPart, items: [laoItem] }, { billId: setPart, items: [{ prizeTypeId: pt[201]!, number: "5678", stake: "30" }] }],
    });
    expect(await state()).toEqual([["ชื่อใหม่", "CONFIRMED", 2_000, ["567"]], ["ชื่อใหม่", "CONFIRMED", 3_000, ["5678"]]]);
    expect(await reserved()).toBe(5_000);
  });

  test("ลบทั้งใบคืนยอดทุกเลข และดึงกลับจากส่วนไหนก็ได้ครบทั้งใบ", async () => {
    const { laoPart, setPart } = await partIds();
    expect(await reserved()).toBe(4_000);
    await softDeleteBillPartsBeforeCutoff(f.actors.AGENT1, [laoPart, setPart]);
    expect((await state()).map((row) => row[1])).toEqual(["CANCELLED", "CANCELLED"]);
    expect(await reserved()).toBe(0);
    // กดซ้ำไม่คืนยอดซ้ำ
    await softDeleteBillPartsBeforeCutoff(f.actors.AGENT1, [laoPart, setPart]);
    expect(await reserved()).toBe(0);

    await restoreDeletedBill(f.actors.OWNER, setPart);
    expect(await state()).toEqual(PLACED);
    expect(await reserved()).toBe(4_000);
  });

  test("ลบรายการสุดท้ายของส่วนหนึ่งได้ แต่รายการสุดท้ายของทั้งใบต้องลบทั้งบิล", async () => {
    const { laoPart, setPart } = await partIds();
    const itemOf = async (billId: string) => (await prisma.billItem.findFirstOrThrow({ where: { billId } })).id;
    await deleteBillItemBeforeCutoff(f.actors.AGENT1, laoPart, await itemOf(laoPart));
    expect((await state()).map((row) => row[1])).toEqual(["CANCELLED", "CONFIRMED"]);
    expect(await reserved()).toBe(3_000);
    await expect(deleteBillItemBeforeCutoff(f.actors.AGENT1, setPart, await itemOf(setPart))).rejects.toThrow("รายการสุดท้าย");
    // บิลยังเป็นใบเดียวที่เหลือยอดแบบชุด
    const list = await listBetBills(f.actors.OWNER, { tab: "ALL", lotteryTypes: ["LAO", "LAO_SET"] });
    expect(list.bills).toHaveLength(1);
  });

  test("ลบหรือแก้ข้ามใบ และของ Agent อื่นไม่ได้", async () => {
    const { laoPart, setPart } = await partIds();
    const other = await placeSlip(f.actors.AGENT1, { title: "อีกใบ", parts: [{ drawId: lao, items: [{ prizeTypeId: pt[101]!, number: "999", stake: "5" }] }] });
    const otherId = (await prisma.bill.findFirstOrThrow({ where: { title: "อีกใบ" } })).id;
    expect(other).toBeTruthy();
    await expect(softDeleteBillPartsBeforeCutoff(f.actors.AGENT1, [laoPart, otherId])).rejects.toThrow("ไม่ใช่บิลใบเดียวกัน");
    await expect(softDeleteBillPartsBeforeCutoff(f.actors.AGENT2, [laoPart, setPart])).rejects.toThrow("ไม่พบบิล");
    expect((await state()).every((row) => row[1] === "CONFIRMED")).toBe(true);
  });
});

describe("เกณฑ์โปรค่าคอมรวมหวยลาวกับแบบชุด", () => {
  // ใบตั้งต้นขายเลข 2-3 ตัว 10 บาท แบบชุด 30 บาท ฝั่งเดียวไม่ถึง 40 แต่รวมกันถึงพอดี
  async function promote(minGross: string) {
    const { drawDate } = await prisma.draw.findUniqueOrThrow({ where: { id: lao } });
    await prisma.agent.update({
      where: { id: f.agents.agent1.id },
      data: {
        laoCommissionRate: toRateE4("20"),
        commissionPromotionStartsOn: new Date(Date.now() - 2 * 86_400_000),
        commissionPromotionEndsOn: drawDate,
        commissionPromotionLaoMinGross: toSatang(minGross),
        commissionPromotionLaoRate: toRateE4("50"),
      },
    });
  }
  /** ค่าคอมของงวดจากทุกหน้าที่แสดง ต้องเท่ากันหมด */
  async function commissions() {
    const owner = f.actors.OWNER;
    const accounting = await loadAccountingReport(owner, parseAccountingQuery({ mode: "draw", draw: lao }));
    const agent = await getSimpleAgentReport(f.actors.AGENT1);
    const dashboard = await loadManagementDashboard(owner, {});
    return [accounting.totals.commission, Number(agent.totals.commission), dashboard.summary.commission];
  }

  test("ยอดรวมถึงเกณฑ์พอดี ค่าประมาณทุกหน้าใช้อัตราโปรฯ ทั้งสองฝั่ง และเท่ากับตอนคำนวณจริง", async () => {
    await promote("40");
    expect(await commissions()).toEqual([20, 20, 20]);
    await settle([lao]);
    const settlements = await prisma.settlement.findMany({ where: { organizationId: f.org.id } });
    expect(settlements.map((row) => [row.commissionPromotionApplied, Number(row.commissionRateSnapshot)])).toEqual([[true, 500_000], [true, 500_000]]);
    expect(await commissions()).toEqual([20, 20, 20]);
  });

  test("ยอดรวมขาดหนึ่งสตางค์ ใช้อัตราปกติทั้งสองฝั่ง", async () => {
    await promote("40.01");
    expect(await commissions()).toEqual([8, 8, 8]);
    await settle([lao]);
    expect(await commissions()).toEqual([8, 8, 8]);
  });

  test("Agent เห็นเป้าหวยลาวงวดละเป้าเดียว ยอดรวมสองฝั่ง และยังนับฝั่งที่ปิดรับไปแล้ว", async () => {
    await promote("100");
    const target = async () => (await getSimpleAgentReport(f.actors.AGENT1)).promotionProgress
      .map((row) => [row.drawName, row.gross.toFixed(2), row.remaining.toFixed(2), row.reached]);
    const expected = [[expect.stringMatching(/^หวยลาว \d/), "40.00", "60.00", false]];
    expect(await target()).toEqual(expected);
    await prisma.draw.update({ where: { id: lao }, data: { status: "LOCKED" } });
    expect(await target()).toEqual(expected);
    await prisma.draw.update({ where: { id: laoSet }, data: { status: "LOCKED" } });
    expect(await target()).toEqual([]);
  });

  test("รายงานบิลถูกรางวัลนับยอดของฝั่งที่ไม่ถูกรางวัลด้วย", async () => {
    await promote("40");
    await settle([lao]);
    // จำลองงวดที่ยังไม่มี Settlement และถูกรางวัลฝั่งเดียว
    await prisma.settlement.deleteMany({ where: { organizationId: f.org.id } });
    await prisma.bill.updateMany({ where: { drawId: laoSet }, data: { totalPayout: 0n } });
    const winning = await loadWinningBillsReport(f.actors.OWNER, parseWinningBillsQuery({}));
    expect(winning.totals).toMatchObject({ gross: 10, commission: 5 });
  });
});

describe("รายงานรวมหวยลาวทั้งสองแบบ", () => {
  test("คำนวณฝั่งเดียว: ทั้งงวดยังถือว่ารอผล", async () => {
    // กรอกผลครั้งเดียวระบบคำนวณให้ทั้งคู่ จำลองกรณีฝั่งแบบชุดยังไม่ถูกคำนวณ
    await settle([lao]);
    await prisma.settlement.deleteMany({ where: { drawId: laoSet } });
    await prisma.draw.update({ where: { id: laoSet }, data: { status: "RESULT_PENDING" } });
    expect((await drawSummary(f.actors.OWNER, lao)).pendingSettlement).toBe(true);
    const accounting = await loadAccountingReport(f.actors.OWNER, parseAccountingQuery({ mode: "draw", draw: laoSet }));
    expect(accounting.draws).toHaveLength(1);
    expect(accounting.draws[0]!.settled).toBe(false);
    expect(accounting.draws[0]!.profit).toBeNull();
    const agent = await getAgentReport(f.actors.AGENT1, { drawId: lao });
    expect(agent.rows[0]!.settlementStatus).toBe("PENDING");
    const snapshot = await buildOwnerSnapshot(f.actors.OWNER);
    expect(snapshot.drawHistory.details[0]!.net).toBeNull();
    expect(snapshot.profitability.comparableDraws).toBe(0);
  });

  test("ทุกรายงานได้งวดเดียว บิลเดียว ยอด 40 บาท และผลลัพธ์เท่ากันไม่ว่าเลือกฝั่งไหน", async () => {
    await settle([lao, laoSet]);
    const owner = f.actors.OWNER;
    const settlements = await prisma.settlement.findMany({ where: { organizationId: f.org.id } });
    expect(settlements).toHaveLength(2);
    const payout = settlements.reduce((sum, row) => sum + Number(row.payout), 0) / 100;
    const commission = settlements.reduce((sum, row) => sum + Number(row.commission), 0) / 100;
    const net = settlements.reduce((sum, row) => sum + Number(row.net), 0) / 100;
    expect(payout).toBeGreaterThan(0);

    for (const id of [lao, laoSet]) {
      const summary = await drawSummary(owner, id);
      expect([summary.billCount, summary.itemCount, summary.gross.toFixed(2), Number(summary.payout), summary.pendingSettlement]).toEqual([1, 2, "40.00", payout, false]);
      const [agentRow, ...others] = await byAgent(owner, id);
      expect(others).toEqual([]);
      expect([agentRow!.billCount, Number(agentRow!.gross), Number(agentRow!.payout)]).toEqual([1, 40, payout]);
      expect((await byPrizeType(owner, id)).reduce((sum, row) => sum + row.itemCount, 0)).toBe(2);

      const accounting = await loadAccountingReport(owner, parseAccountingQuery({ mode: "draw", draw: id }));
      expect(accounting.totals).toMatchObject({ draws: 1, settledDraws: 1, bills: 1, winners: 1, gross: 40, payout });
      expect(accounting.totals.commission).toBeCloseTo(commission, 2);
      expect(accounting.draws[0]!.name).toMatch(/^หวยลาว \d/);
      expect(accounting.agents).toHaveLength(1);
      expect(accounting.agents[0]).toMatchObject({ draws: 1, bills: 1 });

      const ownerReport = await loadOwnerReport(owner, id);
      expect(JSON.stringify(ownerReport, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("หวยลาวชุด");
      const { rows, billCount, title } = await reconciliationExport(owner, id);
      expect(billCount).toBe(1);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.length === RECONCILIATION_COLUMNS.length && row[0] === "หวยลาว")).toBe(true);
      const column = (name: (typeof RECONCILIATION_COLUMNS)[number]) => rows.reduce((sum, row) => sum + Number(row[RECONCILIATION_COLUMNS.indexOf(name)]), 0);
      expect(column("ยอดเดิมพัน (บาท)")).toBe(40);
      expect(column("ยอดจ่าย (บาท)")).toBe(payout);
      expect(title).not.toContain("ชุด");

      for (const view of ["bills", "winners"]) {
        const agent = await getAgentReport(f.actors.AGENT1, { drawId: id, view });
        expect(agent.rows).toHaveLength(1);
        expect(agent.rows[0]).toMatchObject({ billCount: 1, itemCount: 2, settlementStatus: "DRAFT" });
        expect(Number(agent.rows[0]!.net)).toBeCloseTo(net, 2);
        expect(agent.selectedDrawName).toMatch(/^หวยลาว \d/);
        expect(agent.bills).toHaveLength(1);
        expect(agent.bills[0]).toMatchObject({ id: slipId, totalStake: 4000n, _count: { items: 2 } });
        expect(agent.bills[0]!.drawName).toBe(agent.selectedDrawName);
      }
      const simple = await getSimpleAgentReport(f.actors.AGENT1, id);
      expect(simple.rounds[0]?.billCount).toBe(1);

      const { customers } = await listAgentCustomers(owner, f.agents.agent1.id, id);
      expect(customers.map((row) => [row.billCount, row.gross])).toEqual([[1, 40]]);
    }

    expect(await byDraw(owner)).toEqual(expect.arrayContaining([expect.objectContaining({ drawName: expect.stringMatching(/^หวยลาว \d/) })]));
    const options = await chartMatrixOptions(owner);
    expect(options.draws.map((draw) => draw.id)).toEqual([lao]);
    const matrix = await chartMatrix(owner, { drawIds: [lao] });
    expect(matrix.rows.map((cell) => [cell.drawId, cell.bills])).toEqual([[lao, 1]]);

    const winning = await loadWinningBillsReport(owner, parseWinningBillsQuery({}));
    expect(winning.totalBills).toBe(1);
    expect(winning.agents[0]!.bills[0]!.lotteries.map((lottery) => lottery.label)).toEqual(["หวยลาว"]);

    const { recentBills, ...dashboard } = await loadManagementDashboard(owner, {});
    expect(recentBills).toHaveLength(1);
    expect(groupLotteryParts(recentBills[0]!.parts).map((group) => group.label)).toEqual(["หวยลาว"]);
    expect(dashboard.summary).toMatchObject({ billCount: 1, itemCount: 2 });
    expect(dashboard.businessBreakdown).toMatchObject({ winning: { billCount: 1 }, losing: { billCount: 0 }, pendingBillCount: 0 });
    expect(JSON.stringify(dashboard, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("หวยลาวชุด");
    const map = await getOrganizationMapData(owner);
    expect(JSON.stringify(map, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("หวยลาวชุด");
  });

  test("ผู้ช่วยแชตตอบด้วยงวดและบิลชุดเดียวกับรายงาน", async () => {
    await settle([lao, laoSet]);
    const owner = f.actors.OWNER;
    const net = (await prisma.settlement.findMany({ where: { organizationId: f.org.id } })).reduce((sum, row) => sum + Number(row.net), 0) / 100;

    const snapshot = await buildOwnerSnapshot(owner);
    expect(snapshot.overall).toMatchObject({ draws: 1, bills: 1, items: 2, sales: "40.00", averageBill: "40.00", repeatCustomers: 0 });
    expect(snapshot.overall.billStatusCounts).toEqual([{ status: "SETTLED", count: 1 }]);
    expect(snapshot.drawHistory.details).toHaveLength(1);
    expect(snapshot.drawHistory.details[0]).toMatchObject({ bills: 1, sales: "40.00", net: net.toFixed(2) });
    expect(snapshot.currentDraw).toMatchObject({ bills: 1, items: 2, sales: "40.00" });

    const analytics = await buildOwnerAnalytics(owner);
    expect(analytics.salesTrend.details).toHaveLength(1);
    expect(analytics.salesTrend.details[0]).toMatchObject({ bills: 1, sales: "40.00" });
    expect(analytics.salesTrend.details[0]!.drawName).toMatch(/^หวยลาว \d/);
    expect(analytics.customerBehavior.topCustomers[0]).toMatchObject({ bills: 1, drawsPlayed: 1, totalSpend: "40.00", averageBill: "40.00" });
    expect(analytics.customerBehavior.repeatCustomers).toBe(0);

    const tool = async (name: string, params: Record<string, unknown> = {}) => {
      const result = await runQueryTool(owner, name, params);
      if ("error" in result) throw new Error(result.error);
      return result.rows;
    };
    expect(await tool("draw_profit_ranking")).toEqual([expect.objectContaining({ sales: "40.00", drawName: expect.stringMatching(/^หวยลาว \d/) })]);
    expect((await tool("customer_ranking", { metric: "bills" }))[0]).toMatchObject({ bills: 1, drawsPlayed: 1, averageBill: "40.00" });
    expect(await tool("customer_detail", { customerReference: "ลูกค้าลาว" })).toEqual([expect.objectContaining({ items: 2, spend: "40.00" })]);
    expect(await tool("number_demand", { scope: "current_draw" })).toHaveLength(2);
    expect(await tool("risk_by_number")).toHaveLength(2);
    expect((await tool("sales_by_month"))[0]).toMatchObject({ draws: 1, bills: 1, sales: "40.00" });
    expect((await tool("agent_performance"))[0]).toMatchObject({ bills: 1, sales: "40.00" });

    const context = await buildReadOnlyBusinessContext(owner, "ขอดูทั้งหมด งวด บิล ผลรางวัล");
    expect(context.catalog.draws).toEqual([{ status: "SETTLED", count: 1 }]);
    expect(context.catalog.bills).toEqual([{ status: "SETTLED", count: 1 }]);
    expect(context.directory.draws.filter(isLaoDraw)).toHaveLength(1);
  });
});
