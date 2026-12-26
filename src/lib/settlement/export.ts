import { moneyDecimal, rateDecimal } from "@/lib/money";
import { prisma } from "@/lib/db";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { drawFamilyIds } from "@/lib/draws/family";
import { visibleBillNumber } from "@/lib/bills/numbering";
import { drawDateLabel, lotteryLabel } from "@/lib/bills/betting";
import type { TableWorkbookCell } from "@/lib/excel/table-workbook";
import { laoSetPackageLabel } from "@/lib/lao/rules";

/**
 * ไฟล์สำหรับกระทบยอดด้วยมือ (LOT-22)
 *
 * ออกแบบให้เปิดใน Excel แล้วตรวจได้ทันที: หนึ่งบรรทัดคือหนึ่งรายการในบิล
 * พร้อมอัตราจ่ายที่ล็อกไว้และผลที่ออก เพื่อให้ไล่ย้อนได้ว่าทำไมรายการนี้
 * ถูกหรือไม่ถูกรางวัล โดยไม่ต้องเปิดฐานข้อมูล
 */

const COLUMNS = [
  "ประเภทหวย",
  "งวด",
  "เลขบิล",
  "ชื่อบิล",
  "รหัส Agent",
  "ชื่อ Agent",
  "รหัสรางวัล",
  "ชื่อรางวัล",
  "วิธีตัดสิน",
  "เลขที่แทง",
  "ราคาต่อชุด (บาท)",
  "จำนวนชุด",
  "ยอดเดิมพัน (บาท)",
  "อัตราจ่ายที่ล็อกไว้",
  "ผลที่ออก",
  "ถูกรางวัล",
  "รางวัลที่เลือกจ่าย",
  "รางวัลที่ตรวจพบแต่ไม่จ่าย",
  "ยอดจ่าย (บาท)",
] as const;

const MATCH_RULE_LABEL: Record<string, string> = {
  EXACT: "ตรงทุกหลัก",
  PERMUTATION: "โต๊ด",
  CONTAINS_DIGIT: "วิ่ง",
};

export async function reconciliationExport(actor: Actor, drawId: string): Promise<{ rows: TableWorkbookCell[][]; billCount: number; filenameBase: string; title: string }> {
  requirePermission(actor, "settlement.reconcile");

  // หวยลาวสองฝั่งเป็นงวดเดียวกัน ไฟล์เดียวจึงมีครบทั้งเลข 2-3 ตัวและแบบชุด
  const drawIds = await drawFamilyIds(actor, drawId);
  const draws = await prisma.draw.findMany({
    where: { id: { in: drawIds }, ...orgScope(actor) },
    select: { id: true, name: true, drawDate: true, lotteryType: true },
  });
  const draw = draws.find((row) => row.id === drawId)!;

  const [bills, results] = await Promise.all([
    prisma.bill.findMany({
      where: { drawId: { in: drawIds }, status: { in: ["LOCKED", "SETTLED"] } },
      orderBy: [{ agent: { code: "asc" } }, { drawSequence: "asc" }, { id: "asc" }],
      select: {
        id: true,
        slipId: true,
        drawSequence: true,
        title: true,
        agent: { select: { code: true, name: true } },
        items: {
          orderBy: { createdAt: "asc" },
          select: {
            number: true,
            stake: true,
            packagePrice: true,
            quantity: true,
            payoutRateSnapshot: true,
            isWinner: true,
            payout: true,
            prizeTypeId: true,
            prizeType: { select: { code: true, name: true, matchRule: true, lotteryType: true } },
            winningPrizes: {
              orderBy: [{ payout: "desc" }, { prizeKey: "asc" }],
              select: { prizeLabelSnapshot: true, payoutRateSnapshot: true, payout: true, isPaid: true },
            },
          },
        },
      },
    }),
    prisma.result.findMany({
      where: { drawId: { in: drawIds }, status: "APPROVED" },
      orderBy: { version: "desc" },
      select: { prizeTypeId: true, value: true },
    }),
  ]);

  const resultByPrizeType = new Map<string, string>();
  for (const r of results) {
    if (!resultByPrizeType.has(r.prizeTypeId)) resultByPrizeType.set(r.prizeTypeId, r.value);
  }

  const rows: TableWorkbookCell[][] = [];

  for (const bill of bills) {
    for (const item of bill.items) {
      const resultValue = resultByPrizeType.get(item.prizeTypeId);
      const isLaoSetEntry = item.prizeType.lotteryType === "LAO_SET" && item.prizeType.code === 201;
      const paidPrizeText = item.winningPrizes
        .filter((prize) => prize.isPaid)
        .map((prize) => `${prize.prizeLabelSnapshot} (${moneyDecimal(prize.payout).toNumber().toLocaleString("th-TH")} บาท)`)
        .join("; ");
      const suppressedPrizeText = item.winningPrizes
        .filter((prize) => !prize.isPaid)
        .map((prize) => `${prize.prizeLabelSnapshot} (${moneyDecimal(prize.payout).toNumber().toLocaleString("th-TH")} บาท)`)
        .join("; ");
      const winningRateText = item.winningPrizes
        .map((prize) => `${prize.prizeLabelSnapshot} × ${rateDecimal(prize.payoutRateSnapshot).toNumber().toLocaleString("th-TH", { maximumFractionDigits: 4 })}`)
        .join("; ");
      rows.push([
          lotteryLabel(draw.lotteryType),
          drawDateLabel(draw),
          visibleBillNumber(bill.drawSequence),
          bill.title,
          bill.agent.code,
          bill.agent.name,
          String(item.prizeType.code),
          item.prizeType.name,
          isLaoSetEntry ? "ตรวจ 8 รางวัล เลือกจ่ายรางวัลสูงสุด 1 รางวัลต่อรายการ" : MATCH_RULE_LABEL[item.prizeType.matchRule] ?? item.prizeType.matchRule,
          item.number,
          item.packagePrice === null ? 0 : moneyDecimal(item.packagePrice).toNumber(),
          item.quantity,
          moneyDecimal(item.stake).toNumber(),
          isLaoSetEntry
            ? winningRateText
              ? winningRateText
              : `ตามตาราง ${laoSetPackageLabel(moneyDecimal(item.packagePrice ?? item.stake)) ?? ""} × ${item.quantity} ชุด`.trim()
            : rateDecimal(item.payoutRateSnapshot).toNumber(),
          resultValue ?? "ยังไม่มีผล",
          resultValue === undefined ? "รอผล" : item.isWinner ? "ถูก" : "ไม่ถูก",
          paidPrizeText || "-",
          suppressedPrizeText || "-",
          moneyDecimal(item.payout).toNumber(),
        ]);
    }
  }

  const title = `${lotteryLabel(draw.lotteryType)} งวด ${drawDateLabel(draw)}`;
  return { rows, title, billCount: new Set(bills.map((bill) => bill.slipId ?? bill.id)).size, filenameBase: `กระทบยอด_${lotteryLabel(draw.lotteryType)}_${drawDateLabel(draw)}` };
}

export { COLUMNS as RECONCILIATION_COLUMNS };
