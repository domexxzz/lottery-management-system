/**
 * บัญชีคอลัมน์เงินและคอลัมน์อัตราทั้งหมดในฐานข้อมูล — แหล่งความจริงเดียว
 *
 * ใช้ร่วมกันระหว่างด่านตรวจก่อนย้ายข้อมูล (verify-satang-equivalence) และ
 * ตัวสร้าง SQL ที่แปลงชนิดคอลัมน์ ถ้าแยกกันเขียนสองที่ วันหนึ่งจะเพิ่มคอลัมน์
 * ใหม่ในที่เดียวแล้วอีกที่เงียบ ๆ ไม่รู้ ซึ่งแปลว่าคอลัมน์นั้นถูกย้ายโดยไม่ถูกตรวจ
 *
 * รายการนี้ตรงกับ prisma/schema.prisma ทุกตัว ตรวจซ้ำด้วย money-columns.test.ts
 * ซึ่งอ่าน schema ใหม่ทุกครั้งแล้วเทียบกับไฟล์นี้ จึงจับได้เมื่อ schema เปลี่ยนแต่ลืมแก้ที่นี่
 *
 * ทำไมแยกเงินกับอัตรา
 *   เงินเก็บทศนิยม 2 ตำแหน่ง แปลงเป็นสตางค์ด้วยการคูณ 100
 *   อัตราเก็บทศนิยม 4 ตำแหน่ง แปลงเป็นหน่วยหนึ่งในหมื่นด้วยการคูณ 10000
 *   ใช้ตัวคูณผิดคือตัวเลขเพี้ยนไปร้อยเท่า จึงต้องแยกให้ชัดไม่ให้เดา
 */

export type MoneyColumn = {
  table: string;
  column: string;
  /** จำนวนทศนิยมที่คอลัมน์นี้เก็บ 2 = เงิน (บาท) · 4 = อัตรา */
  scale: 2 | 4;
  nullable: boolean;
};

export const MONEY_COLUMNS: readonly MoneyColumn[] = [
  { table: "agents", column: "commissionRate", scale: 4, nullable: false },
  { table: "agents", column: "laoCommissionRate", scale: 4, nullable: false },
  { table: "agents", column: "commissionPromotionThaiMinGross", scale: 2, nullable: true },
  { table: "agents", column: "commissionPromotionLaoMinGross", scale: 2, nullable: true },
  { table: "agents", column: "commissionPromotionThaiRate", scale: 4, nullable: true },
  { table: "agents", column: "commissionPromotionLaoRate", scale: 4, nullable: true },
  { table: "agents", column: "creditLimit", scale: 2, nullable: true },
  { table: "agents", column: "perNumberLimit", scale: 2, nullable: true },
  { table: "prize_types", column: "payoutRate", scale: 4, nullable: false },
  { table: "prize_types", column: "maxStakePerItem", scale: 2, nullable: true },
  { table: "draws", column: "numberCap", scale: 2, nullable: true },
  { table: "number_cap_overrides", column: "cap", scale: 2, nullable: false },
  // ยอดรับสะสมต่อเลข ใช้บังคับเพดาน — ต้องแปลงเป็นสตางค์เหมือนคอลัมน์เงินอื่น
  // ไม่งั้นการเทียบ usedStake + stake <= capStake จะเทียบ float กับจำนวนเต็ม
  { table: "number_usage", column: "usedStake", scale: 2, nullable: false },
  { table: "number_usage", column: "capStake", scale: 2, nullable: true },
  { table: "restricted_numbers", column: "payoutRate", scale: 4, nullable: true },
  { table: "bills", column: "totalStake", scale: 2, nullable: false },
  { table: "bills", column: "totalPayout", scale: 2, nullable: false },
  { table: "bill_items", column: "stake", scale: 2, nullable: false },
  { table: "bill_items", column: "packagePrice", scale: 2, nullable: true },
  { table: "bill_items", column: "payoutRateSnapshot", scale: 4, nullable: false },
  { table: "bill_items", column: "payout", scale: 2, nullable: false },
  { table: "bill_item_winning_prizes", column: "payoutRateSnapshot", scale: 4, nullable: false },
  { table: "bill_item_winning_prizes", column: "payout", scale: 2, nullable: false },
  { table: "bill_payments", column: "amount", scale: 2, nullable: false },
  { table: "settlements", column: "gross", scale: 2, nullable: false },
  { table: "settlements", column: "payout", scale: 2, nullable: false },
  { table: "settlements", column: "commission", scale: 2, nullable: false },
  { table: "settlements", column: "net", scale: 2, nullable: false },
  { table: "settlements", column: "commissionRateSnapshot", scale: 4, nullable: false },
  { table: "settlements", column: "commissionBaseRateSnapshot", scale: 4, nullable: true },
  { table: "agent_commission_payments", column: "thaiCommissionSnapshot", scale: 2, nullable: false },
  { table: "agent_commission_payments", column: "laoCommissionSnapshot", scale: 2, nullable: false },
  { table: "agent_commission_payments", column: "totalCommissionSnapshot", scale: 2, nullable: false },
];

/** ตัวคูณที่ทำให้ค่าในคอลัมน์กลายเป็นจำนวนเต็มพอดี */
export function multiplierFor(column: MoneyColumn): number {
  return column.scale === 2 ? 100 : 10_000;
}
