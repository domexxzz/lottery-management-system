import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { rawRows } from "@/lib/raw-rows";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  auditJson,
  auditStatement,
  BatchConstraintError,
  BatchGuardError,
  chunked,
  execute,
  guard,
  MAX_PARAMS_PER_STATEMENT,
  runBatch,
  table,
} from "./batch";

/**
 * เครื่องมือพื้นฐานของ Phase 3 ต้องพิสูจน์บนฐานข้อมูลจริงว่า
 *   1. guard ที่ล้มย้อนคำสั่งก่อนหน้าใน batch เดียวกันทั้งหมด (ไม่ใช่แค่ไม่เขียนต่อ)
 *   2. แยกชนิดของการถูกปฏิเสธได้ ผู้เรียกจึงตอบผู้ใช้ได้ถูก
 *   3. AuditEvent ที่เขียนด้วย raw SQL อ่านกลับผ่าน Prisma ได้เหมือนที่ writeAudit เขียน
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("runBatch", () => {
  test("guard ที่ล้มย้อนคำสั่งที่รันไปแล้วใน batch เดียวกัน", async () => {
    const before = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });

    await expect(runBatch([
      execute(Prisma.sql`UPDATE ${table("draws")} SET "name" = 'ถูกแก้' WHERE "id" = ${f.draw.id}`),
      guard("never-true", Prisma.sql`1 = 0`),
    ])).rejects.toBeInstanceOf(BatchGuardError);

    const after = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    expect(after.name).toBe(before.name);
  });

  test("guard ที่ผ่านไม่เขียนอะไรและ batch ทำงานต่อ", async () => {
    const [count] = await runBatch([
      execute(Prisma.sql`UPDATE ${table("draws")} SET "name" = 'แก้แล้ว' WHERE "id" = ${f.draw.id}`),
      guard("always-true", Prisma.sql`1 = 1`),
    ]);
    expect(count).toBe(1);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).name).toBe("แก้แล้ว");
    expect(await prisma.$queryRaw`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${table("batch_guards")}`).toEqual([{ n: 0 }]);
  });

  test("เกินเพดานต่อเลขถูกปฏิเสธด้วย constraint และย้อนทั้ง batch", async () => {
    const insertUsage = (used: bigint, cap: bigint) => execute(Prisma.sql`
      INSERT INTO ${table("number_usage")}
        ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "capStake", "updatedAt")
      VALUES (${f.org.id}, ${f.draw.id}, ${f.prizeTypes.threeTop.id}, '123', ${used}, 1, ${cap}, ${new Date()})`);

    await expect(runBatch([
      execute(Prisma.sql`UPDATE ${table("draws")} SET "name" = 'ถูกแก้' WHERE "id" = ${f.draw.id}`),
      insertUsage(10_001n, 10_000n),
    ])).rejects.toSatisfy((error: unknown) => error instanceof BatchConstraintError && error.constraint === "number_usage_within_cap");

    expect(await prisma.numberUsage.count()).toBe(0);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).name).not.toBe("ถูกแก้");

    // เท่าเพดานพอดียังรับได้
    await runBatch([insertUsage(10_000n, 10_000n)]);
    expect(await prisma.numberUsage.count()).toBe(1);
  });
});

describe("chunked", () => {
  test("แบ่งคำสั่งไม่ให้เกินเพดานพารามิเตอร์ และไม่ทิ้งแถว", () => {
    const rows = Array.from({ length: 50 }, (_, index) => index);
    const seen: number[][] = [];
    const statements = chunked(rows, 8, (part) => {
      seen.push([...part]);
      return execute(Prisma.sql`SELECT 1`);
    }, 2);
    expect(statements.length).toBe(seen.length);
    expect(seen.flat()).toEqual(rows);
    for (const part of seen) expect(part.length * 8 + 2).toBeLessThanOrEqual(MAX_PARAMS_PER_STATEMENT);
  });
});

describe("auditStatement", () => {
  test("อ่านกลับผ่าน Prisma ได้เป็น JSON ตามที่เขียน", async () => {
    const at = new Date("2026-11-29T10:00:00.000Z");
    await runBatch([auditStatement({
      organizationId: f.org.id,
      actorId: f.users.owner.id,
      action: "CONFIRM",
      entityType: "Bill",
      entityId: "bill-1",
      before: { status: "DRAFT", billNumber: null },
      after: { status: "CONFIRMED", note: "มี \"เครื่องหมายคำพูด\" และ ' อัญประกาศเดี่ยว", total: "125.50" },
      requestId: "req-1",
    }, at)]);

    const event = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: "bill-1" } });
    expect(event).toMatchObject({
      action: "CONFIRM",
      actorId: f.users.owner.id,
      before: { status: "DRAFT", billNumber: null },
      after: { status: "CONFIRMED", note: "มี \"เครื่องหมายคำพูด\" และ ' อัญประกาศเดี่ยว", total: "125.50" },
      reason: null,
      requestId: "req-1",
      ipAddress: null,
      createdAt: at,
    });
  });

  test("ไม่มี before/after เก็บเป็น null ของฐานข้อมูล เหมือน writeAudit", async () => {
    await runBatch([auditStatement({ organizationId: f.org.id, actorId: null, action: "LOGIN_FAILED", entityType: "User", entityId: "u" }, new Date())]);
    // rawRows: boolean ของ D1 เป็น 0/1 ส่วน Postgres เป็น true/false
    const [row] = await rawRows<{ before_null: boolean }>(Prisma.sql`
      SELECT "before" IS NULL AS before_null FROM ${table("audit_events")} WHERE "entityId" = 'u'`, { before_null: "boolean" });
    expect(row?.before_null).toBe(true);
  });

  test("ปฏิเสธ bigint ใน audit เพราะไม่รู้ว่าเป็นสตางค์หรือบาท", () => {
    expect(() => auditJson({ totalStake: 12_550n })).toThrow(/totalStake/);
  });
});
