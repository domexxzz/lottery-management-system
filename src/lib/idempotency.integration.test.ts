import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  confirmBill,
  createDraftBill,
  replaceDraftItems,
  softDeleteBillBeforeCutoff,
} from "@/lib/bills/service";
import { deleteDrawPermanently, lockDrawManually } from "@/lib/draws/service";
import { approveResult, enterResult, proposeResultCorrection } from "@/lib/results/service";
import { approveSettlement, calculateSettlement } from "@/lib/settlement/service";
import { moneyDecimal } from "@/lib/money";

/**
 * Phase 2a — ทุกธุรกรรมเงินต้องเรียกซ้ำได้โดยไม่เกิดผลสองรอบ
 *
 * ทำไมเรื่องนี้สำคัญตั้งแต่ตอนนี้ ไม่ใช่รอตอนย้ายไป D1
 *   ตอนนี้ทุกธุรกรรมอยู่ใน transaction ของ Postgres ถ้าล้มกลางทางจะย้อนทั้งหมด
 *   แต่สิ่งที่ transaction ไม่ได้กันคือ "คำขอที่สำเร็จแล้วแต่ลูกข่ายไม่รู้"
 *
 *   เน็ตมือถือหลุดตอนรอคำตอบ ผู้ใช้กดยืนยันอีกครั้ง หรือเบราว์เซอร์ส่งซ้ำ
 *   คำขอที่สองมาถึงเซิร์ฟเวอร์ทั้งที่คำขอแรกทำสำเร็จไปแล้ว ถ้าระบบตอบ error
 *   ผู้ใช้จะเห็นว่า "ยืนยันไม่สำเร็จ" ทั้งที่บิลถูกยืนยันแล้ว แล้วไปสร้างบิลใหม่
 *   กลายเป็นบิลซ้ำสองใบในงวดเดียว ซึ่งเป็นเงินจริงของลูกค้าจริง
 *
 *   พอย้ายไป D1 ที่ไม่มี transaction การลองใหม่จะยิ่งเป็นเรื่องปกติ กลไกนี้จึง
 *   ต้องมีก่อน ไม่ใช่ตามหลัง
 *
 * สิ่งที่เทสชุดนี้บังคับ: เรียกสองครั้งต้องได้ผลลัพธ์เดียวกัน และต้องไม่เกิด
 * ผลข้างเคียงรอบที่สอง โดยเฉพาะบันทึกการตรวจสอบที่ต้องมีรายการเดียว
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const bet = (prizeTypeId: string, number: string, stake: string) => ({ prizeTypeId, number, stake });

async function draftBill(title = "ลูกค้าทดสอบ") {
  const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
  await replaceDraftItems(f.actors.AGENT1, billId, [bet(f.prizeTypes.threeTop.id, "123", "100")]);
  return billId;
}

async function auditCount(entityId: string, action: string) {
  return prisma.auditEvent.count({ where: { entityId, action: action as never } });
}

describe("confirmBill เรียกซ้ำ", () => {
  test("ได้เลขบิลเดิม ไม่ออกเลขใหม่", async () => {
    const billId = await draftBill();

    const first = await confirmBill(f.actors.AGENT1, billId);
    const second = await confirmBill(f.actors.AGENT1, billId);

    expect(second.billNumber).toBe(first.billNumber);
    expect(second.drawSequence).toBe(first.drawSequence);
    expect(second.totalStake).toBe(first.totalStake);
  });

  test("ไม่เผาเลขบิลของ Agent ทิ้ง", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);
    await confirmBill(f.actors.AGENT1, billId);

    // บิลใบถัดไปต้องได้เลข 2 ไม่ใช่ 3 เพราะการเรียกซ้ำไม่ควรกินเลขไปหนึ่งเลข
    const nextId = await draftBill("ลูกค้าคนที่สอง");
    const next = await confirmBill(f.actors.AGENT1, nextId);
    expect(next.drawSequence).toBe(2);
  });

  test("เขียนบันทึกการยืนยันรายการเดียว", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);
    await confirmBill(f.actors.AGENT1, billId);

    expect(await auditCount(billId, "CONFIRM")).toBe(1);
  });

  test("ยอดเงินของบิลไม่ถูกนับซ้ำ", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);
    await confirmBill(f.actors.AGENT1, billId);

    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: billId } });
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("100.00");
  });
});

describe("replaceDraftItems เรียกซ้ำ", () => {
  test("รายการไม่ถูกใส่สองรอบ", async () => {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า" });
    const items = [bet(f.prizeTypes.threeTop.id, "123", "10"), bet(f.prizeTypes.threeTop.id, "456", "20")];

    await replaceDraftItems(f.actors.AGENT1, billId, items);
    await replaceDraftItems(f.actors.AGENT1, billId, items);

    expect(await prisma.billItem.count({ where: { billId } })).toBe(2);
  });
});

describe("softDeleteBillBeforeCutoff เรียกซ้ำ", () => {
  test("ไม่โยน error รอบที่สอง", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);

    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);
    await expect(softDeleteBillBeforeCutoff(f.actors.ADMIN, billId)).resolves.toBeUndefined();
  });

  /*
   * ข้อนี้กระทบหน้าประวัติการลบที่ Owner ใช้ตรวจ ถ้าเขียนสองรายการ Owner จะเห็น
   * ว่าบิลใบเดียวถูกลบสองครั้ง ซึ่งอ่านแล้วเหมือนมีคนลบซ้ำโดยเจตนา
   */
  test("บันทึกการลบมีรายการเดียว", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);

    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);

    const deletions = await prisma.auditEvent.count({
      where: { entityType: "Bill", entityId: billId, action: { in: ["DELETE", "CANCEL"] } },
    });
    expect(deletions).toBe(1);
  });

  test("เวลาที่ลบไม่ถูกเขียนทับด้วยเวลาของการเรียกครั้งที่สอง", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);

    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);
    const firstDeletedAt = (await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).cancelledAt;
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);
    const secondDeletedAt = (await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).cancelledAt;

    expect(secondDeletedAt?.getTime()).toBe(firstDeletedAt?.getTime());
  });
});

describe("approveResult เรียกซ้ำ", () => {
  /*
   * ผลที่ ADMIN กรอกครั้งแรกถูกอนุมัติให้เองตามกติกา (shouldApproveResultOnEntry)
   * ผลที่ยังรออนุมัติจึงเกิดจากการ "ขอแก้ผล" ซึ่งเป็นเส้นทาง maker/checker จริง
   * ที่ approveResult มีไว้รองรับ
   */
  async function draftResult() {
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "123" });
    const { resultId, autoApproved } = await proposeResultCorrection(f.actors.ADMIN, {
      drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "456", reason: "กรอกผิด",
    });
    expect(autoApproved, "ต้องได้ผลที่ยังรออนุมัติ ไม่ใช่อนุมัติให้เอง").toBe(false);
    return resultId;
  }

  test("ไม่โยน error รอบที่สอง และสถานะยังเป็นอนุมัติแล้ว", async () => {
    const resultId = await draftResult();

    await approveResult(f.actors.OWNER, resultId);
    await expect(approveResult(f.actors.OWNER, resultId)).resolves.toBeUndefined();

    const result = await prisma.result.findUniqueOrThrow({ where: { id: resultId } });
    expect(result.status).toBe("APPROVED");
  });

  test("ผู้อนุมัติและเวลาอนุมัติไม่ถูกเขียนทับ", async () => {
    const resultId = await draftResult();
    await approveResult(f.actors.OWNER, resultId);
    const first = await prisma.result.findUniqueOrThrow({ where: { id: resultId } });
    await approveResult(f.actors.OWNER, resultId);
    const second = await prisma.result.findUniqueOrThrow({ where: { id: resultId } });

    expect(second.checkerId).toBe(first.checkerId);
    expect(second.checkedAt?.getTime()).toBe(first.checkedAt?.getTime());
  });
});

describe("calculateSettlement เรียกซ้ำ", () => {
  async function readyToSettle() {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า" });
    await replaceDraftItems(f.actors.AGENT1, billId, [bet(f.prizeTypes.threeTop.id, "123", "100")]);
    await confirmBill(f.actors.AGENT1, billId);
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    // ADMIN กรอกผลแล้วถูกอนุมัติให้เองตามกติกา จึงพร้อมคำนวณทันที
    await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "999" });
    return billId;
  }

  test("คำนวณซ้ำได้ตัวเลขเดิมทุกตัว", async () => {
    await readyToSettle();

    const first = await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const second = await calculateSettlement(f.actors.ADMIN, f.draw.id);

    expect(second).toEqual(first);
  });

  test("ไม่สร้างแถว Settlement ซ้ำ", async () => {
    await readyToSettle();

    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await calculateSettlement(f.actors.ADMIN, f.draw.id);

    const perAgent = await prisma.settlement.groupBy({
      by: ["agentId"],
      where: { drawId: f.draw.id },
      _count: { _all: true },
    });
    expect(perAgent.every((row) => row._count._all === 1)).toBe(true);
  });

  test("ยอดเงินไม่ถูกนับซ้ำ", async () => {
    await readyToSettle();

    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await calculateSettlement(f.actors.ADMIN, f.draw.id);

    const settlement = await prisma.settlement.findFirstOrThrow({
      where: { drawId: f.draw.id, agentId: f.agents.agent1.id },
    });
    expect(moneyDecimal(settlement.gross).toFixed(2)).toBe("100.00");
  });

  describe("approveSettlement เรียกซ้ำ", () => {
    test("ไม่โยน error รอบที่สอง และสถานะยังเป็นอนุมัติแล้ว", async () => {
      await readyToSettle();
      await calculateSettlement(f.actors.ADMIN, f.draw.id);

      await approveSettlement(f.actors.OWNER, f.draw.id);
      await expect(approveSettlement(f.actors.OWNER, f.draw.id)).resolves.toBeUndefined();

      const settlements = await prisma.settlement.findMany({ where: { drawId: f.draw.id } });
      expect(settlements.every((row) => row.status === "APPROVED")).toBe(true);
    });

    test("ผู้อนุมัติและเวลาอนุมัติไม่ถูกเขียนทับ", async () => {
      await readyToSettle();
      await calculateSettlement(f.actors.ADMIN, f.draw.id);

      await approveSettlement(f.actors.OWNER, f.draw.id);
      const first = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
      await approveSettlement(f.actors.OWNER, f.draw.id);
      const second = await prisma.settlement.findUniqueOrThrow({ where: { id: first.id } });

      expect(second.approvedById).toBe(first.approvedById);
      expect(second.approvedAt?.getTime()).toBe(first.approvedAt?.getTime());
    });
  });
});

describe("deleteDrawPermanently เรียกซ้ำ", () => {
  /*
   * การลบถาวรกู้ไม่ได้ จึงไม่มีสถานะเหลือให้ดูว่า "ทำไปแล้วหรือยัง"
   * สิ่งที่เหลืออยู่คือบันทึกการตรวจสอบ ซึ่งเก็บจำนวนที่ลบไปไว้ครบ
   * การเรียกซ้ำจึงต้องอ่านคำตอบเดิมจากบันทึกนั้น ไม่ใช่ตอบว่าไม่พบงวด
   */
  test("รอบที่สองได้ผลลัพธ์เดิม ไม่ใช่ error ว่าไม่พบงวด", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);

    const first = await deleteDrawPermanently(f.actors.OWNER, f.draw.id);
    const second = await deleteDrawPermanently(f.actors.OWNER, f.draw.id);

    expect(second).toEqual(first);
  });

  test("บันทึกการลบมีรายการเดียว", async () => {
    const billId = await draftBill();
    await confirmBill(f.actors.AGENT1, billId);
    const drawId = f.draw.id;

    await deleteDrawPermanently(f.actors.OWNER, drawId);
    await deleteDrawPermanently(f.actors.OWNER, drawId);

    expect(await prisma.auditEvent.count({
      where: { entityType: "Draw", entityId: drawId, action: "DELETE" },
    })).toBe(1);
  });
});
