/**
 * ภาษา SQL ของฐานปลายทาง จุดเดียวที่สลับเมื่อขึ้น D1 (Phase 5) พร้อมกับ jsonValue และ runBatch ใน batch.ts
 * ฟังก์ชันที่ต่างกันระหว่างสองฐานต้องผ่านตัวช่วยใน batch.ts ที่อ่านค่านี้ ห้ามเขียนตรงในโค้ดธุรกิจ
 *
 * แยกไฟล์ไม่ให้มี import เพื่อให้สคริปต์ตรวจ (scripts/check-sqlite-dialect.ts) อ่านได้โดยไม่ต่อฐานข้อมูล
 */
export type SqlDialect = "postgres" | "sqlite";

export const SQL_DIALECT: SqlDialect = "postgres";

/**
 * ป้ายในสาขา Postgres ของตัวช่วยที่สลับตาม SQL_DIALECT
 * ด่าน dialect ข้ามประโยคที่มีป้ายนี้ เพราะบน D1 จะใช้อีกสาขาหนึ่ง สาขา SQLite ตรวจด้วยการรันจริงบน node:sqlite
 */
export const DIALECT_SWITCH_MARKER = "/* dialect-switch */";
