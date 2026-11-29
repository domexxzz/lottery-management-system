import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { createDraftBill, placeBill } from "@/lib/bills/service";
import { lockDrawManually } from "@/lib/draws/service";
import { approveResult, enterResult } from "@/lib/results/service";
import { calculateSettlement } from "@/lib/settlement/service";
import { assertD1ReadOnly, compareSources, d1Source, postgresSource, type ParityReport } from "@/lib/parity";
import { applyD1Migration, copyToD1, type D1Writable } from "@/lib/d1/copy";

/**
 * ซ้อมย้ายข้อมูลไป D1 (Phase 5) กับ D1 จริงของ Miniflare (ในหน่วยความจำ ไม่แตะ Cloudflare)
 *
 * วงจรเต็มหนึ่งงวดบน Postgres (บิลยืนยัน บิลร่าง ปิดงวด ผลรางวัล Settlement audit) ถูกคัดลอกไป D1
 * ที่สร้างจาก prisma/d1/migrations แล้วเทียบด้วย compareSources(postgresSource, d1Source)
 *   - สำเนาที่ตรงกันต้องผ่านทุกตารางและทุกยอดรวม (ตัวอ่านสองฐานคืนค่ารูปเดียวกันจริง)
 *   - ต่างกันหนึ่งสตางค์ หนึ่งมิลลิวินาที หรือหนึ่งแถวใน D1 ต้องถูกจับพร้อมบอกตารางและคอลัมน์
 * ตัวเทียบที่ผ่านเสมอทำให้มั่นใจผิด ๆ ว่าย้ายครบ จึงต้องพิสูจน์ทั้งสองทาง
 */

let f: Fixtures;
let mf: Miniflare;
const migration = readFileSync(join(process.cwd(), "prisma", "d1", "migrations", "0001_init.sql"), "utf8");
let databaseIndex = 0;

beforeAll(() => {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`DB${index}`, `parity-${index}`])),
  }));
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  f = await freshFixtures();
});

/** D1 ว่างใหม่ทุกเทส (แต่ละ binding เป็นฐานแยก) */
async function emptyD1(): Promise<D1Writable> {
  const db = (await mf.getD1Database(`DB${databaseIndex++}`)) as unknown as D1Writable;
  await applyD1Migration(db, migration);
  return db;
}

async function lifecycle() {
  const top = f.prizeTypes.threeTop.id;
  await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า ก", items: [{ prizeTypeId: top, number: "123", stake: "10.25" }, { prizeTypeId: top, number: "456", stake: "500" }] });
  await placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ลูกค้า ข", items: [{ prizeTypeId: f.prizeTypes.threeTod.id, number: "321", stake: "30" }] });
  await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ร่างค้าง" });
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  for (const [prizeTypeId, value] of [[top, "123"], [f.prizeTypes.threeTod.id, "999"], [f.prizeTypes.runTop.id, "000"]] as const) {
    await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId, value });
  }
  for (const draft of await prisma.result.findMany({ where: { drawId: f.draw.id, status: "DRAFT" } })) await approveResult(f.actors.ADMIN, draft.id);
  await calculateSettlement(f.actors.ADMIN, f.draw.id);
}

async function copyAndCompare(mutate?: (db: D1Writable) => Promise<void>): Promise<ParityReport> {
  const db = await emptyD1();
  const source = await postgresSource("Postgres", process.env.DATABASE_URL!);
  try {
    const copied = await copyToD1(source, db, { exclude: ["sessions"] });
    expect(copied.tables.find((table) => table.table === "bills")?.rows).toBe(3);
    if (mutate) await mutate(db);
    return await compareSources(source, d1Source("D1", db as never), { exclude: ["sessions"] });
  } finally {
    await source.close();
  }
}

describe("ซ้อมย้าย Postgres → D1", () => {
  test("คัดลอกครบ: ทุกตารางและทุกยอดรวมตรงกัน รวมเวลา เงินสตางค์ boolean JSON และอาร์เรย์ผลรางวัล", async () => {
    await lifecycle();
    const report = await copyAndCompare();
    expect(report.missingTables).toEqual([]);
    expect(report.diffs).toEqual([]);
    expect(report.aggregateDiffs).toEqual([]);
    expect(report.ok).toBe(true);
    // ตารางที่มีชนิดที่ต้องแปลงมีแถวจริง ไม่ใช่ผ่านเพราะว่าง
    const rowsOf = (table: string) => report.tables.find((row) => row.table === table)?.rows ?? 0;
    for (const table of ["bills", "bill_items", "results", "settlements", "audit_events", "number_usage", "agents", "prize_types"]) {
      expect(rowsOf(table), table).toBeGreaterThan(0);
    }
  });

  test("ยอดบิลต่างหนึ่งสตางค์ใน D1 ถูกจับ ระบุตาราง คอลัมน์ และยอดรวมของงวด", async () => {
    await lifecycle();
    const bill = await prisma.bill.findFirstOrThrow({ where: { title: "ลูกค้า ก" } });
    const report = await copyAndCompare(async (db) => {
      await db.prepare(`UPDATE "bills" SET "totalStake" = "totalStake" + 1 WHERE "id" = ?`).bind(bill.id).run();
    });
    expect(report.ok).toBe(false);
    const diff = report.diffs.find((row) => row.table === "bills");
    expect(diff?.changed).toEqual([{ key: JSON.stringify([bill.id]), columns: ["totalStake"] }]);
    expect(report.aggregateDiffs.map((row) => row.key)).toContain(`draw-bills:${f.draw.id}`);
  });

  test("เวลาต่างหนึ่งมิลลิวินาที และแถวที่หายใน D1 ถูกจับ", async () => {
    await lifecycle();
    const item = await prisma.billItem.findFirstOrThrow({ orderBy: { id: "asc" } });
    const audit = await prisma.auditEvent.findFirstOrThrow({ orderBy: { id: "asc" } });
    const report = await copyAndCompare(async (db) => {
      const shifted = new Date(item.createdAt.getTime() + 1).toISOString().replace("Z", "+00:00");
      await db.prepare(`UPDATE "bill_items" SET "createdAt" = ? WHERE "id" = ?`).bind(shifted, item.id).run();
      await db.prepare(`DELETE FROM "audit_events" WHERE "id" = ?`).bind(audit.id).run();
    });
    expect(report.diffs.find((row) => row.table === "bill_items")?.changed).toEqual([{ key: JSON.stringify([item.id]), columns: ["createdAt"] }]);
    expect(report.diffs.find((row) => row.table === "audit_events")?.onlyInSource).toEqual([JSON.stringify([audit.id])]);
  });

  test("ตัวอ่าน D1 ปฏิเสธทุกคำสั่งที่ไม่ใช่การอ่าน ก่อนส่งถึง D1", () => {
    for (const sql of [`UPDATE "bills" SET "totalStake" = 0`, `DELETE FROM "bills"`, `SELECT 1; DELETE FROM "bills"`, `PRAGMA foreign_keys = OFF`, `INSERT INTO "bills" SELECT * FROM "bills"`]) {
      expect(() => assertD1ReadOnly("D1", sql), sql).toThrow("อ่านอย่างเดียว");
    }
    expect(() => assertD1ReadOnly("D1", `SELECT * FROM "bills"`)).not.toThrow();
    expect(() => assertD1ReadOnly("D1", `PRAGMA table_info("bills")`)).not.toThrow();
  });

  test("คัดลอกลง D1 ที่มีข้อมูลอยู่แล้วไม่ได้", async () => {
    await lifecycle();
    const db = await emptyD1();
    const source = await postgresSource("Postgres", process.env.DATABASE_URL!);
    try {
      await copyToD1(source, db, { exclude: ["sessions"] });
      await expect(copyToD1(source, db, { exclude: ["sessions"] })).rejects.toThrow("มีข้อมูลอยู่แล้ว");
    } finally {
      await source.close();
    }
  });
});
