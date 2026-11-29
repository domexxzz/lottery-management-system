import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { constraintOfSqliteError, D1BatchError, encodeD1Value, runD1Batch, type D1DatabaseLike, type D1StatementLike } from "./batch";

/*
 * D1 จำลองบน node:sqlite: batch() รันใน BEGIN/COMMIT และย้อนทั้งก้อนเมื่อคำสั่งใดล้ม (พฤติกรรมของ D1 batch)
 * ใช้ migration จริงที่ scripts/d1/build-schema.ts สร้าง ชื่อ CHECK constraint จึงเป็นของจริง
 * ส่วนพฤติกรรมของ D1 เอง (ข้อความ error, รูปแบบวันที่) ตรวจกับ Miniflare ใน scripts/d1/probe-storage.ts
 */
function fakeD1(): { d1: D1DatabaseLike; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(process.cwd(), "prisma", "d1", "migrations", "0001_init.sql"), "utf8"));
  type Stmt = D1StatementLike & { sql: string; values: unknown[] };
  const make = (sql: string, values: unknown[] = []): Stmt => ({ sql, values, bind: (...next: unknown[]) => make(sql, next) });
  const d1: D1DatabaseLike = {
    prepare: (sql) => make(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = (statements as Stmt[]).map((statement) => {
          const prepared = db.prepare(statement.sql);
          const values = statement.values as (string | number | null)[];
          if (/^\s*(SELECT|WITH)\b|\bRETURNING\b/i.test(statement.sql)) return { results: prepared.all(...values), meta: { changes: 0 } };
          const run = prepared.run(...values);
          return { results: [], meta: { changes: Number(run.changes) } };
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw new Error(`D1_ERROR: ${(error as Error).message}: SQLITE_CONSTRAINT`);
      }
    },
  };
  return { d1, db };
}

const stmt = (kind: "query" | "execute", sql: string, values: unknown[] = []) => ({ kind, sql: { sql, values } });
const guardFails = stmt("execute", `INSERT INTO "batch_guards" ("name") SELECT ? WHERE NOT (0 = 1)`, ["test-guard"]);

describe("runD1Batch", () => {
  test("คืนจำนวนแถวที่เขียนสำหรับ execute และแถวสำหรับ query", async () => {
    const { d1 } = fakeD1();
    const results = await runD1Batch(d1, [
      stmt("execute", `INSERT INTO "organizations" ("id", "name", "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`, ["o1", "ร้าน", new Date("2026-11-30T03:00:00Z"), new Date("2026-11-30T03:00:00Z")]),
      stmt("query", `SELECT "id", "createdAt" FROM "organizations" WHERE "id" = ?`, ["o1"]),
    ]);
    expect(results).toEqual([1, [{ id: "o1", createdAt: "2026-11-30T03:00:00.000+00:00" }]]);
  });

  test("guard ล้ม: ทั้ง batch ย้อน รวมคำสั่งก่อนหน้า และได้ชื่อ batch_guards_never", async () => {
    const { d1, db } = fakeD1();
    const error = await runD1Batch(d1, [
      stmt("execute", `INSERT INTO "organizations" ("id", "name", "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`, ["o1", "ร้าน", 1, 1]),
      guardFails,
    ]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(D1BatchError);
    expect((error as D1BatchError).constraint).toBe("batch_guards_never");
    expect((error as Error).message).toContain("batch_guards_never");
    expect(db.prepare(`SELECT COUNT(*) AS n FROM "organizations"`).get()).toEqual({ n: 0 });
  });

  test("ยอดต่อเลขเกินเพดาน: CHECK number_usage_within_cap ปฏิเสธ", async () => {
    const { d1 } = fakeD1();
    const error = await runD1Batch(d1, [
      stmt("execute", `INSERT INTO "number_usage" ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "capStake", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ["o1", "d1", "p1", "123", 300000n, 1, 200000n, new Date()]),
    ]).catch((caught: unknown) => caught);
    expect((error as D1BatchError).constraint).toBe("number_usage_within_cap");
  });
});

describe("constraintOfSqliteError", () => {
  test("unique ของ SQLite (ไม่มีชื่อ index) แปลงเป็นชื่อของ Postgres", () => {
    expect(constraintOfSqliteError("D1_ERROR: UNIQUE constraint failed: bills.organizationId, bills.submissionKey, bills.drawId: SQLITE_CONSTRAINT"))
      .toBe("bills_organizationId_submissionKey_drawId_key");
    expect(constraintOfSqliteError("UNIQUE constraint failed: results.drawId, results.prizeTypeId, results.version")).toBe("results_drawId_prizeTypeId_version_key");
    expect(constraintOfSqliteError("UNIQUE constraint failed: users.login")).toBeNull();
    expect(constraintOfSqliteError("no such table: x")).toBeNull();
  });
});

describe("encodeD1Value", () => {
  test("แปลงชนิดของ JS เป็นชนิดที่ D1 bind ได้", () => {
    const date = new Date("2026-11-30T03:00:00.000Z");
    // รูปเดียวกับ @prisma/adapter-d1 ทุกตัวอักษร (+00:00 ไม่ใช่ Z)
    expect(encodeD1Value(date)).toBe("2026-11-30T03:00:00.000+00:00");
    expect(encodeD1Value(123456n)).toBe(123456);
    expect(encodeD1Value(true)).toBe(1);
    expect(encodeD1Value(undefined)).toBeNull();
  });

  test("จำนวนเต็มเกิน 2^53 ไม่ถูกปัดเงียบ ๆ", () => {
    expect(() => encodeD1Value(2n ** 53n)).toThrow("เกินช่วง");
    expect(() => encodeD1Value({})).toThrow("ไม่รองรับ");
  });
});
