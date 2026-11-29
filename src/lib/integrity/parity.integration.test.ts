import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import pg from "pg";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { confirmBill, createDraftBill, replaceDraftItems, softDeleteBillBeforeCutoff } from "@/lib/bills/service";
import { compareSources, openReadOnly, postgresSource } from "@/lib/parity";

/**
 * ตัวเทียบข้อมูลก่อนย้ายจริง (Phase 4: production data parity)
 *
 * เครื่องมือที่ "ผ่านเสมอ" อันตรายกว่าไม่มีเครื่องมือ เพราะทำให้มั่นใจผิด ๆ ว่าย้ายครบ
 * ชุดนี้จึงพิสูจน์ทั้งสองทาง: สำเนาที่ตรงกันต้องผ่าน และความต่างที่สำคัญทุกแบบต้องถูกจับ
 * พร้อมบอกได้ว่าแถวไหนคอลัมน์ไหน โดยเฉพาะเงินที่ต่างกันแค่หนึ่งสตางค์
 *
 * สำเนาเป็น schema ที่สองในฐานทดสอบเดียวกัน ลอกด้วย CREATE TABLE ... (LIKE ...) แล้ว INSERT
 */

let f: Fixtures;
const url = () => process.env.DATABASE_URL!;
const sourceSchema = () => new URL(url()).searchParams.get("schema")!;
const copySchema = () => `${sourceSchema()}_parity_copy`;
const copyUrl = () => {
  const parsed = new URL(url());
  parsed.searchParams.set("schema", copySchema());
  return parsed.toString();
};

async function admin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const parsed = new URL(url());
  parsed.searchParams.delete("schema");
  const client = new pg.Client({ connectionString: parsed.toString() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** ลอกทุกตารางของ schema ทดสอบไปเป็น schema สำเนา (ข้อมูลเดียวกันทุกแถว) */
async function cloneSchema() {
  await admin(async (client) => {
    await client.query(`DROP SCHEMA IF EXISTS "${copySchema()}" CASCADE`);
    await client.query(`CREATE SCHEMA "${copySchema()}"`);
    const { rows } = await client.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'`, [sourceSchema()]);
    for (const { name } of rows) {
      await client.query(`CREATE TABLE "${copySchema()}"."${name}" (LIKE "${sourceSchema()}"."${name}" INCLUDING ALL)`);
      await client.query(`INSERT INTO "${copySchema()}"."${name}" SELECT * FROM "${sourceSchema()}"."${name}"`);
    }
  });
}

const inCopy = (sql: string, values: unknown[] = []) => admin((client) => client.query(sql.replaceAll("$copy", `"${copySchema()}"`), values));

async function compare() {
  const source = await postgresSource("ต้นทาง", url());
  const target = await postgresSource("ปลายทาง", copyUrl());
  try {
    return await compareSources(source, target, { exclude: ["sessions"] });
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}

beforeEach(async () => {
  f = await freshFixtures();
  // ข้อมูลจริงจากเส้นทางของระบบ: บิลยืนยัน บิลลบ ยอดต่อเลข ตัวนับ และ audit
  for (const [title, number, stake] of [["ลูกค้า ก", "123", "125.50"], ["ลูกค้า ข", "321", "1.01"], ["ลูกค้า ค", "456", "33.33"]] as const) {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
    await replaceDraftItems(f.actors.AGENT1, billId, [
      { prizeTypeId: f.prizeTypes.threeTop.id, number, stake },
      { prizeTypeId: f.prizeTypes.threeTod.id, number, stake: "10" },
    ]);
    await confirmBill(f.actors.AGENT1, billId);
    if (title === "ลูกค้า ค") await softDeleteBillBeforeCutoff(f.actors.AGENT1, billId);
  }
  await cloneSchema();
});

afterEach(async () => {
  await admin((client) => client.query(`DROP SCHEMA IF EXISTS "${copySchema()}" CASCADE`));
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("ตัวเทียบข้อมูลสองฐาน", () => {
  test("สำเนาที่ตรงกันทุกแถวผ่าน และเทียบครบทุกตารางที่มีข้อมูล", async () => {
    const report = await compare();
    expect(report.ok).toBe(true);
    const counted = new Map(report.tables.map((table) => [table.table, table.rows]));
    expect(counted.get("bills")).toBe(3);
    expect(counted.get("bill_items")).toBe(6);
    expect(counted.get("number_usage")).toBeGreaterThan(0);
    expect(counted.get("audit_events")).toBeGreaterThan(0);
  });

  test("เงินต่างกันหนึ่งสตางค์ในแถวเดียวถูกจับ พร้อมบอกแถวและคอลัมน์", async () => {
    const item = await prisma.billItem.findFirstOrThrow({ where: { stake: 101n } });
    await inCopy(`UPDATE $copy."bill_items" SET "stake" = "stake" + 1 WHERE "id" = $1`, [item.id]);

    const report = await compare();

    expect(report.ok).toBe(false);
    const diff = report.diffs.find((candidate) => candidate.table === "bill_items")!;
    expect(diff.changed).toEqual([{ key: JSON.stringify([item.id]), columns: ["stake"] }]);
    // ยอดรวมต่องวดก็ไม่ตรงด้วย ซึ่งเป็นด่านที่สองที่ไม่พึ่งการเทียบรายแถว
    expect(report.aggregateDiffs.some((candidate) => candidate.key.startsWith("draw-items:"))).toBe(true);
  });

  test("audit ที่หายไปหนึ่งแถวถูกจับ", async () => {
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "CONFIRM" } });
    await inCopy(`DELETE FROM $copy."audit_events" WHERE "id" = $1`, [audit.id]);

    const report = await compare();

    const diff = report.diffs.find((candidate) => candidate.table === "audit_events")!;
    expect(diff.onlyInSource).toEqual([JSON.stringify([audit.id])]);
    expect(report.aggregateDiffs.map((candidate) => candidate.key)).toContain("audit:CONFIRM");
  });

  test("แถวที่งอกขึ้นมาฝั่งปลายทาง และค่าใน JSON ที่เปลี่ยนถูกจับ", async () => {
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "DELETE" } });
    await inCopy(`UPDATE $copy."audit_events" SET "after" = jsonb_set("after", '{status}', '"CONFIRMED"') WHERE "id" = $1`, [audit.id]);
    await inCopy(`INSERT INTO $copy."agent_bill_counters" SELECT "organizationId", "agentId", 'draw:ปลอม', "lastSequence", "updatedAt" FROM $copy."agent_bill_counters" LIMIT 1`);

    const report = await compare();

    expect(report.diffs.find((candidate) => candidate.table === "audit_events")!.changed[0]!.columns).toEqual(["after"]);
    expect(report.diffs.find((candidate) => candidate.table === "agent_bill_counters")!.onlyInTarget).toHaveLength(1);
  });

  test("ตารางที่ไม่มีฝั่งปลายทางถูกจับ ไม่ใช่ข้ามไปเงียบ ๆ", async () => {
    await inCopy(`DROP TABLE $copy."settlements"`);
    const report = await compare();
    expect(report.missingTables).toContainEqual({ table: "settlements", side: "target" });
    expect(report.ok).toBe(false);
  });

  test("connection ที่ใช้เทียบเขียนอะไรไม่ได้ ชี้ production ได้อย่างปลอดภัย", async () => {
    const { client, schema } = await openReadOnly("ต้นทาง", url());
    try {
      await expect(client.query(`UPDATE "${schema}"."draws" SET "name" = 'แก้' WHERE "id" = $1`, [f.draw.id]))
        .rejects.toThrow(/read-only/);
    } finally {
      await client.end();
    }
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).name).not.toBe("แก้");
  });
});
