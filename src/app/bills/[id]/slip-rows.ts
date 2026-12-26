import type { getBill } from "@/lib/bills/service";
import { BET_STATUS_LABEL, compactRate, itemBetStatus, lotteryLabel } from "@/lib/bills/betting";
import { laoSetPackageLabel } from "@/lib/lao/rules";
import { moneyDecimal, rateDecimal } from "@/lib/money";
import type { SlipItemRow } from "./SlipItems";

/** ส่วนหนึ่งของบิลตามงวดจริง บิลใบเดียวมีได้หลายส่วน (ดู slipId ใน schema.prisma) */
export type SlipPart = Awaited<ReturnType<typeof getBill>>;

/** แปลงรายการของทุกส่วนเป็นแถวเดียวกัน ให้หน้ารายละเอียดทั้งแบบหวยเดียวและแบบรวมทั้งบิลใช้กติกาเดียวกัน */
export function slipItemRows(parts: readonly SlipPart[], manageableBillIds: readonly string[], canEditPackagePrice: boolean): SlipItemRow[] {
  return parts.flatMap((part) => part.items.map((item) => ({ part, item }))).map(({ part, item }, index) => {
    const status = itemBetStatus(part.status, item.isWinner);
    const isSet = part.draw.lotteryType === "LAO_SET";
    const winningPrizes = item.winningPrizes.map((prize) => ({
      id: prize.id,
      label: prize.prizeLabelSnapshot,
      rate: rateDecimal(prize.payoutRateSnapshot).toNumber(),
      payout: moneyDecimal(prize.payout).toNumber(),
      isPaid: prize.isPaid,
    }));
    return {
      id: item.id,
      billId: part.id,
      order: index + 1,
      number: item.number,
      lotteryType: part.draw.lotteryType,
      lotteryLabel: part.draw.lotteryType === "THAI_GOVERNMENT" ? "หวยไทย" : lotteryLabel(part.draw.lotteryType),
      prizeTypeName: item.prizeType.name,
      // packagePrice/stake เป็นสตางค์ อัตราจ่ายเป็นหนึ่งในหมื่น (BigInt) แปลงเป็นบาท/เท่าก่อนแสดงและก่อนส่งให้ฟอร์มแก้ไข
      packageLabel: isSet ? laoSetPackageLabel(moneyDecimal(item.packagePrice ?? item.stake)) : null,
      quantity: item.quantity,
      unitStake: moneyDecimal(item.packagePrice ?? item.stake).toNumber(),
      digits: item.prizeType.digits,
      canManage: manageableBillIds.includes(part.id),
      canEditPackagePrice,
      stake: moneyDecimal(item.stake).toNumber(),
      rate: part.status === "DRAFT" ? null : compactRate(rateDecimal(item.payoutRateSnapshot)),
      rateText: isSet
        ? winningPrizes.length > 0
          ? `ตรวจพบ ${winningPrizes.length} รางวัล · จ่ายสูงสุด 1 รางวัล`
          : "ตามตาราง 8 รางวัล"
        : part.status === "DRAFT" ? "—" : `${compactRate(rateDecimal(item.payoutRateSnapshot))} เท่า`,
      status,
      statusLabel: BET_STATUS_LABEL[status],
      winningPrizes,
      prize: status === "WON" ? moneyDecimal(item.payout).toNumber() : status === "LOST" || status === "CANCELLED" ? 0 : null,
    };
  });
}
