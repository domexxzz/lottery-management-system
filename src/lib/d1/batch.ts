/**
 * รัน batch บน Cloudflare D1 (Phase 5) ใช้แทน prisma.$transaction แบบ array ของ Postgres
 *
 * D1 batch() เป็น transaction ของ SQLite: คำสั่งไหนล้ม ทั้งก้อนย้อน ไม่มีการอ่านกลางทาง
 * ความหมายเดียวกับที่ runBatch ใน batch.ts สัญญาไว้ ผู้เรียกจึงไม่ต้องแก้
 *
 * ไฟล์นี้ไม่ import อะไรจากแอป เพื่อให้ทดสอบได้ทั้งบน node:sqlite และ D1 จริงของ Miniflare
 * และ batch.ts เรียกได้โดยไม่วนกลับ
 */

/** ส่วนของ D1Database ที่ใช้ (ตรงกับ @cloudflare/workers-types) */
export type D1DatabaseLike = {
  prepare(query: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>;
};
export type D1StatementLike = { bind(...values: unknown[]): D1StatementLike };
export type D1ResultLike = { results?: unknown[]; meta?: { changes?: number } };

/** รูปเดียวกับ BatchStatement ใน batch.ts (Prisma.Sql มี .sql ที่ใช้ ? และ .values) */
export type D1BatchStatement = { kind: "query" | "execute"; sql: { sql: string; values: readonly unknown[] } };

/**
 * DateTime บน D1 ต้องเก็บรูปเดียวกับที่ @prisma/adapter-d1 เขียนทุกตัวอักษร: ISO ที่ลงท้าย +00:00 (ไม่ใช่ Z)
 * เช่น 2026-11-30T03:00:00.000+00:00 (ดู mapArg ใน node_modules/@prisma/adapter-d1/dist)
 *
 * ทำไมต้องตรงทุกตัวอักษร: SQLite เทียบ DateTime เป็นข้อความ การจองที่ใช้ "updatedAt" = ค่าที่อ่านมา
 * จะไม่ตรงกันเงียบ ๆ ถ้าฝั่งหนึ่งเขียน Z อีกฝั่งเขียน +00:00 และการเรียงลำดับเวลาจะผิดถ้าปนกัน
 * ยืนยันกับ D1 จริงด้วย scripts/d1/probe-storage.ts
 */
export function encodeD1Date(value: Date): string {
  if (Number.isNaN(value.getTime())) throw new Error("วันที่ไม่ถูกต้อง");
  return value.toISOString().replace("Z", "+00:00");
}

export function encodeD1Value(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return encodeD1Date(value);
  if (typeof value === "bigint") {
    // เงินเป็นสตางค์ จำนวนเต็มที่ JS number แทนได้ตรงคือ ±2^53 (หลายหมื่นล้านล้านบาท) เกินนี้ต้องไม่เกิด
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Error(`จำนวนเต็มเกินช่วงที่ D1 รับได้โดยไม่เพี้ยน: ${value}`);
    }
    return Number(value);
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" || typeof value === "number") return value;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
  throw new Error(`ชนิดค่าที่ส่งให้ D1 ไม่รองรับ: ${Object.prototype.toString.call(value)}`);
}

/**
 * ข้อความ error ของ SQLite ไม่มีชื่อ unique index มีแต่ "UNIQUE constraint failed: ตาราง.คอลัมน์, ..."
 * แปลงเป็นชื่อ constraint ของ Postgres ที่ batch.ts รู้จัก ลำดับคอลัมน์ตรงกับ prisma/d1/migrations
 * CHECK constraint ชื่อเดียวกันอยู่แล้ว (scripts/d1/build-schema.ts ใส่ชื่อเดิม)
 */
const UNIQUE_COLUMNS: Record<string, string> = {
  "bills.organizationId, bills.submissionKey, bills.drawId": "bills_organizationId_submissionKey_drawId_key",
  "results.drawId, results.prizeTypeId, results.version": "results_drawId_prizeTypeId_version_key",
};

export function constraintOfSqliteError(message: string): string | null {
  const check = /CHECK constraint failed: (\w+)/.exec(message);
  if (check) return check[1]!;
  const unique = /UNIQUE constraint failed: ([\w., ]+)/.exec(message);
  if (unique) return UNIQUE_COLUMNS[unique[1]!.trim()] ?? null;
  return null;
}

/** error ของ D1 พร้อมชื่อ constraint ในข้อความ ให้ classify ใน batch.ts แยกชนิดได้เหมือน Postgres */
export class D1BatchError extends Error {
  constructor(readonly constraint: string | null, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(constraint ? `${message} [constraint ${constraint}]` : message, { cause });
    this.name = "D1BatchError";
  }
}

export async function runD1Batch(db: D1DatabaseLike, statements: readonly D1BatchStatement[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  const prepared = statements.map((statement) =>
    db.prepare(statement.sql.sql).bind(...statement.sql.values.map((value) => encodeD1Value(value))));
  let results: D1ResultLike[];
  try {
    results = await db.batch(prepared);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new D1BatchError(constraintOfSqliteError(message), error);
  }
  return results.map((result, index) =>
    statements[index]!.kind === "query" ? (result.results ?? []) : (result.meta?.changes ?? 0));
}

/**
 * พารามิเตอร์ต่อคำสั่งสูงสุดของ D1: 100 รับได้ 101 ถูกปฏิเสธ "too many SQL variables"
 * (ยืนยันบน D1 ของ Miniflare ด้วย scripts/d1/probe-storage.ts ตรงกับเอกสาร limits ของ D1)
 * โค้ดแอปใช้ MAX_PARAMS_PER_STATEMENT = 90 ใน batch.ts เผื่อพารามิเตอร์คงที่ เครื่องมือคัดลอกใช้เต็ม 100
 */
export const MAX_D1_PARAMS = 100;
