import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { placeBill, updateBillBeforeCutoff } from "@/lib/bills/service";

/**
 * แก้บิลที่ยืนยันแล้วพร้อมกัน (กดบันทึกซ้ำ เน็ตส่งซ้ำ หรือเปิดสองแท็บ)
 *
 * บิลที่ยืนยันแล้วถูกนับในยอดรับต่อเลขและถูกคิดเงินตอน Settlement จากรายการโดยตรง ถ้ารายการ
 * ซ้อนกันหลายชุด ลูกค้าจะถูกคิดเงินเกินที่แทงจริง และยอดรวมบิลไม่ตรงกับรายการ
 *
 * ตรวจแล้วว่าโค้ดบน production ผ่านเทสนี้ (ต่างจาก replaceDraftItems ที่เคยพัง) เก็บไว้กันถอยหลัง
 * เพราะ Phase 3 จะเขียนฟังก์ชันนี้ใหม่เป็น batch เทียบยอดแบบไม่ขึ้นกับหน่วย ใช้ได้ทั้งบาทและสตางค์
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const top = (number: string, stake: string) => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake });

describe("แก้บิลที่ยืนยันแล้วพร้อมกัน", () => {
  test("คำขอแก้เหมือนกันพร้อมกัน เหลือรายการชุดเดียว และยอดรวมบิลตรงกับรายการ", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "แก้ซ้อน", items: [top("123", "50")] });

    const results = await Promise.allSettled(Array.from({ length: 3 }, () =>
      updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: "แก้ซ้อน", items: [top("123", "30"), top("456", "20")] })));

    expect(results.filter((result) => result.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, include: { items: true } });
    expect(bill.items.map((item) => item.number).sort()).toEqual(["123", "456"]);
    expect(Number(bill.totalStake)).toBe(bill.items.reduce((sum, item) => sum + Number(item.stake), 0));
  });

  test("คำขอแก้ต่างกันพร้อมกัน ผลสุดท้ายเป็นชุดใดชุดหนึ่งครบทั้งชุด ไม่ปนกัน", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "แก้ต่าง", items: [top("123", "50")] });

    await Promise.allSettled([
      updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: "แก้ต่าง", items: [top("111", "10")] }),
      updateBillBeforeCutoff(f.actors.AGENT1, billId, { title: "แก้ต่าง", items: [top("222", "20"), top("333", "30")] }),
    ]);

    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, include: { items: true } });
    const numbers = bill.items.map((item) => item.number).sort();
    expect([["111"], ["222", "333"]]).toContainEqual(numbers);
    const itemTotal = bill.items.reduce((sum, item) => sum + Number(item.stake), 0);
    expect(Number(bill.totalStake)).toBe(itemTotal);
  });
});
