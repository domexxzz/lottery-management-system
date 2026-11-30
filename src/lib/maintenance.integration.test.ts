import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { execute, runBatch, table } from "@/lib/batch";
import { placeBill } from "@/lib/bills/service";
import { lockDrawManually } from "@/lib/draws/service";
import { purgeExpiredEvidence, purgeExpiredEvidenceSoon } from "@/lib/evidence/retention";
import { MaintenanceError } from "@/lib/maintenance";
import type { PrivateObjectStorage } from "@/lib/storage/types";
import { freshFixtures, type Fixtures } from "@/test/fixtures";

/**
 * โหมดปิดปรับปรุงอ่านได้อย่างเดียว (MAINTENANCE_READ_ONLY=1) ระหว่างคัดลอกข้อมูลไป D1
 * ทุกทางที่เขียนต้องถูกปฏิเสธ ไม่งั้นข้อมูลที่เขียนระหว่างคัดลอกหายเมื่อสลับฐาน ไฟล์นี้รันทั้ง Postgres และ D1
 */

let f: Fixtures;
beforeEach(async () => {
  f = await freshFixtures();
  await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ก่อนปิดปรับปรุง", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }] });
  process.env.MAINTENANCE_READ_ONLY = "1";
});

afterEach(() => {
  delete process.env.MAINTENANCE_READ_ONLY;
});

async function snapshot() {
  const [bills, items, audits, usage, draw] = await Promise.all([
    prisma.bill.count(), prisma.billItem.count(), prisma.auditEvent.count(), prisma.numberUsage.findMany({ orderBy: { number: "asc" } }),
    prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id }, select: { status: true, updatedAt: true } }),
  ]);
  return { bills, items, audits, usage: usage.map((row) => `${row.number}:${row.usedStake}`), draw };
}

describe("ปิดปรับปรุงอ่านได้อย่างเดียว", () => {
  test("อ่านได้ตามปกติ", async () => {
    expect(await prisma.bill.count()).toBe(1);
    expect((await prisma.bill.findFirstOrThrow()).title).toBe("ก่อนปิดปรับปรุง");
  });

  test("ธุรกรรมของแอป (ยืนยันบิล ปิดงวด) ถูกปฏิเสธและข้อมูลไม่เปลี่ยนแม้แต่แถวเดียว", async () => {
    const before = await snapshot();
    await expect(placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ระหว่างปิดปรับปรุง", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "20" }] }))
      .rejects.toBeInstanceOf(MaintenanceError);
    await expect(lockDrawManually(f.actors.ADMIN, f.draw.id)).rejects.toBeInstanceOf(MaintenanceError);
    expect(await snapshot()).toEqual(before);
  });

  test("ทุกทางเขียนระดับล่างถูกปฏิเสธ: model, raw SQL, batch", async () => {
    const before = await snapshot();
    await expect(prisma.bill.updateMany({ data: { title: "แก้" } })).rejects.toBeInstanceOf(MaintenanceError);
    await expect(prisma.auditEvent.create({ data: { organizationId: f.org.id, action: "CREATE", entityType: "X", entityId: "x" } })).rejects.toBeInstanceOf(MaintenanceError);
    await expect(prisma.billItem.deleteMany({})).rejects.toBeInstanceOf(MaintenanceError);
    await expect(prisma.$executeRaw(Prisma.sql`UPDATE ${table("bills")} SET "title" = 'raw'`)).rejects.toBeInstanceOf(MaintenanceError);
    await expect(runBatch([execute(Prisma.sql`UPDATE ${table("bills")} SET "title" = 'batch'`)])).rejects.toBeInstanceOf(MaintenanceError);
    expect(await snapshot()).toEqual(before);
  });

  test("ลบหลักฐานตามอายุไม่แตะ storage เลย (ไม่เหลือแถวที่ชี้ไฟล์ที่ถูกลบ)", async () => {
    const touched: string[] = [];
    const storage = new Proxy({}, { get: (_target, method) => async () => { touched.push(String(method)); } }) as unknown as PrivateObjectStorage;
    await expect(purgeExpiredEvidence(new Date("2099-01-01"), { storage })).rejects.toBeInstanceOf(MaintenanceError);
    await expect(purgeExpiredEvidenceSoon()).resolves.toBeUndefined();
    expect(touched).toEqual([]);
  });

  test("ปิดโหมดแล้วเขียนได้ตามเดิม", async () => {
    delete process.env.MAINTENANCE_READ_ONLY;
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "หลังเปิดระบบ", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "789", stake: "5" }] });
    expect(await prisma.bill.count()).toBe(2);
  });
});
