import { moneyDecimal } from "@/lib/money";
import Link from "next/link";
import type { ReactNode } from "react";
import { BET_STATUS_LABEL, drawDateLabel, lotteryLabel, slipBetStatus, type BetStatus } from "@/lib/bills/betting";
import { visibleSlipParts } from "@/lib/bills/slips";
import { LotteryFlag } from "../ThaiFlag";
import { SlipItems, type SlipItemRow } from "./SlipItems";
import { slipItemRows, type SlipPart } from "./slip-rows";

const THAI_DATE_TIME = new Intl.DateTimeFormat("th-TH", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Bangkok",
});

function baht(value: number): string {
  return value.toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function signed(value: number): string {
  const text = baht(Math.abs(value));
  return value > 0 ? `+${text}` : value < 0 ? `-${text}` : text;
}

/** ผลได้เสียของลูกค้าต่อรายการ: ถูกได้ยอดจ่ายเต็ม (เดิมพัน × อัตราจ่าย) ไม่ถูกเสียเงินแทง */
function profitOf(row: SlipItemRow): number {
  if (row.status === "WON") return row.prize ?? 0;
  return row.status === "LOST" ? -row.stake : 0;
}

/**
 * รายละเอียดของหวยหนึ่งงวดในบิล
 *
 * parts มีมากกว่าหนึ่งเฉพาะหวยลาว ซึ่งเก็บเลข 2-3 ตัวกับแบบชุดแยกกัน หน้านี้รวมเป็นบิลเดียว ส่วนแรกที่ยังใช้งานเป็นตัวแทนของบิล
 */
export function SlipDetail({ parts, settledAt, showDrawLink, manageableBillIds = [], canEditPackagePrice = false, beforeItems }: { parts: SlipPart[]; settledAt: Date | null; showDrawLink: boolean; manageableBillIds?: string[]; canEditPackagePrice?: boolean; beforeItems?: ReactNode }) {
  const rows = slipItemRows(parts, manageableBillIds, canEditPackagePrice);
  const counted = visibleSlipParts(parts);
  const bill = counted[0]!;

  const sum = (statuses: BetStatus[], pick: (row: SlipItemRow) => number) => {
    const selected = rows.filter((row) => statuses.includes(row.status));
    return { count: selected.length, amount: selected.reduce((total, row) => total + pick(row), 0) };
  };
  const pending = sum(["PENDING", "DRAFT"], (row) => row.stake);
  const won = sum(["WON"], (row) => row.prize ?? 0);
  const lost = sum(["LOST"], (row) => row.stake);
  const cancelled = sum(["CANCELLED"], (row) => row.stake);

  const billStatus = slipBetStatus(parts);
  const stakeTotal = counted.reduce((total, part) => total + moneyDecimal(part.totalStake).toNumber(), 0);
  const payoutTotal = counted.reduce((total, part) => total + moneyDecimal(part.totalPayout).toNumber(), 0);
  // ยังมีรายการรอผลอยู่ ไม่สรุปกำไรขาดทุนครึ่งเดียว
  const decided = rows.every((row) => row.prize !== null);
  // ผลสุทธิ (สรุปด้านข้าง) = ถูก + ยอดจ่ายเต็ม, ไม่ถูก − เงินแทง
  const net = decided ? rows.reduce((total, row) => total + profitOf(row), 0) : null;
  // ผลได้เสีย = ยอดจ่ายรางวัลเต็มของรายการที่ถูก ไม่หักเงินแทง
  const prizeTotal = decided ? rows.reduce((total, row) => total + (row.prize ?? 0), 0) : null;
  const settled = counted.every((part) => part.status === "SETTLED");
  const closed = counted.every((part) => part.status === "LOCKED" || part.status === "SETTLED");
  const returnRate = stakeTotal > 0 ? (payoutTotal / stakeTotal) * 100 : 0;

  const steps = [
    { label: "สร้างบิล", done: true, at: THAI_DATE_TIME.format(bill.createdAt) },
    { label: "ยืนยันบิล", done: bill.confirmedAt !== null, at: bill.confirmedAt ? THAI_DATE_TIME.format(bill.confirmedAt) : "รอยืนยัน" },
    { label: "ปิดรับ", done: closed, at: closed ? THAI_DATE_TIME.format(bill.draw.cutoffAt) : `ปิด ${THAI_DATE_TIME.format(bill.draw.cutoffAt)}` },
    { label: "ตรวจรางวัล", done: settled, at: settled && settledAt ? THAI_DATE_TIME.format(settledAt) : settled ? "ตรวจแล้ว" : "รอผลรางวัล" },
  ];

  return (
    <div className="slip-detail-board" id="bill-items">
      <section className="slip-panel slip-detail-hero" aria-label="ข้อมูลบิล">
        <div className="slip-detail-facts">
          <div className="slip-fact">
            <small>เลขบิล</small>
            <strong className="slip-fact-number">{bill.drawSequence === null ? "บิลร่าง" : `บิล ${bill.drawSequence}`}</strong>
            <span>ลูกค้า: <b>{bill.title}</b></span>
          </div>
          <div className="slip-fact">
            <small>งวด</small>
            <strong><LotteryFlag lotteryType={bill.draw.lotteryType} /> {lotteryLabel(bill.draw.lotteryType)} {drawDateLabel(bill.draw)}</strong>
            <span>Agent: {bill.agent.code} · {bill.agent.name}</span>
            <span>สร้างโดย {bill.createdBy.displayName}</span>
          </div>
          <div className="slip-fact-money">
            <div><small>ยอดเดิมพันรวม</small><strong className="is-blue">{baht(stakeTotal)} <span>บาท</span></strong></div>
            <div><small>ผลได้เสีย</small><strong className={prizeTotal !== null && prizeTotal > 0 ? "is-plus" : ""}>{prizeTotal === null ? "รอผล" : <>{baht(prizeTotal)} <span>บาท</span></>}</strong></div>
          </div>
        </div>
        <ol className="slip-timeline" aria-label="ลำดับสถานะบิล">
          {steps.map((step, index) => (
            <li key={step.label} className={step.done ? "is-done" : ""}>
              <span aria-hidden="true">{step.done ? "✓" : index + 1}</span>
              <div><strong>{step.label}</strong><small>{step.at}</small></div>
            </li>
          ))}
        </ol>
      </section>

      <div className="slip-summary-stats">
        <div className="is-pending"><span>กำลังแทง</span><strong>{pending.count} รายการ</strong><small>{baht(pending.amount)} บาท</small></div>
        <div className="is-won"><span>ถูกรางวัล</span><strong>{won.count} รายการ</strong><small>{baht(won.amount)} บาท</small></div>
        <div className="is-lost"><span>ไม่ถูกรางวัล</span><strong>{lost.count} รายการ</strong><small>{baht(lost.amount)} บาท</small></div>
        <div className="is-cancelled"><span>ลบแล้ว</span><strong>{cancelled.count} รายการ</strong><small>{baht(cancelled.amount)} บาท</small></div>
      </div>

      {beforeItems}

      <div className="slip-detail-content">
        <SlipItems rows={rows} totalStake={stakeTotal} prizeTotal={prizeTotal} />

        <aside className="slip-panel slip-result-summary" aria-labelledby="slip-result-heading">
          <header className="slip-panel-head"><h2 id="slip-result-heading">สรุปผลบิล</h2></header>
          <div className="slip-result-body">
            <div className={`slip-result-orb is-${billStatus.toLowerCase()}`}>
              <span aria-hidden="true">{billStatus === "WON" ? "✓" : billStatus === "LOST" ? "×" : billStatus === "CANCELLED" ? "⊘" : "…"}</span>
              <strong>{BET_STATUS_LABEL[billStatus]}</strong>
            </div>
            <dl>
              <div><dt>ยอดเดิมพัน</dt><dd className="is-blue">{baht(stakeTotal)}</dd></div>
              <div><dt>เงินรางวัล</dt><dd>{baht(payoutTotal)}</dd></div>
              <div><dt>ผลสุทธิ</dt><dd className={net === null ? "" : net > 0 ? "is-plus" : net < 0 ? "is-minus" : ""}>{net === null ? "รอผล" : signed(net)}</dd></div>
              <div><dt>อัตราคืนทุน</dt><dd>{returnRate.toFixed(1)}%</dd></div>
            </dl>
          </div>
          <p className="slip-result-note">{settled ? "ผลรางวัลได้รับการตรวจสอบและบันทึกแล้ว" : "ระบบจะแสดงผลหลังประกาศผลรางวัล"}</p>
          {showDrawLink && <Link href={`/draws/${bill.drawId}`} className="slip-outline-button slip-result-link">ดูผลรางวัลงวดนี้</Link>}
        </aside>
      </div>
    </div>
  );
}
