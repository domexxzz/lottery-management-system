import { prisma } from "@/lib/db";

/**
 * เติมจำนวนรายการของแต่ละบิล (รูปเดียวกับ _count ของ Prisma)
 *
 * ห้ามใช้ _count: { select: { items: true } } กับบิล Prisma แปลเป็นการนับ bill_items ทั้งตารางทุกครั้ง
 * แล้วค่อยเลือกบิลที่ต้องการ เปิดบิลใบเดียวจึงอ่านเท่าจำนวนรายการทั้งระบบ (วัดได้ 9,779 แถวต่อครั้ง)
 * และโตตามข้อมูล จนโควตาแถวที่อ่านต่อวันของ D1 หมด หน้าเว็บทุกหน้าจะเปิดไม่ได้พร้อมกัน
 * ที่นี่อ่านเฉพาะรายการของบิลที่ส่งมาผ่าน index ของ billId
 */
export async function withItemCounts<T extends { id: string }>(
  source: T[] | PromiseLike<T[]>,
): Promise<(T & { _count: { items: number } })[]> {
  const bills = await source;
  if (bills.length === 0) return [];
  const groups = await prisma.billItem.groupBy({
    by: ["billId"],
    where: { billId: { in: bills.map((bill) => bill.id) } },
    _count: { _all: true },
  });
  const counts = new Map(groups.map((group) => [group.billId, group._count._all]));
  return bills.map((bill) => ({ ...bill, _count: { items: counts.get(bill.id) ?? 0 } }));
}
