import { moneyDecimal } from "@/lib/money";
import Link from "next/link";
import {
  BET_STATUS_LABEL,
  BET_TABS,
  betStatusOf,
  drawDateLabel,
  lotteryLabel,
  type BetTab,
} from "@/lib/bills/betting";
import { listBetBills } from "@/lib/bills/service";
import { historyHref, type DrawScope, type ParsedHistoryFilter } from "@/lib/bills/history-filter";
import type { ResolvedHistoryScope } from "@/lib/bills/history-scope";
import { drawStage, timeLeftLabel } from "@/lib/bills/draw-scope";
import type { Actor } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { AgentBillFilters } from "./AgentBillFilters";
import { ReportExportButtons } from "@/components/ReportExportButtons";
import { LotteryFlag, ThaiFlag } from "./ThaiFlag";
import { publicSlipCode } from "@/lib/bills/numbering";

const TAB_LABEL: Record<BetTab, string> = {
  ALL: "ทั้งหมด",
  PENDING: "กำลังแทง",
  WON: "ถูกรางวัล",
  LOST: "ไม่ถูกรางวัล",
  CANCELLED: "ลบแล้ว",
};

const TAB_ICON: Record<BetTab, string> = {
  ALL: "M12 3 3 8l9 5 9-5-9-5ZM3 13l9 5 9-5M3 17.5l9 5 9-5",
  PENDING: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  WON: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4ZM17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3",
  LOST: "M15 9l-6 6M9 9l6 6M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  CANCELLED: "M5.6 5.6l12.8 12.8M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
};

/** สถานะรองที่มือถือรวมไว้ในปุ่ม "เพิ่มเติม" */
const MORE_TABS: readonly BetTab[] = ["LOST", "CANCELLED"];

type LotteryFilter ="ALL" | "THAI_GOVERNMENT" | "LAO_COMBINED" | "LAO" | "LAO_SET";
const LOTTERY_FILTERS: readonly LotteryFilter[] = ["ALL", "THAI_GOVERNMENT", "LAO_COMBINED", "LAO", "LAO_SET"];
const lotteryFilterLabel = (value: Exclude<LotteryFilter, "ALL">) => value === "LAO_COMBINED" ? "หวยลาวและหวยลาวชุด" : lotteryLabel(value);

const SCOPE_LABEL: Record<DrawScope, string> = {
  current: "งวดปัจจุบัน",
  past: "งวดย้อนหลัง",
  all: "ทุกงวด",
};

const DATE_TIME = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZone: "Asia/Bangkok",
});

const THAI_DATE_TIME = new Intl.DateTimeFormat("th-TH", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Bangkok",
});

export function slipDateTime(date: Date): string {
  return DATE_TIME.format(date).replace(",", "");
}

function baht(value: number): string {
  return value.toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** เลขหน้าที่แสดง: หน้าแรก หน้าสุดท้าย และรอบหน้าปัจจุบัน */
function pageNumbers(page: number, pageCount: number): (number | "gap")[] {
  const pages = new Set([1, pageCount, page - 1, page, page + 1].filter((value) => value >= 1 && value <= pageCount));
  const sorted = [...pages].sort((a, b) => a - b);
  const result: (number | "gap")[] = [];
  sorted.forEach((value, index) => {
    if (index > 0 && value - (sorted[index - 1] ?? value) > 1) result.push("gap");
    result.push(value);
  });
  return result;
}

/** จำนวนอันดับต่อประเภท (2 ตัว, 3 ตัว, เลขวิ่ง) ในกล่อง "เลขที่คนซื้อเยอะในงวดนี้" ใช้ทั้งตอนดึงข้อมูลและข้อความบนหน้า */
export const TOP_NUMBER_COUNT = 10;

export type RestrictionAnnouncement = {
  drawId: string;
  drawName: string;
  lotteryType: string;
  /** ยังเปิดรับอยู่ (งวดที่เลือกเองอาจปิดรับไปแล้ว) */
  open: boolean;
  drawDate: Date | null;
  opensAt: Date;
  cutoffAt: Date;
  reduced: { id: string; number: string; prizeTypeName: string; payoutRate: string; normalRate: string }[];
  full: { id: string; number: string; prizeTypeName: string }[];
  /** เลขที่มีคนซื้อมากที่สุด แยกตามประเภท ประเภทละไม่เกิน TOP_NUMBER_COUNT อันดับ */
  top: { key: string; label: string; rows: { id: string; number: string; kind: string; used: string }[] }[];
};

/**
 * อันดับเลขแยกตามประเภท จอใหญ่เห็นทุกประเภทเรียงข้างกัน จอเล็กกดสลับทีละประเภท
 * สลับด้วย radio กับ CSS ล้วน ไม่ต้องส่ง JavaScript เพิ่มและไม่โหลดหน้าใหม่
 */
function TopNumbers({ drawId, groups }: { drawId: string; groups: RestrictionAnnouncement["top"] }) {
  const first = groups.find((group) => group.rows.length > 0)?.key;
  return (
    <div className="slip-top-groups">
      {groups.map((group) => {
        const id = `top-${drawId}-${group.key}`;
        return (
          <div className="slip-top-group" key={group.key}>
            <input type="radio" id={id} name={`top-${drawId}`} defaultChecked={group.key === first} />
            <label htmlFor={id}>{group.label}</label>
            {group.rows.length === 0 ? <p className="slip-restriction-empty">ยังไม่มีคนซื้อ{group.label}</p> : (
              <ol aria-label={`${group.label}ที่คนซื้อเยอะ`}>
                {group.rows.map((row, index) => (
                  <li key={row.id}>
                    <b className="slip-rank">{index + 1}</b>
                    <strong>{row.number}</strong>
                    <small>{row.kind}</small>
                    <span>{row.used}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** หน้าประวัติรายการ ใช้ร่วมกันทุกบทบาท Agent เห็นเฉพาะบิลของตนเองผ่าน billScope */
export async function AgentBillBoard({
  actor,
  filter,
  scope,
  agents,
  announcements,
}: {
  actor: Actor;
  filter: ParsedHistoryFilter;
  scope: ResolvedHistoryScope;
  agents: { value: string; label: string }[] | null;
  announcements: RestrictionAnnouncement[];
}) {
  const result = await listBetBills(actor, {
    tab: filter.tab,
    lotteryType: filter.lotteryType === "LAO_COMBINED" ? undefined : filter.lotteryType,
    lotteryTypes: filter.lotteryType === "LAO_COMBINED" ? ["LAO", "LAO_SET"] : undefined,
    query: filter.query,
    dateFrom: filter.dateFrom,
    dateTo: filter.dateTo,
    drawId: scope.drawId || undefined,
    drawWhere: scope.drawWhere,
    agentId: filter.agentId || undefined,
    page: filter.showAll ? filter.page : 1,
    pageSize: filter.showAll ? filter.pageSize : 5,
    sort: filter.sort,
  });
  const { bills, counts, page, pageCount, pageSize, total, totals, sequence } = result;

  const stake = moneyDecimal(totals.stake).toNumber();
  const payout = moneyDecimal(totals.payout).toNumber();
  const decided = counts.ALL + counts.CANCELLED;
  const share = (value: number) => (decided > 0 ? (value / decided) * 100 : 0);
  const wonShare = share(counts.WON);
  const lostShare = share(counts.LOST);
  const cancelledShare = share(counts.CANCELLED);
  const firstRow = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const lastRow = Math.min(page * pageSize, total);
  const exportHref = historyHref("/api/bills/export", { ...filter, page: 1 });
  const excelHref = `${exportHref}${exportHref.includes("?") ? "&" : "?"}format=xlsx`;
  const now = new Date();
  const focus = scope.focusDraw;
  const stage = focus ? drawStage(focus, now) : null;
  const timeLeft = focus && focus.status === "OPEN" ? timeLeftLabel(focus.cutoffAt, now) : null;
  // ขอบเขตงวดปัจจุบันแต่ไม่มีงวดที่ค้างอยู่เลย
  const noCurrentDraw = scope.noCurrentDraw;
  // เปลี่ยนขอบเขตแล้วล้างงวดที่เลือกไว้ ให้ขอบเขตใหม่เลือกงวดของตัวเอง
  const scopeHref = (value: DrawScope) => historyHref("/bills", { ...filter, scope: value, drawId: "", drawIds: [], page: 1 });
  // เปลี่ยนประเภทหวยแล้วล้างงวดที่เลือกไว้ ช่องงวดจะแสดงเฉพาะงวดของประเภทนั้น
  const lotteryHref = (value: LotteryFilter) => historyHref("/bills", { ...filter, lotteryType: value === "ALL" ? undefined : value, drawId: "", drawIds: [], page: 1 });

  return (
    <section className="slip-board" aria-labelledby="slip-board-heading">
      <nav className="slip-breadcrumb" aria-label="ตำแหน่งหน้า"><Link href="/">ภาพรวม</Link><span aria-hidden="true">/</span><span>ประวัติรายการ</span></nav>
      <header className="slip-board-head">
        <div>
          <h1 id="slip-board-heading">ประวัติรายการ</h1>
          <p>{scope.scope === "current" ? "บิลของงวดปัจจุบัน (เปิดรับอยู่ หรือออกรางวัลมาไม่เกิน 2 วัน) เปิดหน้ามาจะเห็นงานของงวดนี้ก่อน" : "ค้นหา ตรวจสอบ และติดตามผลรายการย้อนหลัง"}</p>
        </div>
        <div className="slip-head-actions">
          <ReportExportButtons excelHref={excelHref} />
          <Link href="/bills/new" className="slip-primary-button">＋ สร้างบิลใหม่</Link>
        </div>
      </header>

      <section className="slip-scope-bar" aria-label="ขอบเขตงวด">
        <nav className="slip-scope-switch" aria-label="เลือกขอบเขตงวด">
          {(["current", "past", "all"] as const).map((value) => (
            <Link key={value} href={scopeHref(value)} aria-current={scope.scope === value ? "page" : undefined}>{SCOPE_LABEL[value]}</Link>
          ))}
        </nav>
        <nav className="slip-lottery-switch" aria-label="เลือกประเภทหวย">
          {LOTTERY_FILTERS.map((value) => (
            <Link key={value} href={lotteryHref(value)} aria-current={(filter.lotteryType ?? "ALL") === value ? "page" : undefined}>
              {value !== "ALL" && <LotteryFlag lotteryType={value} />}
              {value === "ALL" ? "ทั้งหมด" : lotteryFilterLabel(value)}
            </Link>
          ))}
        </nav>
        {focus && stage ? (
          <div className="slip-scope-draw">
            <LotteryFlag lotteryType={focus.lotteryType} />
            <strong>งวด {drawDateLabel(focus)}</strong>
            <span className={`slip-scope-stage is-${stage.tone}`}>{stage.label}</span>
            <small>
              {stage.tone === "future" ? `เริ่มรับ ${THAI_DATE_TIME.format(focus.opensAt)}` : `ปิดรับ ${THAI_DATE_TIME.format(focus.cutoffAt)}`}
              {timeLeft && stage.tone === "open" && <b> · {timeLeft}</b>}
            </small>
          </div>
        ) : noCurrentDraw ? (
          <p className="slip-scope-note">ไม่มีงวดปัจจุบันตอนนี้</p>
        ) : (
          <p className="slip-scope-note">{scope.scope === "current" ? "แสดงบิลงวดปัจจุบันของทุกประเภทหวย เลือกประเภทเพื่อดูทีละงวด" : scope.scope === "past" ? "แสดงงวดที่ออกรางวัลเกิน 2 วันแล้ว เลือกงวดด้านล่างเพื่อดูทีละงวด" : "แสดงบิลทุกงวด"}</p>
        )}
      </section>

      {announcements.length > 0 && (
        <section className="slip-restriction-announcement" aria-labelledby="restriction-announcement-heading">
          <header>
            <span aria-hidden="true">!</span>
            <div>
              <h2 id="restriction-announcement-heading">ประกาศเลขที่คนซื้อเยอะ / เลขเต็ม / เลขอั้น</h2>
              <p>เลขที่คนซื้อเยอะ {TOP_NUMBER_COUNT} อันดับแรกของแต่ละประเภท · เลขเต็มปิดรับแล้ว แทงไม่ได้ · เลขอั้นรับแต่จ่ายลด มีผลกับทั้งบิลเดิมและบิลใหม่</p>
            </div>
          </header>
          <div className="slip-restriction-draws">
            {announcements.map((announcement) => {
              const future = announcement.opensAt.getTime() > Date.now();
              return (
                <article key={announcement.drawId}>
                  <div className="slip-restriction-draw-head">
                    <div>
                      <strong><LotteryFlag lotteryType={announcement.lotteryType} /> {announcement.drawName}</strong>
                      <small>
                        {lotteryLabel(announcement.lotteryType)} · งวด {drawDateLabel({ drawDate: announcement.drawDate, name: announcement.drawName })}
                        {" · "}
                        {future ? `เริ่มรับ ${THAI_DATE_TIME.format(announcement.opensAt)}` : `ปิดรับ ${THAI_DATE_TIME.format(announcement.cutoffAt)}`}
                      </small>
                    </div>
                    <span className={announcement.open ? (future ? "is-future" : "is-open") : "is-closed"}>{!announcement.open ? "ปิดรับแล้ว" : future ? "ประกาศล่วงหน้า" : "เปิดรับแล้ว"}</span>
                  </div>
                  <section className="slip-restriction-box slip-top" aria-label={`เลขที่คนซื้อเยอะในงวดนี้ ${announcement.drawName}`}>
                    <h3>เลขที่คนซื้อเยอะในงวดนี้ <small>ประเภทละ {TOP_NUMBER_COUNT} อันดับ · ยอดซื้อเป็นบาท</small></h3>
                    {announcement.top.every((group) => group.rows.length === 0) ? <p className="slip-restriction-empty">ยังไม่มีคนซื้อเลขในงวดนี้</p> : (
                      <TopNumbers drawId={announcement.drawId} groups={announcement.top} />
                    )}
                  </section>
                  <div className="slip-restriction-boxes">
                    <section className="slip-restriction-box is-full" aria-label={`เลขเต็ม ${announcement.drawName}`}>
                      <h3>เลขเต็ม <small>{announcement.full.length.toLocaleString("th-TH")} เลข · ปิดรับ</small></h3>
                      {announcement.full.length === 0 ? <p className="slip-restriction-empty">ยังไม่มีเลขเต็ม</p> : (
                        <div className="slip-full-number-list">{announcement.full.map((entry) => <strong key={entry.id} title={entry.prizeTypeName}>{entry.number}</strong>)}</div>
                      )}
                    </section>
                    <section className="slip-restriction-box is-reduced" aria-label={`เลขอั้น ${announcement.drawName}`}>
                      <h3>เลขอั้น <small>{announcement.reduced.length.toLocaleString("th-TH")} เลข · รับแต่จ่ายลด</small></h3>
                      {announcement.reduced.length === 0 ? <p className="slip-restriction-empty">ยังไม่มีเลขอั้น</p> : (
                        <table><thead><tr><th scope="col">เลข</th><th scope="col">อัตราจ่าย</th></tr></thead><tbody>{announcement.reduced.map((entry) => <tr key={entry.id}><td><strong>{entry.number}</strong><small>{entry.prizeTypeName}</small></td><td><strong>{entry.payoutRate}</strong><small>ปกติ {entry.normalRate}</small></td></tr>)}</tbody></table>
                      )}
                    </section>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <nav className="slip-tabs" aria-label="กรองตามสถานะ">
        {BET_TABS.map((item) => (
          <Link
            key={item}
            href={historyHref("/bills", filter, { tab: item === "ALL" ? "" : item, page: 1 })}
            className={`slip-tab slip-tab-${item.toLowerCase()} ${MORE_TABS.includes(item) ? "is-overflow" : ""}`}
            aria-current={item === filter.tab ? "page" : undefined}
          >
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={TAB_ICON[item]} /></svg>
            <span>{TAB_LABEL[item]}</span>
            <strong>{counts[item].toLocaleString("th-TH")}</strong>
          </Link>
        ))}
        {/* มือถือ: แสดง 3 สถานะหลัก ที่เหลือรวมไว้ใน "เพิ่มเติม" (จอใหญ่ซ่อนส่วนนี้และแสดงครบ 5 แท็บ)
            key ตามแท็บ ให้เมนูปิดเองหลังเปลี่ยนแท็บ */}
        <details key={filter.tab} className={`slip-tab-more ${MORE_TABS.includes(filter.tab) ? `is-active slip-tab-${filter.tab.toLowerCase()}` : ""}`}>
          <summary>
            <span>{MORE_TABS.includes(filter.tab) ? TAB_LABEL[filter.tab] : "เพิ่มเติม"}</span>
            <strong>{MORE_TABS.includes(filter.tab) ? counts[filter.tab].toLocaleString("th-TH") : "▾"}</strong>
          </summary>
          <div className="slip-tab-more-menu">
            {MORE_TABS.map((item) => (
              <Link
                key={item}
                href={historyHref("/bills", filter, { tab: item, page: 1 })}
                aria-current={item === filter.tab ? "page" : undefined}
              >
                <span>{TAB_LABEL[item]}</span>
                <strong>{counts[item].toLocaleString("th-TH")}</strong>
              </Link>
            ))}
          </div>
        </details>
      </nav>

      <section className="slip-sequence-overview" aria-label="คำอธิบายเลขบิล">
        <div>
          <span>บิลที่ใช้งาน</span>
          <strong>{counts.ALL.toLocaleString("th-TH")}</strong>
          <small>นำไปคำนวณยอด</small>
        </div>
        <div className="is-cancelled">
          <span>ลบแล้ว</span>
          <strong>{counts.CANCELLED.toLocaleString("th-TH")}</strong>
          <small>เก็บไว้ในประวัติ</small>
        </div>
        <div className="is-sequence">
          <span>เลขสูงสุดที่พบ</span>
          <strong>{sequence.highest === null ? "—" : `บิล ${sequence.highest.toLocaleString("th-TH")}`}</strong>
          <small>นับแยกตาม Agent/เดือน</small>
        </div>
        <p>
          <b>ทำไมจำนวนบิลกับเลขบิลไม่เท่ากัน?</b>
          เลขบิลเพิ่มตามลำดับการยืนยันและจะไม่ย้อนกลับเมื่อลบบิล เพื่อป้องกันเลขซ้ำและรักษาประวัติการตรวจสอบ
        </p>
      </section>

      <AgentBillFilters
        // ไม่ใส่คำค้นใน key: ค้นหาอัตโนมัติขณะพิมพ์ ถ้า remount ช่องพิมพ์จะหลุดโฟกัส
        key={`${scope.scope}|${filter.from}|${filter.to}|${filter.drawId}|${filter.agentId}`}
        query={filter.query}
        from={filter.from}
        to={filter.to}
        drawId={filter.drawId}
        drawIds={filter.drawIds.join(",")}
        defaultDrawId={scope.drawId}
        scope={scope.scope}
        lottery={filter.lotteryType ?? ""}
        agentId={filter.agentId}
        tab={filter.tab}
        pageSize={filter.pageSize}
        sort={filter.sort}
        showAll={filter.showAll}
        draws={scope.drawOptions}
        agents={agents}
      />

      <div className="slip-history-layout">
        <section className="slip-panel slip-history-table" aria-labelledby="slip-history-heading">
          <header className="slip-panel-head">
            <h2 id="slip-history-heading">{filter.showAll ? "ประวัติรายการทั้งหมด" : "5 รายการล่าสุด"}</h2>
            <span>{filter.showAll ? `แสดงครั้งละไม่เกิน ${pageSize.toLocaleString("th-TH")} บิล` : "แสดงบิลล่าสุดก่อน"} · พบทั้งหมด {total.toLocaleString("th-TH")} บิล</span>
          </header>
          {noCurrentDraw ? (
            <div className="slip-empty slip-empty-scope">
              <strong>ยังไม่มีงวดปัจจุบัน</strong>
              <span>ไม่มีงวดที่เปิดรับ และไม่มีงวดที่เพิ่งออกรางวัลใน 2 วันนี้ สร้างงวดถัดไปเพื่อเริ่มรับบิล หรือดูบิลของงวดที่ผ่านมา</span>
              <div>
                {can(actor.role, "draw.manage") && <Link href="/draws" className="slip-primary-button">สร้างงวดใหม่</Link>}
                <Link href={scopeHref("past")} className="slip-outline-button">ดูงวดย้อนหลัง</Link>
              </div>
            </div>
          ) : bills.length === 0 ? (
            <p className="slip-empty">ไม่พบรายการที่ตรงกับเงื่อนไข</p>
          ) : (
            <ol className="slip-history-cards">
              {bills.map((bill, index) => {
                const betStatus = betStatusOf(bill);
                const hasPendingPart = bill.parts.some((part) => part.status === "CONFIRMED" || part.status === "LOCKED");
                const statusLabel = bill.cancelReason === "ลบบิลก่อนปิดรับ" && betStatus === "CANCELLED"
                  ? "ลบแล้ว"
                  : betStatus === "WON" && hasPendingPart ? "ถูกรางวัล · บางประเภทยังรอผล" : BET_STATUS_LABEL[betStatus];
                const payout = moneyDecimal(bill.totalPayout).toNumber();
                return (
                  <li key={bill.id} className="slip-history-card">
                    <header className="slip-card-head">
                      <div>
                        <span className="slip-card-rank" aria-label={`ลำดับ ${firstRow + index}`}>{firstRow + index}</span>
                        <p><small>เลขบิล</small><Link href={`/bills/${bill.id}`} className="slip-bill-number">{bill.drawSequence === null ? "บิลร่าง" : `บิล ${bill.drawSequence}`}</Link><small className="slip-bill-code">รหัส {publicSlipCode(bill.drawSequence, bill.parts) ?? "—"}</small></p>
                      </div>
                      <span
                        className={`slip-status slip-status-${betStatus.toLowerCase()}`}
                        aria-label={`สถานะบิล ${statusLabel}`}
                      >
                        {statusLabel}
                      </span>
                    </header>
                    <div className="slip-card-identity">
                      <p><span>ชื่อลูกค้า</span><strong>{bill.title}</strong></p>
                      <p><span>ชื่อ Agent</span><strong>{bill.agent.code} · {bill.agent.name}</strong></p>
                    </div>
                    <div className={`slip-card-finance ${bill.parts.length > 1 ? "is-multi" : ""}`}>
                      {bill.parts.length > 1 ? (
                        <div className="slip-card-types"><small>ประเภทหวยในบิลนี้</small><div>{bill.parts.map((part) => <span key={part.id} className={part.status === "CANCELLED" ? "is-cancelled" : undefined}><LotteryFlag lotteryType={part.draw.lotteryType} />{lotteryLabel(part.draw.lotteryType)} · {drawDateLabel(part.draw)}</span>)}</div></div>
                      ) : (
                        <div className="slip-card-draw"><LotteryFlag lotteryType={bill.draw.lotteryType} /><span><small>{bill.draw.lotteryType === "THAI_GOVERNMENT" ? "งวด" : lotteryLabel(bill.draw.lotteryType)}</small><strong>{drawDateLabel(bill.draw)}</strong></span></div>
                      )}
                      <div><small>ยอดเดิมพัน</small><strong>{baht(moneyDecimal(bill.totalStake).toNumber())} บาท</strong></div>
                      <div><small>จำนวนเลข</small><strong>{bill._count.items.toLocaleString("th-TH")} รายการ</strong></div>
                      <div><small>เงินรางวัล</small><strong className={payout > 0 ? "is-won" : undefined}>{payout > 0 ? `${baht(payout)} บาท` : "—"}</strong></div>
                    </div>
                    <footer className="slip-card-footer">
                      <time dateTime={(bill.confirmedAt ?? bill.createdAt).toISOString()}>▣ {THAI_DATE_TIME.format(bill.confirmedAt ?? bill.createdAt)}</time>
                      <Link href={`/bills/${bill.id}`} className="slip-detail">ดูรายละเอียด</Link>
                    </footer>
                  </li>
                );
              })}
            </ol>
          )}
          <footer className={`slip-pagination ${filter.showAll ? "" : "is-preview"}`}>
            <span>แสดง {firstRow.toLocaleString("th-TH")}–{lastRow.toLocaleString("th-TH")} จาก {total.toLocaleString("th-TH")} บิล</span>
            {!filter.showAll && total > 5 && (
              <Link className="slip-show-all" href={historyHref("/bills", filter, { all: "1", page: 1 })}>ดูเพิ่มเติมทั้งหมด {total.toLocaleString("th-TH")} บิล →</Link>
            )}
            {filter.showAll && pageCount > 1 && (
              <nav aria-label="เลือกหน้า">
                {page > 1 ? <Link href={historyHref("/bills", filter, { page: page - 1 })} aria-label="หน้าก่อน">‹</Link> : <span aria-hidden="true">‹</span>}
                {pageNumbers(page, pageCount).map((value, index) => value === "gap"
                  ? <span key={`gap-${index}`} className="slip-page-gap">…</span>
                  : <Link key={value} href={historyHref("/bills", filter, { page: value })} aria-current={value === page ? "page" : undefined}>{value}</Link>)}
                {page < pageCount ? <Link href={historyHref("/bills", filter, { page: page + 1 })} aria-label="หน้าถัดไป">›</Link> : <span aria-hidden="true">›</span>}
              </nav>
            )}
            {filter.showAll && total > 5 && (
              <Link className="slip-show-all is-collapse" href={historyHref("/bills", filter, { all: "", page: 1 })}>ย่อเหลือ 5 รายการล่าสุด</Link>
            )}
          </footer>
        </section>

        <aside className="slip-panel slip-history-summary" aria-labelledby="slip-summary-heading">
          <header className="slip-panel-head"><h2 id="slip-summary-heading">สรุปช่วงที่เลือก</h2></header>
          <p className="slip-summary-note">บิลที่มีหลายประเภทหวยนับเป็น 1 บิล และรวมยอดทุกประเภทในบิลนั้น</p>
          <dl>
            <div><dt>ยอดเดิมพันรวม</dt><dd className="is-blue">{baht(stake)} บาท</dd></div>
            <div><dt>จำนวนบิล</dt><dd>{counts.ALL.toLocaleString("th-TH")}</dd></div>
            <div><dt>ลบแล้ว</dt><dd className="is-cancelled">{counts.CANCELLED.toLocaleString("th-TH")} บิล</dd></div>
            <div><dt>ถูกรางวัล</dt><dd className="is-green">{counts.WON.toLocaleString("th-TH")} บิล</dd></div>
            <div><dt>เงินรางวัลรวม</dt><dd>{baht(payout)} บาท</dd></div>
            <div><dt>อัตราถูกรางวัล</dt><dd>{wonShare.toFixed(1)}%</dd></div>
          </dl>
          <div className="slip-donut-row">
            <div
              className="slip-donut"
              role="img"
              aria-label={`ถูกรางวัล ${counts.WON} ไม่ถูกรางวัล ${counts.LOST} ลบแล้ว ${counts.CANCELLED} กำลังแทง ${counts.PENDING}`}
              style={{ background: `conic-gradient(#12a35c 0 ${wonShare}%, #e2475a ${wonShare}% ${wonShare + lostShare}%, #e8941a ${wonShare + lostShare}% ${wonShare + lostShare + cancelledShare}%, #c9d8e8 ${wonShare + lostShare + cancelledShare}% 100%)` }}
            >
              <span><strong>{decided.toLocaleString("th-TH")}</strong>บิล</span>
            </div>
            <ul>
              <li><i className="is-won" />ถูกรางวัล <strong>{counts.WON}</strong></li>
              <li><i className="is-lost" />ไม่ถูกรางวัล <strong>{counts.LOST}</strong></li>
              <li><i className="is-cancelled" />ลบแล้ว <strong>{counts.CANCELLED}</strong></li>
              <li><i className="is-pending" />กำลังแทง <strong>{counts.PENDING}</strong></li>
            </ul>
          </div>
        </aside>
      </div>
    </section>
  );
}
