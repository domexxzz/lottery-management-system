import { DatabaseSync } from "node:sqlite";
import { Prisma } from "@prisma/client";
import { describe, expect, test } from "vitest";
import { bangkokHourSql, DIALECT_SWITCH_MARKER, idListJsonSql } from "@/lib/batch";

/*
 * สาขา SQLite ของตัวช่วยที่สลับตาม SQL_DIALECT รันจริงบน node:sqlite (ตัวเดียวกับด่าน dialect)
 * ด่าน dialect ข้ามประโยคที่มีป้าย DIALECT_SWITCH_MARKER เพราะประโยคที่บันทึกได้เป็นสาขา Postgres
 * เทสนี้จึงเป็นที่เดียวที่พิสูจน์ว่าสาขาที่ D1 จะใช้ทำงานและให้ค่าถูก
 */

function run(db: DatabaseSync, sql: Prisma.Sql): unknown {
  const row = db.prepare(`SELECT ${sql.sql} AS value`).get(...(sql.values as (string | number | null)[])) as { value: unknown };
  return row.value;
}

describe("bangkokHourSql", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t ("createdAt" ANY)`);
  const hourOf = (stored: string | number) => {
    db.exec("DELETE FROM t");
    db.prepare(`INSERT INTO t ("createdAt") VALUES (?)`).run(stored);
    const sql = bangkokHourSql(Prisma.sql`"createdAt"`, "sqlite");
    return (db.prepare(`SELECT ${sql.sql} AS value FROM t`).get(...(sql.values as (string | number)[])) as { value: unknown }).value;
  };

  test.each([
    // 03:00 UTC = 10:00 เวลาไทย (เช้า) บัคเดิมของ AT TIME ZONE ให้ 20
    ["2026-11-30T03:00:00.000Z", 10],
    ["2026-11-30T03:00:00.000+00:00", 10],
    ["2026-11-30 03:00:00", 10],
    // ข้ามวัน: 20:30 UTC = 03:30 ของวันถัดไปตามเวลาไทย
    ["2026-11-30T20:30:00.000Z", 3],
    ["2026-11-30T16:59:59.999Z", 23],
    ["2026-11-30T17:00:00.000Z", 0],
  ])("ข้อความ %s → ชั่วโมง %i", (stored, hour) => {
    expect(hourOf(stored)).toBe(hour);
  });

  test.each([
    [Date.parse("2026-11-30T03:00:00.000Z"), 10],
    [Date.parse("2026-11-30T09:59:59.999Z"), 16],
    [Date.parse("2026-11-30T10:00:00.000Z"), 17],
    [Date.parse("2026-11-30T20:30:00.000Z"), 3],
  ])("มิลลิวินาที %i → ชั่วโมง %i", (stored, hour) => {
    expect(hourOf(stored)).toBe(hour);
  });

  test("สาขา Postgres มีป้ายให้ด่าน dialect ข้าม สาขา SQLite ไม่มี", () => {
    expect(bangkokHourSql(Prisma.sql`x`, "postgres").sql).toContain(DIALECT_SWITCH_MARKER);
    expect(bangkokHourSql(Prisma.sql`x`, "sqlite").sql).not.toContain(DIALECT_SWITCH_MARKER);
  });
});

describe("idListJsonSql", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE bills ("id" TEXT, "drawId" TEXT)`);
  db.prepare(`INSERT INTO bills VALUES (?, ?), (?, ?), (?, ?)`).run("b1", "d1", "b2", "d1", "b3", "d2");
  const list = (drawId: string) => JSON.parse(String(run(db, idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM bills WHERE "drawId" = ${drawId}`, "sqlite"))));

  test("ได้อาร์เรย์ JSON ของ id ที่ตรงเงื่อนไข", () => {
    expect(list("d1").sort()).toEqual(["b1", "b2"]);
    expect(list("d2")).toEqual(["b3"]);
  });

  test("ไม่มีแถว → อาร์เรย์ว่าง ไม่ใช่ null", () => {
    expect(list("none")).toEqual([]);
  });

  test("สาขา Postgres มีป้ายให้ด่าน dialect ข้าม", () => {
    expect(idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM bills`, "postgres").sql).toContain(DIALECT_SWITCH_MARKER);
  });
});
