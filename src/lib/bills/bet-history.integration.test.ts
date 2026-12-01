import { beforeEach, describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { exportBetBills, listBetBills } from "./service";
import { toSatang } from "@/lib/money";

/**
 * พฤติกรรมของประวัติโพย (listBetBills) — การนับแท็บ การเรียง และการแบ่งหน้า
 *
 * เขียนไว้ก่อนย้ายการนับและแบ่งหน้าลงไปทำใน SQL เพราะของเดิมดึงบิลทั้งหมดที่
 * Agent เคยทำมานับและเรียงในหน่วยความจำ ซึ่งไม่มีเพดานและยิงสามคิวรีเรียงกัน
 *
 * ตรรกะที่ต้องรักษาไว้ทุกข้อ เพราะ Agent เห็นบนหน้าจอ
 *   โพยหนึ่งใบอาจมีหลายบิลย่อย (บิลเดียวหลายประเภทหวย) นับเป็นใบเดียว
 *   ยกเลิกทั้งใบ   = ทุกบิลย่อยถูกยกเลิก  -> CANCELLED
 *   ถูกรางวัล      = มีบิลย่อยที่ยังอยู่ ซึ่งคำนวณผลแล้วและมียอดจ่าย -> WON
 *   กำลังแทง       = ไม่มีที่ถูกรางวัล แต่มีบิลย่อยที่ยังรอผล -> PENDING
 *   ไม่ถูกรางวัล    = ที่เหลือ -> LOST
 *   ยอดเงินของโพยนับจากบิลย่อยที่ยังไม่ถูกยกเลิก ถ้าถูกยกเลิกหมดจึงนับทั้งหมด
 *   วันที่ของโพยคือวันที่ของบิลใบหลัก ไม่ใช่ของบิลย่อยใบไหนก็ได้
 *
 * สร้างข้อมูลด้วยการเขียนลงตารางตรง ๆ ไม่ผ่าน service เพราะต้องคุมสถานะของ
 * แต่ละบิลย่อยให้ตรงตามกรณีที่ต้องการ ซึ่งผ่านเส้นทางขายปกติทำไม่ได้ทั้งหมด
 */

let f: Fixtures;
let sequence = 0;

type PartSpec = {
  status: "CONFIRMED" | "LOCKED" | "SETTLED" | "CANCELLED";
  stake: number;
  payout: number;
};

/** สร้างโพยหนึ่งใบ บิลย่อยใบแรกเป็นใบหลัก ใบถัดไปชี้กลับมาที่ใบหลัก */
async function slip(title: string, parts: PartSpec[], options: { agentId?: string; createdAt?: Date } = {}) {
  const agentId = options.agentId ?? f.agents.agent1.id;
  const createdAt = options.createdAt ?? new Date(Date.UTC(2026, 10, 1, 3, 0, 0));
  let primaryId: string | undefined;

  for (const [index, part] of parts.entries()) {
    sequence += 1;
    const created = await prisma.bill.create({
      data: {
        organizationId: f.org.id,
        agentId,
        drawId: f.draw.id,
        title,
        createdById: f.users.owner.id,
        status: part.status,
        totalStake: toSatang(new Prisma.Decimal(part.stake)),
        totalPayout: toSatang(new Prisma.Decimal(part.payout)),
        billNumber: `BN-${sequence}`,
        drawSequence: sequence,
        sequencePeriod: `draw:${f.draw.id}`,
        // บิลย่อยทุกใบมีวันที่ต่างกัน เพื่อให้จับได้ถ้าโค้ดหยิบวันที่ของใบที่ไม่ใช่ใบหลัก
        createdAt: new Date(createdAt.getTime() + index * 60_000),
        ...(primaryId ? { slipId: primaryId } : {}),
      },
      select: { id: true },
    });
    primaryId ??= created.id;
  }
  return primaryId!;
}

const day = (dayOfMonth: number) => new Date(Date.UTC(2026, 10, dayOfMonth, 3, 0, 0));

/** โพยหนึ่งชุดที่ครอบทุกแท็บ และมีทั้งใบเดียวและหลายบิลย่อย */
async function everyTab() {
  const pendingSingle = await slip("รอผลใบเดียว", [{ status: "CONFIRMED", stake: 100, payout: 0 }], { createdAt: day(1) });
  const wonSingle = await slip("ถูกใบเดียว", [{ status: "SETTLED", stake: 100, payout: 900 }], { createdAt: day(2) });
  const lostSingle = await slip("ไม่ถูกใบเดียว", [{ status: "SETTLED", stake: 100, payout: 0 }], { createdAt: day(3) });
  const cancelledSingle = await slip("ยกเลิกใบเดียว", [{ status: "CANCELLED", stake: 100, payout: 0 }], { createdAt: day(4) });
  // ใบหลักไม่ถูกรางวัล แต่บิลย่อยอีกใบถูก โพยทั้งใบจึงต้องนับเป็นถูกรางวัล
  const wonSlip = await slip("ถูกหลายหวย", [
    { status: "SETTLED", stake: 200, payout: 0 },
    { status: "SETTLED", stake: 300, payout: 500 },
  ], { createdAt: day(5) });
  // มีใบที่คำนวณผลแล้วปนกับใบที่ยังรอผล ถือว่ายังกำลังแทง
  const pendingSlip = await slip("รอผลหลายหวย", [
    { status: "SETTLED", stake: 200, payout: 0 },
    { status: "LOCKED", stake: 300, payout: 0 },
  ], { createdAt: day(6) });
  // ยกเลิกใบหลักไปใบเดียว ที่เหลือยังอยู่ ยอดเงินต้องนับแค่ใบที่เหลือ
  const partiallyCancelled = await slip("ยกเลิกบางส่วน", [
    { status: "CANCELLED", stake: 999, payout: 0 },
    { status: "SETTLED", stake: 400, payout: 0 },
  ], { createdAt: day(7) });
  // ของ Agent คนอื่น ต้องไม่โผล่ให้ AGENT1 เห็นในแท็บหรือการเรียงแบบไหนเลย
  await slip("ของตัวแทนอื่น", [{ status: "SETTLED", stake: 5000, payout: 9000 }], {
    agentId: f.agents.agent2.id,
    createdAt: day(8),
  });

  return { pendingSingle, wonSingle, lostSingle, cancelledSingle, wonSlip, pendingSlip, partiallyCancelled };
}

beforeEach(async () => {
  f = await freshFixtures();
  sequence = 0;
});

describe("listBetBills — การนับแต่ละแท็บ", () => {
  test("นับโพยเป็นใบ ไม่ใช่นับบิลย่อย และจำแนกตามสถานะรวมของโพย", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });

    expect(result.counts).toEqual({
      // ทุกใบที่ยังไม่ถูกยกเลิกทั้งใบ: รอผล 2 ถูก 2 ไม่ถูก 2
      ALL: 6,
      PENDING: 2,
      WON: 2,
      LOST: 2,
      CANCELLED: 1,
    });
  });

  test("ยอดเงินของโพยนับจากบิลย่อยที่ยังไม่ถูกยกเลิก", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });
    const byId = new Map(result.bills.map((bill) => [bill.id, bill]));

    // 200 + 300 ทั้งสองใบยังอยู่
    expect(byId.get(ids.wonSlip)?.totalStake.toFixed(2)).toBe("500.00");
    expect(byId.get(ids.wonSlip)?.totalPayout.toFixed(2)).toBe("500.00");
    // ใบที่ถูกยกเลิก 999 ต้องไม่ถูกนับ เหลือ 400
    expect(byId.get(ids.partiallyCancelled)?.totalStake.toFixed(2)).toBe("400.00");
  });

  test("โพยที่ถูกยกเลิกทั้งใบยังคงแสดงยอดเดิมไว้ให้ตรวจย้อนหลัง", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "CANCELLED", pageSize: 50 });

    expect(result.bills.map((bill) => bill.id)).toEqual([ids.cancelledSingle]);
    expect(result.bills[0]?.totalStake.toFixed(2)).toBe("100.00");
  });

  test.each([
    ["PENDING", ["pendingSingle", "pendingSlip"]],
    ["WON", ["wonSingle", "wonSlip"]],
    ["LOST", ["lostSingle", "partiallyCancelled"]],
  ] as const)("แท็บ %s คืนเฉพาะโพยของแท็บนั้น", async (tab, expectedKeys) => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab, pageSize: 50 });

    expect(result.bills.map((bill) => bill.id).sort()).toEqual(
      expectedKeys.map((key) => ids[key]).sort(),
    );
    expect(result.total).toBe(expectedKeys.length);
  });
});

describe("listBetBills — การเรียง", () => {
  test("ใหม่สุดก่อนเป็นค่าเริ่มต้น และใช้วันที่ของบิลใบหลัก", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });

    expect(result.bills.map((bill) => bill.id)).toEqual([
      ids.partiallyCancelled, ids.pendingSlip, ids.wonSlip,
      ids.lostSingle, ids.wonSingle, ids.pendingSingle,
    ]);
  });

  test("เก่าสุดก่อนเป็นลำดับกลับกันพอดี", async () => {
    await everyTab();

    const newest = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });
    const oldest = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, sort: "oldest" });

    expect(oldest.bills.map((bill) => bill.id)).toEqual([...newest.bills.map((bill) => bill.id)].reverse());
  });

  test("เรียงตามยอดแทงมากไปน้อย", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, sort: "stake_desc" });

    // 500 (ถูกหลายหวย) · 500 (รอผลหลายหวย) · 400 (ยกเลิกบางส่วน) · 100 สามใบ
    expect(result.bills.slice(0, 3).map((bill) => bill.id)).toEqual([
      ids.pendingSlip, ids.wonSlip, ids.partiallyCancelled,
    ]);
    expect(result.bills[0]?.totalStake.toFixed(2)).toBe("500.00");
  });

  test("เรียงตามยอดจ่ายมากไปน้อย", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, sort: "payout_desc" });

    expect(result.bills[0]?.id).toBe(ids.wonSingle);
    expect(result.bills[1]?.id).toBe(ids.wonSlip);
  });
});

describe("listBetBills — การแบ่งหน้า", () => {
  test("หน้าละสองใบ ต่อกันได้ครบไม่ซ้ำไม่ขาด", async () => {
    await everyTab();

    const pages = await Promise.all([1, 2, 3].map((page) =>
      listBetBills(f.actors.AGENT1, { tab: "ALL", page, pageSize: 2 })));

    for (const page of pages) {
      expect(page.bills).toHaveLength(2);
      expect(page.pageCount).toBe(3);
      expect(page.total).toBe(6);
    }
    const seen = pages.flatMap((page) => page.bills.map((bill) => bill.id));
    expect(new Set(seen).size).toBe(6);
  });

  test("ขอหน้าเกินจำนวนที่มี ได้หน้าสุดท้ายไม่ใช่หน้าว่าง", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 99, pageSize: 2 });

    expect(result.page).toBe(3);
    expect(result.bills).toHaveLength(2);
  });

  test("แท็บที่ไม่มีโพยเลยได้หน้าว่างแต่ไม่พัง", async () => {
    await slip("รอผลใบเดียว", [{ status: "CONFIRMED", stake: 100, payout: 0 }]);

    const result = await listBetBills(f.actors.AGENT1, { tab: "WON", pageSize: 10 });

    expect(result.bills).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.pageCount).toBe(1);
    expect(result.page).toBe(1);
  });
});

describe("listBetBills — ขอบเขตของ Agent", () => {
  /*
   * ด่านนี้สำคัญกว่าทุกข้อในไฟล์นี้ ถ้าการเขียนคิวรีใหม่หลุด billScope ไป
   * Agent จะเห็นโพยของคนอื่น ซึ่งเป็นการรั่วข้อมูลลูกค้าข้ามตัวแทน
   * จึงตรวจทุกแท็บคูณทุกการเรียง ไม่ใช่ตรวจแค่ทางเดียว
   */
  test.each(["ALL", "PENDING", "WON", "LOST", "CANCELLED"] as const)(
    "แท็บ %s ไม่มีโพยของตัวแทนอื่นหลุดเข้ามา",
    async (tab) => {
      await everyTab();

      for (const sort of ["newest", "oldest", "stake_desc", "payout_desc"] as const) {
        const result = await listBetBills(f.actors.AGENT1, { tab, sort, pageSize: 50 });
        expect(result.bills.map((bill) => bill.title), `tab=${tab} sort=${sort}`)
          .not.toContain("ของตัวแทนอื่น");
      }
    },
  );

  test("Agent ส่ง agentId ของคนอื่นมาก็ยังเห็นแต่ของตัวเอง", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.AGENT1, {
      tab: "ALL", pageSize: 50, agentId: f.agents.agent2.id,
    });

    expect(result.bills.map((bill) => bill.title)).not.toContain("ของตัวแทนอื่น");
    expect(result.total).toBe(6);
  });

  test("ผู้ดูแลเห็นของทุกตัวแทน", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.ADMIN, { tab: "ALL", pageSize: 50 });

    expect(result.bills.map((bill) => bill.title)).toContain("ของตัวแทนอื่น");
    expect(result.total).toBe(7);
  });

  test("ผู้ดูแลกรองตาม agentId ได้", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.ADMIN, {
      tab: "ALL", pageSize: 50, agentId: f.agents.agent2.id,
    });

    expect(result.bills.map((bill) => bill.title)).toEqual(["ของตัวแทนอื่น"]);
  });
});

describe("listBetBills — ตัวกรองอื่น", () => {
  test("ค้นตามชื่อลูกค้า", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, query: "ยกเลิกบางส่วน" });

    expect(result.bills.map((bill) => bill.id)).toEqual([ids.partiallyCancelled]);
  });

  /*
   * D1 จำกัดรูปแบบ LIKE ไว้ 50 ไบต์ ภาษาไทยตัวละ 3 ไบต์ ชื่อ 22 ตัวเคยทำให้หน้าประวัติบิลล้มทั้งหน้าบน D1
   * ("LIKE or GLOB pattern too complex") ตอนนี้ตัดคำค้นให้พอดี ผลยังมีบิลที่ชื่อตรงเสมอ (เทสนี้รันทั้งสองฐาน)
   */
  test("ค้นด้วยชื่อลูกค้าภาษาไทยยาว ไม่ล้มและยังเจอบิลที่ชื่อตรง", async () => {
    const name = "สมชายใจดีมีเงินเยอะมากที่สุด";
    const id = await slip(name, [{ status: "CONFIRMED", stake: 100, payout: 0 }]);
    await slip("ลูกค้าอื่น", [{ status: "CONFIRMED", stake: 50, payout: 0 }]);

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, query: name });

    expect(result.bills.map((bill) => bill.id)).toContain(id);
    expect(result.bills.every((bill) => bill.title.startsWith("สมชาย"))).toBe(true);
  });

  test("ค้นตามเลขบิล", async () => {
    await slip("รอผลใบเดียว", [{ status: "CONFIRMED", stake: 100, payout: 0 }]);

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50, query: "BN-1" });

    expect(result.bills).toHaveLength(1);
  });

  test("กรองตามช่วงวันที่", async () => {
    const ids = await everyTab();

    const result = await listBetBills(f.actors.AGENT1, {
      tab: "ALL", pageSize: 50,
      dateFrom: day(5),
      dateTo: new Date(day(7).getTime() + 86_400_000),
    });

    expect(result.bills.map((bill) => bill.id).sort())
      .toEqual([ids.wonSlip, ids.pendingSlip, ids.partiallyCancelled].sort());
  });
});

describe("listBetBills — ยอดรวมและเลขบิลสูงสุด", () => {
  /*
   * สองค่านี้รวมจากทุกโพยที่เข้าตัวกรอง ไม่ใช่แค่หน้าที่แสดง และไม่ขึ้นกับแท็บ
   * ที่เลือก เป็นเหตุผลเดิมที่โค้ดต้องดึงทุกแถวมาไว้ในหน่วยความจำ
   */
  test("ยอดรวมนับทุกโพยที่ยังไม่ถูกยกเลิก ไม่ใช่แค่หน้าที่แสดง", async () => {
    await everyTab();

    const page = await listBetBills(f.actors.AGENT1, { tab: "ALL", page: 1, pageSize: 2 });

    // 100 + 100 + 100 + 500 + 500 + 400 จากหกใบที่ยังอยู่ ไม่รวมใบที่ยกเลิกทั้งใบ
    expect(page.bills).toHaveLength(2);
    expect(page.totals.stake.toFixed(2)).toBe("1700.00");
    expect(page.totals.payout.toFixed(2)).toBe("1400.00");
  });

  test("ยอดรวมไม่เปลี่ยนตามแท็บที่เลือก", async () => {
    await everyTab();

    const all = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });
    const won = await listBetBills(f.actors.AGENT1, { tab: "WON", pageSize: 50 });

    expect(won.totals.stake.toFixed(2)).toBe(all.totals.stake.toFixed(2));
  });

  test("เลขบิลสูงสุดนับรวมบิลย่อยที่ถูกยกเลิกด้วย", async () => {
    await everyTab();

    const result = await listBetBills(f.actors.AGENT1, { tab: "ALL", pageSize: 50 });

    // บิลของ AGENT1 ถูกสร้าง 10 ใบ (ใบเดียว 4 + สองใบ 3 ชุด) ก่อนถึงใบของตัวแทนอื่น
    expect(result.sequence.highest).toBe(10);
  });
});

describe("ส่งออกประวัติบิลบน D1", () => {
  test("ส่งออกเกิน 50 บิลโดยแบ่ง query ไม่ชนเพดาน 100 parameters", async () => {
    for (let index = 1; index <= 75; index += 1) {
      await slip(`บิลส่งออก ${index}`, [{ status: "CONFIRMED", stake: index, payout: 0 }], {
        createdAt: new Date(day(1).getTime() + index * 60_000),
      });
    }

    const exported = await exportBetBills(f.actors.AGENT1, { tab: "ALL" });
    expect(exported).toHaveLength(75);
    expect(new Set(exported.map((bill) => bill.id)).size).toBe(75);
  });
});
