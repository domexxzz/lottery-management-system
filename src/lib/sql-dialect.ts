/**
 * ภาษา SQL ของฐานปลายทาง จุดเดียวที่สลับเมื่อขึ้น D1 (Phase 5)
 *
 * ตั้งด้วยตัวแปรแวดล้อม SQL_DIALECT=sqlite (ใน wrangler vars ตอนย้ายไป D1) ไม่ตั้ง = postgres
 * ค่าอื่นทำให้แอปเริ่มไม่ได้ทันที ดีกว่ารันด้วยภาษาที่ผิดแล้วเขียนข้อมูลพังเงียบ ๆ
 *
 * ที่อ่านค่านี้: batch.ts (runBatch ไป D1 batch, jsonValue เก็บ JSON เป็นข้อความ, ตัวช่วยที่ต่างกันสองฐาน)
 * และ db.ts (databaseSchema เป็น "main" ชื่อฐานหลักของ SQLite ตัวช่วย table() ทุกตัวจึงใช้ได้ทั้งสองฐาน)
 * ฟังก์ชันที่ต่างกันระหว่างสองฐานต้องผ่านตัวช่วยใน batch.ts ห้ามเขียนตรงในโค้ดธุรกิจ
 *
 * แยกไฟล์ไม่ให้มี import เพื่อให้สคริปต์ตรวจ (scripts/check-sqlite-dialect.ts) อ่านได้โดยไม่ต่อฐานข้อมูล
 */
export type SqlDialect = "postgres" | "sqlite";

function readDialect(): SqlDialect {
  const raw = typeof process === "undefined" ? undefined : process.env?.SQL_DIALECT;
  if (raw === undefined || raw === "" || raw === "postgres") return "postgres";
  if (raw === "sqlite") return "sqlite";
  throw new Error(`SQL_DIALECT ต้องเป็น postgres หรือ sqlite (ได้ ${raw})`);
}

export const SQL_DIALECT: SqlDialect = readDialect();

/**
 * ป้ายในสาขา Postgres ของตัวช่วยที่สลับตาม SQL_DIALECT
 * ด่าน dialect ข้ามประโยคที่มีป้ายนี้ เพราะบน D1 จะใช้อีกสาขาหนึ่ง สาขา SQLite ตรวจด้วยการรันจริงบน node:sqlite
 */
export const DIALECT_SWITCH_MARKER = "/* dialect-switch */";
