/**
 * จัดกลุ่มรายเดือนฝั่ง TS แทน TO_CHAR(..., 'YYYY-MM') ใน SQL
 *
 * SQLite (Cloudflare D1) ไม่มี TO_CHAR และรูปแบบที่ Prisma เก็บ DateTime บน
 * SQLite ยังไม่ได้ยืนยัน (ดู HANDOFF.md Phase 5) การจัดกลุ่มเดือนจึงย้ายมาทำที่นี่
 * SQL คืนแค่ค่าเวลาดิบ ไม่ต้องมีฟังก์ชันวันเวลาใน SQL เลย
 *
 * ทำไมเป็นเดือนแบบ UTC
 *   คอลัมน์ DateTime ของ Prisma บน Postgres เป็น timestamp without time zone
 *   ที่เก็บเวลา UTC TO_CHAR เดิมจึงให้เดือนแบบ UTC ที่นี่รักษาผลเดิมไว้เป๊ะ ๆ
 *   ถ้าจะเปลี่ยนเป็นเดือนตามเวลาไทยต้องเป็นการตัดสินใจแยกต่างหาก ไม่ใช่ผลพลอยได้
 *   ของการย้ายฐานข้อมูล
 */

/** ค่าเวลาที่ raw query อาจคืนมา Postgres คืน Date ส่วนฐานอื่นอาจคืนตัวเลขหรือข้อความ */
export type RawInstant = Date | string | number;

/** ข้อความเวลาที่ระบุเขตเวลาชัดเจน (Z หรือ +07:00) ไม่ต้องเดาว่าเป็นเวลาท้องถิ่นหรือ UTC */
const EXPLICIT_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

export function toInstant(value: RawInstant): Date {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === "number") {
    date = new Date(value);
  } else if (EXPLICIT_OFFSET.test(value.trim())) {
    date = new Date(value.trim());
  } else {
    /* ข้อความไม่มีเขตเวลา new Date() จะตีความเป็นเวลาท้องถิ่นของเครื่อง ซึ่งคือ
       การเดาที่เงียบและผิดได้ ให้พังดัง ๆ แทน แล้วไปยืนยันรูปแบบจริงบน D1 */
    throw new Error(`รูปแบบเวลาไม่ระบุเขตเวลา ตีความไม่ได้อย่างปลอดภัย: ${value}`);
  }
  if (Number.isNaN(date.getTime())) throw new Error(`ค่าเวลาไม่ถูกต้อง: ${String(value)}`);
  return date;
}

/** เดือนแบบ UTC ในรูป "YYYY-MM" ตรงกับ TO_CHAR(timestamp, 'YYYY-MM') บน Postgres */
export function utcMonthOf(value: RawInstant): string {
  return toInstant(value).toISOString().slice(0, 7);
}

/** จัดแถวเป็นกลุ่มตามเดือน UTC เรียงเดือนล่าสุดก่อน */
export function groupByUtcMonth<T>(rows: readonly T[], at: (row: T) => RawInstant): { period: string; rows: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const period = utcMonthOf(at(row));
    const group = groups.get(period);
    if (group) group.push(row);
    else groups.set(period, [row]);
  }
  return [...groups]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([period, grouped]) => ({ period, rows: grouped }));
}
