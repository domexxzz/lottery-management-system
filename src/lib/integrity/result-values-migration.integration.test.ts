import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import pg from "pg";
import { prisma } from "@/lib/db";
import { storedResultValues } from "@/lib/results/values";

/**
 * migration 20261130120000_result_values_json แปลง results.values จาก text[] เป็น jsonb
 *
 * รันไฟล์ migration จริงกับตาราง results รุ่นเดิม (text[]) ใน schema แยก ที่มีข้อมูลทุกรูปแบบที่ production มี
 * แล้วตรวจว่าทุกแถวได้อาร์เรย์ JSON ลำดับเดิม และ storedResultValues อ่านได้ค่าเดียวกับที่อ่านจาก text[] ก่อนแปลง
 * (ค่าก่อนแปลงคำนวณด้วยกฎเดิมใน TS ไม่ใช่จากผลของ migration เอง)
 */

const MIGRATION = readFileSync(join(process.cwd(), "prisma", "migrations", "20261130120000_result_values_json", "migration.sql"), "utf8");
const schema = () => `${new URL(process.env.DATABASE_URL!).searchParams.get("schema")}_result_values`;

async function admin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const parsed = new URL(process.env.DATABASE_URL!);
  parsed.searchParams.delete("schema");
  const client = new pg.Client({ connectionString: parsed.toString() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** ตาราง results รุ่นก่อน migration (เฉพาะคอลัมน์ที่เกี่ยว) ใน schema แยก */
async function legacyTable(client: pg.Client, rows: { id: string; value: string; values: (string | null)[] }[]) {
  await client.query(`DROP SCHEMA IF EXISTS "${schema()}" CASCADE`);
  await client.query(`CREATE SCHEMA "${schema()}"`);
  await client.query(`CREATE TABLE "${schema()}"."results" ("id" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "values" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[])`);
  for (const row of rows) await client.query(`INSERT INTO "${schema()}"."results" ("id", "value", "values") VALUES ($1, $2, $3)`, [row.id, row.value, row.values]);
}

/** รัน migration ใน schema แยก (ไฟล์ใช้ชื่อตารางไม่ระบุ schema เหมือนตอน prisma migrate deploy) */
async function migrate(client: pg.Client) {
  await client.query(`SET search_path TO "${schema()}"`);
  await client.query(MIGRATION);
}

afterAll(async () => {
  await admin((client) => client.query(`DROP SCHEMA IF EXISTS "${schema()}" CASCADE`));
  await prisma.$disconnect();
});

describe("migration results.values text[] → jsonb", () => {
  test("ทุกแถวได้อาร์เรย์ JSON ลำดับเดิม และอ่านด้วย storedResultValues ได้เลขชุดเดิม", async () => {
    const rows = [
      { id: "two-numbers", value: "975", values: ["975", "900"] },
      { id: "one-number", value: "603", values: ["603"] },
      { id: "legacy-empty", value: "123", values: [] },
      { id: "leading-zero", value: "03", values: ["03"] },
      { id: "thai-and-quote", value: "1", values: ["เลข \"ทดสอบ\"", "a'b"] },
      { id: "spaces", value: "382", values: [" 382 ", "703"] },
    ];
    const before = Object.fromEntries(rows.map((row) => [row.id, storedResultValues({ value: row.value, values: row.values })]));

    const after = await admin(async (client) => {
      await legacyTable(client, rows);
      await migrate(client);
      const columns = await client.query(`SELECT data_type, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'results' AND column_name = 'values'`, [schema()]);
      const { rows: migrated } = await client.query<{ id: string; value: string; values: unknown }>(`SELECT "id", "value", "values" FROM "results" ORDER BY "id"`);
      await client.query(`INSERT INTO "results" ("id", "value") VALUES ('after-default', '555')`);
      const { rows: [defaulted] } = await client.query<{ values: unknown }>(`SELECT "values" FROM "results" WHERE "id" = 'after-default'`);
      return { column: columns.rows[0], migrated, defaulted };
    });

    expect(after.column).toEqual({ data_type: "jsonb", column_default: "'[]'::jsonb" });
    for (const row of after.migrated) {
      const original = rows.find((candidate) => candidate.id === row.id)!;
      expect(row.values, row.id).toEqual(original.values);
      expect(storedResultValues(row), row.id).toEqual(before[row.id]);
    }
    expect(after.defaulted?.values).toEqual([]);
  });

  test("มีสมาชิกเป็น NULL: หยุดทั้ง migration ไม่แปลงแถวใด", async () => {
    const outcome = await admin(async (client) => {
      await legacyTable(client, [
        { id: "ok", value: "975", values: ["975", "900"] },
        { id: "has-null", value: "123", values: ["123", null] },
      ]);
      const error = await migrate(client).then(() => null, (caught: unknown) => caught as Error);
      const { rows: [column] } = await client.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'results' AND column_name = 'values'`, [schema()]);
      return { message: error?.message, type: column?.data_type };
    });
    expect(outcome.message).toContain("NULL");
    expect(outcome.type).toBe("ARRAY");
  });

  test("ฐานทดสอบที่ migrate แล้ว: คอลัมน์จริงเป็น jsonb ค่าเริ่มต้น []", async () => {
    const [column] = await prisma.$queryRaw<{ data_type: string; column_default: string }[]>`
      SELECT data_type, column_default FROM information_schema.columns
       WHERE table_schema = ${new URL(process.env.DATABASE_URL!).searchParams.get("schema")} AND table_name = 'results' AND column_name = 'values'`;
    expect(column).toEqual({ data_type: "jsonb", column_default: "'[]'::jsonb" });
  });
});
