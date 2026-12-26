import { Prisma, type BillStatus, type SettlementStatus } from "@prisma/client";
import { inListSql } from "@/lib/batch";
import type { Actor } from "@/lib/auth/context";
import { orgScope, requirePermission } from "@/lib/auth/context";
import { withItemCounts } from "@/lib/bills/item-counts";
import { drawDisplayName } from "@/lib/bills/betting";
import { drawFamilyKey, slipCountsByDraw, slipKeyOf } from "@/lib/bills/slip-sql";
import { byLotteryType, slipStatus } from "@/lib/bills/slips";
import { databaseSchema, prisma } from "@/lib/db";
import { drawFilterIds, laoSideLabel, VISIBLE_DRAW_SELECT } from "@/lib/draws/family";
import { ForbiddenError } from "@/lib/errors";
import { ZERO, moneyDecimal, rateDecimal, sumMoney } from "@/lib/money";
import { agentPromotionOf, promotionGroupOf, promotionStatus, promotionTargetFor } from "@/lib/agents/commission";
import { drawCommission, settlementFactsOf, summarizeCommissionRates, thresholdGrossOf } from "@/lib/agents/commission-basis";
import { listBetBills } from "@/lib/bills/service";
import { resolveDashboardDrawScope } from "@/lib/dashboard/lottery-draw-filter";
import { groupReportDraws, isLaoLottery } from "./draw-groups";
import { drawDay, inRange, parseDay, todayInBangkok } from "@/lib/draws/range";

const COUNTED_STATUSES: BillStatus[] = ["CONFIRMED", "LOCKED", "SETTLED"];
const SETTLEMENT_STATUSES: SettlementStatus[] = ["DRAFT", "RECONCILED", "APPROVED"];

export type AgentReportView = "summary" | "prizes" | "bills" | "winners" | "settlements";
export type AgentSettlementFilter = "ALL" | "PENDING" | SettlementStatus;

export type AgentReportFilter = {
  drawId?: string;
  dateFrom?: string;
  dateTo?: string;
  settlement?: string;
  view?: string;
};

export type AgentRoundReportRow = {
  drawId: string;
  /** ทุกแถวใน draws ที่เป็นงวดนี้ หวยลาวมีสองแถว */
  drawIds: string[];
  drawName: string;
  cutoffAt: Date;
  drawStatus: string;
  billCount: number;
  itemCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal | null;
  net: Prisma.Decimal | null;
  settlementStatus: SettlementStatus | "PENDING";
};

export type SimpleAgentRound = {
  drawId: string;
  drawName: string;
  cutoffAt: Date;
  billCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  commissionFinal: boolean;
  /** อัตราคอมที่ใช้กับงวดนี้ และเหตุผลว่ามาจากโปรโมชั่นหรือเรตปกติ */
  commissionRate: Prisma.Decimal;
  baseCommissionRate: Prisma.Decimal;
  promotionApplied: boolean;
};

/**
 * ความคืบหน้าของ Agent ต่อเป้าโปรโมชั่นในงวดที่ยังรับบิลอยู่
 *
 * โปรโมชั่นที่คนถูกจูงใจไม่รู้ว่ามีอยู่ ไม่จูงใจใคร ตัวเลขทั้งหมดนี้คำนวณจาก
 * ยอดที่ระบบมีอยู่แล้ว ไม่ได้เพิ่ม query ใหม่
 */
export type AgentPromotionProgress = {
  drawId: string;
  drawName: string;
  cutoffAt: Date;
  /* DTO นี้เป็นหน่วยบาทล้วน แปลงที่จุดสร้างแล้ว
     เคยประกาศเป็น bigint | Decimal ซึ่งผลักภาระแปลงไปให้ผู้เรียก
     แล้ว baseRate หลุดเป็นสตางค์ออกหน้าจอโดยคอมไพเลอร์ไม่ฟ้อง */
  gross: Prisma.Decimal;
  minGross: Prisma.Decimal;
  /** ยอดที่ยังขาดอีกถึงจะได้เรตโปรโมชั่น 0 = ถึงเป้าแล้ว */
  remaining: Prisma.Decimal;
  reached: boolean;
  promotionRate: Prisma.Decimal;
  baseRate: Prisma.Decimal;
};

function parseStart(value?: string) {
  if (!value) return undefined;
  const parsed = new Date(`${value}T00:00:00+07:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function parseEnd(value?: string) {
  if (!value) return undefined;
  const parsed = new Date(`${value}T23:59:59.999+07:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function settlementFilter(value?: string): AgentSettlementFilter {
  if (value === "PENDING" || SETTLEMENT_STATUSES.includes(value as SettlementStatus)) return value as AgentSettlementFilter;
  return "ALL";
}

function reportView(value?: string): AgentReportView {
  return value === "prizes" || value === "bills" || value === "winners" || value === "settlements" ? value : "summary";
}

function applySettlementFilter(rows: AgentRoundReportRow[], filter: AgentSettlementFilter) {
  if (filter === "ALL") return rows;
  return rows.filter((row) => row.settlementStatus === filter);
}

function totalRows(rows: AgentRoundReportRow[]) {
  return {
    billCount: rows.reduce((sum, row) => sum + row.billCount, 0),
    itemCount: rows.reduce((sum, row) => sum + row.itemCount, 0),
    winnerCount: rows.reduce((sum, row) => sum + row.winnerCount, 0),
    gross: sumMoney(rows.map((row) => row.gross)),
    payout: sumMoney(rows.map((row) => row.payout)),
    commission: sumMoney(rows.map((row) => row.commission ?? ZERO)),
    net: sumMoney(rows.map((row) => row.net ?? ZERO)),
    settledCount: rows.filter((row) => row.settlementStatus !== "PENDING").length,
    pendingCount: rows.filter((row) => row.settlementStatus === "PENDING").length,
  };
}

export async function getAgentReport(actor: Actor, filter: AgentReportFilter) {
  requirePermission(actor, "bill.viewOwn");
  if (actor.role !== "AGENT" || !actor.agentId) throw new ForbiddenError("รายงานนี้สำหรับ Agent เท่านั้น");

  const scope = orgScope(actor);
  const agentId = actor.agentId;
  const dateFrom = parseStart(filter.dateFrom);
  const dateTo = parseEnd(filter.dateTo);
  const selectedSettlement = settlementFilter(filter.settlement);
  const selectedView = reportView(filter.view);

  function table(name: "bills" | "bill_items") {
    return Prisma.raw(`"${databaseSchema().replaceAll('"', '""')}"."${name}"`);
  }

  /**
   * ยอดต่องวดของ Agent รายนี้ รวมในฐานข้อมูล
   * เดิมดึงบิลทุกใบพร้อมรายการเลขทุกรายการมานับใน Node.js
   */
  async function loadRows(where: Prisma.DrawWhereInput) {
    const draws = await prisma.draw.findMany({
      where,
      orderBy: { cutoffAt: "desc" },
      take: 100,
      select: VISIBLE_DRAW_SELECT,
    });
    const drawIds = draws.map((draw) => draw.id);
    if (drawIds.length === 0) return [] as AgentRoundReportRow[];

    const [billTotals, itemTotals, settlements, slipsByFamily] = await Promise.all([
      prisma.bill.groupBy({
        by: ["drawId"],
        where: { ...scope, agentId, drawId: { in: drawIds }, status: { in: COUNTED_STATUSES } },
        _sum: { totalStake: true, totalPayout: true },
      }),
      prisma.$queryRaw<Array<{ drawId: string; items: number; winners: number }>>(Prisma.sql`
        SELECT b."drawId", CAST(COUNT(i.id) AS INTEGER) AS items, CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS winners
        FROM ${table("bill_items")} i
        JOIN ${table("bills")} b ON b.id = i."billId"
        WHERE b."organizationId" = ${actor.organizationId}
          AND b."agentId" = ${agentId}
          AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}
          AND CAST(b.status AS TEXT) IN (${Prisma.join(COUNTED_STATUSES)})
        GROUP BY b."drawId"
      `),
      prisma.settlement.findMany({
        where: { ...scope, agentId, drawId: { in: drawIds } },
        select: { drawId: true, commission: true, net: true, status: true },
      }),
      slipCountsByDraw({ organizationId: actor.organizationId, agentId, drawIds }),
    ]);

    const billByDraw = new Map(billTotals.map((row) => [row.drawId, row]));
    const itemsByDraw = new Map(itemTotals.map((row) => [row.drawId, row]));
    const settlementByDraw = new Map(settlements.map((settlement) => [settlement.drawId, settlement]));

    // หวยลาวหนึ่งงวดมีสองฝั่ง รวมเป็นแถวเดียว ฝั่งที่มีบิลแต่ยังไม่คำนวณทำให้ทั้งงวดยังรอผล
    return groupReportDraws(draws).slice(0, 50).map((draw): AgentRoundReportRow => {
      const bills = draw.memberIds.flatMap((id) => billByDraw.get(id) ?? []);
      const items = draw.memberIds.flatMap((id) => itemsByDraw.get(id) ?? []);
      const settled = draw.memberIds.flatMap((id) => settlementByDraw.get(id) ?? []);
      const waiting = bills.some((row) => !settlementByDraw.has(row.drawId));
      return {
        drawId: draw.id,
        drawIds: draw.memberIds,
        drawName: draw.name,
        cutoffAt: draw.cutoffAt,
        drawStatus: draw.status,
        billCount: slipsByFamily.get(drawFamilyKey(draw)) ?? 0,
        itemCount: items.reduce((sum, row) => sum + row.items, 0),
        winnerCount: items.reduce((sum, row) => sum + row.winners, 0),
        gross: sumMoney(bills.map((row) => moneyDecimal(row._sum.totalStake))),
        payout: sumMoney(bills.map((row) => moneyDecimal(row._sum.totalPayout))),
        commission: settled.length ? sumMoney(settled.map((row) => moneyDecimal(row.commission))) : null,
        net: settled.length ? sumMoney(settled.map((row) => moneyDecimal(row.net))) : null,
        settlementStatus: waiting ? "PENDING" : SETTLEMENT_STATUSES.find((status) => settled.some((row) => row.status === status)) ?? "PENDING",
      };
    });
  }

  const selectedIds = filter.drawId ? await drawFilterIds(actor, filter.drawId) : null;
  const drawWhere: Prisma.DrawWhereInput = {
    ...scope,
    ...(selectedIds ? { id: { in: selectedIds } } : {}),
    ...((dateFrom || dateTo) ? { cutoffAt: { ...(dateFrom ? { gte: dateFrom } : {}), ...(dateTo ? { lte: dateTo } : {}) } } : {}),
  };
  const hasPrevious = Boolean(dateFrom && dateTo && dateTo >= dateFrom && !filter.drawId);
  const previousRange = hasPrevious && dateFrom && dateTo
    ? (() => {
        const duration = dateTo.getTime() - dateFrom.getTime() + 1;
        const previousEnd = new Date(dateFrom.getTime() - 1);
        return { gte: new Date(previousEnd.getTime() - duration + 1), lte: previousEnd };
      })()
    : null;

  // คิวรีที่ไม่ขึ้นต่อกันรันพร้อมกัน เดิมรอทีละตัว 5–7 รอบ
  const [agent, currentRows, previousRows, allDraws] = await Promise.all([
    prisma.agent.findFirst({ where: { ...scope, id: agentId }, select: { code: true, name: true } }),
    loadRows(drawWhere),
    previousRange ? loadRows({ ...scope, cutoffAt: previousRange }) : Promise.resolve(null),
    prisma.draw.findMany({ where: scope, orderBy: { cutoffAt: "desc" }, take: 50, select: { id: true, name: true } }),
  ]);
  if (!agent) throw new ForbiddenError("ไม่พบบัญชี Agent");

  const rows = applySettlementFilter(currentRows, selectedSettlement);
  const totals = totalRows(rows);
  const previousTotals = previousRows ? totalRows(applySettlementFilter(previousRows, selectedSettlement)) : null;

  const includedDrawIds = rows.flatMap((row) => row.drawIds);
  const countedBillFilter = { ...scope, agentId, drawId: { in: includedDrawIds }, status: { in: COUNTED_STATUSES } };
  const wantsPrizes = selectedView === "prizes" && includedDrawIds.length > 0;
  const [prizeTotals, prizeWinners, prizeTypes, billParts] = await Promise.all([
    wantsPrizes
      ? prisma.billItem.groupBy({ by: ["prizeTypeId"], where: { bill: countedBillFilter }, _count: { _all: true }, _sum: { stake: true, payout: true } })
      : Promise.resolve([]),
    wantsPrizes
      ? prisma.billItem.groupBy({ by: ["prizeTypeId"], where: { bill: countedBillFilter, isWinner: true }, _count: { _all: true } })
      : Promise.resolve([]),
    wantsPrizes ? prisma.prizeType.findMany({ where: scope, select: { id: true, code: true, name: true } }) : Promise.resolve([]),
    (selectedView === "bills" || selectedView === "winners") && includedDrawIds.length
      ? withItemCounts(prisma.bill.findMany({
          where: {
            ...countedBillFilter,
            ...(selectedView === "winners" ? { totalPayout: { gt: 0 } } : {}),
          },
          orderBy: { createdAt: "desc" },
          take: 200,
          select: { id: true, slipId: true, drawSequence: true, title: true, status: true, totalStake: true, totalPayout: true, createdAt: true, draw: { select: { name: true, lotteryType: true } } },
        }))
      : Promise.resolve([]),
  ]);

  const prizeTypeById = new Map(prizeTypes.map((prizeType) => [prizeType.id, prizeType]));
  const winnersByPrize = new Map(prizeWinners.map((row) => [row.prizeTypeId, row._count._all]));
  const prizes = prizeTotals
    .map((row) => {
      const prizeType = prizeTypeById.get(row.prizeTypeId);
      return {
        code: prizeType?.code ?? 0,
        name: prizeType?.name ?? "-",
        count: row._count._all,
        winners: winnersByPrize.get(row.prizeTypeId) ?? 0,
        gross: moneyDecimal(row._sum.stake),
        payout: moneyDecimal(row._sum.payout),
      };
    })
    .sort((a, b) => a.code - b.code);

  // บิลหลายประเภทหวยเป็นหนึ่งแถว ชื่องวดของหวยลาวสองฝั่งซ้ำกันจึงเหลือชื่อเดียว
  const partsBySlip = new Map<string, typeof billParts>();
  for (const part of billParts) partsBySlip.set(slipKeyOf(part), [...(partsBySlip.get(slipKeyOf(part)) ?? []), part]);
  const bills = [...partsBySlip].map(([id, found]) => {
    const parts = [...found].sort(byLotteryType);
    return {
      ...parts[0]!,
      id,
      status: slipStatus(parts),
      drawName: [...new Set(parts.map((part) => drawDisplayName(part.draw.name)))].join(" / "),
      totalStake: parts.reduce((sum, part) => sum + part.totalStake, 0n),
      totalPayout: parts.reduce((sum, part) => sum + part.totalPayout, 0n),
      _count: { items: parts.reduce((sum, part) => sum + part._count.items, 0) },
    };
  });

  return {
    agent,
    rows,
    totals,
    previousTotals,
    prizes,
    bills,
    settlements: rows.filter((row) => row.settlementStatus !== "PENDING"),
    draws: allDraws,
    selectedDrawName: rows[0] && filter.drawId ? rows[0].drawName : "",
    selectedSettlement,
    selectedView,
    dateFrom: filter.dateFrom ?? "",
    dateTo: filter.dateTo ?? "",
    selectedDrawId: filter.drawId ?? "",
  };
}

/** รายงาน Agent ตามประเภท งวด และวันออกรางวัล โดยรวมเฉพาะบิลของ Agent ที่ยืนยันแล้ว */
export type SimpleAgentBillFilter = "ALL" | "WON" | "LOST" | "PENDING";

export async function getSimpleAgentReport(actor: Actor, selectedDrawId?: string, billStatus: SimpleAgentBillFilter = "ALL", requestedPage = 1, options: { lottery?: string; dateFrom?: string; dateTo?: string } = {}) {
  requirePermission(actor, "bill.viewOwn");
  if (actor.role !== "AGENT" || !actor.agentId) throw new ForbiddenError("รายงานนี้สำหรับ Agent เท่านั้น");

  const scope = orgScope(actor);
  const [agent, drawOptions] = await Promise.all([
    prisma.agent.findFirst({
      where: { ...scope, id: actor.agentId },
      select: {
        code: true, name: true, commissionRate: true, laoCommissionRate: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    }),
    prisma.draw.findMany({
      where: scope,
      orderBy: { cutoffAt: "desc" },
      select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
    }),
  ]);
  if (!agent) throw new ForbiddenError("ไม่พบบัญชี Agent");

  const drawScope = resolveDashboardDrawScope(drawOptions, options.lottery, selectedDrawId);
  const dateFrom = parseDay(options.dateFrom);
  const dateTo = parseDay(options.dateTo);
  const allowedIds = drawScope.drawIds ? new Set(drawScope.drawIds) : null;
  const draws = drawOptions.filter((draw) => (!allowedIds || allowedIds.has(draw.id)) && inRange(drawDay(draw), dateFrom, dateTo));
  const drawIds = draws.map((draw) => draw.id);
  if (drawIds.length === 0) return {
    agent, rounds: [] as SimpleAgentRound[], winners: [], drawOptions, drawScope,
    promotion: promotionStatus(agentPromotionOf(agent), todayInBangkok()),
    promotionProgress: [] as AgentPromotionProgress[],
    commissionRates: { baseRates: [] as number[], promotionRates: [] as number[], promotionDraws: 0, estimated: false },
    selectedDrawId: drawScope.selectedDraw?.id ?? "",
    totals: { gross: ZERO, payout: ZERO, commission: ZERO, commissionFinal: true },
    billHistory: { rows: [], counts: { all: 0, won: 0, lost: 0, pending: 0 }, page: 1, pages: 1, status: billStatus },
  };

  const billFilter = {
    ...scope,
    agentId: actor.agentId,
    drawId: { in: drawIds },
    status: { in: COUNTED_STATUSES },
  } satisfies Prisma.BillWhereInput;
  const schema = databaseSchema().replaceAll('"', '""');
  const billsTable = Prisma.raw(`"${schema}"."bills"`);
  const itemsTable = Prisma.raw(`"${schema}"."bill_items"`);

  const [billTotals, winnerTotals, settlements, winners, slipsByFamily] = await Promise.all([
    prisma.bill.groupBy({
      by: ["drawId"],
      where: billFilter,
      _count: { _all: true },
      _sum: { totalStake: true, totalPayout: true },
    }),
    prisma.$queryRaw<Array<{ drawId: string; winners: number }>>(Prisma.sql`
      SELECT b."drawId", CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS winners
      FROM ${itemsTable} i
      JOIN ${billsTable} b ON b.id = i."billId"
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."agentId" = ${actor.agentId}
        AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}
        AND CAST(b.status AS TEXT) IN (${Prisma.join(COUNTED_STATUSES)})
      GROUP BY b."drawId"
    `),
    prisma.settlement.findMany({
      where: { ...scope, agentId: actor.agentId, drawId: { in: drawIds } },
      select: {
        drawId: true,
        commission: true,
        commissionRateSnapshot: true,
        commissionBaseRateSnapshot: true,
        commissionPromotionApplied: true,
      },
    }),
    prisma.bill.findMany({
      where: { ...billFilter, totalPayout: { gt: 0 } },
      orderBy: [{ totalPayout: "desc" }, { createdAt: "desc" }],
      take: 50,
      select: {
        id: true,
        drawSequence: true,
        title: true,
        totalStake: true,
        totalPayout: true,
        createdAt: true,
        draw: { select: { id: true, name: true } },
      },
    }),
    slipCountsByDraw({ organizationId: actor.organizationId, agentId: actor.agentId, drawIds }),
  ]);

  const billsByDraw = new Map(billTotals.map((row) => [row.drawId, row]));
  const winnersByDraw = new Map(winnerTotals.map((row) => [row.drawId, row.winners]));
  const settlementByDraw = new Map(settlements.map((row) => [row.drawId, row]));
  /*
   * ค่าคอมประมาณการของงวดที่ยังไม่ปิดบัญชีต้องคิดโปรโมชั่นด้วย
   *
   * ของเดิมใช้เรตปกติเสมอ Agent ที่ยอดถึงเกณฑ์ไปแล้วจึงเห็นตัวเลขต่ำกว่าที่จะได้จริง
   * จนกว่า Settlement จะรัน แล้วตัวเลขก็กระโดดขึ้นโดยไม่มีคำอธิบาย
   */
  const ownAgentId = actor.agentId;
  const thresholdGross = thresholdGrossOf(draws, billTotals.map((row) => ({ agentId: ownAgentId, drawId: row.drawId, gross: moneyDecimal(row._sum.totalStake) })));
  const sides = draws.map((draw): SimpleAgentRound => {
    const bill = billsByDraw.get(draw.id);
    const gross = moneyDecimal(bill?._sum.totalStake);
    const settlement = settlementByDraw.get(draw.id);
    const payout = moneyDecimal(bill?._sum.totalPayout);
    const basis = drawCommission({ agent: agentPromotionOf(agent), lotteryType: draw.lotteryType, drawDay: drawDay(draw), gross: moneyDecimal(gross), promotionGross: thresholdGross(ownAgentId, draw.id), payout: moneyDecimal(payout), settlement: settlementFactsOf(settlement) });
    return {
      drawId: draw.id,
      drawName: drawDisplayName(draw.name),
      cutoffAt: draw.cutoffAt,
      billCount: bill?._count._all ?? 0,
      winnerCount: winnersByDraw.get(draw.id) ?? 0,
      gross: moneyDecimal(gross),
      payout: moneyDecimal(payout),
      commission: basis.commission,
      commissionFinal: !basis.estimated,
      commissionRate: basis.rate,
      baseCommissionRate: basis.baseRate,
      promotionApplied: basis.promotionApplied,
    };
  });

  /* หวยลาวหนึ่งงวดมีสองฝั่ง ค่าคอมคิดแยกทีละฝั่งเหมือน Settlement แล้วบวกเป็นงวดเดียวที่ Agent เห็น */
  const sideById = new Map(sides.map((side) => [side.drawId, side]));
  const rounds = groupReportDraws(draws).map((logical): SimpleAgentRound => {
    const members = logical.memberIds.map((id) => sideById.get(id)!);
    const lead = members.find((side) => side.promotionApplied) ?? members[0]!;
    return {
      ...lead,
      drawId: logical.id,
      drawName: logical.name,
      cutoffAt: logical.cutoffAt,
      billCount: slipsByFamily.get(drawFamilyKey(logical)) ?? 0,
      winnerCount: members.reduce((sum, side) => sum + side.winnerCount, 0),
      gross: sumMoney(members.map((side) => side.gross)),
      payout: sumMoney(members.map((side) => side.payout)),
      commission: sumMoney(members.map((side) => side.commission)),
      commissionFinal: members.every((side) => side.commissionFinal || side.billCount === 0),
    };
  });

  const today = todayInBangkok();
  const promotion = promotionStatus(agentPromotionOf(agent), today);
  /*
   * เป้าของงวดที่ยังรับบิลอยู่เท่านั้น
   *
   * งวดที่ปิดรับไปแล้วเพิ่มยอดไม่ได้ การบอกว่า "ขาดอีก 1,600" จึงไม่มีประโยชน์
   * และทำให้คนเข้าใจผิดว่ายังทำได้
   */
  const drawById = new Map(draws.map((draw) => [draw.id, draw]));
  const promotionProgress: AgentPromotionProgress[] = promotion.state === "ACTIVE" || promotion.state === "ENDING_SOON"
    ? groupReportDraws(draws).flatMap((logical) => {
        const open = logical.memberIds.map((id) => drawById.get(id)!).filter((draw) => draw.status === "OPEN");
        const draw = open[0];
        if (!draw) return [];
        const day = drawDay(draw);
        if (promotion.startsOn && day < promotion.startsOn) return [];
        if (promotion.endsOn && day > promotion.endsOn) return [];
        const target = promotionTargetFor(agentPromotionOf(agent), promotionGroupOf(draw.lotteryType));
        if (!target) return [];
        // หวยลาวหนึ่งงวดมีเป้าเดียว นับยอดเลข 2-3 ตัวกับแบบชุดรวมกัน
        const gross = thresholdGross(ownAgentId, draw.id);
        const remaining = target.minGross.minus(gross);
        return [{
          drawId: logical.id,
          drawName: logical.name,
          cutoffAt: new Date(Math.max(...open.map((side) => side.cutoffAt.getTime()))),
          gross,
          minGross: target.minGross,
          remaining: remaining.isNegative() ? ZERO : remaining,
          reached: !gross.lessThan(target.minGross),
          promotionRate: rateDecimal(target.rate),
          baseRate: rateDecimal(draw.lotteryType === "THAI_GOVERNMENT" ? agent.commissionRate : agent.laoCommissionRate),
        }];
      }).sort((a, b) => a.cutoffAt.getTime() - b.cutoffAt.getTime())
    : [];

  const totals = {
    gross: sumMoney(rounds.map((round) => round.gross)),
    payout: sumMoney(rounds.map((round) => round.payout)),
    commission: sumMoney(rounds.map((round) => round.commission)),
    commissionFinal: rounds.every((round) => round.commissionFinal || round.billCount === 0),
  };
  /* สรุปอัตราที่ใช้จริง นับเฉพาะงวดที่มีบิล งวดเปล่าไม่ได้บอกอะไรเกี่ยวกับอัตรา */
  const commissionRates = summarizeCommissionRates(sides
    .filter((round) => round.billCount > 0)
    .map((round) => ({
      commission: round.commission,
      rate: round.commissionRate,
      baseRate: round.baseCommissionRate,
      promotionApplied: round.promotionApplied,
      estimated: !round.commissionFinal,
    })));
  // ส่ง id ของงวดไปตรง ๆ เพราะหามาก่อนหน้านี้แล้ว ไม่ต้องให้ listBetBills ถามซ้ำ
  const history = await listBetBills(actor, { tab: billStatus, drawIds, page: requestedPage, pageSize: 20 });

  return { agent, rounds, winners, drawOptions, drawScope, promotion, promotionProgress, commissionRates, selectedDrawId: drawScope.selectedDraw?.id ?? "", totals, billHistory: {
    rows: history.bills,
    counts: { all: history.counts.ALL, won: history.counts.WON, lost: history.counts.LOST, pending: history.counts.PENDING },
    page: history.page, pages: history.pageCount, status: billStatus,
  } };
}
