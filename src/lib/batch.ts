import { AuditAction, Prisma } from "@prisma/client";
import { databaseSchema, prisma } from "@/lib/db";
import { DIALECT_SWITCH_MARKER, SQL_DIALECT } from "@/lib/sql-dialect";
import { assertWritable } from "@/lib/maintenance";
import { D1BatchError, runD1Batch, type D1DatabaseLike } from "@/lib/d1/batch";

/**
 * เขียนหลายคำสั่งแบบอะตอมโดยไม่ใช้ interactive transaction (Phase 3)
 *
 * ทำไม
 *   Cloudflare D1 ไม่มี transaction ที่อ่านค่าแล้วตัดสินใจกลางทางได้ มีแค่ batch ของ
 *   คำสั่งที่กำหนดไว้ล่วงหน้า ซึ่งอะตอมทั้งก้อน: คำสั่งไหนล้ม ทั้ง batch ย้อน
 *   Prisma $transaction(async (tx) => ...) บน D1 adapter ไม่เป็น transaction จริง
 *   แต่รันทีละคำสั่งเงียบ ๆ (HANDOFF กฎข้อ 2) จึงห้ามใช้กับงานเงิน
 *
 * รูปแบบของทุกธุรกรรมที่ย้ายมาใช้ไฟล์นี้
 *   1. อ่านและตรวจล่วงหน้า (ไม่อยู่ใน transaction) เพื่อให้ข้อความ error อ่านรู้เรื่อง
 *      ผลการอ่านนี้ "ใช้ตัดสินความถูกต้องไม่ได้" เพราะเปลี่ยนได้ก่อน batch จะรัน
 *   2. batch เดียว ซึ่งทุกเงื่อนไขที่ความถูกต้องขึ้นกับมันอยู่ใน SQL ของ batch เอง:
 *      - คำสั่ง "จอง" แถวหลักแบบมีเงื่อนไข (UPDATE ... WHERE status = ... AND writeToken = ...)
 *        แล้วเขียนโทเคนสุ่มใหม่ลงแถวนั้น
 *      - guard ตามหลังทันที ถ้าแถวไม่มีโทเคนของเรา (จองไม่สำเร็จ) ทั้ง batch ย้อน
 *      - เงื่อนไขอื่นที่อ่านมาตรวจ (วงเงิน เลขปิด อัตราจ่าย) ถูกตรวจหรือคำนวณใหม่ใน SQL
 *      - เพดานต่อเลขบังคับด้วย CHECK constraint ของ number_usage
 *   3. ถ้า batch ถูกย้อน อ่านสถานะใหม่เพื่อบอกเหตุผล หรือคืนผลเดิมถ้าเป็นคำขอซ้ำ
 *
 * บน Postgres ใช้ $transaction แบบ array ซึ่งเป็น transaction จริงที่ไม่มีการอ่าน
 * กลางทาง (ความหมายเดียวกับ D1 batch) ตอนขึ้น D1 (Phase 5) เปลี่ยนเฉพาะ runBatch
 * ให้เรียก env.DB.batch() ส่วนผู้เรียกไม่ต้องแก้
 *
 * ข้อควรรู้เรื่อง READ COMMITTED ของ Postgres: แต่ละคำสั่งใน batch เห็นข้อมูลที่
 * commit แล้ว ณ ตอนเริ่มคำสั่งนั้น ไม่ใช่ตอนเริ่ม batch ถ้าคำสั่งแรกล็อกแถวที่แข่งกัน
 * (UPDATE แถวนั้น) คำขอที่มาทีหลังจะรอจนคำขอแรก commit แล้วคำสั่งถัดไปของมันจะเห็น
 * ผลของคำขอแรก ลำดับคำสั่งจึงสำคัญ ส่วน D1 รัน batch ทีละก้อนทั้งฐานข้อมูลอยู่แล้ว
 */

export type BatchStatement = {
  /** "query" คืนแถว (ใช้กับ RETURNING) "execute" คืนจำนวนแถวที่ถูกเขียน */
  kind: "query" | "execute";
  sql: Prisma.Sql;
};

/**
 * เพดานพารามิเตอร์ต่อคำสั่งที่ใช้แบ่งคำสั่งยาว
 *
 * D1 จำกัดจำนวน bound parameter ต่อคำสั่ง (เอกสาร limits ของ D1 ระบุ 100 ยืนยันอีกครั้ง
 * ตอน Phase 5) ตั้งต่ำกว่าเผื่อพารามิเตอร์ที่ไม่ใช่ข้อมูลรายแถว การแบ่งไม่ทำให้เสีย
 * ความเป็นอะตอม เพราะทุกส่วนอยู่ใน batch เดียวกัน
 */
export const MAX_PARAMS_PER_STATEMENT = 90;

export class BatchGuardError extends Error {
  constructor(cause: unknown) {
    super("เงื่อนไขของการเขียนไม่เป็นจริงแล้ว ข้อมูลถูกแก้ไขพร้อมกัน", { cause });
    this.name = "BatchGuardError";
  }
}

/** constraint ที่รู้จักชื่อ ทำให้ผู้เรียกแยกได้ว่าการเขียนถูกปฏิเสธเพราะอะไร */
export class BatchConstraintError extends Error {
  constructor(readonly constraint: string, cause: unknown) {
    super(`ถูกปฏิเสธโดย ${constraint}`, { cause });
    this.name = "BatchConstraintError";
  }
}

const KNOWN_CONSTRAINTS = ["number_usage_within_cap", "bills_organizationId_submissionKey_drawId_key", "results_drawId_prizeTypeId_version_key"] as const;
export type KnownConstraint = (typeof KNOWN_CONSTRAINTS)[number];

/** ข้อความทั้งหมดของ error รวม cause และ meta ที่ adapter ซ้อนไว้ */
function errorText(error: unknown, depth = 0): string {
  if (depth > 5 || error === null || error === undefined) return "";
  if (typeof error !== "object") return String(error);
  const record = error as { message?: unknown; cause?: unknown; meta?: unknown };
  return [
    typeof record.message === "string" ? record.message : "",
    record.meta ? JSON.stringify(record.meta) : "",
    errorText(record.cause, depth + 1),
  ].join(" ");
}

function classify(error: unknown): Error {
  const text = errorText(error);
  if (text.includes("batch_guards_never")) return new BatchGuardError(error);
  const constraint = KNOWN_CONSTRAINTS.find((name) => text.includes(name));
  if (constraint) return new BatchConstraintError(constraint, error);
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * binding ของ D1 จาก context ที่ OpenNext ใส่ไว้ต่อ request (ชื่อ binding "DB" ใน wrangler.jsonc)
 * ไม่มี binding ตอน SQL_DIALECT=sqlite คือการตั้งค่าผิด โยนทันที ห้ามถอยไปใช้ Prisma $transaction
 * ซึ่งบน D1 รันทีละคำสั่งโดยไม่ย้อน (ยืนยันด้วย scripts/d1/probe-storage.ts)
 */
function d1Binding(): D1DatabaseLike {
  const context = (globalThis as Record<symbol, { env?: { DB?: D1DatabaseLike } } | undefined>)[Symbol.for("__cloudflare-context__")];
  const db = context?.env?.DB;
  if (!db) throw new Error("SQL_DIALECT=sqlite แต่ไม่พบ D1 binding ชื่อ DB ใน Cloudflare context");
  return db;
}

/** รันทุกคำสั่งแบบอะตอม คืนผลของแต่ละคำสั่งตามลำดับ */
export async function runBatch(statements: readonly BatchStatement[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  // โหมดปิดปรับปรุงระหว่างย้ายข้อมูล: ไม่เขียนอะไรเลย (ดู maintenance.ts)
  assertWritable();
  recordBatchStats(statements);
  if (SQL_DIALECT === "sqlite") {
    // D1 batch() เป็น transaction ของ SQLite ทั้งก้อน ข้อความ error ของ D1BatchError มีชื่อ constraint ให้ classify
    try {
      return await runD1Batch(d1Binding(), statements);
    } catch (error) {
      throw error instanceof D1BatchError ? classify(error) : error;
    }
  }
  try {
    return await prisma.$transaction(
      statements.map((statement) => (statement.kind === "query" ? prisma.$queryRaw(statement.sql) : prisma.$executeRaw(statement.sql))),
    );
  } catch (error) {
    throw classify(error);
  }
}

/**
 * ขนาดของแต่ละ batch ลงไฟล์เมื่อ BATCH_STATS_PATH ถูกตั้ง (ใช้วัดตอนทดสอบเท่านั้น)
 *
 * D1 จำกัดทั้งพารามิเตอร์ต่อคำสั่งและขนาดของ batch ตัวเลขจริงของงวดขนาดใหญ่จึงต้องวัด
 * ไม่ใช่เดา ดู scripts/benchmark-writes.ts
 */
function recordBatchStats(statements: readonly BatchStatement[]): void {
  const path = process.env.BATCH_STATS_PATH;
  if (!path) return;
  const params = statements.map((statement) => statement.sql.values.length);
  try {
    const { appendFileSync } = require("node:fs") as typeof import("node:fs");
    appendFileSync(path, `${JSON.stringify({
      statements: statements.length,
      totalParams: params.reduce((sum, n) => sum + n, 0),
      maxParams: Math.max(...params),
      sqlBytes: statements.reduce((sum, statement) => sum + statement.sql.sql.length, 0),
    })}\n`, "utf8");
  } catch {
    // เครื่องมือวัด ต้องไม่ทำให้การเขียนจริงล้ม
  }
}

/** ชื่อตารางพร้อม schema เพราะ raw SQL ไม่ได้ schema จาก adapter (ดู db.ts) */
export function table(name: string): Prisma.Sql {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`ชื่อตารางไม่ถูกต้อง: ${name}`);
  return Prisma.raw(`"${databaseSchema().replace(/[^A-Za-z0-9_]/g, "")}"."${name}"`);
}

export const execute = (sql: Prisma.Sql): BatchStatement => ({ kind: "execute", sql });
export const query = (sql: Prisma.Sql): BatchStatement => ({ kind: "query", sql });

/**
 * ยกเลิกทั้ง batch ถ้าเงื่อนไขไม่เป็นจริง ณ จุดนี้ของ batch
 *
 * name ใช้ตอนอ่าน log ของ Postgres เท่านั้น SQLite ไม่บอกค่าในแถวที่ล้ม
 * ผู้เรียกจึงต้องอ่านสถานะใหม่เพื่อบอกเหตุผล ไม่ใช่พึ่ง name
 */
export function guard(name: string, condition: Prisma.Sql): BatchStatement {
  return execute(Prisma.sql`INSERT INTO ${table("batch_guards")} ("name") SELECT ${name} WHERE NOT (${condition})`);
}

/** guard มาตรฐานหลังคำสั่งจอง: แถวต้องมีโทเคนของ batch นี้ */
export function guardClaimed(tableName: string, id: string, token: string): BatchStatement {
  return guard(
    `claimed:${tableName}`,
    Prisma.sql`EXISTS (SELECT 1 FROM ${table(tableName)} WHERE "id" = ${id} AND "writeToken" = ${token})`,
  );
}

/** โทเคนสุ่มสำหรับการเขียนหนึ่งครั้ง และ id ของแถวที่สร้างด้วย raw SQL */
export function newToken(): string {
  return globalThis.crypto.randomUUID();
}

let orderedSequence = 0;

/**
 * id ที่เรียงตามลำดับที่สร้าง: เวลา (มิลลิวินาที) + ตัวนับในโปรเซส + ส่วนสุ่ม ทุกส่วนความกว้างคงที่
 *
 * audit หลายรายการใน batch เดียวมี createdAt เท่ากัน (เหมือนเดิมที่ now() ของ Postgres คือเวลาเริ่ม
 * transaction) ลำดับจึงตัดสินด้วย id เดิม cuid ของ Prisma เรียงตามเวลา UUID สุ่มไม่เรียง หน้าประวัติ
 * จะแสดง "ยืนยัน" ก่อน "สร้าง" ได้ id แบบนี้คืนลำดับเดิม ใช้กับตารางที่อ่านเรียงตาม id (audit_events)
 */
export function orderedId(): string {
  orderedSequence = (orderedSequence + 1) % 1_679_616; // 36^4
  return `${Date.now().toString(36).padStart(9, "0")}${orderedSequence.toString(36).padStart(4, "0")}${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

/**
 * ค่า enum ในรูป literal ของ SQL
 *
 * พารามิเตอร์ข้อความใส่ลงคอลัมน์ enum ของ Postgres ตรง ๆ ไม่ได้ (ชนิดไม่ตรง) แต่
 * literal ได้ และ SQLite เก็บเป็นข้อความเหมือนกัน รับเฉพาะค่าที่อยู่ใน enum จริง
 */
export function enumLiteral<T extends string>(allowed: Record<string, T>, value: T): Prisma.Sql {
  if (!Object.values(allowed).includes(value) || !/^[A-Z_]+$/.test(value)) {
    throw new Error(`ค่า enum ไม่ถูกต้อง: ${value}`);
  }
  return Prisma.raw(`'${value}'`);
}

/**
 * แบ่งแถวเป็นหลายคำสั่งให้แต่ละคำสั่งไม่เกินเพดานพารามิเตอร์
 * paramsPerRow ต้องนับให้ตรงกับที่ build ใช้จริง
 */
export function chunked<T>(
  rows: readonly T[],
  paramsPerRow: number,
  build: (rows: readonly T[]) => BatchStatement,
  fixedParams = 0,
): BatchStatement[] {
  const size = Math.max(1, Math.floor((MAX_PARAMS_PER_STATEMENT - fixedParams) / paramsPerRow));
  const statements: BatchStatement[] = [];
  for (let start = 0; start < rows.length; start += size) statements.push(build(rows.slice(start, start + size)));
  return statements;
}

/**
 * แปลงค่าเป็นข้อความ JSON สำหรับ AuditEvent
 *
 * ปฏิเสธ bigint แทนการแปลงเอง เพราะคอลัมน์เงินเป็นสตางค์ ถ้าแปลงเป็นตัวเลขเงียบ ๆ
 * audit จะบันทึกสตางค์ในที่ที่คนอ่านเข้าใจว่าเป็นบาท ผู้เรียกต้องแปลงเป็นข้อความบาทเอง
 */
export function auditJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value, (key, item: unknown) => {
    if (typeof item === "bigint") {
      throw new Error(`audit field "${key}" เป็น bigint ต้องแปลงหน่วยเป็นข้อความก่อน (เช่น moneyText)`);
    }
    return item;
  });
}

/**
 * คอลัมน์ JSON: Postgres ต้อง CAST เป็น JSONB ส่วน SQLite เก็บข้อความ JSON ตรง ๆ (แบบเดียวกับที่ Prisma เขียน)
 *
 * ห้ามใช้ CAST(... AS JSONB) บน SQLite: prepare ผ่านแต่ชื่อชนิด JSONB ได้ affinity เป็น NUMERIC
 * ข้อความ JSON กลายเป็นเลข 0 ข้อมูล audit หายทั้งหมด (ยืนยันบน D1 ด้วย scripts/d1/probe-storage.ts)
 */
function jsonValue(text: string | null | Prisma.Sql): Prisma.Sql {
  if (text === null) return Prisma.sql`NULL`;
  if (SQL_DIALECT === "sqlite") return Prisma.sql`${text}`;
  return Prisma.sql`CAST(${text} AS JSONB)`;
}

/** ค่าของคอลัมน์ Json (ไม่ใช่ audit) เช่น results.values ใช้รูปเดียวกับ audit ทั้งสองฐาน */
export function jsonColumnValue(value: unknown): Prisma.Sql {
  if (value === undefined) throw new Error("ค่าของคอลัมน์ Json ต้องไม่เป็น undefined");
  return jsonValue(JSON.stringify(value));
}

/**
 * ข้อความ JSON ที่บางส่วนคำนวณใน SQL เช่นเลขบิลที่ได้จากตัวนับใน batch เดียวกัน
 *
 * ส่วนที่มาจาก TS ถูก escape ด้วย JSON.stringify ส่วนที่มาจาก SQL ต้องเป็นตัวเลขหรือ
 * ข้อความที่รู้ว่าไม่มีอักขระพิเศษเท่านั้น ผู้เรียกรับผิดชอบเรื่องนี้
 */
export type JsonTextSql = { readonly jsonTextSql: Prisma.Sql };

export function jsonTextSql(parts: readonly (string | Prisma.Sql)[]): JsonTextSql {
  return { jsonTextSql: Prisma.join(parts.map((part) => (typeof part === "string" ? Prisma.sql`${part}` : part)), " || ") };
}

export { DIALECT_SWITCH_MARKER, SQL_DIALECT } from "@/lib/sql-dialect";
export { inListSql } from "@/lib/sql-in-list";

/**
 * อาร์เรย์ JSON ของ id จากคิวรี (เช่น บิลที่ถูกปิดพร้อมกันทั้งงวด) ใช้ใน audit ระดับงวด
 *
 * id ในระบบเป็น cuid/UUID ไม่มีเครื่องหมายคำพูดหรือ backslash จึงต่อเป็น JSON ได้ตรง ๆ
 * Postgres ใช้ string_agg ส่วน SQLite ใช้ group_concat ไม่ระบุลำดับ เพราะ SQLite รุ่นเก่าไม่รองรับ ORDER BY ใน group_concat
 */
export function idListJsonSql(column: Prisma.Sql, fromWhere: Prisma.Sql, dialect = SQL_DIALECT): Prisma.Sql {
  const separator = '","';
  const aggregate = dialect === "postgres"
    ? Prisma.sql`${Prisma.raw(DIALECT_SWITCH_MARKER)} string_agg(${column}, ${separator})`
    : Prisma.sql`group_concat(${column}, ${separator})`;
  return Prisma.sql`CASE WHEN EXISTS (SELECT 1 ${fromWhere}) THEN ${'["'} || (SELECT ${aggregate} ${fromWhere}) || ${'"]'} ELSE ${"[]"} END`;
}

/**
 * ชั่วโมง (0–23) ตามเวลาไทยของคอลัมน์ DateTime ที่เก็บเป็นเวลา UTC
 *
 * Postgres: คอลัมน์เป็น timestamp(3) ไม่มีโซนเวลา (Prisma เขียนเป็น UTC) บวก 7 ชั่วโมงตรง ๆ
 *   ห้ามใช้ AT TIME ZONE 'Asia/Bangkok' กับคอลัมน์ชนิดนี้ มันตีความค่าเป็นเวลาไทยแล้วแปลงกลับเป็น UTC
 *   ผลจึงเพี้ยน 14 ชั่วโมงบนเซิร์ฟเวอร์ที่ตั้งโซนเป็น UTC (บัคเดิมของกราฟช่วงเวลาในหน้าวิเคราะห์)
 * SQLite: รองรับทั้งที่เก็บเป็นมิลลิวินาที (integer) และข้อความ ISO เพราะรูปแบบที่ Prisma เก็บบน D1 ยืนยันใน Phase 5
 */
export function bangkokHourSql(column: Prisma.Sql, dialect = SQL_DIALECT): Prisma.Sql {
  if (dialect === "postgres") {
    return Prisma.sql`${Prisma.raw(DIALECT_SWITCH_MARKER)} CAST(EXTRACT(HOUR FROM (${column} + INTERVAL '7 hours')) AS INTEGER)`;
  }
  return Prisma.sql`CAST(strftime('%H', CASE WHEN typeof(${column}) IN ('integer', 'real') THEN datetime(${column} / 1000, 'unixepoch') ELSE ${column} END, '+7 hours') AS INTEGER)`;
}


/** ข้อความใน JSON string โดยไม่มีเครื่องหมายคำพูดหัวท้าย ใช้ต่อกับส่วนที่มาจาก SQL */
export function jsonEscape(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

export type AuditRow = {
  organizationId: string;
  actorId: string | null;
  action: AuditAction;
  entityType: string;
  entityId: string;
  /** ค่า หรือข้อความ JSON ที่ประกอบใน SQL (jsonTextSql) ทั้ง before และ after */
  before?: unknown;
  after?: unknown;
  reason?: string | undefined;
  requestId?: string | undefined;
  ipAddress?: string | undefined;
};

function isJsonTextSql(value: unknown): value is JsonTextSql {
  return typeof value === "object" && value !== null && "jsonTextSql" in value;
}

/** AuditEvent ในรูปคำสั่งของ batch อยู่ในก้อนเดียวกับการเปลี่ยนแปลงที่บันทึก */
export function auditStatement(input: AuditRow, at: Date): BatchStatement {
  return execute(Prisma.sql`
    INSERT INTO ${table("audit_events")}
      ("id", "organizationId", "actorId", "action", "entityType", "entityId", "before", "after", "reason", "requestId", "ipAddress", "createdAt")
    VALUES (
      ${orderedId()}, ${input.organizationId}, ${input.actorId}, ${enumLiteral(AuditAction, input.action)},
      ${input.entityType}, ${input.entityId}, ${jsonValue(isJsonTextSql(input.before) ? input.before.jsonTextSql : auditJson(input.before))}, ${jsonValue(isJsonTextSql(input.after) ? input.after.jsonTextSql : auditJson(input.after))},
      ${input.reason ?? null}, ${input.requestId ?? null}, ${input.ipAddress ?? null}, ${at}
    )`);
}
