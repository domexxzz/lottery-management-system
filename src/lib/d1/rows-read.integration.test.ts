import { beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { runBatch, execute } from "@/lib/batch";
import { Prisma } from "@prisma/client";
import { getBill, listBetBills } from "@/lib/bills/service";
import { withItemCounts } from "@/lib/bills/item-counts";
import { exposureMap, listExposure } from "@/lib/draws/number-exposure";
import { SQL_DIALECT } from "@/lib/sql-dialect";
import { freshFixtures, type Fixtures } from "@/test/fixtures";

/**
 * งบแถวที่อ่านของหน้าที่ใช้บ่อย (D1 คิดโควตาต่อวันจากแถวที่อ่าน หมดแล้วทุกหน้าเปิดไม่ได้พร้อมกัน)
 *
 * ข้อมูลเก่าในระบบมีหลายพันรายการ งานของบิลหรืองวดเดียวต้องไม่อ่านตามจำนวนนั้น
 * ถ้าเทสนี้ล้ม แปลว่ามีคำสั่งไล่ทั้งตาราง อย่าเพิ่มงบ ให้หาคำสั่งที่ไม่ได้ใช้ index
 */
type Statement = { bind(...args: unknown[]): Statement; all(): Promise<{ meta: { rows_read: number } }> };
type Database = { prepare(sql: string): Statement };
const database = (globalThis as Record<string, unknown>).__D1_TEST_DATABASE__ as Database | undefined;

/** รันงานด้วย binding ที่จดทุกคำสั่งไว้ แล้วรันคำสั่งเดิมซ้ำเพื่ออ่าน rows_read ที่ D1 นับจริง */
async function rowsRead(run: () => Promise<unknown>): Promise<number> {
  const db = database!;
  const context = (globalThis as Record<symbol, { env: { DB: Database } }>)[Symbol.for("__cloudflare-context__")]!;
  const captured: { sql: string; args: unknown[] }[] = [];
  context.env.DB = {
    prepare: (sql) => ({
      ...({} as Statement),
      bind: (...args) => {
        captured.push({ sql, args });
        return db.prepare(sql).bind(...args);
      },
    }),
  };
  try {
    await run();
  } finally {
    context.env.DB = db;
  }
  expect(captured.length).toBeGreaterThan(0);
  let total = 0;
  for (const { sql, args } of captured) total += (await db.prepare(sql).bind(...args).all()).meta.rows_read;
  return total;
}

let f: Fixtures;
const OLD_ITEMS = 6_000;

describe.runIf(SQL_DIALECT === "sqlite")("แถวที่ D1 อ่านไม่โตตามข้อมูลเก่า", () => {
  beforeAll(async () => {
    f = await freshFixtures();
    const oldDraw = await prisma.draw.create({
      data: { organizationId: f.org.id, name: "งวดเก่า", opensAt: new Date("2026-11-01"), cutoffAt: new Date("2026-11-16"), status: "CLOSED" },
    });
    const bill = (id: string, drawId: string) => prisma.bill.create({
      data: { id, organizationId: f.org.id, drawId, agentId: f.agents.agent1.id, createdById: f.users.agentUser1.id, title: id, status: "CONFIRMED", totalStake: 100n },
    });
    for (let index = 0; index < 20; index += 1) await bill(`old-${index}`, oldDraw.id);
    for (let index = 0; index < 5; index += 1) await bill(`new-${index}`, f.draw.id);
    const items = (count: number, prefix: string, bills: number) => execute(Prisma.sql`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${Prisma.raw(String(count - 1))})
      INSERT INTO "bill_items" ("id", "organizationId", "billId", "prizeTypeId", "number", "numberKey", "stake", "payoutRateSnapshot")
      SELECT ${`${prefix}-item-`} || i, ${f.org.id}, ${`${prefix}-`} || (i % ${Prisma.raw(String(bills))}), ${f.prizeTypes.threeTop.id}, printf('%03d', i % 1000), printf('%03d', i % 1000), 100, 1 FROM n`);
    await runBatch([items(OLD_ITEMS, "old", 20), items(50, "new", 5)]);
  });

  test("ยอดรับต่อเลขของงวด (ใช้ทุกครั้งที่ยืนยันบิล) ทั้งแบบระบุและไม่ระบุองค์กร", async () => {
    const scope = { drawId: f.draw.id, cap: null, excludeBillId: "new-0", prizeTypeIds: [f.prizeTypes.threeTop.id] };
    expect(await rowsRead(() => exposureMap(prisma, scope))).toBeLessThan(500);
    expect(await rowsRead(() => listExposure(prisma, { drawId: f.draw.id, cap: null, organizationId: f.org.id }, { sort: "used", pageSize: 10 }))).toBeLessThan(1_000);
    expect((await exposureMap(prisma, scope)).size).toBe(40);
  });

  test("เปิดบิลใบเดียวและนับรายการ", async () => {
    expect(await rowsRead(() => getBill(f.actors.AGENT1, "new-1"))).toBeLessThan(200);
    const counted = await withItemCounts([{ id: "new-1" }, { id: "old-1" }, { id: "missing" }]);
    expect(counted.map((row) => row._count.items)).toEqual([10, 300, 0]);
    expect(await rowsRead(() => withItemCounts([{ id: "new-1" }]))).toBeLessThan(50);
  });

  test("หน้าประวัติของงวดเดียว", async () => {
    const read = await rowsRead(() => listBetBills(f.actors.AGENT1, { tab: "ALL", drawId: f.draw.id }));
    expect(read).toBeLessThan(1_000);
  });
});
