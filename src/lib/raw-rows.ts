import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { SQL_DIALECT } from "@/lib/sql-dialect";

/**
 * อ่านผลของ raw SQL ให้ได้ชนิดเดียวกันทั้ง Postgres และ D1
 *
 * ทำไมต้องมี
 *   Postgres คืน BIGINT (เงินสตางค์) เป็น bigint · timestamp เป็น Date · boolean เป็น boolean
 *   D1 (SQLite) มีแค่ integer ข้อความ และ real: เงินกลับมาเป็น number · boolean เป็น 0/1 · เวลาอาจเป็นข้อความ
 *   moneyDecimal ปฏิเสธ number เสียงดัง (number ไม่บอกหน่วย) หน้ารายงานทุกหน้าจึงพังบน D1 ถ้าไม่แปลง
 *
 * ผู้เรียกประกาศชนิดของคอลัมน์ที่ต่างกันระหว่างสองฐาน (เงิน เวลา boolean JSON) คอลัมน์ที่ไม่ประกาศคืนตามที่ฐานให้
 * (ข้อความ และจำนวนนับ CAST(... AS INTEGER) ซึ่งเป็น number ทั้งสองฐาน)
 *
 *   - D1: แปลงตามที่ประกาศ จำนวนเต็มที่เกิน 2^53 ไม่มีทางมาถึง (D1 เก็บเป็น number อยู่แล้ว) แต่ทศนิยมถูกปฏิเสธ
 *   - Postgres นอก production (dev, เทส): ตรวจว่าค่าที่ได้ตรงกับที่ประกาศจริง ประกาศผิด = เทสบน Postgres ล้ม
 *     การประกาศจึงถูกพิสูจน์ด้วยชุดเทส Postgres และแปลงจริงด้วยชุดเทส D1 (npm run test:d1)
 *   - Postgres production: คืนตามเดิม ไม่เพิ่มทางล้มใหม่ให้ระบบที่ทำงานอยู่
 */
export type RawKind = "bigint" | "date" | "boolean" | "json";
export type RawKinds<T> = { [K in keyof T]?: RawKind };

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw">;

export async function rawRows<T extends object>(sql: Prisma.Sql, kinds: RawKinds<T>, client: RawClient = prisma): Promise<T[]> {
  const rows = await client.$queryRaw<Record<string, unknown>[]>(sql);
  return normalizeRows<T>(rows, kinds);
}

export function normalizeRows<T extends object>(rows: readonly Record<string, unknown>[], kinds: RawKinds<T>): T[] {
  const entries = Object.entries(kinds) as [string, RawKind][];
  if (entries.length === 0) return rows as unknown as T[];
  if (SQL_DIALECT === "postgres") {
    if (process.env.NODE_ENV !== "production") for (const row of rows) for (const [column, kind] of entries) assertKind(row, column, kind);
    return rows as unknown as T[];
  }
  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const [column, kind] of entries) out[column] = coerce(row[column], column, kind);
    return out as T;
  });
}

function describe(value: unknown): string {
  return value instanceof Date ? "Date" : typeof value;
}

function assertKind(row: Record<string, unknown>, column: string, kind: RawKind): void {
  if (!(column in row)) throw new Error(`rawRows: ไม่มีคอลัมน์ ${column} ในผลลัพธ์ (ประกาศชนิดไว้แต่ SQL ไม่ได้ select)`);
  const value = row[column];
  if (value === null) return;
  const ok = kind === "bigint" ? typeof value === "bigint"
    : kind === "date" ? value instanceof Date
      : kind === "boolean" ? typeof value === "boolean"
        : true;
  if (!ok) throw new Error(`rawRows: คอลัมน์ ${column} ประกาศเป็น ${kind} แต่ Postgres คืน ${describe(value)} (${String(value)})`);
}

function coerce(value: unknown, column: string, kind: RawKind): unknown {
  if (value === null || value === undefined) return null;
  switch (kind) {
    case "bigint": {
      if (typeof value === "bigint") return value;
      if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
      if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
      throw new Error(`rawRows: คอลัมน์ ${column} ต้องเป็นจำนวนเต็ม (สตางค์) ได้ ${describe(value)} ${String(value)}`);
    }
    case "date": {
      if (value instanceof Date) return value;
      const text = String(value);
      // DEFAULT CURRENT_TIMESTAMP ของ SQLite เขียน "YYYY-MM-DD HH:MM:SS" ซึ่งเป็น UTC
      const date = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? new Date(`${text.replace(" ", "T")}Z`)
        : typeof value === "number" ? new Date(value) : new Date(text);
      if (Number.isNaN(date.getTime())) throw new Error(`rawRows: คอลัมน์ ${column} อ่านเป็นเวลาไม่ได้: ${text}`);
      return date;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === 0 || value === 1) return value === 1;
      throw new Error(`rawRows: คอลัมน์ ${column} ต้องเป็น boolean (0/1) ได้ ${String(value)}`);
    case "json":
      return typeof value === "string" ? JSON.parse(value) : value;
  }
}
