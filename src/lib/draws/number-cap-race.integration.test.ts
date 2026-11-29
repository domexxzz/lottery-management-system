import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { confirmBill, createDraftBill, replaceDraftItems, softDeleteBillBeforeCutoff, updateBillBeforeCutoff } from "@/lib/bills/service";
import { exposureMap } from "./number-exposure";
import { reconcileNumberUsage } from "./number-usage";
import { toSatang, toSatangOrNull } from "@/lib/money";

/**
 * Phase 2b — เพดานรับต่อเลขต้องไม่ทะลุเมื่อยืนยันบิลพร้อมกัน
 *
 * เทสชุดนี้เขียนก่อนเปลี่ยนกลไก และต้องผ่านทั้งก่อนและหลัง
 *
 * กลไกเดิมบน Postgres ใช้ pg_advisory_xact_lock ล็อกงวดไว้ก่อนอ่านยอดที่ใช้ไปแล้ว
 * แล้วจึงตัดสินใจ ซึ่งถูกต้องแต่ย้ายไป D1 ไม่ได้ เพราะ SQLite ไม่มี advisory lock
 * และ D1 ไม่มี transaction ที่ถือล็อกข้ามคำสั่งได้
 *
 * ถ้าเปลี่ยนกลไกแล้วเทสชุดนี้ยังผ่าน แปลว่ากลไกใหม่รับประกันเท่าเดิม
 * ถ้าแดง แปลว่าเพดานทะลุได้ ซึ่งคือการรับความเสี่ยงเกินที่ตั้งใจด้วยเงินจริง
 *
 * เทสนี้ยิงคำขอพร้อมกันจริงด้วย Promise.all ไม่ได้จำลองด้วย mock เพราะสิ่งที่
 * ต้องพิสูจน์คือพฤติกรรมของฐานข้อมูลตอนมีคนแข่งกันเขียน ซึ่ง mock แทนไม่ได้
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/*
 * เพดานของงวดในชุดทดสอบ ตั้งให้เล็กเพื่อให้ชนได้ด้วยบิลไม่กี่ใบ
 * ต้องเลือกให้บิลละไม่เกิน 1,000 บาท ซึ่งเป็นเพดานต่อรายการของระบบ
 * (MAX_STAKE_PER_ITEM) ไม่ใช่เพดานต่อเลขที่เทสนี้ต้องการทดสอบ
 */
const CAP = 1500;

async function setCap(cap: number | null) {
  await prisma.draw.update({
    where: { id: f.draw.id },
    data: { numberCap: toSatangOrNull(cap === null ? null : new Prisma.Decimal(cap))},
  });
}

/** บิลร่างที่แทงเลขเดียวด้วยยอดที่กำหนด พร้อมยืนยัน */
async function draftOn(number: string, stake: number, title: string) {
  const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
  await replaceDraftItems(f.actors.AGENT1, billId, [
    { prizeTypeId: f.prizeTypes.threeTop.id, number, stake: String(stake) },
  ]);
  return billId;
}

async function usedOn(number: string) {
  const map = await exposureMap(prisma, { drawId: f.draw.id, cap: null });
  return map.get(`${f.prizeTypes.threeTop.id}:${number}`) ?? new Prisma.Decimal(0);
}

describe("เพดานต่อเลขเมื่อยืนยันพร้อมกัน", () => {
  test("สองบิลที่รวมกันเกินเพดาน ผ่านได้ใบเดียว", async () => {
    await setCap(CAP);
    const first = await draftOn("123", 1000, "ลูกค้า ก");
    const second = await draftOn("123", 1000, "ลูกค้า ข");

    const outcomes = await Promise.allSettled([
      confirmBill(f.actors.AGENT1, first),
      confirmBill(f.actors.AGENT1, second),
    ]);

    const confirmed = outcomes.filter((outcome) => outcome.status === "fulfilled");
    expect(confirmed, "ต้องผ่านใบเดียวเท่านั้น").toHaveLength(1);
    expect((await usedOn("123")).toFixed(2)).toBe("1000.00");
  });

  test("ห้าบิลพร้อมกัน ผ่านเท่าที่เพดานรับได้ ไม่เกินแม้บาทเดียว", async () => {
    await setCap(2000);
    const bills = await Promise.all(
      [1, 2, 3, 4, 5].map((index) => draftOn("456", 500, `ลูกค้า ${index}`)),
    );

    const outcomes = await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    const confirmed = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    // เพดาน 2000 ใบละ 500 จึงรับได้พอดีสี่ใบ
    expect(confirmed).toBe(4);
    expect((await usedOn("456")).toFixed(2)).toBe("2000.00");
  });

  test("ยอดที่ผ่านแล้วต้องไม่เกินเพดานเสมอ ไม่ว่าจะยิงมากี่ใบ", async () => {
    await setCap(2000);
    const bills = await Promise.all(
      Array.from({ length: 10 }, (_, index) => draftOn("789", 300, `ลูกค้า ${index}`)),
    );

    await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    const used = await usedOn("789");
    expect(Number(used), `ยอดที่รับไป ${used.toFixed(2)} เกินเพดาน 2000`).toBeLessThanOrEqual(2000);
  });

  test("เลขต่างกันไม่กินเพดานของกัน", async () => {
    await setCap(CAP);
    const bills = await Promise.all([
      draftOn("111", 1000, "ลูกค้า ก"),
      draftOn("222", 1000, "ลูกค้า ข"),
    ]);

    const outcomes = await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
    expect((await usedOn("111")).toFixed(2)).toBe("1000.00");
    expect((await usedOn("222")).toFixed(2)).toBe("1000.00");
  });

  test("งวดที่ไม่จำกัดเพดาน ผ่านทุกใบ", async () => {
    await setCap(null);
    const bills = await Promise.all(
      [1, 2, 3].map((index) => draftOn("333", 1000, `ลูกค้า ${index}`)),
    );

    const outcomes = await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    const reasons = outcomes.flatMap((o) => o.status === "rejected" ? [String((o.reason as Error).message)] : []);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled"), reasons.join(" | ")).toHaveLength(3);
    expect((await usedOn("333")).toFixed(2)).toBe("3000.00");
  });
});

describe("ยอดที่ใช้ไปคืนกลับเมื่อลบบิล", () => {
  test("ลบบิลแล้วเลขนั้นรับเพิ่มได้อีก", async () => {
    await setCap(CAP);
    const first = await draftOn("123", 1000, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, first);

    // เต็มแล้ว ใบที่สองต้องไม่ผ่าน
    const second = await draftOn("123", 1000, "ลูกค้า ข");
    await expect(confirmBill(f.actors.AGENT1, second)).rejects.toThrow();

    // ลบใบแรก ยอดต้องคืนกลับ แล้วใบที่สองผ่านได้
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, first);
    expect((await usedOn("123")).toFixed(2)).toBe("0.00");

    await expect(confirmBill(f.actors.AGENT1, second)).resolves.toMatchObject({ drawSequence: expect.any(Number) });
    expect((await usedOn("123")).toFixed(2)).toBe("1000.00");
  });
});

describe("รางวัลโต๊ดรวมเลขที่สลับหลักเป็นเลขเดียวกัน", () => {
  /*
   * 123 กับ 321 เป็นเลขเดียวกันสำหรับรางวัลโต๊ด เพดานจึงต้องนับรวมกัน
   * ถ้ากลไกใหม่นับแยก เพดานของเลขโต๊ดจะทะลุได้เป็นจำนวนเท่าของจำนวนการสลับ
   */
  async function draftTod(number: string, stake: number, title: string) {
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
    await replaceDraftItems(f.actors.AGENT1, billId, [
      { prizeTypeId: f.prizeTypes.threeTod.id, number, stake: String(stake) },
    ]);
    return billId;
  }

  test("เลขสลับหลักกินเพดานเดียวกัน", async () => {
    await setCap(CAP);
    const first = await draftTod("123", 1000, "ลูกค้า ก");
    const second = await draftTod("321", 1000, "ลูกค้า ข");

    await confirmBill(f.actors.AGENT1, first);
    await expect(confirmBill(f.actors.AGENT1, second)).rejects.toThrow();
  });

  test("ยิงพร้อมกันก็ยังนับรวมกัน", async () => {
    await setCap(CAP);
    const bills = await Promise.all([
      draftTod("123", 1000, "ลูกค้า ก"),
      draftTod("231", 1000, "ลูกค้า ข"),
      draftTod("312", 1000, "ลูกค้า ค"),
    ]);

    await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));

    const map = await exposureMap(prisma, { drawId: f.draw.id, cap: null });
    const used = map.get(`${f.prizeTypes.threeTod.id}:123`) ?? new Prisma.Decimal(0);
    expect(Number(used), `ยอดโต๊ด ${used.toFixed(2)} เกินเพดาน ${CAP}`).toBeLessThanOrEqual(CAP);
  });
});

describe("ยอดสะสมต้องตรงกับรายการจริงเสมอ", () => {
  /*
   * number_usage เป็นข้อมูลที่รวมมาแล้วจาก bill_items ถ้ามีจุดที่แก้บิลแล้วลืม
   * ปรับยอด เพดานจะคุมผิดโดยไม่มีอะไรฟ้อง ด่านนี้เทียบสองฝั่งหลังการเปลี่ยนบิล
   * ทุกรูปแบบที่ระบบทำได้ ถ้าวันหนึ่งมีใครเพิ่มเส้นทางแก้บิลใหม่แล้วลืมปรับยอด
   * เทสในกลุ่มนี้จะแดง
   */
  async function assertNoDrift(label: string) {
    const drift = await reconcileNumberUsage(prisma, { drawId: f.draw.id });
    expect(drift, `${label}: ยอดสะสมไม่ตรงกับรายการจริง`).toEqual([]);
  }

  test("หลังยืนยันบิล", async () => {
    await setCap(CAP);
    const billId = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, billId);
    await assertNoDrift("หลังยืนยัน");
  });

  test("หลังลบบิล", async () => {
    await setCap(CAP);
    const billId = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, billId);
    await softDeleteBillBeforeCutoff(f.actors.ADMIN, billId);
    await assertNoDrift("หลังลบบิล");
  });

  test("หลังแก้ยอดของบิลที่ยืนยันแล้ว", async () => {
    await setCap(CAP);
    const billId = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, billId);

    await updateBillBeforeCutoff(f.actors.AGENT1, billId, {
      title: "ลูกค้า ก",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "800" }],
    });

    await assertNoDrift("หลังแก้ยอด");
    expect((await usedOn("123")).toFixed(2)).toBe("800.00");
  });

  test("หลังเปลี่ยนเลขของบิลที่ยืนยันแล้ว", async () => {
    await setCap(CAP);
    const billId = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, billId);

    await updateBillBeforeCutoff(f.actors.AGENT1, billId, {
      title: "ลูกค้า ก",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "456", stake: "500" }],
    });

    await assertNoDrift("หลังเปลี่ยนเลข");
    // เลขเดิมต้องว่างลง และเลขใหม่ต้องมียอด
    expect((await usedOn("123")).toFixed(2)).toBe("0.00");
    expect((await usedOn("456")).toFixed(2)).toBe("500.00");
  });

  test("หลังเพิ่มรายการเข้าบิลที่ยืนยันแล้ว", async () => {
    await setCap(CAP);
    const billId = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, billId);

    await updateBillBeforeCutoff(f.actors.AGENT1, billId, {
      title: "ลูกค้า ก",
      items: [
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "500" },
        { prizeTypeId: f.prizeTypes.threeTop.id, number: "789", stake: "300" },
      ],
    });

    await assertNoDrift("หลังเพิ่มรายการ");
  });

  test("บิลร่างไม่ถูกนับ และลบบิลร่างไม่ทำให้ยอดติดลบ", async () => {
    await setCap(CAP);
    const confirmed = await draftOn("123", 500, "ลูกค้า ก");
    await confirmBill(f.actors.AGENT1, confirmed);

    // บิลร่างอีกใบบนเลขเดียวกัน ยังไม่ยืนยัน จึงต้องไม่ถูกนับ
    const draft = await draftOn("123", 400, "ลูกค้า ข");
    expect((await usedOn("123")).toFixed(2)).toBe("500.00");

    await softDeleteBillBeforeCutoff(f.actors.ADMIN, draft);
    expect((await usedOn("123")).toFixed(2)).toBe("500.00");
    await assertNoDrift("หลังลบบิลร่าง");
  });

  test("หลายบิลบนเลขเดียวกัน แล้วลบไปใบเดียว", async () => {
    await setCap(2000);
    const first = await draftOn("555", 600, "ลูกค้า ก");
    const second = await draftOn("555", 700, "ลูกค้า ข");
    await confirmBill(f.actors.AGENT1, first);
    await confirmBill(f.actors.AGENT1, second);
    expect((await usedOn("555")).toFixed(2)).toBe("1300.00");

    await softDeleteBillBeforeCutoff(f.actors.ADMIN, first);
    expect((await usedOn("555")).toFixed(2)).toBe("700.00");
    await assertNoDrift("หลังลบไปใบเดียว");
  });

  test("ยิงพร้อมกันแล้วยอดสะสมยังตรงกับรายการจริง", async () => {
    await setCap(2000);
    const bills = await Promise.all(
      Array.from({ length: 8 }, (_, index) => draftOn("666", 400, `ลูกค้า ${index}`)),
    );
    await Promise.allSettled(bills.map((billId) => confirmBill(f.actors.AGENT1, billId)));
    await assertNoDrift("หลังยิงพร้อมกัน");
  });
});
