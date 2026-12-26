import { moneyDecimal } from "@/lib/money";
import { drawDateLabel, groupLotteryParts, lotteryGroupCount, type BetStatus } from "@/lib/bills/betting";
import { LotteryFlag } from "../ThaiFlag";
import { SlipItems } from "./SlipItems";
import { slipItemRows, type SlipPart } from "./slip-rows";

function baht(value: number): string {
  return value.toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** มุมมองเริ่มต้นของบิลหลายหวย: รวมรายการทุกส่วนไว้หน้าเดียว แต่ยังคงชื่อหวยกำกับทุกรายการ */
export function SlipAllDetail({ parts, manageableBillIds = [], canEditPackagePrice = false }: { parts: SlipPart[]; manageableBillIds?: string[]; canEditPackagePrice?: boolean }) {
  const rows = slipItemRows(parts, manageableBillIds, canEditPackagePrice);
  const lotteries = groupLotteryParts(parts);
  const activeParts = parts.filter((part) => part.status !== "CANCELLED");
  const totalStake = activeParts.reduce((sum, part) => sum + moneyDecimal(part.totalStake).toNumber(), 0);
  const totalPayout = activeParts.reduce((sum, part) => sum + moneyDecimal(part.totalPayout).toNumber(), 0);
  const waiting = rows.some((row) => row.status === "DRAFT" || row.status === "PENDING");
  const prizeTotal = waiting ? null : rows.reduce((sum, row) => sum + (row.prize ?? 0), 0);
  const statusSummary = (statuses: BetStatus[]) => {
    const selected = rows.filter((row) => statuses.includes(row.status));
    return { count: selected.length, amount: selected.reduce((sum, row) => sum + (row.status === "WON" ? row.prize ?? 0 : row.stake), 0) };
  };
  const pending = statusSummary(["DRAFT", "PENDING"]);
  const won = statusSummary(["WON"]);
  const lost = statusSummary(["LOST"]);
  const cancelled = statusSummary(["CANCELLED"]);
  const first = parts[0];

  return (
    <div className="slip-detail-board" id="bill-items">
      <section className="slip-panel slip-all-overview" aria-labelledby="slip-all-heading">
        <header className="slip-panel-head">
          <h2 id="slip-all-heading">รายละเอียดรวมทั้งบิล</h2>
          <span>{lotteryGroupCount(lotteries)}</span>
        </header>
        <div className="slip-all-facts">
          <div><small>เลขบิล</small><strong>{first?.drawSequence === null ? "บิลร่าง" : `บิล ${first?.drawSequence ?? "-"}`}</strong><span>ลูกค้า: {first?.title ?? "-"}</span></div>
          <div><small>Agent</small><strong>{first?.agent.code ?? "-"}</strong><span>{first?.agent.name ?? "-"}</span></div>
          <div><small>ยอดเดิมพันรวม</small><strong className="is-blue">{baht(totalStake)} บาท</strong><span>{rows.length} รายการ</span></div>
          <div><small>เงินรางวัลรวม</small><strong>{waiting ? "รอผล" : `${baht(totalPayout)} บาท`}</strong><span>{waiting ? "ยังมีงวดรอผลรางวัล" : "ตรวจครบทุกงวดแล้ว"}</span></div>
        </div>
        <div className="slip-all-draws">
          {lotteries.map((group) => (
            <span key={group.key} className={`is-${group.lotteryType.toLowerCase()}`}>
              <LotteryFlag lotteryType={group.lotteryType} />
              <b>{group.label}</b>
              <small>งวด {drawDateLabel(group.parts[0]!.draw)} · {group.parts.reduce((sum, part) => sum + part.items.length, 0)} รายการ</small>
            </span>
          ))}
        </div>
      </section>

      <div className="slip-summary-stats">
        <div className="is-pending"><span>กำลังแทง</span><strong>{pending.count} รายการ</strong><small>{baht(pending.amount)} บาท</small></div>
        <div className="is-won"><span>ถูกรางวัล</span><strong>{won.count} รายการ</strong><small>{baht(won.amount)} บาท</small></div>
        <div className="is-lost"><span>ไม่ถูกรางวัล</span><strong>{lost.count} รายการ</strong><small>{baht(lost.amount)} บาท</small></div>
        <div className="is-cancelled"><span>ลบแล้ว</span><strong>{cancelled.count} รายการ</strong><small>{baht(cancelled.amount)} บาท</small></div>
      </div>

      <SlipItems rows={rows} totalStake={totalStake} prizeTotal={prizeTotal} heading="รายการเลขทั้งหมดในบิล" />
    </div>
  );
}
