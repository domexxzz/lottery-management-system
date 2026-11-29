import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { placeBill } from "@/lib/bills/service";
import { deleteDrawPermanently, lockDraw, lockDrawManually } from "@/lib/draws/service";
import { approveResult, enterResult, proposeResultCorrection, rejectResult } from "@/lib/results/service";
import { approveSettlement, calculateSettlement, reconcileSettlement } from "@/lib/settlement/service";
import { markAgentCommissionPaid } from "@/lib/reports/commission-payment";
import { commissionDrawDateKey } from "@/lib/reports/commission-period";

/**
 * คำขอซ้ำและคำขอพร้อมกัน ของธุรกรรมที่ยังพลาดอยู่บน production
 *
 * ชุดทดสอบ Phase 4 (สาขา phase-2c-satang) พบว่าธุรกรรมเหล่านี้ตรวจสถานะด้วยการอ่านธรรมดา
 * แล้วเขียนทับโดยไม่มีเงื่อนไข สองคำขอจึงผ่านการตรวจพร้อมกันได้ทั้งคู่ เช่นอนุมัติกับตีกลับผล
 * เดียวกันสำเร็จทั้งสองทาง และการกดซ้ำตามลำดับบางตัวตอบ error ทั้งที่ทำสำเร็จไปแล้ว
 * ผู้ใช้จึงเข้าใจว่าล้มเหลว
 *
 * กติกาที่เทสชุดนี้บังคับ: คำขอเดิมซ้ำต้องได้ผลเหมือนครั้งแรก ไม่มีผลข้างเคียงรอบสอง
 * และ audit หนึ่งรายการต่อการเปลี่ยนแปลงจริงหนึ่งครั้ง
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const audits = (entityId: string, action: string) => prisma.auditEvent.count({ where: { entityId, action: action as never } });
const rejectedOf = (results: PromiseSettledResult<unknown>[]) => results.filter((result) => result.status === "rejected");

/** งวดที่มีผลอนุมัติแล้วและคำนวณ Settlement แล้ว */
async function settledDraw() {
  await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "100" }] });
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  await enterResult(f.actors.OWNER, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "123" });
  await calculateSettlement(f.actors.ADMIN, f.draw.id);
}

/** คำขอแก้ผลของ Admin ที่ยังรออนุมัติ (DRAFT) */
async function pendingCorrection() {
  await settledDraw();
  const { resultId, autoApproved } = await proposeResultCorrection(f.actors.ADMIN, {
    drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "999", reason: "กรอกผิด",
  });
  expect(autoApproved).toBe(false);
  return resultId;
}

describe("อนุมัติ/ตีกลับผลรางวัล", () => {
  test("อนุมัติกับตีกลับผลเดียวกันพร้อมกัน สำเร็จได้ทางเดียว", async () => {
    const resultId = await pendingCorrection();

    const results = await Promise.allSettled([
      approveResult(f.actors.OWNER, resultId),
      rejectResult(f.actors.OWNER, resultId, "ผลเดิมถูกแล้ว"),
    ]);

    expect(rejectedOf(results)).toHaveLength(1);
    const final = await prisma.result.findUniqueOrThrow({ where: { id: resultId } });
    expect(await audits(resultId, "APPROVE") + await audits(resultId, "REJECT")).toBe(1);
    expect(await audits(resultId, final.status === "APPROVED" ? "APPROVE" : "REJECT")).toBe(1);
  });

  test("อนุมัติการแก้ผลพร้อมกันหลายครั้ง อนุมัติครั้งเดียว และล้าง Settlement ครั้งเดียว", async () => {
    const resultId = await pendingCorrection();
    const resetsBefore = await prisma.auditEvent.count({ where: { entityType: "Draw", entityId: f.draw.id } });

    const results = await Promise.allSettled(Array.from({ length: 3 }, () => approveResult(f.actors.OWNER, resultId)));

    expect(rejectedOf(results)).toEqual([]);
    expect(await audits(resultId, "APPROVE")).toBe(1);
    // การล้าง Settlement หลังแก้ผลเขียน audit ระดับงวดหนึ่งครั้ง ไม่ใช่ทุกคำขอ
    expect(await prisma.auditEvent.count({ where: { entityType: "Draw", entityId: f.draw.id } }) - resetsBefore).toBe(1);
  });

  test("ตีกลับซ้ำตามลำดับ ครั้งที่สองสำเร็จเงียบ ๆ ไม่ตอบ error", async () => {
    const resultId = await pendingCorrection();
    await rejectResult(f.actors.OWNER, resultId, "ผลเดิมถูกแล้ว");
    const first = await prisma.result.findUniqueOrThrow({ where: { id: resultId } });

    await expect(rejectResult(f.actors.OWNER, resultId, "ผลเดิมถูกแล้ว")).resolves.toBeUndefined();

    expect(await prisma.result.findUniqueOrThrow({ where: { id: resultId } })).toEqual(first);
    expect(await audits(resultId, "REJECT")).toBe(1);
  });

  test("ตีกลับพร้อมกันหลายครั้ง บันทึกครั้งเดียว", async () => {
    const resultId = await pendingCorrection();
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => rejectResult(f.actors.OWNER, resultId, "ผลเดิมถูกแล้ว")));
    expect(rejectedOf(results)).toEqual([]);
    expect(await audits(resultId, "REJECT")).toBe(1);
  });
});

describe("ตรวจยอดและปิดบัญชี", () => {
  test("ตรวจยอดซ้ำตามลำดับและพร้อมกัน สำเร็จทุกคำขอ บันทึกครั้งเดียว", async () => {
    await settledDraw();
    const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });

    await reconcileSettlement(f.actors.ADMIN, settlement.id);
    const first = await prisma.settlement.findUniqueOrThrow({ where: { id: settlement.id } });
    await expect(reconcileSettlement(f.actors.ADMIN, settlement.id)).resolves.toBeUndefined();
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => reconcileSettlement(f.actors.ADMIN, settlement.id)));

    expect(rejectedOf(results)).toEqual([]);
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: settlement.id } })).reconciledAt).toEqual(first.reconciledAt);
    expect(await audits(settlement.id, "UPDATE")).toBe(1);
  });

  test("ตรวจยอดพร้อมกันตั้งแต่ครั้งแรก บันทึกครั้งเดียว", async () => {
    await settledDraw();
    const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => reconcileSettlement(f.actors.ADMIN, settlement.id)));
    expect(rejectedOf(results)).toEqual([]);
    expect(await audits(settlement.id, "UPDATE")).toBe(1);
  });

  test("ปิดบัญชีพร้อมกันหลายครั้ง ปิดครั้งเดียว", async () => {
    await settledDraw();
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => approveSettlement(f.actors.OWNER, f.draw.id)));
    expect(rejectedOf(results)).toEqual([]);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("CLOSED");
    expect(await audits(f.draw.id, "APPROVE")).toBe(1);
  });
});

describe("ปิดงวดและลบงวด", () => {
  const lock = () => lockDraw(f.draw.id, { actorId: f.users.admin.id, reason: "ปิดงวดทดสอบ" });

  test("ปิดงวดซ้ำตามลำดับ ครั้งที่สองได้ผลเดิม ไม่ตอบ error", async () => {
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }] });
    const first = await lock();
    expect(await lock()).toEqual(first);
    expect(await audits(f.draw.id, "LOCK")).toBe(1);
  });

  test("ปิดงวดพร้อมกันหลายครั้ง ปิดครั้งเดียว ทุกคำขอได้ผลเดียวกัน", async () => {
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }] });
    const results = await Promise.allSettled(Array.from({ length: 3 }, lock));
    expect(rejectedOf(results)).toEqual([]);
    const outcomes = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    expect(new Set(outcomes.map((outcome) => JSON.stringify(outcome))).size).toBe(1);
    expect(outcomes[0]!.billsLocked).toBe(1);
    expect(await audits(f.draw.id, "LOCK")).toBe(1);
  });

  test("ลบงวดพร้อมกันหลายครั้ง ทุกคำขอได้ผลเดียวกัน ไม่มีใครได้ error ของฐานข้อมูล", async () => {
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }] });
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => deleteDrawPermanently(f.actors.OWNER, f.draw.id)));
    expect(rejectedOf(results)).toEqual([]);
    const outcomes = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    expect(new Set(outcomes.map((outcome) => outcome.billsDeleted))).toEqual(new Set([1]));
    expect(await audits(f.draw.id, "DELETE")).toBe(1);
  });
});

describe("บันทึกจ่ายค่าคอม", () => {
  async function monthWithSettlement() {
    await settledDraw();
    return commissionDrawDateKey(f.draw.drawDate ?? f.draw.cutoffAt).slice(0, 7);
  }
  const mark = (month: string) => markAgentCommissionPaid(f.actors.OWNER, { agentId: f.agents.agent1.id, month });

  test("กดจ่ายซ้ำโดยยอดไม่เปลี่ยน ไม่เขียนเวลาจ่ายทับ และไม่เขียน audit ซ้ำ", async () => {
    const month = await monthWithSettlement();
    const first = await mark(month);
    const second = await mark(month);
    expect(second.paidAt).toEqual(first.paidAt);
    expect(second.id).toBe(first.id);
    expect(await prisma.auditEvent.count({ where: { entityType: "AgentCommissionPayment" } })).toBe(1);
  });

  test("กดจ่ายพร้อมกันครั้งแรก บันทึก CREATE ครั้งเดียว", async () => {
    const month = await monthWithSettlement();
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => mark(month)));
    expect(rejectedOf(results)).toEqual([]);
    expect(await prisma.agentCommissionPayment.count()).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityType: "AgentCommissionPayment" } })).toBe(1);
  });
});
