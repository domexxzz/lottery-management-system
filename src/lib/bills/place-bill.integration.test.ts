import { beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { addBillItemBeforeCutoff, deleteBillItemBeforeCutoff, listBetBills, placeBill, recentCustomerNames, restoreDeletedBill, softDeleteBillBeforeCutoff, updateBillBeforeCutoff, updateBillItemBeforeCutoff } from "./service";
import { addRestriction, removeRestriction } from "@/lib/draws/restrictions";
import { BillItemsRejectedError } from "@/lib/errors";
import { lockDrawManually } from "@/lib/draws/service";
import { enterResult } from "@/lib/results/service";
import { approveSettlement, calculateSettlement } from "@/lib/settlement/service";
import { moneyDecimal, rateDecimal } from "@/lib/money";

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

describe("หน้าแทงเลข: placeBill", () => {
  test("สร้างและยืนยันโพยในขั้นตอนเดียว พร้อมเลขโพยและ snapshot อัตราจ่าย", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "พี่ก็อต",
      items: [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "483", stake: "50" },
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "438", stake: "50" },
      ],
    });

    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(bill.status).toBe("CONFIRMED");
    expect(bill.billNumber).toBe(placed.billNumber);
    expect(bill.drawSequence).toBe(1);
    expect(placed.drawSequence).toBe(1);
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("100.00");
    expect(bill.items.every((item) => rateDecimal(item.payoutRateSnapshot).equals(rateDecimal(f.prizeTypes.threeTop.payoutRate)))).toBe(true);

    const audits = await prisma.auditEvent.findMany({ where: { entityId: bill.id }, select: { action: true } });
    expect(audits.map((audit) => audit.action).sort()).toEqual(["CONFIRM", "CREATE"]);
  });

  test("เลขบิลนับต่อราย Agent และเริ่มที่ 1 ใหม่ทุกงวด", async () => {
    const item = [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }];
    const first = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า 1", items: item });
    const second = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า 2", items: item });
    const otherDraw = await prisma.draw.create({
      data: {
        organizationId: f.org.id,
        name: "งวดใหม่",
        opensAt: new Date(Date.now() - 60_000),
        cutoffAt: new Date(Date.now() + 86_400_000),
      },
    });
    const continued = await placeBill(f.actors.AGENT1, { drawId: otherDraw.id, title: "ลูกค้า 3", items: item });
    const otherAgent = await placeBill(f.actors.AGENT2, { drawId: otherDraw.id, title: "ลูกค้า 4", items: item });

    expect([first.drawSequence, second.drawSequence, continued.drawSequence, otherAgent.drawSequence]).toEqual([1, 2, 1, 1]);
    expect(first.billNumber).toMatch(/^A00101\d{6}0001-/);
    expect(second.billNumber).toMatch(/^A00101\d{6}0002-/);
    expect(continued.billNumber).toMatch(/^A00101\d{6}0001-/);
    expect(otherAgent.billNumber).toMatch(/^A00201\d{6}0001-/);
  });

  test("ข้อใดไม่ผ่าน rollback ทั้งหมด ไม่มีบิลร่างค้าง", async () => {
    await expect(placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "12", stake: "10" }],
    })).rejects.toThrow(/3 หลัก/);
    expect(await prisma.bill.count()).toBe(0);
  });

  test("ปฏิเสธเมื่อเลยเวลาปิดรับ", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { cutoffAt: new Date(Date.now() - 1000) } });
    await expect(placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    })).rejects.toThrow(/หมดเวลาการเดิมพัน/);
  });
});

describe("กันบิลซ้ำและเลขที่ถูกปฏิเสธตอนยืนยัน", () => {
  const key = "0123456789abcdef0123456789abcdef";

  test("ส่งซ้ำด้วยรหัสเดิมได้บิลเดิม ไม่สร้างบิลใหม่และไม่กินเลขบิล", async () => {
    const input = {
      drawId: f.draw.id,
      title: "ลูกค้ากดซ้ำ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
      submissionKey: key,
    };
    const first = await placeBill(f.actors.AGENT1, input);
    const again = await placeBill(f.actors.AGENT1, input);

    expect(again.billId).toBe(first.billId);
    expect(again.duplicate).toBe(true);
    expect(await prisma.bill.count()).toBe(1);
    const next = await placeBill(f.actors.AGENT1, { ...input, submissionKey: undefined });
    expect(next.drawSequence).toBe(2);
  });

  test("สองคำขอพร้อมกันด้วยรหัสเดิมได้บิลเดียว", async () => {
    const input = {
      drawId: f.draw.id,
      title: "ลูกค้าเน็ตช้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "10" }],
      submissionKey: key,
    };
    const [a, b] = await Promise.all([placeBill(f.actors.AGENT1, input), placeBill(f.actors.AGENT1, input)]);

    expect(a.billId).toBe(b.billId);
    expect(await prisma.bill.count()).toBe(1);
  });

  test("รหัสของผู้ใช้อื่นใช้ซ้ำไม่ได้ และไม่คืนบิลของคนอื่น", async () => {
    const items = [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "789", stake: "10" }];
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้า", items, submissionKey: key });
    await expect(placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ลูกค้า", items, submissionKey: key }))
      .rejects.toThrow(/คำขอนี้ถูกใช้ไปแล้ว/);
  });

  test("เลขเต็มระหว่างกรอก: บอกประเภทและเลขที่ถูกปฏิเสธ และไม่สร้างบิล", async () => {
    await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "999", kind: "CLOSED" });
    const error = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "111", stake: "10" },
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "999", stake: "10" },
      ],
      submissionKey: key,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BillItemsRejectedError);
    expect((error as BillItemsRejectedError).rejected).toEqual([
      expect.objectContaining({ prizeTypeId: f.prizeTypes.threeTop.id, number: "999" }),
    ]);
    expect(await prisma.bill.count()).toBe(0);

    // ลบเลขที่ถูกปฏิเสธแล้วส่งใหม่ด้วยรหัสเดิมได้ เพราะรอบแรก rollback ไปแล้ว
    const retried = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "111", stake: "10" }],
      submissionKey: key,
    });
    expect(retried.duplicate).toBeUndefined();
  });
});

describe("แก้ไขและลบบิลก่อนปิดรับ", () => {
  test("เพิ่มรายการเข้าบิลเดิมและคำนวณยอดใหม่ทันที", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id, title: "บิลเพิ่มรายการ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await addBillItemBeforeCutoff(f.actors.AGENT1, placed.billId, {
      prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "25", quantity: 1,
    });
    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(bill.items.map((item) => item.number).sort()).toEqual(["123", "456"]);
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("35.00");
    expect(await prisma.auditEvent.findFirst({ where: { entityId: placed.billId, reason: "เพิ่มรายการเลข 456 เข้าบิล" } })).not.toBeNull();
  });

  test("Owner ดึงบิลที่ลบกลับมาและนำยอดกลับเข้าการคำนวณ", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id, title: "บิลดึงกลับ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "789", stake: "40" }],
    });
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, placed.billId);
    // หลังลบ บิลอื่นอาจใช้วงเงิน/เพดานไปแล้ว Owner ยังต้องดึงข้อมูลเดิมกลับได้
    await prisma.agent.update({ where: { id: f.agents.agent1.id }, data: { creditLimit: 100n } });
    await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: 100n } });
    await restoreDeletedBill(f.actors.OWNER, placed.billId);
    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId } });
    expect(bill.status).toBe("CONFIRMED");
    expect(bill.cancelledAt).toBeNull();
    expect(bill.cancelledById).toBeNull();
    expect(await prisma.auditEvent.findFirst({ where: { entityId: placed.billId, reason: "Owner ดึงบิลที่ลบกลับมา" } })).not.toBeNull();
  });

  test("Owner ดึงบิลกลับหลังปิดงวด แล้วระบบคำนวณ Settlement ใหม่และปิดบัญชีกลับ", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id, title: "บิลปิดงวดแล้ว",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "40" }],
    });
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, placed.billId);
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, value: "999" });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await approveSettlement(f.actors.OWNER, f.draw.id);

    await restoreDeletedBill(f.actors.OWNER, placed.billId);

    const [bill, draw, settlement, restoreAudit] = await Promise.all([
      prisma.bill.findUniqueOrThrow({ where: { id: placed.billId } }),
      prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } }),
      prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id, agentId: f.agents.agent1.id } }),
      prisma.auditEvent.findFirstOrThrow({ where: { entityId: placed.billId, reason: "Owner ดึงบิลที่ลบกลับมา" }, include: { actor: true } }),
    ]);
    expect(bill.status).toBe("SETTLED");
    expect(draw.status).toBe("CLOSED");
    expect(moneyDecimal(settlement.gross).toFixed(2)).toBe("40.00");
    expect(restoreAudit.actor?.displayName).toBe(f.actors.OWNER.displayName);
    expect(restoreAudit.createdAt).toBeInstanceOf(Date);
  });

  test("แก้และลบเฉพาะรายการจากการ์ด พร้อมคำนวณยอดบิลใหม่", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "จัดการทีละการ์ด",
      items: [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" },
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "20" },
      ],
    });
    const original = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: { orderBy: { createdAt: "asc" } } } });
    await updateBillItemBeforeCutoff(f.actors.AGENT1, placed.billId, original.items[0]!.id, { number: "789", stake: "15" });
    const afterEdit = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    await deleteBillItemBeforeCutoff(f.actors.AGENT1, placed.billId, afterEdit.items.find((item) => item.number === "456")!.id);
    const updated = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(updated.items.map((item) => [item.number, Number(moneyDecimal(item.stake))])).toEqual([["789", 15]]);
    expect(Number(moneyDecimal(updated.totalStake))).toBe(15);
    await expect(deleteBillItemBeforeCutoff(f.actors.AGENT1, placed.billId, updated.items[0]!.id)).rejects.toThrow(/รายการสุดท้าย/);
  });

  test("Agent แก้เลขและยอดเดิมพันของบิลตนเองได้ทันที พร้อม Audit ก่อนและหลัง", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้าเดิม",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });

    await updateBillBeforeCutoff(f.actors.AGENT1, placed.billId, {
      title: "ลูกค้าแก้แล้ว",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "25" }],
    });

    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(bill.title).toBe("ลูกค้าแก้แล้ว");
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("25.00");
    expect(bill.items).toHaveLength(1);
    expect(bill.items[0]?.number).toBe("456");
    expect(moneyDecimal(bill.items[0]?.stake).toFixed(2)).toBe("25.00");
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: placed.billId, action: "UPDATE" }, orderBy: { createdAt: "desc" } });
    expect(audit.actorId).toBe(f.actors.AGENT1.userId);
    expect(audit.before).toMatchObject({ title: "ลูกค้าเดิม", items: [{ number: "123", stake: "10.00" }] });
    expect(audit.after).toMatchObject({ title: "ลูกค้าแก้แล้ว", items: [{ number: "456", stake: "25.00" }] });
  });

  test("Agent แก้หรือลบบิลของ Agent อื่นไม่ได้", async () => {
    const placed = await placeBill(f.actors.AGENT2, {
      drawId: f.draw.id,
      title: "ของ Agent 2",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await expect(updateBillBeforeCutoff(f.actors.AGENT1, placed.billId, {
      title: "แอบแก้",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "10" }],
    })).rejects.toThrow(/ไม่พบบิล/);
    await expect(softDeleteBillBeforeCutoff(f.actors.AGENT1, placed.billId)).rejects.toThrow(/ไม่พบบิล/);
  });

  test("ลบบิลแบบเก็บประวัติ: รายการเลขยังอยู่ แต่สถานะ CANCELLED และไม่รวมยอด", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "บิลที่จะลบ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, placed.billId);

    const bill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(bill.status).toBe("CANCELLED");
    expect(bill.cancelReason).toBe("ลบบิลก่อนปิดรับ");
    expect(bill.cancelledById).toBe(f.actors.ADMIN.userId);
    expect(bill.items).toHaveLength(1);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: placed.billId, action: "DELETE" } });
    expect(audit.after).toMatchObject({ status: "CANCELLED", excludedFromCalculation: true });
    const pending = await listBetBills(f.actors.ADMIN, { tab: "PENDING" });
    expect(pending.bills).toHaveLength(0);
    const active = await listBetBills(f.actors.ADMIN, { tab: "ALL" });
    expect(active.bills).toHaveLength(0);
    expect(active.counts.ALL).toBe(0);
    expect(active.counts.CANCELLED).toBe(1);
    expect(active.totals.stake.toFixed(2)).toBe("0.00");
    expect(active.sequence.highest).toBe(placed.drawSequence);
    const deleted = await listBetBills(f.actors.ADMIN, { tab: "CANCELLED" });
    expect(deleted.bills.map((row) => row.id)).toEqual([placed.billId]);
  });

  test("หลังปิดรับ Agent แก้/ลบไม่ได้ แต่ Admin/Owner ทำได้ก่อนกรอกผล", async () => {
    const forEdit = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ให้ Admin แก้",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    const forDelete = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ให้ Owner ลบ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "789", stake: "10" }],
    });
    await lockDrawManually(f.actors.ADMIN, f.draw.id);

    await expect(updateBillBeforeCutoff(f.actors.AGENT1, forEdit.billId, {
      title: "Agent แก้ไม่ได้",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "10" }],
    })).rejects.toThrow(/แก้ไขไม่ได้|ยังเปิดรับ/);
    await expect(softDeleteBillBeforeCutoff(f.actors.AGENT1, forDelete.billId)).rejects.toThrow(/ลบไม่ได้|ยังเปิดรับ/);

    await updateBillBeforeCutoff(f.actors.ADMIN, forEdit.billId, {
      title: "Admin แก้หลังปิดรับ",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "25" }],
    });
    await softDeleteBillBeforeCutoff(f.actors.OWNER, forDelete.billId);

    const edited = await prisma.bill.findUniqueOrThrow({ where: { id: forEdit.billId }, include: { items: true } });
    const deleted = await prisma.bill.findUniqueOrThrow({ where: { id: forDelete.billId } });
    expect(edited.status).toBe("LOCKED");
    expect(edited.title).toBe("Admin แก้หลังปิดรับ");
    expect(edited.items[0]?.number).toBe("456");
    expect(deleted.status).toBe("CANCELLED");
    expect(deleted.cancelReason).toMatch(/ผู้ดูแลลบบิลหลังปิดรับ/);
  });

  test("Admin/Owner แก้หรือลบบิลไม่ได้เมื่อเริ่มกรอกผลแล้ว", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "มีผลแล้ว",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await prisma.draw.update({ where: { id: f.draw.id }, data: { status: "RESULT_PENDING" } });
    await expect(updateBillBeforeCutoff(f.actors.ADMIN, placed.billId, {
      title: "แก้ไม่ได้",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "10" }],
    })).rejects.toThrow(/ก่อนกรอกผล/);
    await expect(softDeleteBillBeforeCutoff(f.actors.OWNER, placed.billId)).rejects.toThrow(/ก่อนกรอกผล/);
  });
});

describe("เลขเต็มและเลขอั้น", () => {
  test("เลขเต็มปิดรับ ส่วนเลขอั้น snapshot ครึ่งหนึ่งของอัตราปกติ", async () => {
    await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "999", kind: "CLOSED" });
    await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "123", kind: "REDUCED_RATE" });

    await expect(placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "999", stake: "10" }],
    })).rejects.toThrow(/เลขเต็ม/);

    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" },
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "124", stake: "10" },
      ],
    });
    const items = await prisma.billItem.findMany({ where: { billId: placed.billId }, orderBy: { number: "asc" } });
    expect(rateDecimal(items[0]?.payoutRateSnapshot).toFixed(0)).toBe("450");
    expect(rateDecimal(items[1]?.payoutRateSnapshot).equals(rateDecimal(f.prizeTypes.threeTop.payoutRate))).toBe(true);
  });

  test("เลขเต็มของรางวัลโต๊ดครอบคลุมเลขสลับหลัก", async () => {
    await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTod.id, number: "321", kind: "CLOSED" });
    await expect(placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTod.id, number: "213", stake: "10" }],
    })).rejects.toThrow(/เลขเต็ม/);
  });

  test("กำหนดเลขอั้นภายหลังแล้วปรับอัตราของบิลเดิมที่ยังไม่ตรวจผล", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "บิลก่อนประกาศเลขอั้น",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });

    await addRestriction(f.actors.ADMIN, {
      drawId: f.draw.id,
      prizeTypeId: f.prizeTypes.threeTop.id,
      number: "123",
      kind: "REDUCED_RATE",
    });

    const item = await prisma.billItem.findFirstOrThrow({ where: { billId: placed.billId } });
    expect(rateDecimal(item.payoutRateSnapshot).equals(rateDecimal(f.prizeTypes.threeTop.payoutRate).dividedBy(2))).toBe(true);
  });

  test("เลขอั้นโต๊ดที่ประกาศภายหลังปรับบิลเดิมทุกลำดับของเลขชุดเดียวกัน", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "โต๊ดก่อนประกาศ",
      items: [{ prizeTypeId: f.prizeTypes.threeTod.id, number: "213", stake: "10" }],
    });

    await addRestriction(f.actors.ADMIN, {
      drawId: f.draw.id,
      prizeTypeId: f.prizeTypes.threeTod.id,
      number: "123",
      kind: "REDUCED_RATE",
    });

    const item = await prisma.billItem.findFirstOrThrow({ where: { billId: placed.billId } });
    expect(rateDecimal(item.payoutRateSnapshot).equals(rateDecimal(f.prizeTypes.threeTod.payoutRate).dividedBy(2))).toBe(true);
  });

  test("Agent ตั้งเลขเต็มหรือเลขอั้นไม่ได้", async () => {
    await expect(addRestriction(f.actors.AGENT1, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "111", kind: "CLOSED" }))
      .rejects.toThrow();
    await expect(addRestriction(f.actors.AGENT1, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "111", kind: "REDUCED_RATE" }))
      .rejects.toThrow();
  });

  test("ยกเลิกเลขเต็มแล้วแทงได้อีก", async () => {
    await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "555", kind: "CLOSED" });
    const row = await prisma.restrictedNumber.findFirstOrThrow();
    await removeRestriction(f.actors.ADMIN, row.id);
    await expect(placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ลูกค้า",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "555", stake: "10" }],
    })).resolves.toMatchObject({ billNumber: expect.any(String) });
  });
});

describe("รายการโพยของ Agent", () => {
  test("แยกแท็บตามสถานะ และ Agent เห็นเฉพาะโพยของตัวเอง", async () => {
    const mine = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ของฉัน",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await placeBill(f.actors.AGENT2, {
      drawId: f.draw.id,
      title: "ของคนอื่น",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    await prisma.bill.update({ where: { id: mine.billId }, data: { status: "SETTLED", totalPayout: 0 } });

    const all = await listBetBills(f.actors.AGENT1, { tab: "ALL" });
    expect(all.bills.map((bill) => bill.title)).toEqual(["ของฉัน"]);
    expect(all.counts).toEqual({ ALL: 1, PENDING: 0, WON: 0, LOST: 1, CANCELLED: 0 });

    await prisma.bill.update({ where: { id: mine.billId }, data: { totalPayout: 900 } });
    const won = await listBetBills(f.actors.AGENT1, { tab: "WON" });
    expect(won.bills).toHaveLength(1);
    expect(won.counts.LOST).toBe(0);
  });
});

describe("ประวัติรายการแบบแบ่งหน้า", () => {
  test("ดึงเฉพาะแถวของหน้าที่ขอ และหน้าที่เกินจะถูกปัดกลับหน้าสุดท้าย", async () => {
    for (let index = 0; index < 3; index += 1) {
      await placeBill(f.actors.AGENT1, {
        drawId: f.draw.id,
        title: `ลูกค้า ${index}`,
        items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: `12${index}`, stake: "10" }],
      });
    }

    const first = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 1, pageSize: 2 });
    expect(first.bills).toHaveLength(2);
    expect(first.pageCount).toBe(2);
    expect(first.total).toBe(3);
    expect(first.totals.stake.toFixed(2)).toBe("30.00");

    const beyond = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 9, pageSize: 2 });
    expect(beyond.page).toBe(2);
    expect(beyond.bills).toHaveLength(1);

    expect(await recentCustomerNames(f.actors.AGENT1, f.actors.AGENT1.agentId!)).toEqual(["ลูกค้า 2", "ลูกค้า 1", "ลูกค้า 0"]);
  });

  test("Agent กรองด้วย agentId ของคนอื่นไม่ได้", async () => {
    await placeBill(f.actors.AGENT2, {
      drawId: f.draw.id,
      title: "ของคนอื่น",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", agentId: f.actors.AGENT2.agentId! });
    expect(result.total).toBe(0);
  });
});
