import "dotenv/config";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { DIALECT_SWITCH_MARKER } from "../src/lib/sql-dialect";

/** term สูงสุดของ compound SELECT บน D1 (วัดแล้ว ดู scripts/d1/probe-storage.ts) */
const D1_MAX_COMPOUND_TERMS = 5;

/**
 * ตรวจว่าคิวรีดิบทุกประโยคที่ระบบยิงจริง SQLite ยอมรับหรือไม่
 *
 * ทำไมต้องมีด่านนี้
 *   Cloudflare D1 คือ SQLite ส่วนชุดทดสอบ integration รันบน PostgreSQL
 *   คิวรีที่ผ่านเทสทั้ง 393 ข้อจึงพิสูจน์แค่ว่ามันถูกบน Postgres ไม่ได้
 *   พิสูจน์ว่ามันรันบน D1 ได้เลย ของที่ Postgres มีแต่ SQLite ไม่มี เช่น
 *   ::cast, BTRIM, ARRAY_AGG, AT TIME ZONE, to_char จะพังตอนขึ้น production
 *   ซึ่งเป็นที่ที่แพงที่สุดที่จะรู้
 *
 * วิธีตรวจ
 *   1. ลอกโครงตารางจาก schema ของ Postgres มาสร้างบน SQLite ในหน่วยความจำ
 *      ลอกจากฐานจริงไม่ใช่เขียนมือ เพื่อให้ไม่มีทางหลุดจาก schema จริง
 *   2. อ่านประโยคที่ CAPTURE_SQL_PATH บันทึกไว้ตอนรันเทส (ดู src/lib/db.ts)
 *   3. ลอง prepare ทุกประโยคบน SQLite แล้วรายงานประโยคที่ไม่ผ่าน
 *
 * prepare พอสำหรับจับไวยากรณ์และฟังก์ชันที่ไม่มี ส่วนความต่างเชิงความหมาย
 * ต้องอาศัยการเทียบผลลัพธ์ ซึ่งทำได้หลังจากทุกประโยค prepare ผ่านแล้ว
 *
 * ใช้ node:sqlite ที่มาพร้อม Node จึงไม่ต้องเพิ่ม dependency
 *
 * วิธีรัน
 *   CAPTURE_SQL_PATH=sql.jsonl npm run test:integration
 *   npx tsx scripts/check-sqlite-dialect.ts sql.jsonl
 */

type Captured = { method: string; sql: string; count: number; origin?: "app" | "test" };

/** ชนิดของ Postgres -> ชนิดที่ SQLite เข้าใจ */
function sqliteType(dataType: string): string {
  if (/^(bigint|integer|smallint)$/.test(dataType)) return "INTEGER";
  if (/^(numeric|decimal|real|double precision)$/.test(dataType)) return "REAL";
  if (/^bool/.test(dataType)) return "INTEGER";
  if (/^(json|jsonb)$/.test(dataType)) return "TEXT";
  if (/^bytea$/.test(dataType)) return "BLOB";
  // timestamp, date, text, varchar, uuid, enum (USER-DEFINED) ทั้งหมดเก็บเป็น TEXT
  return "TEXT";
}

async function postgresColumns(schema: string) {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.$queryRawUnsafe<{ table: string; column: string; type: string }[]>(
    `SELECT table_name AS "table", column_name AS "column", data_type AS "type"
     FROM information_schema.columns
     WHERE table_schema = $1
     ORDER BY table_name, ordinal_position`,
    schema,
  );
  await prisma.$disconnect();
  return rows;
}

/**
 * primary key และ unique index ของทุกตาราง
 *
 * ต้องลอกมาด้วย เพราะ SQLite ตรวจตอน prepare ว่า ON CONFLICT (คอลัมน์) ตรงกับ
 * unique constraint จริง ถ้าไม่มี ประโยค upsert ที่ถูกต้องจะถูกรายงานว่าพัง
 * Prisma สร้าง @@unique เป็น unique index ไม่ใช่ constraint จึงอ่านจาก pg_index
 * ข้าม index ที่มีเงื่อนไขหรือเป็นนิพจน์ เพราะ ON CONFLICT แบบระบุคอลัมน์ใช้ไม่ได้อยู่แล้ว
 */
async function postgresUniqueKeys(schema: string) {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.$queryRawUnsafe<{ table: string; name: string; columns: string[] }[]>(
    `SELECT c.relname AS "table", ic.relname AS "name",
            array_agg(a.attname::text ORDER BY k.ord) AS columns
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE n.nspname = $1 AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL
      GROUP BY c.relname, ic.relname`,
    schema,
  );
  await prisma.$disconnect();
  return rows;
}

function buildSqlite(
  rows: { table: string; column: string; type: string }[],
  uniqueKeys: { table: string; name: string; columns: string[] }[],
): DatabaseSync {
  const byTable = new Map<string, { column: string; type: string }[]>();
  for (const row of rows) {
    const columns = byTable.get(row.table) ?? [];
    columns.push({ column: row.column, type: row.type });
    byTable.set(row.table, columns);
  }
  const db = new DatabaseSync(":memory:");
  for (const [table, columns] of byTable) {
    const body = columns.map((c) => `"${c.column}" ${sqliteType(c.type)}`).join(", ");
    db.exec(`CREATE TABLE "${table}" (${body})`);
  }
  for (const key of uniqueKeys) {
    if (!byTable.has(key.table)) continue;
    const columns = key.columns.map((column) => `"${column}"`).join(", ");
    db.exec(`CREATE UNIQUE INDEX "${key.name}" ON "${key.table}" (${columns})`);
  }
  return db;
}

/**
 * ปรับประโยคให้เทียบได้บน SQLite โดยไม่แก้ภาษา
 *
 * ตัดชื่อ schema ออก เพราะ SQLite ไม่มี schema และเปลี่ยน $1 เป็น ?
 * สองอย่างนี้เป็นเรื่องรูปแบบการเชื่อมต่อ ไม่ใช่ความต่างของภาษา SQL
 * ที่เรากำลังตรวจ จึงไม่นับเป็นสิ่งที่ต้องแก้ในโค้ด
 */
function normalize(sql: string, schema: string): string {
  return sql
    .replaceAll(`"${schema}".`, "")
    .replaceAll(`"public".`, "")
    .replace(/\$\d+/g, "?");
}

/**
 * ประโยคที่โค้ดเทสเขียนเอง (ตัวดักใน db.ts ระบุ origin = "test") ไม่นับว่ารับได้หรือไม่รับ
 *
 * เช่น TRUNCATE ล้างตาราง ตัวช่วย fingerprint และ trigger จำลองความล้มเหลว ซึ่งเป็น SQL ของ
 * Postgres โดยเจตนาและไม่มีวันรันบน D1 ส่วนโค้ดแอปที่เทสเรียกยังถูกนับตามปกติ
 * รายงานจำนวนแยกให้เห็นทุกครั้ง
 */
/** ข้อความ error ของ SQLite -> สาเหตุที่อ่านรู้เรื่อง */
function reason(message: string): string {
  const noFunction = /no such function: (\w+)/.exec(message);
  if (noFunction) return `ไม่มีฟังก์ชัน ${noFunction[1]}`;
  if (/near "::"/.test(message)) return "ใช้ :: แปลงชนิด ต้องเป็น CAST";
  if (/no such column/.test(message)) return `ไม่รู้จักคอลัมน์ (${message})`;
  if (/syntax error/.test(message) || /near /.test(message)) return `ไวยากรณ์ไม่ผ่าน (${message})`;
  return message;
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("ต้องระบุไฟล์ที่ CAPTURE_SQL_PATH บันทึกไว้");
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("ต้องมี TEST_DATABASE_URL หรือ DATABASE_URL");
  const schema = new URL(url).searchParams.get("schema") ?? "public";
  process.env.DATABASE_URL = url;

  const db = buildSqlite(await postgresColumns(schema), await postgresUniqueKeys(schema));

  const seen = new Map<string, Captured>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Captured;
    // ประโยคเดียวกันที่ทั้งแอปและเทสยิง นับเป็นของแอป ไม่ให้ข้อยกเว้นของเทสบังประโยคจริง
    const previous = seen.get(row.sql);
    if (!previous || (previous.origin === "test" && row.origin !== "test")) seen.set(row.sql, row);
  }

  const failures: { reason: string; sql: string }[] = [];
  const skipped = new Map<string, number>();
  for (const row of seen.values()) {
    const sql = normalize(row.sql, schema);
    if (row.origin === "test") {
      const why = "SQL ที่โค้ดเทสเขียนเอง (Postgres โดยเจตนา ไม่รันบน D1)";
      skipped.set(why, (skipped.get(why) ?? 0) + 1);
      continue;
    }
    /*
     * ตัวช่วยใน batch.ts ที่สลับ SQL ตาม SQL_DIALECT (bangkokHourSql, idListJsonSql) ใส่ป้ายไว้ในสาขา Postgres
     * ประโยคที่บันทึกได้ตอนรันบน Postgres จึงเป็นสาขาที่ D1 ไม่ใช้ สาขา SQLite ถูกรันจริงบน node:sqlite ใน batch.test.ts
     */
    if (sql.includes(DIALECT_SWITCH_MARKER)) {
      const why = "ใช้ตัวช่วยที่สลับตาม SQL_DIALECT (สาขา SQLite ตรวจใน src/lib/batch.test.ts)";
      skipped.set(why, (skipped.get(why) ?? 0) + 1);
      continue;
    }
    try {
      db.prepare(sql);
    } catch (error) {
      failures.push({ reason: reason(error instanceof Error ? error.message : String(error)), sql });
      continue;
    }
    /*
     * D1 รับ compound SELECT ได้ไม่เกิน 5 term (6 term ถูกปฏิเสธ "too many terms in compound SELECT"
     * วัดบน D1 ของ Miniflare ดู scripts/d1/probe-storage.ts) แต่ node:sqlite ใช้ค่าเริ่มต้นของ SQLite (500) จึง prepare ผ่าน
     * นับ UNION/INTERSECT/EXCEPT ทั้งประโยคแบบระวังไว้ก่อน (อาจนับเกินถ้าแยกอยู่คนละ subquery) เกิน 4 = ต้องดู
     */
    const compoundOperators = (sql.match(/\b(UNION(\s+ALL)?|INTERSECT|EXCEPT)\b/gi) ?? []).length;
    if (compoundOperators >= D1_MAX_COMPOUND_TERMS) {
      failures.push({ reason: `compound SELECT อาจเกิน ${D1_MAX_COMPOUND_TERMS} term ของ D1 (UNION/INTERSECT/EXCEPT ${compoundOperators} ครั้ง)`, sql });
    }
  }

  const byReason = new Map<string, number>();
  for (const failure of failures) byReason.set(failure.reason, (byReason.get(failure.reason) ?? 0) + 1);

  const skippedCount = [...skipped.values()].reduce((sum, n) => sum + n, 0);
  console.log(
    `ประโยคที่ไม่ซ้ำกัน ${seen.size} · SQLite รับได้ ${seen.size - skippedCount - failures.length} · ไม่รับ ${failures.length}` +
      (skippedCount > 0 ? ` · ข้ามโดยเจตนา ${skippedCount}` : ""),
  );
  for (const [why, n] of skipped) console.log(`  ข้าม ${n}: ${why}`);
  if (byReason.size > 0) {
    console.log("\nสาเหตุ");
    for (const [why, n] of [...byReason].sort((a, b) => b[1] - a[1])) console.log(`  ${n.toString().padStart(3)}  ${why}`);
  }
  if (process.argv.includes("--show")) {
    console.log("\nประโยคที่ไม่ผ่าน");
    for (const failure of failures) {
      console.log(`\n--- ${failure.reason}`);
      console.log(failure.sql.split("\n").map((l) => `    ${l.trim()}`).join("\n").slice(0, 1200));
    }
  }
  process.exitCode = failures.length === 0 ? 0 : 1;
}

void main();
