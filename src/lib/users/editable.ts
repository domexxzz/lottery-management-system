import { moneyDecimalOrNull, rateDecimal, rateDecimalOrNull } from "@/lib/money";

/** ค่าที่เก็บในตาราง agents: เงินเป็นจำนวนเต็มสตางค์ อัตราเป็นหนึ่งในหมื่นของเปอร์เซ็นต์ */
type StoredAgent = {
  code: string;
  name: string;
  commissionRate: bigint;
  laoCommissionRate: bigint;
  commissionPromotionStartsOn: Date | null;
  commissionPromotionEndsOn: Date | null;
  commissionPromotionThaiMinGross: bigint | null;
  commissionPromotionLaoMinGross: bigint | null;
  commissionPromotionThaiRate: bigint | null;
  commissionPromotionLaoRate: bigint | null;
  creditLimit: bigint | null;
  perNumberLimit: bigint | null;
};

/**
 * ค่าในฟอร์มแก้ไข Agent เป็นหน่วยที่ผู้ใช้พิมพ์ (บาท และเปอร์เซ็นต์) ซึ่งเป็นหน่วยเดียวกับที่ updateManagedUser รับ
 *
 * ห้ามใส่ค่าดิบจากฐานข้อมูลลงฟอร์ม: วงเงิน 5,000 บาทเก็บเป็น 500000 สตางค์ ถ้าแสดง "500000"
 * แล้วกดบันทึกโดยไม่แก้อะไร วงเงินจะกลายเป็น 500,000 บาท (คูณ 100 ทุกครั้งที่บันทึก)
 */
export function editableAgentFields(agent: StoredAgent) {
  return {
    code: agent.code,
    name: agent.name,
    commissionRate: rateDecimal(agent.commissionRate).toString(),
    laoCommissionRate: rateDecimal(agent.laoCommissionRate).toString(),
    commissionPromotionStartsOn: agent.commissionPromotionStartsOn?.toISOString().slice(0, 10) ?? "",
    commissionPromotionEndsOn: agent.commissionPromotionEndsOn?.toISOString().slice(0, 10) ?? "",
    commissionPromotionThaiMinGross: moneyDecimalOrNull(agent.commissionPromotionThaiMinGross)?.toString() ?? "",
    commissionPromotionLaoMinGross: moneyDecimalOrNull(agent.commissionPromotionLaoMinGross)?.toString() ?? "",
    commissionPromotionThaiRate: rateDecimalOrNull(agent.commissionPromotionThaiRate)?.toString() ?? "",
    commissionPromotionLaoRate: rateDecimalOrNull(agent.commissionPromotionLaoRate)?.toString() ?? "",
    creditLimit: moneyDecimalOrNull(agent.creditLimit)?.toString() ?? "",
    perNumberLimit: moneyDecimalOrNull(agent.perNumberLimit)?.toString() ?? "",
  };
}
