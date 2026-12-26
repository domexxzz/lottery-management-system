import { agentPromotionOf } from "@/lib/agents/commission";
import Link from "next/link";
import { visibleBillNumber } from "@/lib/bills/numbering";
import { notFound, redirect } from "next/navigation";
import { Prisma } from "@prisma/client";
import type { BillStatus } from "@prisma/client";
import { getActor, orgScope } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { drawFamilyKey, slipCountsByDraw } from "@/lib/bills/slip-sql";
import { listBetBills } from "@/lib/bills/service";
import { prisma } from "@/lib/db";
import { BET_STATUS_LABEL, betStatusOf, drawNameWithoutLottery, groupLotteryParts } from "@/lib/bills/betting";
import { customerProfileKey } from "@/lib/customers/profile-key";
import { DashboardIcon as Icon } from "@/app/DashboardIcon";
import { DashboardFilters } from "@/app/DashboardFilters";
import { dashboardDrawLabel, drawMatchesDashboardCategory, resolveDashboardDrawScope } from "@/lib/dashboard/lottery-draw-filter";
import { groupReportDraws, reportCategoryLabel } from "@/lib/reports/draw-groups";
import { drawCommission, settlementFactsOf, summarizeCommissionRates, thresholdGrossOf, type DrawCommission } from "@/lib/agents/commission-basis";
import { CommissionRateNote } from "@/components/CommissionRateNote";
import { drawDay, inRange, parseDay } from "@/lib/draws/range";
import "./profile.css";
import { moneyDecimal, rateDecimal } from "@/lib/money";

export const dynamic = "force-dynamic";

const COUNTED_STATUSES: BillStatus[] = ["CONFIRMED", "LOCKED", "SETTLED"];
const MONEY = new Intl.NumberFormat("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const DATE_TIME = new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" });
const AGENT_STATUS: Record<string, string> = { ACTIVE: "ใช้งาน", SUSPENDED: "ระงับ", CLOSED: "ปิด" };
const SETTLEMENT_STATUS: Record<string, string> = { DRAFT: "คำนวณแล้ว", RECONCILED: "คำนวณแล้ว", APPROVED: "ปิดบัญชีแล้ว" };

export default async function AgentProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ drawId?: string; billPage?: string; lottery?: string; dateFrom?: string; dateTo?: string; showAllDraws?: string }>;
}) {
  const actor = await getActor();
  if (!actor) redirect("/login");
  if (actor.mustChangePassword) redirect("/change-password");
  if (!can(actor.role, "report.viewAllAgents")) redirect("/");

  const { id } = await params;
  const query = await searchParams;
  const scope = orgScope(actor);
  const [agent, draws] = await Promise.all([
    prisma.agent.findFirst({
      where: { ...scope, id },
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        commissionRate: true,
        laoCommissionRate: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
        creditLimit: true,
        perNumberLimit: true,
        user: { select: { id: true, login: true, lastLoginAt: true } },
      },
    }),
    prisma.draw.findMany({ where: scope, orderBy: { cutoffAt: "desc" }, select: { id: true, name: true, status: true, cutoffAt: true, drawDate: true, lotteryType: true, laoFamilyId: true } }),
  ]);
  if (!agent) notFound();

  const drawScope = resolveDashboardDrawScope(draws, query.lottery, query.drawId);
  const selectedDraw = drawScope.selectedDraw;
  const from = parseDay(query.dateFrom);
  const to = parseDay(query.dateTo);
  const filteredDrawIds = draws
    .filter((draw) => (drawScope.drawIds === undefined || drawScope.drawIds.includes(draw.id)) && drawMatchesDashboardCategory(draw, drawScope.category) && inRange(drawDay(draw), from, to))
    .map((draw) => draw.id);
  const hasDrawFilter = drawScope.drawIds !== undefined || Boolean(from || to);
  const requestedBillPage = Number.parseInt(query.billPage ?? "1", 10);
  const billPage = selectedDraw && Number.isFinite(requestedBillPage) && requestedBillPage > 0
    ? Math.min(requestedBillPage, 100_000)
    : 1;
  const billPageSize = selectedDraw ? 20 : 8;
  const billWhere: Prisma.BillWhereInput = {
    ...scope,
    agentId: agent.id,
    status: { in: COUNTED_STATUSES },
    ...(hasDrawFilter ? { drawId: { in: filteredDrawIds } } : {}),
  };
  const settlementWhere: Prisma.SettlementWhereInput = {
    ...scope,
    agentId: agent.id,
    ...(hasDrawFilter ? { drawId: { in: filteredDrawIds } } : {}),
  };

  const [billTotals, itemTotals, winningCustomers, slips, billsByDraw, slipsByFamily, prizeGroups, winningItems, settlements] = await Promise.all([
    prisma.bill.aggregate({ where: billWhere, _sum: { totalStake: true, totalPayout: true } }),
    prisma.billItem.aggregate({ where: { bill: billWhere }, _count: { _all: true } }),
    prisma.bill.findMany({ where: { ...billWhere, totalPayout: { gt: 0 } }, distinct: ["title"], select: { title: true } }),
    // บิลหลายประเภทหวยเป็นหนึ่งใบ รวมและแบ่งหน้าแบบเดียวกับหน้ารายการบิล
    listBetBills(actor, { tab: "ALL", agentId: agent.id, drawIds: hasDrawFilter ? filteredDrawIds : undefined, page: billPage, pageSize: billPageSize }),
    prisma.bill.groupBy({ by: ["drawId"], where: billWhere, _sum: { totalStake: true, totalPayout: true } }),
    slipCountsByDraw({ organizationId: actor.organizationId, agentId: agent.id, drawIds: hasDrawFilter ? filteredDrawIds : undefined }),
    prisma.billItem.groupBy({ by: ["prizeTypeId"], where: { bill: billWhere }, _count: { _all: true }, _sum: { stake: true, payout: true } }),
    prisma.billItem.count({ where: { bill: billWhere, isWinner: true } }),
    prisma.settlement.findMany({ where: settlementWhere, select: { drawId: true, gross: true, payout: true, commission: true, net: true, status: true, calculatedAt: true, commissionRateSnapshot: true, commissionBaseRateSnapshot: true, commissionPromotionApplied: true } }),
  ]);

  const gross = moneyDecimal(billTotals._sum.totalStake).toNumber();
  const payout = moneyDecimal(billTotals._sum.totalPayout).toNumber();
  const recentBills = slips.bills;
  const billCount = slips.total;
  const itemCount = itemTotals._count._all;
  const winnerCount = new Set(winningCustomers.map((bill) => bill.title.trim().toLocaleLowerCase("th-TH"))).size;
  const commissionRate = rateDecimal(agent.commissionRate).toNumber();
  const laoCommissionRate = rateDecimal(agent.laoCommissionRate).toNumber();
  const averageBill = billCount > 0 ? gross / billCount : 0;
  const winnerRate = billCount > 0 ? winnerCount / billCount * 100 : 0;
  const drawById = new Map(draws.map((draw) => [draw.id, draw]));
  const settlementByDraw = new Map(settlements.map((row) => [row.drawId, row]));
  /*
   * ค่าคอมคิดจากยอดขาย (COMMISSION_BASE = GROSS)
   *
   * งวดที่คำนวณแล้วใช้ยอดจริงจาก Settlement ส่วนงวดที่ยังไม่คำนวณประมาณจากกฎเดียวกัน
   * ของเดิมประมาณด้วยเรตปกติเสมอ งวดที่ยอดถึงเกณฑ์โปรโมชั่นแล้วจึงแสดงต่ำกว่าความจริง
   */
  const thresholdGross = thresholdGrossOf(draws, billsByDraw.map((row) => ({ agentId: agent.id, drawId: row.drawId, gross: moneyDecimal(row._sum.totalStake) })));
  const moneyOf = (drawId: string, drawGross: number, drawPayout: number) => {
    const settlement = settlementByDraw.get(drawId);
    const draw = drawById.get(drawId);
    const basis: DrawCommission = drawCommission({
      agent: agentPromotionOf(agent),
      lotteryType: draw?.lotteryType ?? "THAI_GOVERNMENT",
      drawDay: draw ? drawDay(draw) : "",
      gross: new Prisma.Decimal(drawGross),
      promotionGross: thresholdGross(agent.id, drawId),
      payout: new Prisma.Decimal(drawPayout),
      settlement: settlementFactsOf(settlement),
    });
    const amount = moneyDecimal(basis.commission).toNumber();
    const drawNet = drawGross - amount;
    return { commission: amount, basis, estimated: basis.estimated, net: drawNet, payout: drawPayout, profit: drawNet - drawPayout };
  };
  // ค่าคอมคิดแยกทีละฝั่งของหวยลาวเหมือน Settlement แล้วรวมเป็นแถวเดียวต่องวดด้านล่าง
  const sideRows = billsByDraw.map((row) => ({ draw: drawById.get(row.drawId), gross: moneyDecimal(row._sum.totalStake).toNumber(), payout: moneyDecimal(row._sum.totalPayout).toNumber(), settlement: settlementByDraw.get(row.drawId), money: moneyOf(row.drawId, moneyDecimal(row._sum.totalStake).toNumber(), moneyDecimal(row._sum.totalPayout).toNumber()) })).filter((row) => row.draw).sort((a, b) => b.draw!.cutoffAt.getTime() - a.draw!.cutoffAt.getTime());
  const sideByDraw = new Map(sideRows.map((row) => [row.draw!.id, row]));
  const performanceRows = groupReportDraws(sideRows.map((row) => row.draw!)).map((draw) => {
    const sides = draw.memberIds.map((id) => sideByDraw.get(id)!);
    const total = (pick: (side: (typeof sides)[number]) => number) => sides.reduce((sum, side) => sum + pick(side), 0);
    return {
      draw,
      bills: slipsByFamily.get(drawFamilyKey(draw)) ?? 0,
      gross: total((side) => side.gross),
      payout: total((side) => side.payout),
      commission: total((side) => side.money.commission),
      net: total((side) => side.money.net),
      profit: total((side) => side.money.profit),
      rates: [...new Set(sides.map((side) => Number(side.money.basis.rate)))].sort((a, b) => a - b),
      promotionApplied: sides.some((side) => side.money.basis.promotionApplied),
      estimated: sides.some((side) => side.money.estimated),
      // ยังมีฝั่งที่ไม่คำนวณ ถือว่าทั้งงวดยังรอผล
      settlementStatus: sides.every((side) => side.settlement)
        ? (["DRAFT", "RECONCILED", "APPROVED"] as const).find((status) => sides.some((side) => side.settlement!.status === status)) ?? null
        : null,
    };
  });
  const showAllPerformance = query.showAllDraws === "1" || Boolean(selectedDraw);
  const visiblePerformanceRows = showAllPerformance ? performanceRows : performanceRows.slice(0, 5);
  // ยอดรวมของทุกงวดในขอบเขตที่เลือก: ยอดสุทธิ = ยอดขาย − ค่าคอม · กำไร/ขาดทุน = ยอดสุทธิ − จ่ายรางวัล
  const thaiRates = summarizeCommissionRates(sideRows.filter((row) => row.draw!.lotteryType === "THAI_GOVERNMENT").map((row) => row.money.basis));
  const laoRates = summarizeCommissionRates(sideRows.filter((row) => row.draw!.lotteryType !== "THAI_GOVERNMENT").map((row) => row.money.basis));
  const laoPromotionDraws = performanceRows.filter((row) => row.promotionApplied && row.draw.lotteryType !== "THAI_GOVERNMENT").length;
  const promotionDraws = thaiRates.promotionDraws + laoPromotionDraws;
  const commissionByLottery = sideRows.reduce((sum, row) => {
    if (row.draw!.lotteryType === "THAI_GOVERNMENT") sum.thai += row.money.commission;
    else sum.lao += row.money.commission;
    return sum;
  }, { thai: 0, lao: 0 });
  const commission = commissionByLottery.thai + commissionByLottery.lao;
  const hasEstimatedCommission = performanceRows.some((row) => row.estimated);
  const hasUnsettled = performanceRows.some((row) => !row.settlementStatus);
  const net = gross - commission;
  const profit = net - payout;
  const prizeTypeIds = prizeGroups.map((row) => row.prizeTypeId);
  const prizeTypes = prizeTypeIds.length ? await prisma.prizeType.findMany({ where: { ...scope, id: { in: prizeTypeIds } }, select: { id: true, code: true, name: true } }) : [];
  const prizeById = new Map(prizeTypes.map((row) => [row.id, row]));
  const topPrizes = prizeGroups.map((row) => ({ prize: prizeById.get(row.prizeTypeId), count: row._count._all, stake: moneyDecimal(row._sum.stake).toNumber(), payout: moneyDecimal(row._sum.payout).toNumber() })).filter((row) => row.prize).sort((a, b) => b.stake - a.stake).slice(0, 5);
  const maxPrizeStake = Math.max(...topPrizes.map((row) => row.stake), 1);
  const selectedLabel = selectedDraw ? `${reportCategoryLabel(selectedDraw.category)} · ${dashboardDrawLabel(selectedDraw)}` : drawScope.category === "ALL" ? "ข้อมูลทั้งหมด" : `รวมทุกงวด ${reportCategoryLabel(drawScope.category)}`;
  const billPageCount = Math.max(Math.ceil(billCount / billPageSize), 1);
  if (selectedDraw && billCount > 0 && billPage > billPageCount) {
    const params = new URLSearchParams({ drawId: selectedDraw.id, billPage: String(billPageCount) });
    if (drawScope.category !== "ALL") params.set("lottery", drawScope.category);
    redirect(`/agents/${agent.id}?${params}#agent-bills`);
  }
  const billPageHref = (page: number) => {
    const params = new URLSearchParams();
    if (selectedDraw) params.set("drawId", selectedDraw.id);
    if (drawScope.category !== "ALL") params.set("lottery", drawScope.category);
    if (from) params.set("dateFrom", from);
    if (to) params.set("dateTo", to);
    if (showAllPerformance) params.set("showAllDraws", "1");
    if (page > 1) params.set("billPage", String(page));
    const search = params.toString();
    return `/agents/${agent.id}${search ? `?${search}` : ""}#agent-bills`;
  };
  const performanceHref = (showAll: boolean) => {
    const params = new URLSearchParams();
    if (selectedDraw) params.set("drawId", selectedDraw.id);
    if (drawScope.category !== "ALL") params.set("lottery", drawScope.category);
    if (from) params.set("dateFrom", from);
    if (to) params.set("dateTo", to);
    if (showAll) params.set("showAllDraws", "1");
    const search = params.toString();
    return `/agents/${agent.id}${search ? `?${search}` : ""}#agent-performance`;
  };

  return <main className="agent-profile-page">
    <p className="agent-profile-back"><Link href={selectedDraw ? `/draws/${selectedDraw.memberIds[0]}` : "/agents"}>{selectedDraw ? `← กลับไปงวด ${selectedDraw.name}` : "← กลับหน้าจัดการ Agent"}</Link></p>
    <header className="agent-profile-hero">
      <div className="agent-profile-person"><span>{agent.code.slice(0, 2)}</span><div><p>Agent Intelligence Profile</p><h1>{agent.code} · {agent.name}</h1><div><b className={`profile-status status-${agent.status.toLowerCase()}`}>{AGENT_STATUS[agent.status]}</b><small>{agent.user ? `บัญชี ${agent.user.login}` : "ยังไม่ผูกบัญชีผู้ใช้"}</small></div></div></div>
      <div className="agent-profile-hero-actions">
        {agent.user && (
          <div className="agent-profile-buttons">
            {/* หน้าแก้ไขผู้ใช้ต้องมีสิทธิ์ user.manage จึงซ่อนปุ่มจากคนที่ไม่มีสิทธิ์ */}
            {can(actor.role, "user.manage") && (
              <Link className="agent-profile-edit" href={`/users/${agent.user.id}/edit`}>
                แก้ไขข้อมูล
              </Link>
            )}
          </div>
        )}
      </div>
    </header>

    <section className="agent-profile-search" aria-label="ค้นหาและกรองประวัติ Agent">
      <DashboardFilters
        draws={drawScope.logicalDraws.map((draw) => ({ id: draw.id, label: `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`, lotteryType: draw.lotteryType, category: draw.category, status: draw.status }))}
        category={drawScope.category}
        selectedDrawId={selectedDraw?.id}
      />
    </section>

    <p className="agent-profile-accounting"><Link href={`/reports/accounting?period=month&agentId=${agent.id}`}>ดูสรุปบัญชีของ Agent นี้ รายงวด / รายเดือน / รายปี →</Link></p>
    <section className="agent-profile-limits" aria-label="ข้อมูล Agent"><div><span>ค่าคอมหวยรัฐบาล</span><strong>{rateDecimal(agent.commissionRate).toFixed(2)}%</strong></div><div><span>ค่าคอมหวยลาว</span><strong>{rateDecimal(agent.laoCommissionRate).toFixed(2)}%</strong></div><div><span>วงเงินต่องวด</span><strong>{agent.creditLimit ? `${MONEY.format(moneyDecimal(agent.creditLimit).toNumber())} บาท` : "ไม่จำกัด"}</strong></div><div><span>วงเงินต่อเลข</span><strong>{agent.perNumberLimit ? `${MONEY.format(moneyDecimal(agent.perNumberLimit).toNumber())} บาท` : "ไม่จำกัด"}</strong></div><div><span>เข้าใช้ล่าสุด</span><strong>{agent.user?.lastLoginAt ? DATE_TIME.format(agent.user.lastLoginAt) : "ยังไม่เคยเข้าใช้"}</strong></div></section>

    <section className="agent-profile-kpis" aria-label={`ตัวเลขสรุป ${selectedLabel}`}>
      <article><span><Icon name="bill" /></span><div><small>{selectedDraw ? "ยอดขายงวดนี้" : "ยอดขายรวม"}</small><strong>{MONEY.format(gross)}</strong><em>เงินที่ลูกค้าแทงทั้งหมด · {billCount} บิล · เฉลี่ย {MONEY.format(averageBill)} บาท/บิล</em></div></article>
      <article className="agent-profile-commission-card"><span><Icon name="agent" /></span><div><small>ค่าคอม Agent</small><strong>{MONEY.format(commission)} <small>บาท</small></strong><div className="agent-profile-commission-breakdown"><span>หวยไทย <b>{MONEY.format(commissionByLottery.thai)}</b><CommissionRateNote baseRates={thaiRates.baseRates} promotionRates={thaiRates.promotionRates} promotionDraws={thaiRates.promotionDraws} fallbackRate={commissionRate} estimated={thaiRates.estimated} /></span><span>หวยลาว <b>{MONEY.format(commissionByLottery.lao)}</b><CommissionRateNote baseRates={laoRates.baseRates} promotionRates={laoRates.promotionRates} promotionDraws={laoPromotionDraws} fallbackRate={laoCommissionRate} estimated={laoRates.estimated} /></span><span className="total">ค่าคอมรวม <b>{MONEY.format(commission)}</b></span></div>{promotionDraws > 0 && <em className="agent-profile-promotion-note">เข้าเกณฑ์โปรโมชั่นแล้ว {promotionDraws} งวด · คิดค่าคอมด้วยอัตราโปรโมชั่นให้แล้ว</em>}{hasEstimatedCommission && <em>งวดที่ยังไม่ออกผลเป็นยอดประมาณ คิดเรตโปรโมชั่นให้ด้วยเมื่อยอดถึงเกณฑ์</em>}</div></article>
      <article><span><Icon name="report" /></span><div><small>ยอดสุทธิ</small><strong>{MONEY.format(net)}</strong><em>ยอดขาย − ค่าคอม (ยังไม่หักค่ารางวัล)</em></div></article>
      <article><span><Icon name="draw" /></span><div><small>จ่ายรางวัล</small><strong>{MONEY.format(payout)}</strong><em>เงินที่ต้องจ่ายลูกค้าที่ถูกรางวัล{hasUnsettled ? " · งวดที่ยังไม่ออกผลยังเป็น 0" : ""}</em></div></article>
      <article><span><Icon name="winner" /></span><div><small>ลูกค้าถูกรางวัล</small><strong>{winnerCount} คน</strong><em>{winningItems} รายการที่ถูก · {winnerRate.toFixed(1)}% ของบิล</em></div></article>
      <article className={profit < 0 ? "negative" : "positive"}><span><Icon name="analytics" /></span><div><small>{profit < 0 ? "ขาดทุน" : "กำไร"}</small><strong>{profit < 0 ? "−" : ""}{MONEY.format(Math.abs(profit))}</strong><em>ยอดสุทธิ − จ่ายรางวัล = เงินที่เราได้/เสียจริง</em></div></article>
    </section>

    <section className="agent-profile-grid">
      <article className="agent-profile-panel performance-panel" id="agent-performance"><header><div><p>Round Performance</p><h2>ผลงานแยกตามงวด</h2></div><div className="performance-panel-actions"><span>{showAllPerformance ? `ทั้งหมด ${performanceRows.length} งวด` : `${Math.min(performanceRows.length, 5)} งวดล่าสุด`}</span>{performanceRows.length > 5 && <Link href={performanceHref(!showAllPerformance)}>{showAllPerformance ? "แสดง 5 งวดล่าสุด" : "ดูเพิ่มเติม"}</Link>}</div></header>{performanceRows.length === 0 ? <p className="profile-empty">ยังไม่มีข้อมูลในงวดที่เลือก</p> : <div className="profile-table-wrap"><table><thead><tr><th>งวด</th><th className="num">บิล</th><th className="num">ยอดขาย</th><th className="num">ค่าคอม</th><th className="num">ยอดสุทธิ</th><th className="num">จ่ายรางวัล</th><th className="num">กำไร/ขาดทุน</th><th>Settlement</th></tr></thead><tbody>{visiblePerformanceRows.map((row) => <tr key={row.draw.id}><td><Link href={`/draws/${row.draw.id}`}>{row.draw.name}</Link><small>{DATE_TIME.format(row.draw.cutoffAt)}</small></td><td className="num">{row.bills}</td><td className="num">{MONEY.format(row.gross)}</td><td className="num">{MONEY.format(row.commission)}<small className="agent-profile-rate">{row.rates.map((rate) => `${rate.toLocaleString("th-TH", { maximumFractionDigits: 2 })}%`).join(" / ")}{row.promotionApplied && <b> โปรฯ</b>}{row.estimated && " ประมาณการ"}</small></td><td className="num">{MONEY.format(row.net)}</td><td className="num">{row.settlementStatus ? MONEY.format(row.payout) : "รอผล"}</td><td className={`num ${row.profit < 0 ? "negative-value" : "positive-value"}`}>{row.settlementStatus ? `${row.profit < 0 ? "−" : "+"}${MONEY.format(Math.abs(row.profit))}` : "รอผล"}</td><td><b className={`profile-settlement ${row.settlementStatus ? "ready" : "pending"}`}>{row.settlementStatus ? SETTLEMENT_STATUS[row.settlementStatus] : "ยังไม่คำนวณ"}</b></td></tr>)}</tbody></table></div>}</article>

      <article className="agent-profile-panel prize-panel"><header><div><p>Sales Mix</p><h2>ประเภทรางวัลที่ขายดี</h2></div><span>Top 5</span></header>{topPrizes.length === 0 ? <p className="profile-empty">ยังไม่มีรายการขาย</p> : <div className="profile-prize-list">{topPrizes.map((row, index) => <div key={row.prize!.id}><b>{index + 1}</b><div><strong>{row.prize!.code}. {row.prize!.name}</strong><span><i style={{ width: `${row.stake / maxPrizeStake * 100}%` }} /></span><small>{row.count} รายการ · จ่าย {MONEY.format(row.payout)}</small></div><em>{MONEY.format(row.stake)}</em></div>)}</div>}</article>
    </section>

    <section className="agent-profile-panel recent-bills-panel" id="agent-bills">
      <header>
        <div><p>{selectedDraw ? "Draw Bills" : "Recent Activity"}</p><h2>{selectedDraw ? `บิลของงวด ${selectedDraw.name}` : "บิลล่าสุดของ Agent"}</h2></div>
        <span>{billCount.toLocaleString("th-TH")} บิล</span>
      </header>
      {recentBills.length === 0 ? <p className="profile-empty">ยังไม่มีบิลในงวดนี้</p> : <>
        <ol className="agent-bill-cards">
          {recentBills.map((bill, index) => {
            const betStatus = betStatusOf(bill);
            const payout = moneyDecimal(bill.totalPayout).toNumber();
            const position = (billPage - 1) * billPageSize + index + 1;
            return <li key={bill.id} className="agent-bill-card">
              <header>
                <div><span>{position}</span><p><small>เลขบิล</small><Link href={`/bills/${bill.id}`}>{visibleBillNumber(bill.drawSequence)}</Link></p></div>
                <b className={`agent-bill-state is-${betStatus.toLowerCase()}`}>{BET_STATUS_LABEL[betStatus]}</b>
              </header>
              <div className="agent-bill-owner">
                <p><small>ชื่อลูกค้า</small><Link href={`/customers/${customerProfileKey(bill.title)}`}>{bill.title}</Link></p>
                <p><small>ชื่อ Agent</small><strong>{agent.code} · {agent.name}</strong></p>
              </div>
              <div className="agent-bill-numbers">
                <div><small>{groupLotteryParts(bill.parts).length > 1 ? `${groupLotteryParts(bill.parts).length} ประเภทหวยในบิลนี้` : "งวด"}</small>{groupLotteryParts(bill.parts).map((group) => <strong key={group.key}>{group.label} · {drawNameWithoutLottery(group.parts[0]!.draw)}{group.parts.every((part) => part.status === "CANCELLED") ? " (ลบแล้ว)" : ""}</strong>)}</div>
                <div><small>ยอดเดิมพัน</small><strong>{MONEY.format(moneyDecimal(bill.totalStake).toNumber())} บาท</strong></div>
                <div><small>จำนวนเลข</small><strong>{bill._count.items.toLocaleString("th-TH")} รายการ</strong></div>
                <div><small>เงินรางวัล</small><strong className={payout > 0 ? "is-won" : undefined}>{payout > 0 ? `${MONEY.format(payout)} บาท` : "—"}</strong></div>
              </div>
              <footer><time dateTime={bill.createdAt.toISOString()}>▣ {DATE_TIME.format(bill.createdAt)}</time><Link className="profile-bill-detail" href={`/bills/${bill.id}`}>ดูรายละเอียด</Link></footer>
            </li>;
          })}
        </ol>
        {selectedDraw && billPageCount > 1 && <nav className="profile-bill-pagination" aria-label="เปลี่ยนหน้ารายการบิล">{billPage > 1 ? <Link href={billPageHref(billPage - 1)}>← ก่อนหน้า</Link> : <span>← ก่อนหน้า</span>}<b>หน้า {Math.min(billPage, billPageCount)} / {billPageCount}</b>{billPage < billPageCount ? <Link href={billPageHref(billPage + 1)}>ถัดไป →</Link> : <span>ถัดไป →</span>}</nav>}
      </>}
    </section>
  </main>;
}
