import { Prisma } from "@prisma/client";
import { SQL_DIALECT } from "@/lib/sql-dialect";

// แยกไฟล์ไม่ให้ดึง db.ts ตามมา: src/lib/draws/range.ts ใช้ตัวนี้และถูก import จาก component ฝั่งเบราว์เซอร์
/**
 * เงื่อนไข column IN (รายการ) ที่ใช้ได้กับรายการยาวเท่าไรก็ได้บน D1
 *
 * D1 รับพารามิเตอร์ได้ 100 ตัวต่อคำสั่ง รายการ id ที่โตตามข้อมูล (id งวดทั้งปี id Agent ทั้งหมด) จะเกินในวันหนึ่ง
 * Prisma แบ่งให้เองเฉพาะคิวรีผ่าน model (adapter ประกาศ maxBindValues 98) raw SQL ไม่แบ่ง
 *   - SQLite: ส่งทั้งรายการเป็นพารามิเตอร์เดียว (ข้อความ JSON) แล้วแตกด้วย json_each ไม่ต้องแบ่งคิวรีแล้วรวมผล
 *   - Postgres: IN (...) เหมือนเดิมทุกตัวอักษร (Postgres รับพารามิเตอร์ได้ 65,535)
 * รายการว่าง = ไม่มีแถวไหนตรง (IN () เป็น SQL ที่ผิดทั้งสองฐาน)
 * ใช้กับรายการที่ยาวได้ไม่จำกัด รายการที่มีขอบเขตแน่นอน (สถานะ ประเภทหวย) ใช้ Prisma.join ได้ตามเดิม
 */
export function inListSql(column: Prisma.Sql, values: readonly string[], dialect = SQL_DIALECT): Prisma.Sql {
  if (values.length === 0) return Prisma.sql`1 = 0`;
  if (dialect === "postgres") return Prisma.sql`${column} IN (${Prisma.join(values)})`;
  return Prisma.sql`${column} IN (SELECT "value" FROM json_each(${JSON.stringify(values)}))`;
}
