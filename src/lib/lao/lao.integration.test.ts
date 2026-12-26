import { beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { deleteBillItemBeforeCutoff, placeBill, updateBillBeforeCutoff } from "@/lib/bills/service";
import { lockDrawManually, lockDueDraws } from "@/lib/draws/service";
import { toBangkokDateTimeLocal } from "@/lib/draws/schedule";
import { approveSettlement, calculateSettlement } from "@/lib/settlement/service";
import { LAO_PRIZE_TYPES } from "./rules";
import { createLaoDraws, enterLaoResult, removeCapOverride, setCapOverride } from "./service";
import { moneyDecimal, moneyDecimalOrNull, toRateE4, toSatang } from "@/lib/money";

let f: Fixtures;
let lao: { id: string };
let laoSet: { id: string };
let pt: Record<number, string>;

/** วันจันทร์–ศุกร์ถัดไป (ในอนาคตเสมอ) รูปแบบ YYYY-MM-DD */
function nextWeekday(offsetDays = 0): string {
  const date = new Date(Date.now() + (7 + offsetDays) * 86_400_000);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

beforeEach(async () => {
  f = await freshFixtures();
  for (const prize of LAO_PRIZE_TYPES) {
    await prisma.prizeType.create({
      data: {
        organizationId: f.org.id,
        code: prize.code,
        name: prize.name,
        digits: prize.digits,
        matchRule: prize.matchRule,
        lotteryType: prize.lotteryType,
        payoutRate: toRateE4(new Prisma.Decimal(prize.payoutRate)),
        isActive: prize.isActive,
      },
    });
  }
  pt = Object.fromEntries((await prisma.prizeType.findMany({ where: { organizationId: f.org.id, code: { gte: 100 } } })).map((row) => [row.code, row.id]));
  const { drawIds } = await createLaoDraws(f.actors.ADMIN, {
    drawDate: nextWeekday(),
    opensAt: toBangkokDateTimeLocal(new Date(Date.now() - 3_600_000)),
    cutoffAt: toBangkokDateTimeLocal(new Date(Date.now() + 3_600_000)),
    lotteryTypes: ["LAO", "LAO_SET"],
  });
  lao = { id: drawIds[0]! };
  laoSet = { id: drawIds[1]! };
});

const bet = (code: number, number: string, stake: string, quantity = 1) => ({ prizeTypeId: pt[code]!, number, stake, quantity });

async function settleLaoSet(title: string, items: ReturnType<typeof bet>[], result: string) {
  const placed = await placeBill(f.actors.AGENT1, { drawId: laoSet.id, title, items });
  await lockDrawManually(f.actors.ADMIN, laoSet.id);
  await enterLaoResult(f.actors.ADMIN, laoSet.id, result);
  const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
  const bill = await prisma.bill.findUniqueOrThrow({
    where: { id: placed.billId },
    include: {
      items: {
        orderBy: [{ number: "asc" }, { packagePrice: "asc" }],
        include: { winningPrizes: { orderBy: [{ isPaid: "desc" }, { payout: "desc" }] } },
      },
    },
  });
  return { placed, preview: preview!, bill };
}

describe("สร้างงวดหวยลาว", () => {
  test("สร้างหวยลาวและหวยลาวชุดของวันเดียวกัน สร้างซ้ำไม่ได้ วันอื่นและเวลาออกผลแก้ได้", async () => {
    const draws = await prisma.draw.findMany({ where: { id: { in: [lao.id, laoSet.id] } }, orderBy: { lotteryType: "asc" } });
    expect(draws.map((draw) => draw.lotteryType)).toEqual(["LAO", "LAO_SET"]);
    expect(draws[0]!.laoFamilyId).toBeTruthy();
    expect(draws[1]!.laoFamilyId).toBe(draws[0]!.laoFamilyId);
    expect(draws[0]!.name).toMatch(/^หวยลาว /);
    expect(draws[1]!.name).toMatch(/^หวยลาวชุด /);
    const sameDay = draws[0]!.drawDate!.toISOString().slice(0, 10);
    // สร้างซ้ำวันเดียวกันได้ ระบบแจ้งว่าเป็นงวดซ้ำ
    const again = await createLaoDraws(f.actors.ADMIN, { drawDate: sameDay, opensAt: `${sameDay}T10:00`, cutoffAt: `${sameDay}T20:00`, lotteryTypes: ["LAO"] });
    expect(again.duplicates).toEqual(["หวยลาว"]);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: again.drawIds[0]! } })).laoFamilyId).toBeNull();
    expect(await prisma.draw.count({ where: { drawDate: draws[0]!.drawDate, lotteryType: "LAO" } })).toBe(2);
    // ค่าเริ่มต้นออกผล 20:30 น. ของวันงวด
    expect(draws[0]!.resultAt?.toISOString().slice(11, 16)).toBe("13:30");
    // วันเสาร์ก็สร้างได้ (เลื่อนวัน) และแก้เวลาออกผลได้
    const weekend = await createLaoDraws(f.actors.ADMIN, { drawDate: "2026-11-21", opensAt: "2026-11-21T10:00", cutoffAt: "2026-11-21T20:00", resultAt: "2026-11-21T21:15", lotteryTypes: ["LAO"] });
    const saturday = await prisma.draw.findUniqueOrThrow({ where: { id: weekend.drawIds[0]! } });
    expect(saturday.resultAt?.toISOString()).toBe("2026-11-21T14:15:00.000Z");
    // เปิดรับ ปิดรับ และออกผลไม่ผูกลำดับกัน (DECISION_LOG T-19)
    const free = await createLaoDraws(f.actors.ADMIN, { drawDate: "2026-11-23", opensAt: "2026-11-24T10:00", cutoffAt: "2026-11-23T20:00", resultAt: "2026-11-23T19:00", lotteryTypes: ["LAO"] });
    const freeDraw = await prisma.draw.findUniqueOrThrow({ where: { id: free.drawIds[0]! } });
    expect(freeDraw.opensAt.toISOString()).toBe("2026-11-24T03:00:00.000Z");
    expect(freeDraw.cutoffAt.toISOString()).toBe("2026-11-23T13:00:00.000Z");
    expect(freeDraw.resultAt?.toISOString()).toBe("2026-11-23T12:00:00.000Z");
    await expect(createLaoDraws(f.actors.AGENT1, { drawDate: nextWeekday(7), opensAt: "2030-01-01T10:00", cutoffAt: "2030-01-01T20:00", lotteryTypes: ["LAO"] }))
      .rejects.toThrow();
  });

  test("งานปิดรับอัตโนมัติปิดคู่งวดพร้อมกันเพียงครั้งเดียว", async () => {
    const outcome = await lockDueDraws(new Date(Date.now() + 2 * 3_600_000));
    const statuses = await prisma.draw.findMany({
      where: { id: { in: [lao.id, laoSet.id] } },
      select: { status: true },
    });
    expect(statuses.map((draw) => draw.status).sort()).toEqual(["LOCKED", "LOCKED"]);
    expect(outcome.locked.filter((row) => row.drawName.includes("หวยลาว")).length).toBe(1);
    expect(outcome.failed).toEqual([]);
  });
});

describe("รับบิลหวยลาว", () => {
  test("หวยลาวแทงได้ทุกเลข แต่ใช้รางวัลหวยไทยในงวดหวยลาวไม่ได้ และเลขบิลมีรหัสหวยลาว", async () => {
    const placed = await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ก", items: [bet(101, "123", "10"), bet(104, "99", "5")] });
    expect(placed.billNumber).toMatch(/^A00102\d{6}0001-/);
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ข", items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }] }))
      .rejects.toThrow(/ไม่พบประเภทรางวัล|ประเภทรางวัล/);
  });

  test("หวยลาวชุดแทงเลขชุด 4 หลักได้เพียงประเภทเดียว แต่ซื้อชุด 30/60/120 ในบิลเดียวได้", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "ก",
      items: [
        bet(201, "1234", "30"), bet(201, "1234", "60"), bet(201, "1234", "120"),
      ],
    });
    expect(placed.billNumber).toMatch(/^A00103\d{6}0001-/);
    const packageItems = await prisma.billItem.findMany({ where: { billId: placed.billId, prizeTypeId: pt[201] }, orderBy: { stake: "asc" } });
    expect(packageItems.map((item) => [moneyDecimalOrNull(item.packagePrice)?.toFixed(0), item.quantity, moneyDecimal(item.stake).toFixed(0)])).toEqual([["30", 1, "30"], ["60", 1, "60"], ["120", 1, "120"]]);
    await expect(placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "ประเภทเดิม", items: [bet(202, "123", "5")] }))
      .rejects.toThrow(/ประเภทรางวัล/);
    await expect(placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "โต๊ดแยกไม่ได้แล้ว", items: [bet(203, "2143", "60")] }))
      .rejects.toThrow(/ประเภทรางวัล/);
    await expect(placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "ราคาอื่น", items: [bet(201, "9999", "50")] }))
      .rejects.toThrow(/30 \/ 60 \/ 120/);
    // รางวัลของหวยลาว (101) ใช้ในงวดหวยลาวชุดไม่ได้ และกลับกัน
    await expect(placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "ข", items: [bet(101, "123", "5")] })).rejects.toThrow(/ประเภทรางวัล/);
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ค", items: [bet(201, "1234", "5")] })).rejects.toThrow(/ประเภทรางวัล/);
  });

  test("หวยลาวชุดเปิดใช้แค่รหัส 201", async () => {
    const activeCodes = (await prisma.prizeType.findMany({
      where: { organizationId: f.org.id, lotteryType: "LAO_SET", isActive: true },
      orderBy: { code: "asc" },
      select: { code: true },
    })).map((row) => row.code);
    expect(activeCodes).toEqual([201]);
  });

  test("หวยลาวชุดแก้เลขได้ แต่เปลี่ยนประเภทชุด 30/60/120 หรือประเภทเลขชุดไม่ได้", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "ชุด 30",
      items: [bet(201, "1234", "30")],
    });
    await updateBillBeforeCutoff(f.actors.AGENT1, placed.billId, {
      title: "ชุด 30 แก้เลข",
      items: [bet(201, "4321", "30")],
    });
    await expect(updateBillBeforeCutoff(f.actors.AGENT1, placed.billId, {
      title: "พยายามเปลี่ยนเป็นชุด 60",
      items: [bet(201, "4321", "60")],
    })).rejects.toThrow(/ประเภทชุด 30\/60\/120/);
    await expect(updateBillBeforeCutoff(f.actors.AGENT1, placed.billId, {
      title: "พยายามเปลี่ยนเป็นโต๊ด",
      items: [bet(203, "4321", "30")],
    })).rejects.toThrow(/ประเภทตรง\/โต๊ดแก้ไม่ได้/);
  });

  test("Owner แก้เลข ราคาชุด และจำนวนชุดได้หลังปิดบัญชี แล้วระบบคำนวณและปิดบัญชีใหม่", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "Owner แก้หลังปิดงวด",
      items: [bet(201, "1234", "60")],
    });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561234");
    await calculateSettlement(f.actors.ADMIN, laoSet.id);
    await approveSettlement(f.actors.OWNER, laoSet.id);

    await updateBillBeforeCutoff(f.actors.OWNER, placed.billId, {
      title: "Owner แก้ครบทุกช่อง",
      items: [bet(201, "9999", "120", 2)],
    });

    const [bill, draw, audit] = await Promise.all([
      prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } }),
      prisma.draw.findUniqueOrThrow({ where: { id: laoSet.id } }),
      prisma.auditEvent.findFirst({ where: { entityId: placed.billId, reason: "Owner แก้ไขบิลหลังปิดงวดและคำนวณผลใหม่" } }),
    ]);
    expect(draw.status).toBe("CLOSED");
    expect(bill.status).toBe("SETTLED");
    expect(bill.title).toBe("Owner แก้ครบทุกช่อง");
    expect(bill.items.map((item) => [item.number, Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.stake))]))
      .toEqual([["9999", 120, 2, 240]]);
    expect(audit).not.toBeNull();
  });

  test("หวยลาวชุดลบเฉพาะรายการจากการ์ดได้ โดยไม่ถูกมองว่าเปลี่ยนราคาชุด", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "ลบรายการเดียว",
      items: [bet(201, "0751", "120", 5), bet(201, "1234", "60", 2)],
    });
    const before = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    const removed = before.items.find((item) => item.number === "0751")!;
    await deleteBillItemBeforeCutoff(f.actors.AGENT1, placed.billId, removed.id);
    const after = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId }, include: { items: true } });
    expect(after.items.map((item) => [item.number, Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.stake))]))
      .toEqual([["1234", 60, 2, 120]]);
    expect(Number(moneyDecimal(after.totalStake))).toBe(120);
  });

  test("เพดาน 2,000 แยกตามประเภท และ Owner ตั้งเพดานเฉพาะเลขได้ (Admin ตั้งไม่ได้)", async () => {
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ก", items: [bet(101, "441", "1000")] });
    await placeBill(f.actors.AGENT2, { drawId: lao.id, title: "ข", items: [bet(101, "441", "1000")] });
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ค", items: [bet(101, "441", "5")] })).rejects.toThrow(/เลขเต็ม/);
    // คนละประเภท (3 ตัวโต๊ด) ยังแทงได้ และเลขสลับของ 3 ตัวตรงเป็นคนละเลข
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ง", items: [bet(102, "441", "5"), bet(101, "414", "5")] });

    await expect(setCapOverride(f.actors.ADMIN, { drawId: lao.id, prizeTypeId: pt[101]!, number: "441", cap: "3000" })).rejects.toThrow();
    await setCapOverride(f.actors.OWNER, { drawId: lao.id, prizeTypeId: pt[101]!, number: "441", cap: "3000" });
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "จ", items: [bet(101, "441", "1000")] });
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ฉ", items: [bet(101, "441", "5")] })).rejects.toThrow(/เลขเต็ม/);

    // ลดเพดานเฉพาะเลขลงได้ด้วย
    await setCapOverride(f.actors.OWNER, { drawId: lao.id, prizeTypeId: pt[103]!, number: "41", cap: "10" });
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ช", items: [bet(103, "41", "20")] })).rejects.toThrow(/รับได้อีก 10 บาท/);
    const override = await prisma.numberCapOverride.findFirstOrThrow({ where: { drawId: lao.id, number: "41" } });
    await removeCapOverride(f.actors.OWNER, override.id);
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ซ", items: [bet(103, "41", "20")] });
  });
});

describe("ลงผล 489441 (งวด 17 พ.ย. 2569) และคำนวณเงิน", () => {
  test("ลงผลครั้งเดียวได้ทั้งสองงวด และเลขชุดเลือกจ่ายรางวัลสูงสุดต่อ Bet ID", async () => {
    await placeBill(f.actors.AGENT1, {
      drawId: lao.id,
      title: "หวยลาว",
      items: [bet(101, "441", "10"), bet(102, "144", "10"), bet(103, "41", "10"), bet(104, "94", "10"), bet(104, "41", "10")],
    });
    await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "หวยลาวชุด",
      items: [
        bet(201, "9441", "30"), // เข้าเงื่อนไขครบ 8 รางวัล เลือกจ่าย 4 ตัวตรง 25,500
        bet(201, "4194", "30"), // 4 ตัวโต๊ด 1,125
        bet(201, "0441", "30"), // 3 ตัวท้ายตรง 9,250
        bet(201, "0144", "30"), // 3 ตัวท้ายโต๊ด 925
        bet(201, "9442", "30"), // 3 ตัวหน้าตรง 1,425
        bet(201, "4942", "30"), // 3 ตัวหน้าโต๊ด 425
        bet(201, "9412", "30"), // 2 ตัวหน้า 350
        bet(201, "0041", "30"), // 2 ตัวหลัง 350
        bet(201, "1234", "30"), // ไม่ถูก
      ],
    });

    await lockDrawManually(f.actors.ADMIN, lao.id);
    expect((await prisma.draw.findMany({
      where: { id: { in: [lao.id, laoSet.id] } },
      orderBy: { id: "asc" },
      select: { status: true },
    })).map((draw) => draw.status)).toEqual(["LOCKED", "LOCKED"]);
    await expect(enterLaoResult(f.actors.ADMIN, lao.id, "48a441")).rejects.toThrow(/ตัวเลข/);
    const entered = await enterLaoResult(f.actors.ADMIN, lao.id, "489441");
    expect(entered.saved.map((row) => row.drawId).sort()).toEqual([lao.id, laoSet.id].sort());
    await expect(enterLaoResult(f.actors.ADMIN, laoSet.id, "489441")).rejects.toThrow(/มีผลแล้ว/);

    const results = await prisma.result.findMany({ where: { drawId: { in: [lao.id, laoSet.id] } }, include: { prizeType: { select: { code: true } } } });
    const valueOf = Object.fromEntries(results.map((row) => [row.prizeType.code, row.value]));
    expect(valueOf).toEqual({ 101: "441", 102: "441", 103: "41", 104: "94", 201: "9441" });
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: laoSet.id } })).officialNumber).toBe("489441");

    const [laoPreview] = await calculateSettlement(f.actors.ADMIN, lao.id);
    // 441×650 + โต๊ด 144×100 + 41×75 + 94×75 (ล่าง 41 ไม่ถูก)
    expect(laoPreview!.payout.toFixed(2)).toBe((10 * 650 + 10 * 100 + 10 * 75 + 10 * 75).toFixed(2));
    expect(laoPreview!.winningItems).toBe(4);

    const [setPreview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(setPreview!.payout.toFixed(2)).toBe("39350.00");
    expect(setPreview!.winningItems).toBe(8);
    expect(setPreview!.gross.toFixed(2)).toBe("270.00");
    const setItems = await prisma.billItem.findMany({
      where: { bill: { drawId: laoSet.id } },
      select: { number: true, payout: true, isWinner: true },
    });
    expect(Object.fromEntries(setItems.map((item) => [item.number, { payout: Number(moneyDecimal(item.payout)), isWinner: item.isWinner }]))).toEqual({
      "9441": { payout: 25_500, isWinner: true },
      "4194": { payout: 1_125, isWinner: true },
      "0441": { payout: 9_250, isWinner: true },
      "0144": { payout: 925, isWinner: true },
      "9442": { payout: 1_425, isWinner: true },
      "4942": { payout: 425, isWinner: true },
      "9412": { payout: 350, isWinner: true },
      "0041": { payout: 350, isWinner: true },
      "1234": { payout: 0, isWinner: false },
    });
    expect(await prisma.billItemWinningPrize.count({ where: { billItem: { bill: { drawId: laoSet.id } } } })).toBe(19);
    expect(await prisma.billItemWinningPrize.count({ where: { isPaid: true, billItem: { bill: { drawId: laoSet.id } } } })).toBe(8);
    expect(await prisma.billItemWinningPrize.count({ where: { isPaid: false, billItem: { bill: { drawId: laoSet.id } } } })).toBe(11);
  });

  test("Test A/H: เลข 1234 ชุด 30 ตรวจพบ 8 จ่ายสูงสุด 25,500 และคำนวณซ้ำไม่สร้าง ledger ซ้ำ", async () => {
    await placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "ก", items: [bet(201, "1234", "30")] });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561234");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("25500.00");
    expect(preview!.winningItems).toBe(1);
    const item = await prisma.billItem.findFirstOrThrow({ where: { bill: { drawId: laoSet.id } } });
    expect(moneyDecimal(item.payout).toFixed(2)).toBe("25500.00");
    expect(await prisma.billItemWinningPrize.count({ where: { billItemId: item.id } })).toBe(8);
    expect(await prisma.billItemWinningPrize.count({ where: { billItemId: item.id, isPaid: true } })).toBe(1);
    expect((await prisma.billItemWinningPrize.findFirstOrThrow({ where: { billItemId: item.id, isPaid: true } })).prizeKey).toBe("EXACT_4");
    const [recalculated] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(recalculated!.payout.toFixed(2)).toBe("25500.00");
    expect(await prisma.billItemWinningPrize.count({ where: { billItemId: item.id } })).toBe(8);
    expect(await prisma.billItemWinningPrize.count({ where: { billItemId: item.id, isPaid: true } })).toBe(1);
  });

  test("Test B/C/D: เลขเดียวกันชุด 30/60/120 เลือกจ่ายสูงสุดแยกครบทั้งสาม Bet ID", async () => {
    await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "สามราคาชุด",
      items: [bet(201, "9441", "30"), bet(201, "9441", "60"), bet(201, "9441", "120")],
    });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "489441");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("178500.00");
    expect(preview!.winningItems).toBe(3);
    const items = await prisma.billItem.findMany({ where: { bill: { drawId: laoSet.id } }, orderBy: { stake: "asc" }, select: { id: true, stake: true, payout: true } });
    expect(items.map((item) => [Number(moneyDecimal(item.stake)), Number(moneyDecimal(item.payout))])).toEqual([[30, 25_500], [60, 51_000], [120, 102_000]]);
    expect(await prisma.billItemWinningPrize.count({ where: { isPaid: true, billItem: { bill: { drawId: laoSet.id } } } })).toBe(3);
    expect(await prisma.billItemWinningPrize.count({ where: { billItem: { bill: { drawId: laoSet.id } } } })).toBe(24);
  });

  test("จำนวนชุด: คิดเงินและจ่ายรางวัลแยกตามราคา แล้วคูณจำนวนชุด", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "หลายราคาและจำนวนชุด",
      items: [bet(201, "1234", "30", 5), bet(201, "1234", "60", 4), bet(201, "1234", "120", 2)],
    });
    const bill = await prisma.bill.findUniqueOrThrow({
      where: { id: placed.billId },
      include: { items: { orderBy: { packagePrice: "asc" } } },
    });
    expect(moneyDecimal(bill.totalStake).toFixed(2)).toBe("630.00");
    expect(bill.items.map((item) => [Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.stake))]))
      .toEqual([[30, 5, 150], [60, 4, 240], [120, 2, 240]]);

    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561234");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("535500.00");
    expect(preview!.winningItems).toBe(3);
    const paid = await prisma.billItemWinningPrize.findMany({
      where: { isPaid: true, billItem: { billId: placed.billId } },
      orderBy: { payout: "asc" },
      select: { payout: true, billItem: { select: { packagePrice: true, quantity: true } } },
    });
    expect(paid.map((row) => [Number(moneyDecimal(row.billItem.packagePrice)), row.billItem.quantity, Number(moneyDecimal(row.payout))]))
      .toEqual([[30, 5, 127_500], [60, 4, 204_000], [120, 2, 204_000]]);
  });

  test("หวยลาวกดเลขเดิมซ้ำ: เก็บแยกรายการ จ่ายทุกรายการ และเพดานรวมทุกรายการ", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: lao.id,
      title: "กดซ้ำ",
      items: [bet(101, "441", "50"), bet(101, "441", "50"), bet(101, "441", "20"), bet(102, "144", "10"), bet(102, "441", "10")],
    });
    const single = await placeBill(f.actors.AGENT1, {
      drawId: lao.id,
      title: "แถวเดียวยอดเท่ากัน",
      items: [bet(101, "441", "120"), bet(102, "144", "20")],
    });
    expect(await prisma.billItem.count({ where: { billId: placed.billId } })).toBe(5);
    // แต่ละรายการไม่เกินเพดาน 2,000 แต่รวมกันเกิน ต้องไม่รับทั้งบิล
    await expect(placeBill(f.actors.AGENT1, { drawId: lao.id, title: "เกินเพดาน", items: [bet(101, "555", "1500"), bet(101, "555", "1500")] }))
      .rejects.toThrow(/เลขเต็ม/);
    expect(await prisma.bill.count({ where: { drawId: lao.id } })).toBe(2);

    await lockDrawManually(f.actors.ADMIN, lao.id);
    await enterLaoResult(f.actors.ADMIN, lao.id, "489441");
    await calculateSettlement(f.actors.ADMIN, lao.id);
    const payoutOf = async (billId: string) => moneyDecimal((await prisma.bill.findUniqueOrThrow({ where: { id: billId } })).totalPayout).toFixed(2);
    expect(Number(await payoutOf(placed.billId))).toBeGreaterThan(0);
    expect(await payoutOf(placed.billId)).toBe(await payoutOf(single.billId));
    expect(await prisma.billItem.count({ where: { billId: placed.billId, isWinner: true } })).toBe(5);
  });

  test("เลขและราคาชุดเดิมซื้อซ้ำ: เก็บ 2 Bet Records แต่รวม 6 ชุดตอนคำนวณ", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "ซื้อซ้ำราคาเดิม",
      items: [bet(201, "1234", "30", 5), bet(201, "1234", "30", 1)],
    });
    const before = await prisma.bill.findUniqueOrThrow({
      where: { id: placed.billId },
      include: { items: { orderBy: { createdAt: "asc" } } },
    });
    expect(before.items).toHaveLength(2);
    expect(before.items.map((item) => [item.id, item.quantity, Number(moneyDecimal(item.stake))]))
      .toEqual([[before.items[0]!.id, 5, 150], [before.items[1]!.id, 1, 30]]);
    expect(moneyDecimal(before.totalStake).toFixed(2)).toBe("180.00");

    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561342");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("6750.00");
    const after = await prisma.bill.findUniqueOrThrow({
      where: { id: placed.billId },
      include: { items: { orderBy: { createdAt: "asc" }, include: { winningPrizes: true } } },
    });
    expect(after.items).toHaveLength(2);
    expect(after.items.map((item) => [item.quantity, Number(moneyDecimal(item.payout))]))
      .toEqual([[5, 5_625], [1, 1_125]]);
    expect(after.items.every((item) => item.winningPrizes.filter((row) => row.isPaid).length === 1)).toBe(true);

    const ledgerCount = await prisma.billItemWinningPrize.count({ where: { billItem: { billId: placed.billId } } });
    await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(await prisma.billItemWinningPrize.count({ where: { billItem: { billId: placed.billId } } })).toBe(ledgerCount);
    expect(moneyDecimal((await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId } })).totalPayout).toFixed(2)).toBe("6750.00");
  });

  test("Test E/G: หลายเงื่อนไขเลือกยอดสูงสุด และถูกเฉพาะ 2 ตัวหลังจ่าย 350", async () => {
    await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "เลือกสูงสุด",
      items: [bet(201, "1239", "30"), bet(201, "1134", "30")],
    });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561234");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("1775.00");
    const items = await prisma.billItem.findMany({ where: { bill: { drawId: laoSet.id } }, orderBy: { number: "asc" }, select: { number: true, payout: true } });
    expect(items.map((item) => [item.number, Number(moneyDecimal(item.payout))])).toEqual([["1134", 350], ["1239", 1_425]]);
    const selected = await prisma.billItemWinningPrize.findMany({ where: { isPaid: true, billItem: { bill: { drawId: laoSet.id } } }, orderBy: { payout: "asc" }, select: { prizeKey: true, payout: true } });
    expect(selected.map((row) => [row.prizeKey, Number(moneyDecimal(row.payout))])).toEqual([["LAST_2", 350], ["FIRST_3_EXACT", 1_425]]);
  });

  test("Test F: เลขและราคาชุดเดียวกันคนละบิลคำนวณแยกตาม Bet ID", async () => {
    await placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "บิลหนึ่ง", items: [bet(201, "1234", "30")] });
    await placeBill(f.actors.AGENT1, { drawId: laoSet.id, title: "บิลสอง", items: [bet(201, "1234", "30")] });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, laoSet.id, "561234");
    const [preview] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
    expect(preview!.payout.toFixed(2)).toBe("51000.00");
    expect(preview!.winningItems).toBe(2);
    expect(await prisma.billItemWinningPrize.count({ where: { isPaid: true, billItem: { bill: { drawId: laoSet.id } } } })).toBe(2);
    expect(await prisma.billItemWinningPrize.count({ where: { billItem: { bill: { drawId: laoSet.id } } } })).toBe(16);
  });

  describe("ชุดทดสอบระบบตรวจหวยชุดตามจำนวนชุด", () => {
    test("Test 1: เลขเดียวกัน ราคา 30 จำนวน 5 ชุด เลือกจ่ายรางวัลสูงสุดจาก 2 รางวัล", async () => {
      const { preview, bill } = await settleLaoSet("Test 1", [bet(201, "1234", "30", 5)], "561342");
      const item = bill.items[0]!;
      expect(item.winningPrizes.map((row) => row.prizeKey).sort()).toEqual(["LAST_3_PERMUTATION", "PERMUTATION_4"]);
      expect(item.winningPrizes.filter((row) => row.isPaid).map((row) => [row.prizeKey, Number(moneyDecimal(row.payout))])).toEqual([["PERMUTATION_4", 5_625]]);
      expect(preview.payout.toFixed(2)).toBe("5625.00");
      expect(moneyDecimal(bill.totalPayout).toFixed(2)).toBe("5625.00");
      expect(bill.status).toBe("SETTLED");
    });

    test("Test 2: เลขเดียวกัน 30/60/120 แยกจ่ายตามราคาและจำนวนชุด", async () => {
      const { preview, bill } = await settleLaoSet("Test 2", [
        bet(201, "1234", "30", 5),
        bet(201, "1234", "60", 4),
        bet(201, "1234", "120", 2),
      ], "561342");
      expect(bill.items.map((item) => [Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.payout))]))
        .toEqual([[30, 5, 5_625], [60, 4, 9_000], [120, 2, 9_000]]);
      expect(bill.items.every((item) => item.winningPrizes.length === 2 && item.winningPrizes.filter((row) => row.isPaid).length === 1)).toBe(true);
      expect(bill.items.flatMap((item) => item.winningPrizes.filter((row) => row.isPaid).map((row) => row.prizeKey)))
        .toEqual(["PERMUTATION_4", "PERMUTATION_4", "PERMUTATION_4"]);
      expect(preview.payout.toFixed(2)).toBe("23625.00");
      expect(bill.status).toBe("SETTLED");
    });

    test("Test 3: เลขเดียวกัน จำนวนชุดต่างกัน ตรวจพบ 3 รางวัลและเลือก 4 ตัวโต๊ด", async () => {
      const { preview, bill } = await settleLaoSet("Test 3", [
        bet(201, "4567", "30", 1),
        bet(201, "4567", "60", 10),
        bet(201, "4567", "120", 3),
      ], "125467");
      expect(bill.items.map((item) => [Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.payout))]))
        .toEqual([[30, 1, 1_125], [60, 10, 22_500], [120, 3, 13_500]]);
      expect(bill.items.every((item) => item.winningPrizes.length === 3 && item.winningPrizes.filter((row) => row.isPaid)[0]?.prizeKey === "PERMUTATION_4")).toBe(true);
      expect(preview.payout.toFixed(2)).toBe("37125.00");
      expect(bill.status).toBe("SETTLED");
    });

    test("Test 4: หลายเลขในบิลเดียวกัน จ่ายเฉพาะ 1234 และ 5678 แยกตาม Bet ID", async () => {
      const { preview, bill } = await settleLaoSet("Test 4", [
        bet(201, "1234", "30", 5),
        bet(201, "1234", "60", 4),
        bet(201, "5678", "30", 3),
        bet(201, "5678", "120", 2),
        bet(201, "9999", "60", 5),
      ], "561278");
      expect(bill.items.map((item) => [item.number, Number(moneyDecimal(item.packagePrice)), item.quantity, Number(moneyDecimal(item.payout)), item.isWinner]))
        .toEqual([
          ["1234", 30, 5, 1_750, true],
          ["1234", 60, 4, 2_800, true],
          ["5678", 30, 3, 1_050, true],
          ["5678", 120, 2, 2_800, true],
          ["9999", 60, 5, 0, false],
        ]);
      expect(bill.items.filter((item) => item.number === "1234").flatMap((item) => item.winningPrizes.map((row) => row.prizeKey))).toEqual(["FIRST_2", "FIRST_2"]);
      expect(bill.items.filter((item) => item.number === "5678").flatMap((item) => item.winningPrizes.map((row) => row.prizeKey))).toEqual(["LAST_2", "LAST_2"]);
      expect(preview.payout.toFixed(2)).toBe("8400.00");
      expect(bill.status).toBe("SETTLED");
    });

    test("Test 5: ไม่มีเลขถูกรางวัล ยอดจ่ายเป็นศูนย์และบิลยังคำนวณเสร็จ", async () => {
      const { preview, bill } = await settleLaoSet("Test 5", [
        bet(201, "1111", "30", 5),
        bet(201, "2222", "60", 3),
        bet(201, "3333", "120", 2),
      ], "125678");
      expect(bill.items.every((item) => !item.isWinner && moneyDecimal(item.payout).isZero() && item.winningPrizes.length === 0)).toBe(true);
      expect(preview.payout.toFixed(2)).toBe("0.00");
      expect(preview.winningItems).toBe(0);
      expect(bill.status).toBe("SETTLED");
    });

    test("Test 6: คำนวณ Settlement ซ้ำไม่เพิ่ม Settlement หรือ Winning Ledger", async () => {
      const { placed, preview, bill } = await settleLaoSet("Test 6", [bet(201, "1234", "30", 5)], "561342");
      const settlementCountBefore = await prisma.settlement.count({ where: { drawId: laoSet.id, agentId: f.agents.agent1.id } });
      const ledgerBefore = await prisma.billItemWinningPrize.findMany({
        where: { billItem: { billId: placed.billId } },
        orderBy: { prizeKey: "asc" },
        select: { prizeKey: true, payout: true, isPaid: true },
      });
      const [recalculated] = await calculateSettlement(f.actors.ADMIN, laoSet.id);
      const settlementCountAfter = await prisma.settlement.count({ where: { drawId: laoSet.id, agentId: f.agents.agent1.id } });
      const ledgerAfter = await prisma.billItemWinningPrize.findMany({
        where: { billItem: { billId: placed.billId } },
        orderBy: { prizeKey: "asc" },
        select: { prizeKey: true, payout: true, isPaid: true },
      });
      const afterBill = await prisma.bill.findUniqueOrThrow({ where: { id: placed.billId } });
      expect(settlementCountBefore).toBe(1);
      expect(settlementCountAfter).toBe(1);
      expect(ledgerAfter).toEqual(ledgerBefore);
      expect(recalculated!.payout.toFixed(2)).toBe(preview.payout.toFixed(2));
      expect(moneyDecimal(afterBill.totalPayout).toFixed(2)).toBe(moneyDecimal(bill.totalPayout).toFixed(2));
      expect(afterBill.status).toBe("SETTLED");
    });
  });

  test("งวดเดี่ยววันเดียวกันไม่ถูกปิดหรือบันทึกผลตามคู่งวด", async () => {
    const paired = await prisma.draw.findUniqueOrThrow({ where: { id: lao.id }, select: { drawDate: true } });
    const sameDay = paired.drawDate!.toISOString().slice(0, 10);
    const standalone = await createLaoDraws(f.actors.ADMIN, {
      drawDate: sameDay,
      opensAt: `${sameDay}T10:00`,
      cutoffAt: `${sameDay}T20:00`,
      lotteryTypes: ["LAO"],
    });
    const standaloneId = standalone.drawIds[0]!;

    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: standaloneId } })).status).toBe("OPEN");

    await enterLaoResult(f.actors.ADMIN, lao.id, "489441");
    expect(await prisma.result.count({ where: { drawId: standaloneId } })).toBe(0);
  });

  test("บิลเก่าที่ใช้รางวัลลาวชุดซึ่งปิดใช้งานแล้ว ไม่ขวางการบันทึกผลให้คู่งวด", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: laoSet.id,
      title: "บิลเก่า",
      items: [bet(201, "9441", "30")],
    });
    await prisma.billItem.create({
      data: {
        organizationId: f.org.id,
        billId: placed.billId,
        prizeTypeId: pt[206]!,
        number: "94",
        numberKey: "94",
        stake: toSatang(new Prisma.Decimal(5)),
        payoutRateSnapshot: toRateE4(new Prisma.Decimal(500)),
      },
    });
    await lockDrawManually(f.actors.ADMIN, lao.id);

    const entered = await enterLaoResult(f.actors.ADMIN, lao.id, "489441");
    expect(entered.saved.map((row) => row.drawId).sort()).toEqual([lao.id, laoSet.id].sort());
    expect(await prisma.result.count({ where: { drawId: laoSet.id, prizeTypeId: pt[206] } })).toBe(1);
  });

  test("คำนวณและปิดบัญชีจากฝั่งเดียว เปลี่ยนสถานะคู่งวดพร้อมกัน", async () => {
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ลาว", items: [bet(101, "441", "10")] });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, lao.id, "489441");

    await calculateSettlement(f.actors.ADMIN, lao.id);
    expect((await prisma.draw.findMany({ where: { id: { in: [lao.id, laoSet.id] } }, select: { status: true } }))
      .map((draw) => draw.status).sort()).toEqual(["SETTLED", "SETTLED"]);

    await approveSettlement(f.actors.OWNER, laoSet.id);
    expect((await prisma.draw.findMany({ where: { id: { in: [lao.id, laoSet.id] } }, select: { status: true } }))
      .map((draw) => draw.status).sort()).toEqual(["CLOSED", "CLOSED"]);
  });
});

/*
 * คู่งวดลาวต้องคำนวณและปิดบัญชีแบบทั้งคู่หรือไม่เลย
 *
 * เดิมวนทีละงวดคนละ transaction ถ้างวดที่สองล้ม งวดแรกค้างเป็น SETTLED (หรือ CLOSED)
 * พร้อม Settlement และยอดจ่ายในบิล ขณะที่อีกงวดยังไม่ถูกแตะ รายงานจึงเห็นคู่งวดครึ่งเดียว
 * ทำให้งวดที่สองล้มด้วยสถานะที่คำนวณไม่ได้ แล้วตรวจว่างวดแรกไม่เปลี่ยนเลย
 */
describe("คู่งวดลาวเป็นก้อนเดียว", () => {
  async function pairWithResults() {
    await placeBill(f.actors.AGENT1, { drawId: lao.id, title: "ลาว", items: [bet(101, "441", "10")] });
    await lockDrawManually(f.actors.ADMIN, laoSet.id);
    await enterLaoResult(f.actors.ADMIN, lao.id, "489441");
  }
  const statusOf = async (id: string) => (await prisma.draw.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  test("คำนวณงวดที่สองล้ม งวดแรกไม่ถูกคำนวณค้างไว้", async () => {
    await pairWithResults();
    const before = await statusOf(lao.id);
    // งวดที่สองกลับไปเปิดรับ จึงคำนวณไม่ได้
    await prisma.draw.update({ where: { id: laoSet.id }, data: { status: "OPEN" } });

    await expect(calculateSettlement(f.actors.ADMIN, lao.id)).rejects.toThrow(/ต้องปิดรับรอบก่อน/);

    expect(await statusOf(lao.id)).toBe(before);
    expect(await prisma.settlement.count({ where: { drawId: lao.id } })).toBe(0);
    expect(await prisma.bill.count({ where: { drawId: lao.id, status: "SETTLED" } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { entityType: "Draw", entityId: lao.id, reason: "คำนวณ Settlement" } })).toBe(0);
  });

  test("ปิดบัญชีงวดที่สองล้ม งวดแรกไม่ถูกปิดค้างไว้", async () => {
    await pairWithResults();
    await calculateSettlement(f.actors.ADMIN, lao.id);
    // งวดที่สองถูกแก้ผลจนต้องคำนวณใหม่ จึงยังปิดบัญชีไม่ได้
    await prisma.draw.update({ where: { id: laoSet.id }, data: { status: "RESULT_PENDING" } });

    await expect(approveSettlement(f.actors.OWNER, lao.id)).rejects.toThrow(/ต้องคำนวณ Settlement ก่อน/);

    expect(await statusOf(lao.id)).toBe("SETTLED");
    expect(await prisma.settlement.count({ where: { drawId: lao.id, status: "APPROVED" } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { entityType: "Draw", entityId: lao.id, action: "APPROVE" } })).toBe(0);
  });
});
