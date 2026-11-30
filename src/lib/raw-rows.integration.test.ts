import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, test } from "vitest";
import { table } from "@/lib/batch";
import { placeBill } from "@/lib/bills/service";
import { normalizeRows, rawRows } from "@/lib/raw-rows";
import { SQL_DIALECT } from "@/lib/sql-dialect";
import { freshFixtures, type Fixtures } from "@/test/fixtures";

/**
 * rawRows ให้ชนิดเดียวกันทั้งสองฐาน — ไฟล์นี้รันทั้งใน npm run test:integration (Postgres) และ npm run test:d1 (D1)
 * เงินสตางค์เป็น bigint · จำนวนนับเป็น number · เวลาเป็น Date · boolean เป็น boolean · JSON เป็น object
 */

let f: Fixtures;
beforeEach(async () => {
  f = await freshFixtures();
});

type Row = { bills: number; stake: bigint | null; latest: Date | null; anyWinner: boolean | null; firstAudit: unknown };

describe(`rawRows (${SQL_DIALECT})`, () => {
  test("เงิน เวลา boolean และ JSON ได้ชนิดเดียวกันทั้งสองฐาน", async () => {
    const top = f.prizeTypes.threeTop.id;
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ก", items: [{ prizeTypeId: top, number: "123", stake: "10.25" }] });
    await placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ข", items: [{ prizeTypeId: top, number: "456", stake: "500" }] });

    const [row] = await rawRows<Row>(Prisma.sql`
      SELECT CAST(COUNT(*) AS INTEGER) AS "bills",
             CAST(SUM(b."totalStake") AS BIGINT) AS "stake",
             MAX(b."createdAt") AS "latest",
             (SELECT i."isWinner" FROM ${table("bill_items")} i ORDER BY i."id" LIMIT 1) AS "anyWinner",
             (SELECT a."after" FROM ${table("audit_events")} a WHERE a."action" = 'CONFIRM' ORDER BY a."id" LIMIT 1) AS "firstAudit"
        FROM ${table("bills")} b WHERE b."drawId" = ${f.draw.id}`,
    { stake: "bigint", latest: "date", anyWinner: "boolean", firstAudit: "json" });

    expect(row!.bills).toBe(2);
    expect(row!.stake).toBe(51025n);
    expect(row!.latest).toBeInstanceOf(Date);
    expect(row!.anyWinner).toBe(false);
    expect(row!.firstAudit).toMatchObject({ status: "CONFIRMED" });
  });

  test("ค่าว่างคงเป็น null ไม่กลายเป็นศูนย์", async () => {
    const [row] = await rawRows<{ stake: bigint | null; latest: Date | null }>(Prisma.sql`
      SELECT CAST(SUM(b."totalStake") AS BIGINT) AS "stake", MAX(b."createdAt") AS "latest" FROM ${table("bills")} b WHERE b."drawId" = ${"ไม่มีงวดนี้"}`,
    { stake: "bigint", latest: "date" });
    expect(row).toEqual({ stake: null, latest: null });
  });
});

describe("normalizeRows ตรวจการประกาศ", () => {
  test.skipIf(SQL_DIALECT !== "postgres")("Postgres: ประกาศชนิดไม่ตรงกับที่ฐานคืน ล้มทันที (ประกาศผิดถูกจับในชุดเทส Postgres)", () => {
    expect(() => normalizeRows([{ stake: 12 }], { stake: "bigint" })).toThrow("ประกาศเป็น bigint");
    expect(() => normalizeRows([{ at: "2026-11-30" }], { at: "date" })).toThrow("ประกาศเป็น date");
    expect(() => normalizeRows([{ other: 1 }], { stake: "bigint" })).toThrow("ไม่มีคอลัมน์ stake");
  });

  test.skipIf(SQL_DIALECT !== "sqlite")("D1: ทศนิยมในคอลัมน์เงินถูกปฏิเสธ ไม่ปัดเงียบ ๆ", () => {
    expect(() => normalizeRows([{ stake: 12.5 }], { stake: "bigint" })).toThrow("จำนวนเต็ม");
    expect(normalizeRows([{ stake: 1250, at: "2026-11-30 03:00:00", ok: 1 }], { stake: "bigint", at: "date", ok: "boolean" }))
      .toEqual([{ stake: 1250n, at: new Date("2026-11-30T03:00:00.000Z"), ok: true }]);
  });
});
