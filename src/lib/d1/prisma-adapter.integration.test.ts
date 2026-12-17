import { beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";

/** รายการ id เกิน 98 ตัวผ่าน Prisma ต้องได้ผลเท่ากันทุกฐาน (ดูเหตุผลใน prisma-adapter.ts) */
let f: Fixtures;
let ids: string[];

beforeAll(async () => {
  f = await freshFixtures();
  ids = [];
  for (let index = 0; index < 250; index += 1) {
    const bill = await prisma.bill.create({
      data: {
        organizationId: f.org.id, drawId: f.draw.id, agentId: f.agents.agent1.id, createdById: f.users.agentUser1.id,
        title: `ลูกค้า ${String(index).padStart(3, "0")}`, totalStake: BigInt(index),
        // มีรายการเฉพาะบิลท้าย ๆ: 98 บิลแรกว่าง ตรงกับกรณีที่ Prisma ทำแถวหาย
        ...(index >= 200 ? { items: { create: { organizationId: f.org.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "123", numberKey: "123", stake: 100n, payoutRateSnapshot: 1n } } } : {}),
      },
      select: { id: true },
    });
    ids.push(bill.id);
  }
});

describe("IN เกินเพดานพารามิเตอร์ของ D1", () => {
  test("orderBy + take", async () => {
    const rows = await prisma.bill.findMany({ where: { id: { in: ids } }, orderBy: { title: "desc" }, take: 3, select: { title: true } });
    expect(rows.map((row) => row.title)).toEqual(["ลูกค้า 249", "ลูกค้า 248", "ลูกค้า 247"]);
  });

  test("แถวที่อยู่ท้ายรายการไม่หายเมื่อช่วงแรกไม่มีข้อมูล", async () => {
    expect(await prisma.billItem.findMany({ where: { billId: { in: ids } }, select: { id: true } })).toHaveLength(50);
    const bills = await prisma.bill.findMany({
      where: { drawId: f.draw.id },
      orderBy: { title: "asc" },
      include: { items: { orderBy: { createdAt: "asc" }, include: { prizeType: true } } },
    });
    expect(bills.flatMap((bill) => bill.items).map((item) => item.prizeType.id)).toEqual(Array(50).fill(f.prizeTypes.threeTop.id));
    expect(bills.slice(0, 200).every((bill) => bill.items.length === 0)).toBe(true);
  });

  test("notIn, count, aggregate และ groupBy", async () => {
    expect(await prisma.bill.count({ where: { id: { notIn: ids.slice(0, 240) } } })).toBe(10);
    expect(await prisma.bill.count({ where: { OR: [{ id: { in: ids } }, { slipId: { in: ids } }] } })).toBe(250);
    expect((await prisma.bill.aggregate({ where: { id: { in: ids } }, _sum: { totalStake: true } }))._sum.totalStake).toBe(31_125n);
    expect(await prisma.bill.groupBy({ by: ["agentId"], where: { id: { in: ids } }, _count: true })).toEqual([{ agentId: f.agents.agent1.id, _count: 250 }]);
  });
});
