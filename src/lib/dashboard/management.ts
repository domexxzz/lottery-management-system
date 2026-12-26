import { countSlips, drawFamilyKey, slipKeyOf, slipTallies } from "@/lib/bills/slip-sql";
import { recentSlips } from "@/lib/bills/slips";
import { Prisma } from "@prisma/client";
import type { BillStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { orgScope, type Actor } from "@/lib/auth/context";
import { dashboardDrawLabel, resolveDashboardDrawScope } from "@/lib/dashboard/lottery-draw-filter";
import { reportCategoryLabel } from "@/lib/reports/draw-groups";
import { agentPromotionOf, commissionDecision } from "@/lib/agents/commission";
import { thresholdGrossOf } from "@/lib/agents/commission-basis";
import { countVisibleDraws } from "@/lib/draws/family";
import { drawDay } from "@/lib/draws/range";
import { commissionOfSatang, moneyDecimal, netOfSatang, toRateE4, type RateE4, type Satang } from "@/lib/money";

/**
 * ข้อมูลหน้าภาพรวมของ Owner/Admin
 *
 * เดิมหน้านี้ดึงบิลทุกใบขององค์กร (พร้อม Agent และจำนวนรายการ) มาวนรวมยอดใน Node.js
 * ราว 900 KB ต่อ request ที่ 2,000 บิล และโตตามจำนวนบิลตรง ๆ
 * ตอนนี้ให้ PostgreSQL รวมยอดและจัดกลุ่ม แล้วส่งกลับมาเฉพาะตัวเลขสรุปกับรายการสั้น ๆ
 */

export type DashboardFilter = { drawId?: string; lottery?: string; agentId?: string; status?: string; dateFrom?: string; dateTo?: string };

export const BILL_STATUSES: BillStatus[] = ["DRAFT", "CONFIRMED", "LOCKED", "SETTLED", "CANCELLED"];
/** บิลที่มีผลผูกพันทางเงิน ใช้ชุดเดียวกับหน้ารายงาน */
export const COUNTED_STATUSES: BillStatus[] = ["CONFIRMED", "LOCKED", "SETTLED"];

const THAI_SHORT_MONTHS = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."] as const;
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** key/label ของวันตามเวลาไทยแบบคงที่ ให้ HTML จาก server กับ client ตรงกันทุก locale */
export function bangkokDay(date: Date): { key: string; label: string } {
  const shifted = new Date(date.getTime() + BANGKOK_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  return {
    key: `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    label: `${day} ${THAI_SHORT_MONTHS[month]}`,
  };
}

/** เวลาเที่ยงคืนตามเวลาไทยของวันที่ date ตกอยู่ */
function bangkokMidnight(date: Date): Date {
  const shifted = date.getTime() + BANGKOK_OFFSET_MS;
  return new Date(shifted - (shifted % DAY_MS) - BANGKOK_OFFSET_MS);
}

function num(value: Prisma.Decimal | number | null | undefined): number {
  return value === null || value === undefined ? 0 : Number(value);
}

export async function loadManagementDashboard(actor: Actor, filters: DashboardFilter) {
  const scope = orgScope(actor);

  const parsedFrom = filters.dateFrom ? new Date(`${filters.dateFrom}T00:00:00+07:00`) : undefined;
  const parsedTo = filters.dateTo ? new Date(`${filters.dateTo}T23:59:59.999+07:00`) : undefined;
  const validFrom = parsedFrom && !Number.isNaN(parsedFrom.getTime()) ? parsedFrom : undefined;
  const validTo = parsedTo && !Number.isNaN(parsedTo.getTime()) ? parsedTo : undefined;
  const selectedStatus = BILL_STATUSES.includes(filters.status as BillStatus) ? (filters.status as BillStatus) : undefined;
  const physicalDraws = await prisma.draw.findMany({
    where: scope,
    orderBy: { cutoffAt: "desc" },
    select: { id: true, name: true, drawDate: true, status: true, cutoffAt: true, lotteryType: true, laoFamilyId: true },
  });
  const drawScope = resolveDashboardDrawScope(physicalDraws, filters.lottery, filters.drawId);
  const drawWhere: Prisma.BillWhereInput = drawScope.drawIds === undefined
    ? {}
    : { drawId: { in: drawScope.drawIds } };

  /** บิลทุกสถานะตามตัวกรอง ใช้กับรายการบิลล่าสุด */
  const listWhere: Prisma.BillWhereInput = {
    ...scope,
    ...drawWhere,
    ...(filters.agentId ? { agentId: filters.agentId } : {}),
    ...(selectedStatus ? { status: selectedStatus } : {}),
    ...(validFrom || validTo ? { createdAt: { ...(validFrom ? { gte: validFrom } : {}), ...(validTo ? { lte: validTo } : {}) } } : {}),
  };
  /**
   * บิลที่นำมาคิดยอดเงิน: ถ้าไม่ได้เลือกสถานะ นับเฉพาะบิลที่มีผลผูกพัน
   * เดิมนับบิลร่างและบิลที่ลบแล้วรวมเข้าไปในยอดขายด้วย ซึ่งไม่ตรงกับหน้ารายงาน
   */
  const moneyWhere: Prisma.BillWhereInput = selectedStatus
    ? COUNTED_STATUSES.includes(selectedStatus)
      ? listWhere
      : { ...listWhere, status: { in: [] } }
    : { ...listWhere, status: { in: COUNTED_STATUSES } };

  /** การ์ดผลบิลนับเฉพาะบิลที่ตรวจผลแล้ว เพื่อไม่ตีความบิลที่ยังรอผลเป็นบิลไม่ถูก */
  const settledWhere: Prisma.BillWhereInput = selectedStatus === undefined || selectedStatus === "SETTLED"
    ? { ...listWhere, status: "SETTLED" }
    : { ...listWhere, status: { in: [] } };

  /*
   * ดึง Agent มาพร้อมก้อนเดียวกัน ไม่รอให้รู้ก่อนว่าใช้ Agent คนไหน
   *
   * ของเดิมรอผล groupBy ก่อน แล้วค่อยถามด้วย id: { in: agentIds } หน้านี้จึงมี
   * สามชั้นที่ต้องรอกันเป็นลำดับ: ดึงงวด แล้ว Promise.all 14 คิวรี แล้วดึง Agent
   *
   * บนเครื่องพัฒนาไม่เห็นผล เพราะคุยกับ Postgres ผ่าน localhost แต่ production
   * เดิน Worker ไป Hyperdrive ไป Render ทุกชั้นคือค่าหน่วงเครือข่ายหนึ่งรอบเต็ม
   * ตัดชั้นที่สามออกจึงลดค่าหน่วงลงหนึ่งในสามของหน้านี้
   *
   * แลกกับการดึง Agent ทุกคนในองค์กรแทนเฉพาะคนที่ใช้ ซึ่งตาราง Agent มีหนึ่ง
   * แถวต่อตัวแทนหนึ่งราย เป็นหลักสิบถึงหลักร้อย ไม่ได้โตตามจำนวนบิล
   */
  const [totals, itemCount, perAgentDraw, recentBills, winnerTitles, awaitingClose, cancellationRows, activeAgents, settlementByDraw, settlementByAgent, winningGroups, losingGroups, settlementRates, agents, tallies] = await Promise.all([
    prisma.bill.aggregate({ where: moneyWhere, _sum: { totalStake: true, totalPayout: true } }),
    prisma.billItem.count({ where: { bill: moneyWhere } }),
    prisma.bill.groupBy({ by: ["agentId", "drawId"], where: moneyWhere, _sum: { totalStake: true, totalPayout: true } }),
    recentSlips(actor.organizationId, listWhere, 5),
    prisma.bill.groupBy({ by: ["title"], where: { ...moneyWhere, totalPayout: { gt: 0 } }, _count: { _all: true } }),
    countVisibleDraws({ ...scope, status: "SETTLED", ...(drawScope.drawIds === undefined ? {} : { id: { in: drawScope.drawIds } }) }),
    prisma.bill.findMany({ where: { ...listWhere, cancelRequestedAt: { not: null }, cancelledAt: null }, select: { id: true, slipId: true } }),
    prisma.agent.count({ where: { ...scope, status: "ACTIVE" } }),
    prisma.settlement.groupBy({
      by: ["drawId"],
      where: { ...scope, ...(drawScope.drawIds === undefined ? {} : { drawId: { in: drawScope.drawIds } }), ...(filters.agentId ? { agentId: filters.agentId } : {}) },
      _sum: { gross: true, payout: true, commission: true, net: true },
    }),
    prisma.settlement.groupBy({
      by: ["agentId"],
      where: { ...scope, ...(drawScope.drawIds === undefined ? {} : { drawId: { in: drawScope.drawIds } }), ...(filters.agentId ? { agentId: filters.agentId } : {}) },
      _sum: { gross: true, payout: true, commission: true, net: true },
    }),
    prisma.bill.groupBy({
      by: ["agentId", "drawId"],
      where: { ...settledWhere, totalPayout: { gt: 0 } },
      _sum: { totalStake: true, totalPayout: true },
    }),
    prisma.bill.groupBy({
      by: ["agentId", "drawId"],
      where: { ...settledWhere, totalPayout: { lte: 0 } },
      _sum: { totalStake: true, totalPayout: true },
    }),
    prisma.settlement.findMany({
      where: { ...scope, ...(drawScope.drawIds === undefined ? {} : { drawId: { in: drawScope.drawIds } }), ...(filters.agentId ? { agentId: filters.agentId } : {}) },
      select: { drawId: true, agentId: true, commissionRateSnapshot: true, commission: true, net: true },
    }),
    prisma.agent.findMany({
      where: scope,
      select: {
        id: true, code: true, name: true, commissionRate: true, laoCommissionRate: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    }),
    // จำนวนบิลนับเป็นใบ บิลที่มีหลายประเภทหวยเป็นหนึ่งใบเหมือนหน้ารายการบิล
    slipTallies({
      organizationId: actor.organizationId,
      agentId: filters.agentId || undefined,
      drawIds: drawScope.drawIds,
      statuses: selectedStatus ? COUNTED_STATUSES.filter((status) => status === selectedStatus) : COUNTED_STATUSES,
      dateFrom: validFrom,
      dateTo: validTo,
    }),
  ]);
  const tallied = (match: (row: (typeof tallies)[number]) => boolean) => tallies.filter(match).reduce((sum, row) => sum + row.count, 0);

  // งวดปัจจุบัน: งวดที่เลือก หรืองวดล่าสุดที่ยังไม่ปิด หรืองวดล่าสุด — ใช้รายการงวดที่ดึงมาแล้ว ไม่ query ซ้ำ
  const currentDraw = drawScope.selectedDraw
    ?? drawScope.logicalDraws.find((draw) => (draw.category === drawScope.category || drawScope.category === "ALL") && ["OPEN", "LOCKED", "RESULT_PENDING", "SETTLED"].includes(draw.status))
    ?? drawScope.logicalDraws.find((draw) => draw.category === drawScope.category || drawScope.category === "ALL")
    ?? drawScope.logicalDraws[0]
    ?? null;

  const agentById = new Map(agents.map((agent) => [agent.id, agent]));

  /** อัตราของคู่ Agent × งวด คิดโปรโมชั่นจากยอดของงวดนั้น (หวยลาวรวมสองฝั่ง) ไม่ใช่เรตปกติเสมอ */
  const thresholdGross = thresholdGrossOf(physicalDraws, perAgentDraw.map((row) => ({ agentId: row.agentId, drawId: row.drawId, gross: moneyDecimal(row._sum.totalStake) })));
  const rateOf = (agentId: string, drawId: string): number => {
    const agent = agentById.get(agentId);
    const draw = physicalDrawById.get(drawId);
    if (!agent || !draw) return 0;
    return Number(commissionDecision({
      agent: agentPromotionOf(agent),
      lotteryType: draw.lotteryType,
      drawDay: drawDay(draw),
      gross: thresholdGross(agentId, drawId),
    }).rate);
  };

  const gross = num(moneyDecimal(totals._sum.totalStake));
  const payout = num(moneyDecimal(totals._sum.totalPayout));
  const physicalDrawById = new Map(physicalDraws.map((draw) => [draw.id, draw]));
  /*
   * ค่าคอมของการ์ดสรุป คิดทีละ Agent × งวด แล้วรวม เป็นจำนวนเต็มสตางค์ทั้งหมด
   *
   * งวดที่คำนวณ Settlement แล้ว ใช้ค่าคอมที่ Settlement บันทึกไว้ตรง ๆ เพราะคือยอดที่ต้อง
   * จ่ายจริง เดิมคิดใหม่จากเรตปัจจุบันของ Agent ทุกครั้ง พอเปลี่ยนเรตหลังปิดบัญชี การ์ดนี้
   * จึงแสดงค่าคอมของงวดเก่าผิดไปตามเรตใหม่ (เทส: 25% เป็น 40% ขึ้น 513.81 แทน 321.14)
   *
   * งวดที่ยังไม่คำนวณเป็นค่าประมาณ ปัดทีละ Agent × งวดด้วย commissionOfSatang เหมือนที่
   * Settlement ปัด เดิมรวมทศนิยมแบบ float แล้วปัดครั้งเดียว จึงต่างจาก Settlement ได้หนึ่งสตางค์
   */
  const settledCommission = new Map(settlementRates.map((row) => [`${row.agentId}:${row.drawId}`, row.commission]));
  const commissionSatang = perAgentDraw.reduce<bigint>((sum, row) => {
    const settled = settledCommission.get(`${row.agentId}:${row.drawId}`);
    if (settled !== undefined) return sum + settled;
    const rowGross = (row._sum.totalStake ?? 0n) as Satang;
    return sum + commissionOfSatang({
      gross: rowGross,
      payout: (row._sum.totalPayout ?? 0n) as Satang,
      commissionRatePercent: toRateE4(rateOf(row.agentId, row.drawId)),
    });
  }, 0n) as Satang;
  const commission = num(moneyDecimal(commissionSatang));
  // ลูกค้าที่ถูกรางวัล นับตามชื่อที่ตัดช่องว่างและไม่สนตัวพิมพ์ บิลที่ไม่มีชื่อนับแยกทีละใบ
  const winnerKeys = new Set<string>();
  let unnamedWinners = 0;
  for (const row of winnerTitles) {
    const key = row.title.trim().toLocaleLowerCase("th-TH");
    if (key) winnerKeys.add(key);
    else unnamedWinners += row._count._all;
  }
  const summary = {
    gross,
    payout,
    commission,
    // คิดเป็นจำนวนเต็มสตางค์ ไม่ใช่ลบ float เพื่อให้ตรงกับ Settlement ทุกสตางค์
    net: num(moneyDecimal(netOfSatang({
      gross: (totals._sum.totalStake ?? 0n) as Satang,
      payout: (totals._sum.totalPayout ?? 0n) as Satang,
      commission: commissionSatang,
    }))),
    billCount: tallied(() => true),
    itemCount,
    winnerCount: winnerKeys.size + unnamedWinners,
  };

  /*
   * แยกยอดของบิลที่ปิดบัญชีแล้วเป็นบิลถูกรางวัลกับไม่ถูก เป็นจำนวนเต็มสตางค์
   *
   * ค่าคอมของแต่ละ Agent × งวดคือยอดที่ Settlement บันทึก (งวดที่ยังไม่คำนวณใช้ค่าประมาณที่
   * ปัดครั้งเดียว) ส่วนของบิลถูกรางวัลปัดของตัวเอง ส่วนของบิลไม่ถูกได้ส่วนที่เหลือ สองส่วนรวมกัน
   * จึงเท่ากับ Settlement ทุกสตางค์ เดิมรวมทศนิยมแบบ float แยกสองกลุ่มแล้วปัดแต่ละกลุ่ม ผลรวม
   * จึงต่างจาก Settlement ได้หนึ่งสตางค์
   *
   * เรตของงวดที่ยังไม่ปิดคิดเกณฑ์โปรโมชั่นจากยอดรวมของ Agent ในงวดนั้น ไม่ใช่ยอดของแค่บิล
   * ถูกรางวัลหรือแค่บิลไม่ถูก เพราะโปรโมชั่นตัดสินจากยอดขายทั้งงวด
   */
  const settledRateE4 = new Map(settlementRates.map((row) => [`${row.agentId}:${row.drawId}`, row.commissionRateSnapshot as RateE4]));
  type OutcomePart = { gross: bigint; payout: bigint; commission: bigint };
  const emptyPart = (): OutcomePart => ({ gross: 0n, payout: 0n, commission: 0n });
  const pairs = new Map<string, { agentId: string; drawId: string; win: OutcomePart; lose: OutcomePart }>();
  const collect = (rows: typeof winningGroups, side: "win" | "lose") => {
    for (const row of rows) {
      const key = `${row.agentId}:${row.drawId}`;
      const pair = pairs.get(key) ?? { agentId: row.agentId, drawId: row.drawId, win: emptyPart(), lose: emptyPart() };
      pair[side].gross += row._sum.totalStake ?? 0n;
      pair[side].payout += row._sum.totalPayout ?? 0n;
      pairs.set(key, pair);
    }
  };
  collect(winningGroups, "win");
  collect(losingGroups, "lose");
  const winningPart = emptyPart();
  const losingPart = emptyPart();
  for (const [key, pair] of pairs) {
    const totalGross = pair.win.gross + pair.lose.gross;
    const rate = settledRateE4.get(key) ?? toRateE4(rateOf(pair.agentId, pair.drawId));
    const commissionFor = (gross: bigint, payout: bigint) =>
      commissionOfSatang({ gross: gross as Satang, payout: payout as Satang, commissionRatePercent: rate });
    const total = settledCommission.get(key) ?? commissionFor(totalGross, pair.win.payout + pair.lose.payout);
    const winCommission = commissionFor(pair.win.gross, pair.win.payout);
    for (const [target, part, commission] of [[winningPart, pair.win, winCommission], [losingPart, pair.lose, total - winCommission]] as const) {
      target.gross += part.gross;
      target.payout += part.payout;
      target.commission += commission;
    }
  }
  const shown = (part: OutcomePart, billCount: number) => ({
    billCount,
    gross: num(moneyDecimal(part.gross)),
    payout: num(moneyDecimal(part.payout)),
    commission: num(moneyDecimal(part.commission)),
    net: num(moneyDecimal(part.gross - part.payout - part.commission)),
  });
  // กติกาเดียวกับหน้ารายการบิล: มีส่วนถูกรางวัล = ถูกรางวัล ยังมีส่วนรอผล = รอผล นอกนั้นไม่ถูก
  const winning = shown(winningPart, tallied((row) => row.won));
  const losing = shown(losingPart, tallied((row) => !row.won && row.status === "SETTLED"));
  const businessBreakdown = {
    winning,
    losing,
    settled: shown({
      gross: winningPart.gross + losingPart.gross,
      payout: winningPart.payout + losingPart.payout,
      commission: winningPart.commission + losingPart.commission,
    }, winning.billCount + losing.billCount),
    pendingBillCount: Math.max(0, summary.billCount - winning.billCount - losing.billCount),
  };

  // แนวโน้ม 7 วัน ดึงเฉพาะบิลในช่วง 7 วันนั้น ไม่ใช่ทุกบิล
  const latestCounted = await prisma.bill.findFirst({ where: moneyWhere, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  const chartEnd = validTo ?? latestCounted?.createdAt ?? currentDraw?.cutoffAt ?? new Date(0);
  const windowStart = bangkokMidnight(new Date(chartEnd.getTime() - 6 * DAY_MS));
  const windowEnd = new Date(bangkokMidnight(chartEnd).getTime() + DAY_MS - 1);
  const windowBills = await prisma.bill.findMany({
    where: { AND: [moneyWhere, { createdAt: { gte: windowStart, lte: windowEnd } }] },
    select: { id: true, slipId: true, createdAt: true, totalStake: true },
  });
  const salesByDay = new Map<string, number>();
  const billsByDay = new Map<string, number>();
  const firstSeen = new Map<string, Date>();
  for (const bill of windowBills) {
    const { key } = bangkokDay(bill.createdAt);
    salesByDay.set(key, (salesByDay.get(key) ?? 0) + moneyDecimal(bill.totalStake).toNumber());
    const seen = firstSeen.get(slipKeyOf(bill));
    if (!seen || bill.createdAt < seen) firstSeen.set(slipKeyOf(bill), bill.createdAt);
  }
  for (const createdAt of firstSeen.values()) {
    const { key } = bangkokDay(createdAt);
    billsByDay.set(key, (billsByDay.get(key) ?? 0) + 1);
  }
  const salesTrend = Array.from({ length: 7 }, (_, index) => {
    const { key, label } = bangkokDay(new Date(chartEnd.getTime() - (6 - index) * DAY_MS));
    return { key, label, value: salesByDay.get(key) ?? 0, bills: billsByDay.get(key) ?? 0 };
  });

  const rankingByAgent = new Map<string, number>();
  for (const row of perAgentDraw) {
    rankingByAgent.set(row.agentId, (rankingByAgent.get(row.agentId) ?? 0) + num(moneyDecimal(row._sum.totalStake)));
  }
  const rankedAgents = [...rankingByAgent]
    .map(([agentId, agentGross]) => ({
      agentCode: agentById.get(agentId)?.code ?? "-",
      agentName: agentById.get(agentId)?.name ?? "-",
      gross: agentGross,
      billCount: tallied((row) => row.agentId === agentId),
    }))
    .sort((a, b) => b.gross - a.gross)
    .slice(0, 5);

  // งวดที่สุทธิติดลบ รวมสองฝั่งของหวยลาวก่อน ให้ตรงกับแถวที่เห็นในหน้ารายงาน
  const netByAgentDraw = new Map<string, bigint>();
  for (const row of settlementRates) {
    const draw = physicalDrawById.get(row.drawId);
    const key = `${row.agentId}:${draw ? drawFamilyKey(draw) : row.drawId}`;
    netByAgentDraw.set(key, (netByAgentDraw.get(key) ?? 0n) + row.net);
  }
  const anomalyCount = [...netByAgentDraw.values()].filter((net) => net < 0n).length;

  const settlementByDrawId = new Map(settlementByDraw.map((row) => [row.drawId, row._sum]));
  const drawFinance = drawScope.logicalDraws
    .filter((draw) => drawScope.drawIds === undefined || draw.memberIds.some((id) => drawScope.drawIds?.includes(id)))
    .map((draw) => {
      const sums = draw.memberIds.map((id) => settlementByDrawId.get(id));
      return {
        id: draw.id,
        label: `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`,
        gross: sums.reduce((sum, row) => sum + num(moneyDecimal(row?.gross)), 0),
        payout: sums.reduce((sum, row) => sum + num(moneyDecimal(row?.payout)), 0),
        commission: sums.reduce((sum, row) => sum + num(moneyDecimal(row?.commission)), 0),
        net: sums.reduce((sum, row) => sum + num(moneyDecimal(row?.net)), 0),
      };
    })
    .filter((row) => row.gross !== 0 || row.payout !== 0 || row.commission !== 0 || row.net !== 0)
    .slice(0, 4);
  const agentFinance = settlementByAgent
    .map((row) => {
      const agent = agentById.get(row.agentId);
      return { agentId: row.agentId, label: agent ? `${agent.code} ${agent.name}` : "-", gross: num(moneyDecimal(row._sum.gross)), payout: num(moneyDecimal(row._sum.payout)), commission: num(moneyDecimal(row._sum.commission)), net: num(moneyDecimal(row._sum.net)) };
    })
    // หน้าภาพรวมแสดงเฉพาะ Top 5 ตามยอดขาย ที่เหลือดูได้ที่หน้าภาพรวม Agent
    .sort((a, b) => b.gross - a.gross)
    .slice(0, 5);

  return {
    selectedStatus,
    currentDraw,
    lotteryCategory: drawScope.category,
    selectedDrawId: drawScope.selectedDraw?.id,
    selectedPhysicalDrawIds: drawScope.selectedDraw?.memberIds ?? [],
    drawOptions: drawScope.logicalDraws.map((draw) => ({
      id: draw.id,
      name: `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`,
      status: draw.status,
      lotteryType: draw.lotteryType,
      category: draw.category,
    })),
    summary,
    businessBreakdown,
    recentBills,
    salesTrend,
    rankedAgents,
    drawFinance,
    agentFinance,
    awaitingClose,
    pendingCancellations: countSlips(cancellationRows),
    anomalyCount,
    activeAgents,
    validTo,
  };
}
