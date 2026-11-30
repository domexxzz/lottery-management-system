import { SQL_DIALECT } from "@/lib/sql-dialect";

/**
 * เงื่อนไขค้นหาข้อความแบบ "มีคำนี้" ของ Prisma ที่ใช้ได้ทั้ง Postgres และ D1
 *
 *   - Postgres: { contains, mode: "insensitive" } (ILIKE) เหมือนเดิม
 *   - D1/SQLite: Prisma ไม่รองรับ mode บน SQLite (ส่งไปจะได้ PrismaClientValidationError)
 *     LIKE ของ SQLite ไม่สนตัวพิมพ์ของ ASCII อยู่แล้ว ภาษาไทยไม่มีตัวพิมพ์ ผลจึงเหมือนกัน
 *     และ D1 จำกัดรูปแบบของ LIKE ไว้ 50 ไบต์ (รวม % หัวท้าย) ภาษาไทยหนึ่งตัวใช้ 3 ไบต์ คำค้นยาวกว่า 16 ตัว
 *     จะทำให้คิวรีล้ม จึงตัดคำค้นให้เหลือไม่เกิน 48 ไบต์ทีละตัวอักษร ผลที่ได้ครอบคลุมผลของคำเต็มเสมอ
 *     (คำที่สั้นลงตรงกับทุกแถวที่คำเต็มตรง) อาจได้แถวเกินมาบ้างเมื่อพิมพ์ยาวมาก
 */
export const D1_LIKE_PATTERN_BYTES = 50;

export function containsText(query: string, dialect = SQL_DIALECT): { contains: string; mode?: "insensitive" } {
  if (dialect === "postgres") return { contains: query, mode: "insensitive" };
  return { contains: truncateUtf8(query, D1_LIKE_PATTERN_BYTES - 2) };
}

/** ตัดข้อความให้ไม่เกิน maxBytes แบบ UTF-8 โดยไม่ผ่ากลางตัวอักษร */
const ENCODER = new TextEncoder();

export function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = ENCODER.encode(char).length;
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += char;
  }
  return out;
}

/**
 * รูปแบบ LIKE '%คำค้น%' สำหรับ raw SQL (ใช้คู่กับ ESCAPE '\')
 *
 * escape \ % _ เหมือนเดิม และบน D1 ตัดคำค้นทีละตัวอักษรจนรูปแบบทั้งก้อน (รวม escape และ % หัวท้าย)
 * ไม่เกิน 50 ไบต์ เกินแล้ว D1 ปฏิเสธทั้งคิวรี "LIKE or GLOB pattern too complex" หน้านั้นล้มทั้งหน้า
 * (เจอจริงตอนทดสอบ preview บน D1: ค้นชื่อลูกค้าภาษาไทย 20 ตัวในหน้าประวัติบิล)
 */
export function likeContainsPattern(query: string, dialect = SQL_DIALECT): string {
  const escape = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  const pattern = (text: string) => `%${escape(text)}%`;
  if (dialect === "postgres") return pattern(query);
  let chars = [...query];
  while (chars.length > 0 && ENCODER.encode(pattern(chars.join(""))).length > D1_LIKE_PATTERN_BYTES) chars = chars.slice(0, -1);
  return pattern(chars.join(""));
}

/**
 * เงื่อนไข "เท่ากับ" แบบไม่สนตัวพิมพ์บน Postgres
 * D1/SQLite: Prisma ไม่รองรับ mode จึงเทียบตรงตัว ต่างจาก Postgres เฉพาะตัวอักษรละติน (ภาษาไทยไม่มีตัวพิมพ์)
 */
export function equalsText(value: string, dialect = SQL_DIALECT): { equals: string; mode?: "insensitive" } {
  return dialect === "postgres" ? { equals: value, mode: "insensitive" } : { equals: value };
}
