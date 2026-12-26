import { notFound, redirect } from "next/navigation";
import { getActor } from "@/lib/auth/context";
import { drawDisplayName, drawNameWithoutLottery, groupLotteryParts } from "@/lib/bills/betting";
import { getSlipBills, slipStatus, visibleSlipParts } from "@/lib/bills/slips";
import { publicSlipCode } from "@/lib/bills/numbering";
import { statusLabel } from "@/lib/bills/lifecycle";
import { NotFoundError } from "@/lib/errors";
import { laoSetPackageLabel } from "@/lib/lao/rules";
import "./print.css";
import { moneyDecimal, rateDecimal } from "@/lib/money";

export const dynamic = "force-dynamic";

const BANGKOK = new Intl.DateTimeFormat("th-TH", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Bangkok",
});

/**
 * หน้าพิมพ์บิล บิลหลายประเภทหวยพิมพ์รวมในใบเดียว แยกตารางต่อประเภทและมียอดรวมทั้งบิล
 *
 * ?format=slip ให้กระดาษแคบสำหรับเครื่องพิมพ์สลิป ค่าเริ่มต้นเป็น A4
 * ขนาดกระดาษคุมด้วย @page ใน print.css ไม่ได้คุมด้วย JavaScript
 */
export default async function PrintBillPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ format?: string }>;
}) {
  const actor = await getActor();
  if (!actor) redirect("/login");

  const [{ id }, { format }] = await Promise.all([params, searchParams]);
  const isSlip = format === "slip";

  let slip;
  try {
    slip = await getSlipBills(actor, id);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const bill = slip.parts.find((part) => part.id === slip.primaryId) ?? slip.parts[0]!;
  const parts = visibleSlipParts(slip.parts);
  const cancelledParts = slip.parts.filter((part) => !parts.includes(part));
  // หวยลาวพิมพ์เป็นตารางเดียว ทั้งเลข 2-3 ตัวและแบบชุด
  const lotteries = groupLotteryParts(parts);
  const isMulti = lotteries.length > 1;
  const cancelledLotteries = groupLotteryParts(cancelledParts).map((group) => lotteries.some((shown) => shown.key === group.key) ? `${group.label}บางรายการ` : group.label);
  const status = slipStatus(slip.parts);
  const grandTotal = parts.reduce((sum, part) => sum + part.totalStake, 0n);
  const itemCount = parts.reduce((sum, part) => sum + part.items.length, 0);
  // ใช้ทุกส่วนเหมือนหน้ารายละเอียด รหัสบนกระดาษจึงตรงกับบนจอเสมอ
  const billCode = publicSlipCode(bill.drawSequence, slip.parts);

  return (
    <div className={isSlip ? "sheet sheet-slip" : "sheet sheet-a4"}>
      <header className="sheet-header">
        <h1>บิลรับรายการ</h1>
        <p className="sheet-number">{bill.drawSequence === null ? "บิลร่าง" : `บิล ${bill.drawSequence}`}</p>
        {billCode && <p className="sheet-code">รหัสบิล {billCode}</p>}
      </header>

      <dl className="sheet-meta">
        <div>
          <dt>ชื่อบิล</dt>
          <dd>{bill.title}</dd>
        </div>
        <div>
          <dt>{isMulti ? "ประเภทหวย" : "งวด"}</dt>
          <dd>{isMulti ? [...new Set(lotteries.map((group) => group.label))].join(" + ") : drawDisplayName(parts[0]!.draw.name)}</dd>
        </div>
        <div>
          <dt>Agent</dt>
          <dd>
            {bill.agent.code} {bill.agent.name}
          </dd>
        </div>
        <div>
          <dt>สถานะ</dt>
          <dd>{statusLabel(status)}</dd>
        </div>
        <div>
          <dt>เวลายืนยัน</dt>
          <dd>{bill.confirmedAt === null ? "-" : BANGKOK.format(bill.confirmedAt)}</dd>
        </div>
        {!isMulti && <div>
          <dt>ปิดรับ</dt>
          <dd>{BANGKOK.format(parts[0]!.draw.cutoffAt)}</dd>
        </div>}
      </dl>

      {lotteries.map((group) => <section key={group.key} className="sheet-part">
        {isMulti && <h2 className="sheet-part-title">{group.label}<small>งวด {drawNameWithoutLottery(group.parts[0]!.draw)} · ปิดรับ {BANGKOK.format(group.parts[0]!.draw.cutoffAt)}</small></h2>}
        <table className="sheet-items">
          <thead>
            <tr>
              <th scope="col">รางวัล</th>
              <th scope="col">เลข</th>
              <th scope="col" className="num">
                ยอด
              </th>
              {!isSlip && (
                <th scope="col" className="num">
                  อัตราจ่าย
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {group.parts.flatMap((part) => part.items.map((item) => {
              const packageLabel = part.draw.lotteryType === "LAO_SET" ? laoSetPackageLabel(moneyDecimal(item.packagePrice ?? item.stake)) : null;
              return <tr key={item.id}>
                <td>
                  {item.prizeType.code}. {item.prizeType.name}{packageLabel ? ` · ${packageLabel} × ${item.quantity} ชุด` : ""}
                  {item.winningPrizes.map((prize) => <small key={prize.id} className="sheet-winning-label">{prize.isPaid ? "เลือกจ่าย" : "ตรวจพบแต่ไม่จ่าย"} · {prize.prizeLabelSnapshot}: {moneyDecimal(prize.payout).toNumber().toLocaleString("th-TH")} บาท</small>)}
                </td>
                <td className="number-cell">{item.number}</td>
                <td className="num">{moneyDecimal(item.stake).toFixed(2)}</td>
                {!isSlip && <td className="num">{part.draw.lotteryType === "LAO_SET" ? item.winningPrizes.length > 0 ? `ตรวจพบ ${item.winningPrizes.length} · จ่าย 1` : "ตามตาราง 8 รางวัล" : rateDecimal(item.payoutRateSnapshot).toFixed(4)}</td>}
              </tr>;
            }))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                {isMulti ? `รวม${group.label}` : "ยอดรวม"}
              </th>
              <td className="num">{moneyDecimal(group.parts.reduce((sum, part) => sum + part.totalStake, 0n)).toFixed(2)}</td>
              {!isSlip && <td />}
            </tr>
          </tfoot>
        </table>
      </section>)}

      {isMulti && <p className="sheet-grand-total"><span>ยอดรวมทั้งบิล · {itemCount.toLocaleString("th-TH")} รายการ</span><strong>{moneyDecimal(grandTotal).toFixed(2)} บาท</strong></p>}
      {cancelledParts.length > 0 && <p className="sheet-part-void">ไม่รวมส่วนที่ลบแล้ว: {cancelledLotteries.join(", ")}</p>}

      {status === "CANCELLED" && (
        <p className="sheet-void">ลบแล้ว · {bill.cancelReason}</p>
      )}

      <footer className="sheet-footer">
        <p>
          พิมพ์เมื่อ {BANGKOK.format(new Date())} · ผู้พิมพ์ {actor.displayName}
        </p>
        <p className="no-print">
          <button type="button" data-print-trigger>
            สั่งพิมพ์
          </button>
        </p>
      </footer>

      {/* ปุ่มพิมพ์ต้องใช้ API ของเบราว์เซอร์ จึงแนบสคริปต์สั้น ๆ แทนการทำทั้งหน้าเป็น client component */}
      <script
        dangerouslySetInnerHTML={{
          __html: `document.querySelector('[data-print-trigger]')?.addEventListener('click',()=>window.print())`,
        }}
      />
    </div>
  );
}
