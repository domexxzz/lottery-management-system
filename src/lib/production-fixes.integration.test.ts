import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { moneyDecimal, toRateE4 } from "@/lib/money";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { createDraftBill, placeBill, replaceDraftItems } from "@/lib/bills/service";
import { loadManagementDashboard } from "@/lib/dashboard/management";
import { lockDrawManually } from "@/lib/draws/service";
import { enterResult } from "@/lib/results/service";
import { calculateSettlement } from "@/lib/settlement/service";

/**
 * บัคเงินบน production ที่ชุดทดสอบ Phase 4 (สาขา phase-2c-satang) พบ แก้บน hotfix
 *
 * ทุกเทสในไฟล์นี้ล้มบนโค้ดก่อนแก้
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const top = (number: string, stake: string) => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake });

describe("การ์ดค่าคอมและสุทธิของหน้าภาพรวม", () => {
  /*
   * ค่าคอมสองรายการที่ลงท้าย .xx5 พอดี: 1,234.50 × 25% = 308.625 และ 50.02 × 25% = 12.505
   * Settlement ปัดทีละ Agent ได้ 308.63 + 12.51 = 321.14 การ์ดเดิมรวมแบบ float ก่อนแล้วค่อยปัด
   * ได้ 321.13 ต่างจาก Settlement หนึ่งสตางค์ ทั้งที่หน้าเดียวกันอีกส่วนแสดง 321.14
   */
  async function billsOfTwoAgents() {
    await prisma.agent.updateMany({ where: { id: { in: [f.agents.agent1.id, f.agents.agent2.id] } }, data: { commissionRate: toRateE4("25") } });
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า ก", items: [top("123", "1000"), top("124", "234.50")] });
    await placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ลูกค้า ข", items: [top("456", "50.02")] });
  }

  test("งวดที่ยังไม่คำนวณ ปัดค่าคอมทีละ Agent เหมือน Settlement", async () => {
    await billsOfTwoAgents();
    const { summary } = await loadManagementDashboard(f.actors.OWNER, {});
    expect(summary.commission).toBe(321.14);
    expect(summary.net).toBe(963.38); // 1,284.52 − 0 − 321.14
  });

  /*
   * เปลี่ยนเรตหลังปิดบัญชีต้องไม่เปลี่ยนค่าคอมของงวดเก่าบนการ์ด เพราะงวดนั้นจ่ายตามที่
   * Settlement คำนวณไว้แล้ว เดิมการ์ดคิดใหม่จากเรตปัจจุบันทุกครั้ง
   */
  test("งวดที่คำนวณแล้ว ใช้ค่าคอมที่ Settlement บันทึก แม้เปลี่ยนเรตภายหลัง", async () => {
    await billsOfTwoAgents();
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await enterResult(f.actors.OWNER, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "999" });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const settled = await prisma.settlement.aggregate({ where: { drawId: f.draw.id }, _sum: { commission: true, net: true } });
    expect(moneyDecimal(settled._sum.commission).toFixed(2)).toBe("321.14");

    await prisma.agent.updateMany({ where: { id: { in: [f.agents.agent1.id, f.agents.agent2.id] } }, data: { commissionRate: toRateE4("40") } });
    const { summary } = await loadManagementDashboard(f.actors.OWNER, {});

    expect(summary.commission).toBe(321.14);
    expect(summary.net.toFixed(2)).toBe(moneyDecimal(settled._sum.net).toFixed(2));
  });

  /*
   * กล่อง "สุทธิที่กิจการได้รับ" แยกบิลถูก/ไม่ถูกรางวัล เดิมปัดแต่ละกลุ่มจากผลรวม float
   * ผลรวมสองกลุ่มจึงต่างจาก Settlement หนึ่งสตางค์ (321.13) ต้องรวมได้ 321.14 พอดี
   */
  test("กล่องบิลถูก/ไม่ถูกรางวัลรวมกันได้ค่าคอมเท่ากับ Settlement ทุกสตางค์", async () => {
    await billsOfTwoAgents();
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    // ทั้งสองบิลไม่ถูกรางวัล ค่าคอม .xx5 สองรายการจึงอยู่ในกลุ่มเดียวกัน ซึ่งเป็นกรณีที่การปัดครั้งเดียวผิด
    await enterResult(f.actors.OWNER, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "999" });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const settled = await prisma.settlement.aggregate({ where: { drawId: f.draw.id }, _sum: { commission: true, net: true } });

    const { businessBreakdown } = await loadManagementDashboard(f.actors.OWNER, {});

    expect(businessBreakdown.settled.commission.toFixed(2)).toBe(moneyDecimal(settled._sum.commission).toFixed(2));
    expect(businessBreakdown.settled.net.toFixed(2)).toBe(moneyDecimal(settled._sum.net).toFixed(2));
    expect((businessBreakdown.winning.commission + businessBreakdown.losing.commission).toFixed(2)).toBe("321.14");
  });
});

describe("บันทึกรายการบิลร่างพร้อมกัน", () => {
  /*
   * กดบันทึกรัว ๆ หรือเน็ตส่งซ้ำ: เดิมแต่ละคำขอลบรายการโดยไม่เห็นรายการที่อีกคำขอเพิ่งสร้าง
   * แล้วต่างคนต่างสร้างชุดของตัวเอง ได้รายการซ้อนหลายชุดและยอดรวมไม่ตรงกับรายการ
   */
  test("หลายคำขอพร้อมกันเหลือรายการชุดเดียว และยอดรวมบิลตรงกับรายการ", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "บันทึกรัว" });

    const results = await Promise.allSettled(Array.from({ length: 5 }, () =>
      replaceDraftItems(f.actors.AGENT1, billId, [top("123", "10"), top("456", "20")])));

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, include: { items: true } });
    expect(bill.items.map((item) => item.number).sort()).toEqual(["123", "456"]);
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("30.00");
  });

  test("บิลที่ยืนยันแล้วไม่ถูกแก้รายการ แม้คำขอแก้ผ่านการตรวจก่อนบิลถูกยืนยัน", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ยืนยันแล้ว", items: [top("123", "10")] });
    await expect(replaceDraftItems(f.actors.AGENT1, billId, [top("999", "500")])).rejects.toThrow(/เฉพาะบิลที่ยังเป็นร่าง/);
    const items = await prisma.billItem.findMany({ where: { billId } });
    expect(items.map((item) => [item.number, moneyDecimal(item.stake).toFixed(2)])).toEqual([["123", "10.00"]]);
  });
});
