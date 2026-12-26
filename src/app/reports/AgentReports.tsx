import { moneyDecimal, rateDecimal } from "@/lib/money";
import Link from "next/link";
import "./reports.css";
import type { Actor } from "@/lib/auth/context";
import { publicSlipCode, visibleBillNumber } from "@/lib/bills/numbering";
import { betStatusOf, groupLotteryParts } from "@/lib/bills/betting";
import { getSimpleAgentReport, type SimpleAgentBillFilter } from "@/lib/reports/agent-report";
import { CommissionRateNote } from "@/components/CommissionRateNote";
import { DashboardFilters } from "../DashboardFilters";
import { dashboardDrawLabel } from "@/lib/dashboard/lottery-draw-filter";
import { reportCategoryLabel } from "@/lib/reports/draw-groups";

const MONEY = new Intl.NumberFormat("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const DATE_TIME = new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" });
const DATE = new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeZone: "Asia/Bangkok" });
const FILTERS: Array<{ value: SimpleAgentBillFilter; label: string; count: "all" | "won" | "pending" | "lost" }> = [
  { value: "ALL", label: "ทุกบิล", count: "all" },
  { value: "WON", label: "ถูกรางวัล", count: "won" },
  { value: "PENDING", label: "รอผล", count: "pending" },
  { value: "LOST", label: "ไม่ถูกรางวัล", count: "lost" },
];

export async function AgentReports({ actor, selectedDrawId, billStatus = "ALL", page = 1, lottery, dateFrom, dateTo }: {
  actor: Actor; selectedDrawId?: string; billStatus?: SimpleAgentBillFilter; page?: number; lottery?: string; dateFrom?: string; dateTo?: string;
}) {
  const report = await getSimpleAgentReport(actor, selectedDrawId, billStatus, page, { lottery, dateFrom, dateTo });
  const history = report.billHistory;
  const selectedDraw = report.drawScope.selectedDraw;
  const scopeLabel = selectedDraw
    ? `${reportCategoryLabel(selectedDraw.category)} · ${dashboardDrawLabel(selectedDraw)}`
    : report.drawScope.category === "ALL" ? "รวมทุกงวด · ทุกประเภท" : `รวมทุกงวด · ${reportCategoryLabel(report.drawScope.category)}`;
  const href = (status: SimpleAgentBillFilter, targetPage = 1) => {
    const params = new URLSearchParams();
    if (selectedDraw) params.set("drawId", selectedDraw.id);
    if (report.drawScope.category !== "ALL") params.set("lottery", report.drawScope.category);
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    if (status !== "ALL") params.set("result", status);
    if (targetPage > 1) params.set("page", String(targetPage));
    return `/reports${params.size ? `?${params}` : ""}`;
  };

  return <main className="agent-reports-page agent-simple-report">
    <header className="agent-simple-hero">
      <div><p className="page-eyebrow">รายงาน Agent</p><h1>ยอดขาย รางวัล และบิลของฉัน</h1><p>เลือกประเภทหวย งวด หรือช่วงวันที่ เพื่อดูยอดรวมและบิลที่ถูกรางวัล</p></div>
      <div className="agent-simple-identity"><span>Agent</span><strong>{report.agent.code}</strong><small>{report.agent.name}</small></div>
    </header>
    <DashboardFilters
      draws={report.drawScope.logicalDraws.map((draw) => ({ id: draw.id, label: `${reportCategoryLabel(draw.category)} · ${dashboardDrawLabel(draw)}`, lotteryType: draw.lotteryType, category: draw.category, status: draw.status }))}
      category={report.drawScope.category}
      selectedDrawId={selectedDraw?.id}
    />
    {report.promotionProgress.length > 0 && <section className="agent-promotion-board" aria-labelledby="agent-promotion-heading">
      <header>
        <div>
          <p className="page-eyebrow">โปรโมชั่นค่าคอม</p>
          <h2 id="agent-promotion-heading">เป้ายอดขายของงวดที่ยังเปิดรับ</h2>
          <p>ทำยอดถึงเกณฑ์ในงวดไหน งวดนั้นได้ค่าคอมอัตราพิเศษ · ถึงวันที่ {report.promotion.endsOn}</p>
        </div>
        {report.promotion.daysLeft !== null && <span className={`agent-promotion-countdown ${report.promotion.state === "ENDING_SOON" ? "is-urgent" : ""}`}>
          {report.promotion.daysLeft === 0 ? "วันนี้วันสุดท้าย" : `เหลือ ${report.promotion.daysLeft} วัน`}
        </span>}
      </header>
      <div className="agent-promotion-targets">{report.promotionProgress.map((target) => {
        const gross = moneyDecimal(target.gross).toNumber();
        const minGross = Number(target.minGross);
        const percent = minGross > 0 ? Math.min(gross / minGross * 100, 100) : 0;
        return <article key={target.drawId} className={target.reached ? "is-reached" : undefined}>
          <div className="agent-promotion-target-head">
            <strong>{target.drawName}</strong>
            <small>ปิดรับ {DATE.format(target.cutoffAt)}</small>
          </div>
          <p className="agent-promotion-numbers">
            <b>{MONEY.format(gross)}</b>
            <span>/ {MONEY.format(minGross)} บาท</span>
          </p>
          <span className="agent-promotion-track" aria-hidden="true"><i style={{ width: `${percent}%` }} /></span>
          <p className="agent-promotion-result">
            {target.reached
              ? `ถึงเป้าแล้ว งวดนี้ได้ค่าคอม ${Number(target.promotionRate).toFixed(0)}% แทน ${Number(target.baseRate).toFixed(0)}%`
              : `อีก ${MONEY.format(Number(target.remaining))} บาท ได้ค่าคอม ${Number(target.promotionRate).toFixed(0)}% แทน ${Number(target.baseRate).toFixed(0)}%`}
          </p>
        </article>;
      })}</div>
    </section>}

    {report.drawOptions.length > 0 ? <>
      <section className="agent-bill-overview" aria-label="ยอดรวมตามตัวกรอง">
        <div className="agent-bill-overview-heading"><span>ข้อมูลที่กำลังดู</span><h2>{scopeLabel}</h2><p>{report.rounds.length.toLocaleString("th-TH")} งวด · เฉพาะบิลที่ยืนยันแล้ว</p></div>
        <div><span>ยอดขาย</span><strong>{MONEY.format(moneyDecimal(report.totals.gross).toNumber())}</strong><small>บาท</small></div>
        <div><span>จ่ายรางวัล</span><strong>{MONEY.format(moneyDecimal(report.totals.payout).toNumber())}</strong><small>บาท · งวดที่ออกผลแล้ว</small></div>
        <div><span>ค่าคอมของฉัน</span><strong>{MONEY.format(moneyDecimal(report.totals.commission).toNumber())}</strong><small>บาท · {report.totals.commissionFinal ? "คำนวณแล้ว" : "รวมยอดประมาณการของงวดที่รอผล"}</small><CommissionRateNote baseRates={report.commissionRates.baseRates} promotionRates={report.commissionRates.promotionRates} promotionDraws={report.commissionRates.promotionDraws} fallbackRate={rateDecimal(report.agent.commissionRate).toNumber()} estimated={report.commissionRates.estimated} /></div>
      </section>
      <section className="agent-bill-history" aria-labelledby="agent-bill-history-heading">
        <header><div><h2 id="agent-bill-history-heading">รายการบิลตามตัวกรอง</h2><p>เลือกสถานะ แล้วกด “ดูบิล” เพื่อดูเลขและรายการแทง · บิลหลายประเภทแสดงรวมทั้งใบ</p></div><Link href={selectedDraw ? `/bills?draw=${encodeURIComponent(selectedDraw.id)}&scope=all&all=1` : "/bills?scope=all&all=1"}>ไปหน้ารายการบิลทั้งหมด →</Link></header>
        <nav className="agent-bill-status-tabs" aria-label="กรองผลรางวัลของบิล">{FILTERS.map((filter) => <Link key={filter.value} href={href(filter.value)} className={history.status === filter.value ? "is-active" : ""} aria-current={history.status === filter.value ? "page" : undefined}>{filter.label} <b>{history.counts[filter.count].toLocaleString("th-TH")}</b></Link>)}</nav>
        {history.rows.length === 0 ? <div className="agent-simple-empty"><strong>ไม่มีบิลตามตัวกรองนี้</strong><p>ลองเลือกสถานะ ประเภทหวย งวด หรือวันที่อื่น</p></div> : <div className="agent-bill-list">{history.rows.map((bill) => {
          const status = betStatusOf(bill);
          const label = status === "WON" ? "ถูกรางวัล" : status === "LOST" ? "ไม่ถูกรางวัล" : "รอผล";
          return <article key={bill.id} className={`agent-bill-row is-${status.toLowerCase()}`}>
            <div className="agent-bill-main"><small>{visibleBillNumber(bill.drawSequence)} · รหัส {publicSlipCode(bill.drawSequence, bill.parts) ?? "—"} · {DATE_TIME.format(bill.createdAt)}</small><strong>{bill.title || "ไม่ระบุชื่อลูกค้า"}</strong><small>{groupLotteryParts(bill.parts).map((group) => `${group.label} · ${dashboardDrawLabel(group.parts[0]!.draw)}`).join(" / ")}</small></div>
            <span className="agent-bill-result">{label}</span>
            <div className="agent-bill-money"><span>ยอดเดิมพัน{bill.parts.length > 1 ? "รวมทั้งบิล" : ""} <b>{MONEY.format(moneyDecimal(bill.totalStake).toNumber())} บาท</b></span>{status === "WON" && <span>เงินรางวัล <b>{MONEY.format(moneyDecimal(bill.totalPayout).toNumber())} บาท</b></span>}</div>
            <Link className="agent-simple-detail" href={`/bills/${bill.id}`}>ดูบิล →</Link>
          </article>;
        })}</div>}
        {history.pages > 1 && <nav className="agent-bill-pagination" aria-label="หน้ารายการบิล">{history.page > 1 ? <Link href={href(history.status, history.page - 1)}>← ก่อนหน้า</Link> : <span />}<span>หน้า {history.page.toLocaleString("th-TH")} / {history.pages.toLocaleString("th-TH")}</span>{history.page < history.pages ? <Link href={href(history.status, history.page + 1)}>ถัดไป →</Link> : <span />}</nav>}
      </section>
    </> : <section className="agent-simple-empty agent-simple-no-draw"><strong>ยังไม่มีงวดสำหรับแสดงรายงาน</strong><p>เมื่อมีงวดและบิลที่ยืนยันแล้ว ข้อมูลจะปรากฏที่นี่</p></section>}
  </main>;
}
