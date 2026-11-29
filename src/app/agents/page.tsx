import { rateDecimal } from "@/lib/money";
import { redirect } from "next/navigation";
import { getActor, orgScope } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { getOrganizationMapData } from "@/lib/agents/organization-map";
import { customerProfileKey } from "@/lib/customers/profile-key";
import { prisma } from "@/lib/db";
import { drawDay, inRange, monthShortcuts, parseDay, recentMonths, thaiDayLabel, todayInBangkok } from "@/lib/draws/range";
import { agentPromotionOf, promotionStatus } from "@/lib/agents/commission";
import { pickCurrentDraw } from "@/lib/bills/draw-scope";
import { DashboardIcon } from "../DashboardIcon";
import { AgentTable, type AgentTableRow } from "./AgentTable";
import { DashboardLotteryDrawFilter } from "../DashboardLotteryDrawFilter";
import { dashboardDrawLabel, resolveDashboardDrawScope, drawMatchesDashboardCategory } from "@/lib/dashboard/lottery-draw-filter";
import { reportCategoryLabel } from "@/lib/reports/draw-groups";
import "./agents.css";

export const dynamic = "force-dynamic";

const MONEY = new Intl.NumberFormat("th-TH", { notation: "compact", maximumFractionDigits: 1 });

export default async function AgentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await getActor();
  if (!actor) redirect("/login");
  if (actor.mustChangePassword) redirect("/change-password");
  if (!can(actor.role, "report.viewAllAgents")) redirect("/");

  const query = await searchParams;
  const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
  const drawId = first(query.drawId);
  const lottery = first(query.lottery);
  // ช่วงวันที่ (วันออกรางวัลของงวด) มาก่อนการเลือกงวดเดียว
  const from = parseDay(first(query.from));
  const to = parseDay(first(query.to));
  const byRange = Boolean(from || to);
  const physicalDraws = await prisma.draw.findMany({
    where: orgScope(actor),
    orderBy: { cutoffAt: "desc" },
    select: { id: true, name: true, status: true, drawDate: true, cutoffAt: true, lotteryType: true, laoFamilyId: true },
  });
  const drawScope = resolveDashboardDrawScope(physicalDraws, lottery, drawId);
  const organization = await prisma.organization.findUnique({
    where: { id: actor.organizationId },
    select: { name: true },
  });
  const currentDraw = byRange ? null : drawScope.selectedDraw;
  const rangeDraws = byRange
    ? physicalDraws.filter((draw) => drawMatchesDashboardCategory(draw, drawScope.category) && inRange(drawDay(draw), from, to))
    : [];
  const rangeLogicalDraws = resolveDashboardDrawScope(rangeDraws, lottery, undefined).logicalDraws;
  const filteredDrawIds = byRange ? rangeDraws.map((draw) => draw.id) : drawScope.drawIds;

  const mapData = await getOrganizationMapData(actor, filteredDrawIds);
  const performance = new Map(mapData.stats.map((row) => [row.agentId, row]));
  const customerRows = new Map<string, typeof mapData.topCustomers>();
  const customerCounts = new Map<string, number>();
  for (const customer of mapData.topCustomers) {
    const rows = customerRows.get(customer.agentId) ?? [];
    rows.push(customer);
    customerRows.set(customer.agentId, rows);
    customerCounts.set(customer.agentId, customer.customerCount);
  }

  const promotionToday = todayInBangkok();
  const nodes: AgentTableRow[] = mapData.agents
    .map((agent) => {
      const promotion = promotionStatus(agentPromotionOf(agent), promotionToday);
      const stats = performance.get(agent.id) ?? { sales: 0, billCount: 0, payout: 0, thaiCommission: 0, laoCommission: 0, thaiBaseRates: [], thaiPromotionRates: [], laoBaseRates: [], laoPromotionRates: [], thaiPromotionDraws: 0, laoPromotionDraws: 0, settledDraws: 0, commission: 0, net: 0 };
      const customers = customerRows.get(agent.id) ?? [];
      const drawQuery = currentDraw ? `?drawId=${currentDraw.id}` : "";
      return {
        id: agent.id,
        code: agent.code,
        name: agent.name,
        status: agent.status,
        commissionRate: rateDecimal(agent.commissionRate).toNumber(),
        laoCommissionRate: rateDecimal(agent.laoCommissionRate).toNumber(),
        commissionRateUpdatedAt: agent.commissionRateUpdatedAt.toISOString(),
        promotion: {
          state: promotion.state,
          startsOn: promotion.startsOn,
          endsOn: promotion.endsOn,
          daysLeft: promotion.daysLeft,
          thaiRate: promotion.thai ? Number(promotion.thai.rate) : null,
          thaiMinGross: promotion.thai ? Number(promotion.thai.minGross) : null,
          laoRate: promotion.lao ? Number(promotion.lao.rate) : null,
          laoMinGross: promotion.lao ? Number(promotion.lao.minGross) : null,
        },
        customerCount: customerCounts.get(agent.id) ?? 0,
        sales: stats.sales,
        billCount: stats.billCount,
        payout: stats.payout,
        thaiCommission: stats.thaiCommission,
        laoCommission: stats.laoCommission,
        thaiBaseRates: stats.thaiBaseRates,
        thaiPromotionRates: stats.thaiPromotionRates,
        laoBaseRates: stats.laoBaseRates,
        laoPromotionRates: stats.laoPromotionRates,
        thaiPromotionDraws: stats.thaiPromotionDraws,
        laoPromotionDraws: stats.laoPromotionDraws,
        settledDraws: stats.settledDraws,
        commission: stats.commission,
        net: stats.net,
        profileHref: `/agents/${agent.id}${drawQuery}`,
        customers: customers.map((customer) => ({
          key: customer.key,
          name: customer.name,
          billCount: customer.billCount,
          gross: customer.gross,
          profileHref: `/customers/${customerProfileKey(customer.name)}`,
        })),
      } satisfies AgentTableRow;
    })
    .sort((a, b) => b.sales - a.sales || a.code.localeCompare(b.code, "th-TH"));

  const totalSales = nodes.reduce((sum, agent) => sum + agent.sales, 0);
  const totalCustomers = nodes.reduce((sum, agent) => sum + agent.customerCount, 0);
  const activeAgents = nodes.filter((agent) => agent.status === "ACTIVE").length;
  const rangeLabel = byRange
    ? `${from ? thaiDayLabel(from) : "เริ่มต้น"} – ${to ? thaiDayLabel(to) : "ล่าสุด"} (${rangeLogicalDraws.length} งวด)`
    : null;
  const selectedDrawLabel = rangeLabel ?? (currentDraw ? `${reportCategoryLabel(currentDraw.category)} · ${dashboardDrawLabel(currentDraw)}` : drawScope.category === "ALL" ? "ทุกประเภท · ทุกงวด" : `${reportCategoryLabel(drawScope.category)} · ทุกงวด`);
  const exportParams = new URLSearchParams({
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(currentDraw ? { draw: currentDraw.id } : {}),
    ...(drawScope.category === "ALL" ? {} : { lottery: drawScope.category }),
  });
  const exportQuery = exportParams.size ? `?${exportParams}` : "";
  const organizationName = organization?.name ?? "ภาพรวมองค์กร";

  // คีย์ลัด: คำนวณฝั่ง server ตามเวลาไทย ไม่พึ่งนาฬิกาเครื่องผู้ใช้
  const now = new Date();
  const today = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const thisMonth = recentMonths(now, 1)[0]!;
  // งวดนี้ใช้กติกาเดียวกับหน้ารายการบิล: งวดที่เปิดรับอยู่ หรือออกรางวัลมาไม่เกิน 2 วัน
  const thisPhysicalDraw = pickCurrentDraw(physicalDraws, now) ?? physicalDraws[0] ?? null;
  const thisDraw = thisPhysicalDraw ? drawScope.logicalDraws.find((draw) => draw.memberIds.includes(thisPhysicalDraw.id)) ?? null : null;

  return <main className="agents-page agents-table-page">
    <header className="agents-map-header">
      <div className="agents-map-title"><span><DashboardIcon name="agent" /></span><div><p>AGENT OVERVIEW</p><h1>ภาพรวม Agent</h1><small>{organizationName} · {selectedDrawLabel} · เรียงตามยอดขาย กด ▸ เพื่อดูลูกค้า</small></div></div>
      <section className="agents-map-kpis" aria-label="สรุปโครงสร้าง Agent">
        <article><span><DashboardIcon name="agent" /></span><small>Agent</small><strong>{nodes.length}</strong></article>
        <article><i /><small>ใช้งาน</small><strong>{activeAgents}</strong></article>
        <article><span><DashboardIcon name="winner" /></span><small>ลูกค้า</small><strong>{totalCustomers}</strong></article>
        <article><span><DashboardIcon name="wallet" /></span><small>ยอดขาย</small><strong>{MONEY.format(totalSales)} ฿</strong></article>
      </section>
    </header>

    <DashboardLotteryDrawFilter
      className="agent-overview-lottery-filter"
      draws={drawScope.logicalDraws.map((draw) => ({ id: draw.id, label: `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`, lotteryType: draw.lotteryType, category: draw.category, status: draw.status }))}
      category={drawScope.category}
      selectedDrawId={currentDraw?.id}
      clearDateRangeOnDraw
    />

    <AgentTable
      selectedDrawId={currentDraw?.id ?? ""}
      from={from ?? ""}
      to={to ?? ""}
      months={monthShortcuts(physicalDraws.map(drawDay))}
      rangeDraws={rangeLogicalDraws.map((draw) => `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`)}
      shortcuts={{ today, monthFrom: thisMonth.from, monthTo: thisMonth.to, drawId: thisDraw?.id ?? "" }}
      exportHref={`/api/agents/export${exportQuery}`}
      agents={nodes}
    />
  </main>;
}
