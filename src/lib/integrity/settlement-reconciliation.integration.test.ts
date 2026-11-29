import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import type { Actor } from "@/lib/auth/context";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  confirmBill,
  createDraftBill,
  placeBill,
  replaceDraftItems,
  softDeleteBillBeforeCutoff,
} from "@/lib/bills/service";
import { lockDrawManually } from "@/lib/draws/service";
import { addRestriction } from "@/lib/draws/restrictions";
import { approveResult, enterResultsBatch, proposeResultCorrection } from "@/lib/results/service";
import {
  approveSettlement,
  calculateSettlement,
  listSettlements,
  reconcileSettlement,
} from "@/lib/settlement/service";
import { byAgent, byDraw, byPrizeType, drawSummary } from "@/lib/reports/service";
import { loadOwnerReport } from "@/lib/reports/owner-report";
import { loadAccountingReport } from "@/lib/reports/accounting";
import { parseAccountingQuery } from "@/lib/reports/accounting-period";
import { getAgentReport } from "@/lib/reports/agent-report";
import { loadManagementDashboard } from "@/lib/dashboard/management";
import {
  commissionOfSatang,
  itemPayoutSatang,
  netOfSatang,
  toRateE4,
  toSatang,
  type RateE4,
  type Satang,
} from "@/lib/money";

/**
 * กระทบยอด Settlement ทั้งงวด — ทุกสตางค์ต้องลงบัญชีได้
 *
 * ชุดนี้ต่างจาก settlement.integration.test.ts ตรงที่ไม่ได้ทดสอบกฎทีละข้อ
 * แต่สร้างงวดที่หน้าตาเหมือนของจริง (หลาย Agent หลายเรตคอม โปรโมชั่น เลขอั้น
 * บิลที่ลบ บิลร่าง เงินเดิมพันมีเศษสตางค์) แล้วตรวจว่าตัวเลขทุกชั้นต่อกันลงตัว:
 *   รายการ → บิล → Settlement ต่อ Agent → ทุกหน้ารายงาน
 *
 * หัวใจคือ "ตัวตัดสินอิสระ" ด้านล่าง ซึ่งเขียนกติกาการถูกรางวัล อัตราจ่าย
 * และการปัดเศษขึ้นใหม่เองจากตารางของเทส ไม่ import ตัวตัดสินของระบบ
 * และไม่อ่าน matchRule หรือ payoutRateSnapshot จากฐานข้อมูลมาเป็นคำตอบ
 * ถ้าระบบกับตัวตัดสินอิสระเห็นไม่ตรงกันแม้แต่สตางค์เดียว เทสต้องล้ม
 *
 * ทุกการเทียบเป็น bigint หน่วยสตางค์ ไม่มี float ในฝั่งคำตอบ
 * ตัวเลขจากหน้าที่คืน number (สรุปบัญชี หน้าแรก) แปลงด้วยกฎเดียวกับที่หน้าจอ
 * แสดงสองตำแหน่ง แล้วจึงเทียบเป็นสตางค์
 *
 * สูตรที่ยืนยัน (src/lib/money.ts และ src/lib/settlement/service.ts)
 *   commission = ปัดครึ่งขึ้น(gross × อัตราคอม% / 100) — ฐานคือยอดขาย gross
 *                ไม่ใช่ gross − payout (COMMISSION_BASE = "GROSS" ที่ money.ts:32,
 *                commissionOf ที่ money.ts:61-72, เรียกที่ service.ts:314)
 *   net        = gross − payout − commission ไม่ปัดซ้ำ (netOf ที่ money.ts:79-85,
 *                เรียกที่ service.ts:326) เครื่องหมาย: บวก = เจ้ามือได้ ลบ = เจ้ามือจ่ายออก
 *   payout     = ปัดครึ่งขึ้นที่ระดับรายการ (stake × payoutRateSnapshot)
 *                แล้วค่อยรวม ไม่ปัดที่ยอดรวม (money.ts:17-21, service.ts:294)
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/* ======================================================================
 * ตัวตัดสินอิสระ
 *
 * เขียนใหม่ทั้งหมดในเทส: แปลงเงินจากสตริงเอง ตัดสินผลเอง คูณอัตราเอง ปัดเอง
 * ไม่ใช้ toSatang, isWinning หรือ itemPayout ของระบบเป็นคำตอบ
 * (ฟังก์ชันของระบบถูกเรียกแยกต่างหาก เพื่อยืนยันว่าสองทางได้ค่าเดียวกัน)
 * ====================================================================== */

type Rule = "EXACT" | "PERMUTATION" | "CONTAINS_DIGIT";
type Code = 1 | 2 | 4 | 6 | 8;

/**
 * กติกาและอัตราจ่ายตามที่ "ธุรกิจตกลงไว้" เขียนเป็นค่าคงที่ของเทส
 * อัตราเป็นหน่วยหนึ่งในหมื่น: 900 บาทต่อบาท = 9,000,000
 */
const RULEBOOK: Record<Code, { name: string; rule: Rule; rateE4: bigint }> = {
  1: { name: "3 ตัวบน", rule: "EXACT", rateE4: 9_000_000n },
  2: { name: "3 ตัวโต๊ด", rule: "PERMUTATION", rateE4: 1_500_000n },
  // 3 ตัวท้าย ออกสองเลขต่องวด ถูกเลขใดเลขหนึ่งก็จ่าย
  4: { name: "3 ตัวท้าย", rule: "EXACT", rateE4: 4_500_000n },
  // อัตรามีเศษ .5 ตั้งใจให้ยอดจ่ายตกครึ่งสตางค์ ทดสอบการปัดครึ่งขึ้น
  6: { name: "2 ตัวล่าง", rule: "EXACT", rateE4: 925_000n },
  8: { name: "วิ่งบน", rule: "CONTAINS_DIGIT", rateE4: 25_000n },
};

/**
 * เลขอั้นของงวดนี้กับอัตราที่ต้องได้ ตามกติกาธุรกิจ
 * 3 ตัวบนอั้นแล้วจ่ายครึ่ง (900 → 450) ส่วน 2 ตัวล่างอั้นแล้วจ่าย 38 ตายตัว
 * (ไม่ใช่ครึ่งของ 92.5) — ดู reducedPayoutRate ใน money.ts
 */
const REDUCED: ReadonlyMap<string, bigint> = new Map([
  ["1:123", 4_500_000n],
  ["6:45", 380_000n],
]);

/** "12.25" → 1225n แยกจำนวนเต็มกับเศษเอง ไม่ผ่าน Decimal หรือ Number */
function satangOf(baht: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(baht);
  if (!match) throw new Error(`เทสใช้ยอดเงินรูปแบบนี้ไม่ได้: ${baht}`);
  return BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
}

/** หารแล้วปัดครึ่งขึ้น สำหรับจำนวนบวกเท่านั้น ซึ่งพอสำหรับเงินจ่ายและค่าคอม */
function divHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n) throw new Error("ตัวตัดสินอิสระรับเฉพาะจำนวนบวก");
  return (numerator * 2n + denominator) / (denominator * 2n);
}

function sortedDigits(value: string): string {
  return value.split("").sort().join("");
}

/** ตัดสินผลเองจากตารางของเทส ไม่ใช้ matchRule ที่เก็บในฐานข้อมูล */
function independentWin(code: Code, number: string, values: readonly string[] | undefined): boolean {
  if (!values) return false;
  const { rule } = RULEBOOK[code];
  return values.some((value) => {
    switch (rule) {
      case "EXACT":
        return value === number;
      case "PERMUTATION":
        return value.length === number.length && sortedDigits(value) === sortedDigits(number);
      case "CONTAINS_DIGIT":
        // วิ่ง: หลักที่แทงอยู่ในผลกี่ครั้งก็จ่ายครั้งเดียว
        return value.split("").some((digit) => digit === number);
    }
  });
}

/** อัตราที่รายการนี้ต้องถูกล็อกไว้ตอนยืนยัน — เลขอั้นใช้อัตราลด */
function independentRate(code: Code, number: string): bigint {
  const key = `${code}:${RULEBOOK[code].rule === "PERMUTATION" ? sortedDigits(number) : number}`;
  return REDUCED.get(key) ?? RULEBOOK[code].rateE4;
}

/* ======================================================================
 * งวดตัวอย่าง
 * ====================================================================== */

type AgentKey = "A1" | "A2" | "A3";
type PlannedItem = { code: Code; number: string; stake: string };
type PlannedBill = {
  key: string;
  agent: AgentKey;
  /** false = บิลที่ลบแล้วหรือบิลร่าง ห้ามนับเข้ายอด */
  counted: boolean;
  items: PlannedItem[];
};

/**
 * อัตราคอมของแต่ละ Agent (หน่วยหนึ่งในหมื่น)
 * A3 มีโปรโมชั่น: ยอดขายของงวดถึง 154.74 บาทได้ 32.5% แทน 30%
 * ตั้งเกณฑ์เท่ากับยอดขายจริงพอดี เพื่อทดสอบขอบ "ถึงเกณฑ์" ว่านับรวมค่าที่เท่ากัน
 */
const COMMISSION: Record<AgentKey, { base: bigint; promotion?: { minGross: bigint; rate: bigint } }> = {
  A1: { base: 250_000n },
  A2: { base: 200_000n },
  A3: { base: 300_000n, promotion: { minGross: 15_474n, rate: 325_000n } },
};

/**
 * บิลทั้งงวด เลขในบิลเดียวกันไม่ซ้ำประเภท+เลข เพื่อจับคู่กับแถวในฐานข้อมูลได้
 * เงินเดิมพันมีเศษสตางค์ทุกแบบ (.01 .05 .25 .33 .99) และยอดรับต่อเลขไม่เกินเพดาน 2,000
 */
const PLAN: PlannedBill[] = [
  {
    // ยืนยันก่อนตั้งเลขอั้น: เลขอั้นต้องย้อนไปลดอัตราของบิลที่ยืนยันแล้วด้วย
    key: "A1-b1",
    agent: "A1",
    counted: true,
    items: [
      { code: 1, number: "123", stake: "12.25" }, // ถูก อั้น 450: 5,512.50
      { code: 1, number: "999", stake: "333.33" }, // ไม่ถูก
      { code: 2, number: "321", stake: "7.77" }, // โต๊ดของ 123: 1,165.50
      { code: 8, number: "2", stake: "12.25" }, // 12.25 × 2.5 = 30.625 → 30.63
      { code: 6, number: "45", stake: "1.01" }, // ถูก อั้น 38: 38.38
      { code: 4, number: "078", stake: "3.33" }, // ถูกเลขแรกของ 3 ตัวท้าย: 1,498.50
    ],
  },
  {
    key: "A1-b2",
    agent: "A1",
    counted: true,
    items: [
      { code: 1, number: "123", stake: "1.01" }, // ถูก อั้น 450: 454.50
      { code: 8, number: "7", stake: "1.11" }, // ไม่ถูก
      { code: 6, number: "54", stake: "9.99" }, // ไม่ถูก (ถูกหลังแก้ผล: 924.075 → 924.08)
    ],
  },
  {
    key: "A2-b3",
    agent: "A2",
    counted: true,
    items: [
      { code: 1, number: "456", stake: "100.05" }, // ไม่ถูก (ถูกหลังแก้ผล: 90,045.00)
      { code: 2, number: "132", stake: "2.22" }, // โต๊ด: 333.00
      { code: 8, number: "3", stake: "3.03" }, // 7.575 → 7.58
      { code: 6, number: "45", stake: "1.11" }, // ถูก อั้น 38: 42.18
      { code: 4, number: "901", stake: "1.99" }, // ถูกเลขที่สองของ 3 ตัวท้าย: 895.50
    ],
  },
  { key: "A2-b4", agent: "A2", counted: true, items: [{ code: 8, number: "9", stake: "999.99" }] },
  {
    // ถูกรางวัลแน่ถ้านับ — เป็นกับดักว่าบิลที่ลบแล้วหลุดเข้ามาในยอด
    key: "A2-deleted",
    agent: "A2",
    counted: false,
    items: [{ code: 1, number: "123", stake: "500.00" }],
  },
  {
    // ไม่เคยยืนยัน ปิดงวดแล้วถูกยกเลิกอัตโนมัติ
    key: "A2-draft",
    agent: "A2",
    counted: false,
    items: [
      { code: 1, number: "123", stake: "250.00" },
      { code: 2, number: "213", stake: "5.55" },
    ],
  },
  {
    key: "A3-b5",
    agent: "A3",
    counted: true,
    items: [
      { code: 2, number: "213", stake: "45.67" }, // โต๊ด: 6,850.50
      { code: 8, number: "1", stake: "10.10" }, // 25.25
      { code: 4, number: "078", stake: "20.20" }, // 9,090.00
      { code: 1, number: "000", stake: "1.00" }, // ไม่ถูก
    ],
  },
  { key: "A3-b6", agent: "A3", counted: true, items: [{ code: 6, number: "99", stake: "77.77" }] },
];

type Results = Partial<Record<Code, string[]>>;

const INITIAL_RESULTS: Results = {
  1: ["123"],
  2: ["123"],
  4: ["078", "901"],
  6: ["45"],
  8: ["123"],
};

/** แก้ผลสองรางวัล: 3 ตัวบน 123 → 456 และ 2 ตัวล่าง 45 → 54 */
const CORRECTED_RESULTS: Results = { ...INITIAL_RESULTS, 1: ["456"], 6: ["54"] };

type Expected = {
  items: Map<string, { rate: bigint; won: boolean; payout: bigint; stake: bigint }>;
  bills: Map<string, { gross: bigint; payout: bigint }>;
  agents: Map<AgentKey, {
    gross: bigint;
    payout: bigint;
    commission: bigint;
    net: bigint;
    rate: bigint;
    baseRate: bigint;
    promotionApplied: boolean;
    winningItems: number;
    totalItems: number;
  }>;
  total: { gross: bigint; payout: bigint; commission: bigint; net: bigint };
};

/** คำตอบที่ถูกต้องคิดจากแผนและผลรางวัลเท่านั้น ไม่แตะฐานข้อมูลเลย */
function expectedFor(results: Results): Expected {
  const items: Expected["items"] = new Map();
  const bills: Expected["bills"] = new Map();
  const agents: Expected["agents"] = new Map();

  for (const bill of PLAN) {
    if (!bill.counted) continue;
    let billGross = 0n;
    let billPayout = 0n;
    for (const item of bill.items) {
      const stake = satangOf(item.stake);
      const rate = independentRate(item.code, item.number);
      const won = independentWin(item.code, item.number, results[item.code]);
      const payout = won ? divHalfUp(stake * rate, 10_000n) : 0n;
      items.set(`${bill.key}:${item.code}:${item.number}`, { rate, won, payout, stake });
      billGross += stake;
      billPayout += payout;
    }
    bills.set(bill.key, { gross: billGross, payout: billPayout });

    const current = agents.get(bill.agent) ?? {
      gross: 0n, payout: 0n, commission: 0n, net: 0n, rate: 0n, baseRate: 0n,
      promotionApplied: false, winningItems: 0, totalItems: 0,
    };
    current.gross += billGross;
    current.payout += billPayout;
    current.totalItems += bill.items.length;
    current.winningItems += bill.items.filter((item) => independentWin(item.code, item.number, results[item.code])).length;
    agents.set(bill.agent, current);
  }

  for (const [key, agent] of agents) {
    const policy = COMMISSION[key];
    const promotionApplied = policy.promotion !== undefined && agent.gross >= policy.promotion.minGross;
    agent.rate = promotionApplied ? policy.promotion!.rate : policy.base;
    agent.baseRate = policy.base;
    agent.promotionApplied = promotionApplied;
    // อัตราคอมเป็น % ในหน่วยหนึ่งในหมื่น จึงหาร 100 × 10,000
    agent.commission = divHalfUp(agent.gross * agent.rate, 1_000_000n);
    agent.net = agent.gross - agent.payout - agent.commission;
  }

  const total = { gross: 0n, payout: 0n, commission: 0n, net: 0n };
  for (const agent of agents.values()) {
    total.gross += agent.gross;
    total.payout += agent.payout;
    total.commission += agent.commission;
    total.net += agent.net;
  }
  return { items, bills, agents, total };
}

/* ======================================================================
 * สร้างงวดผ่าน service จริงทุกขั้น
 * ====================================================================== */

type Scenario = {
  billIds: Map<string, string>;
  agentIds: Record<AgentKey, string>;
  actors: Record<AgentKey, Actor>;
  prizeTypeIds: Record<Code, string>;
};

async function buildDraw(): Promise<Scenario> {
  const [threeBack, twoBottom] = await Promise.all([
    prisma.prizeType.create({
      data: { organizationId: f.org.id, code: 4, name: "3 ตัวท้าย", digits: 3, matchRule: "EXACT", payoutRate: toRateE4("450") },
    }),
    prisma.prizeType.create({
      data: { organizationId: f.org.id, code: 6, name: "2 ตัวล่าง", digits: 2, matchRule: "EXACT", payoutRate: toRateE4("92.5") },
    }),
  ]);
  const prizeTypeIds: Record<Code, string> = {
    1: f.prizeTypes.threeTop.id,
    2: f.prizeTypes.threeTod.id,
    4: threeBack.id,
    6: twoBottom.id,
    8: f.prizeTypes.runTop.id,
  };

  // Agent รายที่สาม เรตต่างจากสองรายใน fixtures และมีโปรโมชั่นของวันออกผลงวดนี้
  const day = f.draw.drawDate!.toISOString().slice(0, 10);
  const agentUser3 = await prisma.user.create({
    data: {
      organizationId: f.org.id,
      login: "agent3",
      displayName: "ตัวแทนสาม",
      passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$notarealhash$notarealhash",
      role: "AGENT",
      mustChangePassword: false,
    },
  });
  const agent3 = await prisma.agent.create({
    data: {
      organizationId: f.org.id,
      code: "A003",
      name: "ตัวแทนสาม",
      commissionRate: toRateE4("30"),
      userId: agentUser3.id,
      commissionPromotionStartsOn: new Date(`${day}T00:00:00.000Z`),
      commissionPromotionEndsOn: new Date(`${day}T00:00:00.000Z`),
      commissionPromotionThaiMinGross: toSatang("154.74"),
      commissionPromotionLaoMinGross: toSatang("5000"),
      commissionPromotionThaiRate: toRateE4("32.5"),
      commissionPromotionLaoRate: toRateE4("30"),
    },
  });
  const actor3: Actor = {
    ...f.actors.AGENT1,
    userId: agentUser3.id,
    displayName: agentUser3.displayName,
    agentId: agent3.id,
  };

  const actors: Record<AgentKey, Actor> = { A1: f.actors.AGENT1, A2: f.actors.AGENT2, A3: actor3 };
  const agentIds: Record<AgentKey, string> = { A1: f.agents.agent1.id, A2: f.agents.agent2.id, A3: agent3.id };
  const billIds = new Map<string, string>();
  const plan = (key: string) => PLAN.find((bill) => bill.key === key)!;
  const inputs = (key: string) => plan(key).items.map((item) => ({
    prizeTypeId: prizeTypeIds[item.code],
    number: item.number,
    stake: item.stake,
  }));

  // สองเส้นทางยืนยัน: draft → confirmBill (batch SQL) และ placeBill (placeSlip ใน transaction)
  // ทั้งสองเขียน payoutRateSnapshot ของเลขอั้นคนละโค้ด จึงต้องครอบทั้งคู่
  const viaDraft = async (key: string) => {
    const actor = actors[plan(key).agent];
    const { billId } = await createDraftBill(actor, { drawId: f.draw.id, title: `ลูกค้า ${key}` });
    await replaceDraftItems(actor, billId, inputs(key));
    await confirmBill(actor, billId);
    billIds.set(key, billId);
  };
  const viaSlip = async (key: string) => {
    const { billId } = await placeBill(actors[plan(key).agent], { drawId: f.draw.id, title: `ลูกค้า ${key}`, items: inputs(key) });
    billIds.set(key, billId);
  };

  await viaDraft("A1-b1");
  // ตั้งเลขอั้นหลัง A1-b1 ยืนยันแล้ว: บิลนั้นต้องถูกลดอัตราย้อนหลัง บิลถัดไปลดตั้งแต่ยืนยัน
  await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: prizeTypeIds[1], number: "123", kind: "REDUCED_RATE" });
  await addRestriction(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId: prizeTypeIds[6], number: "45", kind: "REDUCED_RATE" });
  await viaSlip("A1-b2");
  await viaDraft("A2-b3");
  await viaSlip("A2-b4");
  await viaSlip("A2-deleted");
  await softDeleteBillBeforeCutoff(f.actors.ADMIN, billIds.get("A2-deleted")!);
  const draft = await createDraftBill(actors.A2, { drawId: f.draw.id, title: "ลูกค้า A2-draft" });
  await replaceDraftItems(actors.A2, draft.billId, inputs("A2-draft"));
  billIds.set("A2-draft", draft.billId);
  await viaDraft("A3-b5");
  await viaSlip("A3-b6");

  await lockDrawManually(f.actors.ADMIN, f.draw.id);

  const results = await enterResultsBatch(f.actors.ADMIN, {
    drawId: f.draw.id,
    results: (Object.entries(INITIAL_RESULTS) as [string, string[]][]).map(([code, values]) => ({
      prizeTypeId: prizeTypeIds[Number(code) as Code],
      values,
    })),
  });
  expect(results.count).toBe(5);
  // ADMIN ลงผลแบบขั้นตอนเดียว แต่ถ้านโยบายเปลี่ยนเป็นต้องตรวจ ให้ Owner อนุมัติที่ค้างอยู่
  for (const pending of await prisma.result.findMany({ where: { drawId: f.draw.id, status: "DRAFT" } })) {
    await approveResult(f.actors.OWNER, pending.id);
  }

  return { billIds, agentIds, actors, prizeTypeIds };
}

/* ======================================================================
 * ตรวจเอกลักษณ์ทางบัญชี
 * ====================================================================== */

const CODE_BY_PRIZE = (s: Scenario) => new Map(Object.entries(s.prizeTypeIds).map(([code, id]) => [id, Number(code) as Code]));

/**
 * ตรวจว่าที่ระบบบันทึกไว้ตรงกับคำตอบอิสระทุกรายการ ทุกบิล ทุก Agent
 * และตรงกับสูตรของระบบเอง (itemPayoutSatang, commissionOfSatang, netOfSatang)
 */
async function verifyLedger(s: Scenario, expected: Expected) {
  const codeOf = CODE_BY_PRIZE(s);

  // ---- รายการและบิล
  for (const bill of PLAN) {
    const row = await prisma.bill.findUniqueOrThrow({
      where: { id: s.billIds.get(bill.key)! },
      include: { items: true },
    });
    const items = row.items.map((item) => ({ ...item, code: codeOf.get(item.prizeTypeId)! }));
    expect(items).toHaveLength(bill.items.length);

    if (!bill.counted) {
      // บิลที่ลบหรือบิลร่างต้องไม่มีเงินรางวัลค้างแม้แต่สตางค์เดียว
      expect(row.status, bill.key).toBe("CANCELLED");
      expect(row.totalPayout, bill.key).toBe(0n);
      for (const item of items) {
        expect([bill.key, item.number, item.isWinner, item.payout]).toEqual([bill.key, item.number, false, 0n]);
      }
      continue;
    }

    expect(row.status, bill.key).toBe("SETTLED");
    const expectedBill = expected.bills.get(bill.key)!;
    // ยอดบิลสามทาง: คำตอบอิสระ = หัวบิล = ผลรวมบรรทัด
    expect(row.totalStake, `${bill.key} totalStake`).toBe(expectedBill.gross);
    expect(items.reduce((sum, item) => sum + item.stake, 0n), `${bill.key} Σ stake`).toBe(row.totalStake);
    expect(row.totalPayout, `${bill.key} totalPayout`).toBe(expectedBill.payout);
    expect(items.reduce((sum, item) => sum + item.payout, 0n), `${bill.key} Σ payout`).toBe(row.totalPayout);

    for (const item of items) {
      const label = `${bill.key} ${RULEBOOK[item.code].name} ${item.number}`;
      const want = expected.items.get(`${bill.key}:${item.code}:${item.number}`)!;
      expect(item.stake, `${label} stake`).toBe(want.stake);
      // อัตราที่ล็อกไว้ต้องเป็นอัตราลดสำหรับเลขอั้น ไม่ว่าบิลยืนยันก่อนหรือหลังตั้งเลขอั้น
      expect(item.payoutRateSnapshot, `${label} rate`).toBe(want.rate);
      expect(item.isWinner, `${label} isWinner`).toBe(want.won);
      expect(item.payout, `${label} payout`).toBe(want.payout);
      // และตรงกับสูตรของระบบเองด้วย ไม่ใช่แค่บังเอิญตรงกับตัวตัดสินของเทส
      const systemFormula = item.isWinner
        ? itemPayoutSatang(item.stake as Satang, item.payoutRateSnapshot as RateE4)
        : 0n;
      expect(item.payout, `${label} itemPayoutSatang`).toBe(systemFormula);
    }
  }

  // ---- Settlement ต่อ Agent
  const settlements = await prisma.settlement.findMany({ where: { drawId: f.draw.id } });
  expect(settlements).toHaveLength(expected.agents.size);
  for (const [key, want] of expected.agents) {
    const settlement = settlements.find((row) => row.agentId === s.agentIds[key])!;
    expect(settlement, key).toBeDefined();

    const counted = await prisma.bill.findMany({
      where: { drawId: f.draw.id, agentId: s.agentIds[key], status: { in: ["LOCKED", "SETTLED"] } },
      include: { items: true },
    });
    const sumBills = (pick: (bill: (typeof counted)[number]) => bigint) => counted.reduce((sum, bill) => sum + pick(bill), 0n);
    const allItems = counted.flatMap((bill) => bill.items);

    // gross = Σ totalStake ของบิลที่นับ = คำตอบอิสระ
    expect(settlement.gross, `${key} gross`).toBe(want.gross);
    expect(sumBills((bill) => bill.totalStake), `${key} Σ totalStake`).toBe(settlement.gross);
    // payout = Σ bill.totalPayout = Σ bill_items.payout = คำตอบอิสระ
    expect(settlement.payout, `${key} payout`).toBe(want.payout);
    expect(sumBills((bill) => bill.totalPayout), `${key} Σ totalPayout`).toBe(settlement.payout);
    expect(allItems.reduce((sum, item) => sum + item.payout, 0n), `${key} Σ item payout`).toBe(settlement.payout);
    // อัตราคอมที่ snapshot ไว้ และเหตุผลของอัตรา
    expect(settlement.commissionRateSnapshot, `${key} rate`).toBe(want.rate);
    expect(settlement.commissionBaseRateSnapshot, `${key} baseRate`).toBe(want.baseRate);
    expect(settlement.commissionPromotionApplied, `${key} promotion`).toBe(want.promotionApplied);
    // commission = ปัดครึ่งขึ้น(gross × rate) ตรงทั้งคำตอบอิสระและสูตรสตางค์ของระบบ
    expect(settlement.commission, `${key} commission`).toBe(want.commission);
    expect(settlement.commission, `${key} commissionOfSatang`).toBe(commissionOfSatang({
      gross: settlement.gross as Satang,
      payout: settlement.payout as Satang,
      commissionRatePercent: settlement.commissionRateSnapshot as RateE4,
    }));
    // net = gross − payout − commission ไม่มีการปัดเพิ่ม
    expect(settlement.net, `${key} net`).toBe(want.net);
    expect(settlement.net, `${key} net identity`).toBe(settlement.gross - settlement.payout - settlement.commission);
    expect(settlement.net, `${key} netOfSatang`).toBe(netOfSatang({
      gross: settlement.gross as Satang,
      payout: settlement.payout as Satang,
      commission: settlement.commission as Satang,
    }));
  }

  // ---- ทั้งงวด
  const sum = (pick: (row: (typeof settlements)[number]) => bigint) => settlements.reduce((total, row) => total + pick(row), 0n);
  expect(sum((row) => row.gross), "Σ gross").toBe(expected.total.gross);
  expect(sum((row) => row.payout), "Σ payout").toBe(expected.total.payout);
  expect(sum((row) => row.commission), "Σ commission").toBe(expected.total.commission);
  expect(sum((row) => row.net), "Σ net").toBe(expected.total.net);

  // ทุกบิลในงวดที่ไม่ใช่ LOCKED/SETTLED ต้องไม่มียอดจ่าย และบิลที่นับต้องครบตามแผน
  const stray = await prisma.bill.findMany({
    where: { drawId: f.draw.id, status: { notIn: ["LOCKED", "SETTLED"] } },
    select: { id: true, totalPayout: true },
  });
  expect(stray.every((bill) => bill.totalPayout === 0n)).toBe(true);
  expect(await prisma.bill.count({ where: { drawId: f.draw.id, status: { in: ["LOCKED", "SETTLED"] } } }))
    .toBe(PLAN.filter((bill) => bill.counted).length);

  /*
   * ledger รางวัลย่อย (bill_item_winning_prizes) ใช้เฉพาะหวยลาวชุด
   * หวยรัฐบาลตัดสินด้วย isWinner/payout บน bill_items ตรง ๆ ledger ของงวดนี้จึงต้องว่าง
   * ถ้ามีแถวโผล่มา แปลว่ามีเส้นทางจ่ายเงินซ้ำซ้อนที่ไม่ได้ถูกนับในยอดข้างบน
   */
  expect(await prisma.billItemWinningPrize.count({ where: { billItem: { bill: { drawId: f.draw.id } } } })).toBe(0);
}

/** แปลงยอดบาทที่หน้าจอได้รับเป็นสตางค์ ด้วยการปัดสองตำแหน่งแบบเดียวกับที่หน้าจอแสดง */
const shown = (baht: { toString(): string } | number) => toSatang(typeof baht === "number" ? baht : baht.toString()) as bigint;

/**
 * ทุกยอดเงินที่หน้ารายงานแสดงต้องเท่ากับผลรวม Settlement ทุกสตางค์
 * รวมทั้งรายงานของ Agent เอง ซึ่งเห็นเฉพาะยอดของตน
 */
async function verifyReports(s: Scenario, expected: Expected) {
  const total = expected.total;
  const agentKeyById = new Map((Object.entries(s.agentIds) as [AgentKey, string][]).map(([key, id]) => [id, key]));
  const counted = PLAN.filter((bill) => bill.counted);
  const countedItems = counted.reduce((sum, bill) => sum + bill.items.length, 0);
  const winners = [...expected.items.values()].filter((item) => item.won).length;

  // ---- reports/service.ts: drawSummary
  const summary = await drawSummary(f.actors.OWNER, f.draw.id);
  expect(summary.pendingSettlement).toBe(false);
  expect(summary.billCount).toBe(counted.length);
  expect(summary.itemCount).toBe(countedItems);
  expect([shown(summary.gross), shown(summary.payout), shown(summary.commission), shown(summary.net)])
    .toEqual([total.gross, total.payout, total.commission, total.net]);

  // ---- reports/service.ts: byAgent
  const agentRows = await byAgent(f.actors.OWNER, f.draw.id);
  expect(agentRows).toHaveLength(expected.agents.size);
  for (const row of agentRows) {
    const key = agentKeyById.get(row.agentId)!;
    const want = expected.agents.get(key)!;
    expect([key, shown(row.gross), shown(row.payout), shown(row.commission), shown(row.net)])
      .toEqual([key, want.gross, want.payout, want.commission, want.net]);
    expect([key, row.itemCount, row.winnerCount]).toEqual([key, want.totalItems, want.winningItems]);
  }

  // ---- reports/service.ts: byDraw
  const [drawRow] = await byDraw(f.actors.OWNER, f.draw.id);
  expect([shown(drawRow!.gross), shown(drawRow!.payout), shown(drawRow!.commission), shown(drawRow!.net)])
    .toEqual([total.gross, total.payout, total.commission, total.net]);
  expect([drawRow!.billCount, drawRow!.itemCount, drawRow!.winnerCount]).toEqual([counted.length, countedItems, winners]);

  // ---- reports/service.ts: byPrizeType แยกรางวัลรวมกันต้องเท่ายอดงวด และแต่ละรางวัลตรงคำตอบอิสระ
  const prizeRows = await byPrizeType(f.actors.OWNER, f.draw.id);
  const expectedByCode = new Map<number, { gross: bigint; payout: bigint }>();
  for (const bill of counted) {
    for (const item of bill.items) {
      const want = expected.items.get(`${bill.key}:${item.code}:${item.number}`)!;
      const current = expectedByCode.get(item.code) ?? { gross: 0n, payout: 0n };
      expectedByCode.set(item.code, { gross: current.gross + want.stake, payout: current.payout + want.payout });
    }
  }
  expect(prizeRows.map((row) => [row.code, shown(row.gross), shown(row.payout)]))
    .toEqual([...expectedByCode.entries()].sort(([a], [b]) => a - b).map(([code, v]) => [code, v.gross, v.payout]));

  // ---- owner-report.ts: รายงานภาพรวมของ Owner เมื่อเลือกงวดนี้
  const owner = (await loadOwnerReport(f.actors.OWNER, f.draw.id))!;
  expect(owner.selected!.settled).toBe(true);
  expect([shown(owner.selected!.gross), shown(owner.selected!.payout), shown(owner.selected!.commission), shown(owner.selected!.net)])
    .toEqual([total.gross, total.payout, total.commission, total.net]);
  expect(owner.agents).toHaveLength(expected.agents.size);
  for (const row of owner.agents) {
    const want = expected.agents.get(agentKeyById.get(row.agentId)!)!;
    expect([row.code, shown(row.gross), shown(row.payout), shown(row.commission), shown(row.net)])
      .toEqual([row.code, want.gross, want.payout, want.commission, want.net]);
  }
  const prizeSum = (pick: (row: (typeof owner.prizes)[number]) => bigint) => owner.prizes.reduce((sum, row) => sum + pick(row), 0n);
  expect([prizeSum((row) => shown(row.gross)), prizeSum((row) => shown(row.settledGross)), prizeSum((row) => shown(row.payout))])
    .toEqual([total.gross, total.gross, total.payout]);
  expect([shown(owner.winners.payout), owner.winners.itemCount]).toEqual([total.payout, winners]);

  // ---- accounting.ts: สรุปบัญชี (คืน number หน่วยบาท)
  const accounting = await loadAccountingReport(f.actors.OWNER, parseAccountingQuery({ period: "all" }));
  expect(accounting.draws).toHaveLength(1);
  const [book] = accounting.draws;
  expect(book!.settled).toBe(true);
  expect(book!.estimated).toBe(false);
  // สรุปบัญชีนิยาม net = ยอดขาย − ค่าคอม (ยอดที่ Agent ต้องส่ง) และ profit = net − จ่ายรางวัล
  // profit จึงต้องเท่ากับ net ของ Settlement
  expect([shown(book!.gross), shown(book!.payout), shown(book!.commission), shown(book!.net), shown(book!.profit!)])
    .toEqual([total.gross, total.payout, total.commission, total.gross - total.commission, total.net]);
  for (const line of book!.agents) {
    const want = expected.agents.get(agentKeyById.get(line.agentId)!)!;
    expect([line.code, shown(line.gross), shown(line.payout), shown(line.commission), shown(line.profit!)])
      .toEqual([line.code, want.gross, want.payout, want.commission, want.net]);
  }
  expect([shown(accounting.totals.profit), shown(accounting.totals.settledGross), shown(accounting.totals.settledCommission)])
    .toEqual([total.net, total.gross, total.commission]);

  // ---- agent-report.ts: Agent แต่ละรายเห็นยอดของตนตรงกับ Settlement ของตน
  for (const [key, want] of expected.agents) {
    const report = await getAgentReport(s.actors[key], { drawId: f.draw.id });
    const [row] = report.rows;
    expect([key, shown(row!.gross), shown(row!.payout), shown(row!.commission!), shown(row!.net!)])
      .toEqual([key, want.gross, want.payout, want.commission, want.net]);
  }

  // ---- settlement/service.ts listSettlements: รายการถูกรางวัลที่หน้าจอแสดงรวมแล้วเท่ายอดจ่าย
  const listed = await listSettlements(f.actors.OWNER, f.draw.id);
  expect(listed.winningItems.reduce((sum, item) => sum + item.payout, 0n)).toBe(total.payout);
  expect(listed.winningItems).toHaveLength(winners);

  // ---- dashboard/management.ts: กราฟการเงินรายงวดและราย Agent อ่านจาก Settlement ตรง ๆ
  const dashboard = await loadManagementDashboard(f.actors.OWNER, { drawId: f.draw.id });
  expect(dashboard.drawFinance).toHaveLength(1);
  const [finance] = dashboard.drawFinance;
  expect([shown(finance!.gross), shown(finance!.payout), shown(finance!.commission), shown(finance!.net)])
    .toEqual([total.gross, total.payout, total.commission, total.net]);
  for (const row of dashboard.agentFinance) {
    const want = expected.agents.get(agentKeyById.get(row.agentId)!)!;
    expect([row.label, shown(row.gross), shown(row.payout), shown(row.commission), shown(row.net)])
      .toEqual([row.label, want.gross, want.payout, want.commission, want.net]);
  }
  // การ์ดยอดขายและจ่ายรางวัลของหน้าแรก (ค่าคอมของการ์ดนี้มีชุดทดสอบแยกด้านล่าง)
  expect([shown(dashboard.summary.gross), shown(dashboard.summary.payout)]).toEqual([total.gross, total.payout]);
}

/** ภาพเงินทุกคอลัมน์ของงวด ไว้เทียบว่าคำนวณซ้ำแล้วไม่มีอะไรขยับ */
async function moneySnapshot() {
  const [settlements, items, bills, prizes] = await Promise.all([
    prisma.settlement.findMany({
      where: { drawId: f.draw.id },
      orderBy: { agentId: "asc" },
      select: {
        id: true, agentId: true, gross: true, payout: true, commission: true, net: true,
        commissionRateSnapshot: true, commissionBaseRateSnapshot: true, commissionPromotionApplied: true, status: true,
      },
    }),
    prisma.billItem.findMany({
      where: { bill: { drawId: f.draw.id } },
      orderBy: { id: "asc" },
      select: { id: true, billId: true, number: true, stake: true, isWinner: true, payout: true, payoutRateSnapshot: true },
    }),
    prisma.bill.findMany({
      where: { drawId: f.draw.id },
      orderBy: { id: "asc" },
      select: { id: true, status: true, totalStake: true, totalPayout: true },
    }),
    prisma.billItemWinningPrize.findMany({ where: { billItem: { bill: { drawId: f.draw.id } } }, orderBy: { id: "asc" } }),
  ]);
  return { settlements, items, bills, prizes };
}

/* ======================================================================
 * เทส
 * ====================================================================== */

describe("กระทบยอด Settlement ทั้งงวด", () => {
  test("ตัวเลขที่ตั้งใจไว้ในแผนถูกต้องตามมือคำนวณ (กันตัวตัดสินอิสระผิดเอง)", () => {
    /*
     * ถ้าตัวตัดสินของเทสผิดในทางเดียวกับระบบ เทสอื่นจะผ่านทั้งที่ผิดทั้งคู่
     * จึงยึดยอดรวมไว้กับตัวเลขที่คิดด้วยมือ (ดูคอมเมนต์ใน PLAN) อีกชั้นหนึ่ง
     */
    const initial = expectedFor(INITIAL_RESULTS);
    const a = (key: AgentKey) => initial.agents.get(key)!;
    // A1: ขาย 382.05 จ่าย 8,700.01 คอม 25% = 95.5125 → 95.51
    expect([a("A1").gross, a("A1").payout, a("A1").commission, a("A1").net]).toEqual([38_205n, 870_001n, 9_551n, -841_347n]);
    // A2: ขาย 1,108.39 จ่าย 1,278.26 คอม 20% = 221.678 → 221.68
    expect([a("A2").gross, a("A2").payout, a("A2").commission, a("A2").net]).toEqual([110_839n, 127_826n, 22_168n, -39_155n]);
    // A3: ขาย 154.74 = เกณฑ์โปรฯ พอดี ได้ 32.5% = 50.2905 → 50.29
    expect([a("A3").gross, a("A3").payout, a("A3").commission, a("A3").net]).toEqual([15_474n, 1_596_575n, 5_029n, -1_586_130n]);
    expect(a("A3").promotionApplied).toBe(true);

    const corrected = expectedFor(CORRECTED_RESULTS);
    const c = (key: AgentKey) => corrected.agents.get(key)!;
    // A1 เสีย 123 สองใบ (−5,512.50 −454.50) และ 45 (−38.38) ได้ 54 ที่อัตราปกติ 92.5 (+924.08)
    expect([c("A1").payout, c("A1").net]).toEqual([361_871n, -333_217n]);
    // A2 เสีย 45 (−42.18) ได้ 456 (+90,045.00)
    expect([c("A2").payout, c("A2").net]).toEqual([9_128_108n, -9_039_437n]);
    expect(c("A3").payout).toBe(1_596_575n);
    // ค่าคอมคิดจากยอดขาย การแก้ผลจึงไม่เปลี่ยนค่าคอม
    expect(corrected.total.commission).toBe(initial.total.commission);
  });

  test("ทุกสตางค์ลงบัญชี: รายการ บิล และ Settlement ต่อ Agent ตรงกับตัวตัดสินอิสระ", async () => {
    const s = await buildDraw();
    const previews = await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const expected = expectedFor(INITIAL_RESULTS);

    await verifyLedger(s, expected);

    // ค่าที่คืนให้หน้าจอตอนกดคำนวณต้องตรงกับที่บันทึก
    const agentKeyById = new Map((Object.entries(s.agentIds) as [AgentKey, string][]).map(([key, id]) => [id, key]));
    expect(previews).toHaveLength(3);
    for (const preview of previews) {
      const want = expected.agents.get(agentKeyById.get(preview.agentId)!)!;
      expect([toSatang(preview.gross), toSatang(preview.payout), toSatang(preview.commission), toSatang(preview.net)] as bigint[])
        .toEqual([want.gross, want.payout, want.commission, want.net]);
      expect([preview.winningItems, preview.totalItems]).toEqual([want.winningItems, want.totalItems]);
    }
  });

  test("ทุกหน้ารายงานแสดงยอดเท่ากับผลรวม Settlement ทุกสตางค์", async () => {
    const s = await buildDraw();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const expected = expectedFor(INITIAL_RESULTS);
    await verifyLedger(s, expected);
    await verifyReports(s, expected);
  });

  test("คำนวณซ้ำได้แถวเดิมทุกคอลัมน์ ไม่มีสตางค์ไหนขยับ", async () => {
    await buildDraw();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const first = await moneySnapshot();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const second = await moneySnapshot();

    // id ของ Settlement ต้องเดิม (upsert) ไม่ใช่ลบแล้วสร้างใหม่ ประวัติตรวจสอบจึงยังผูกอยู่
    expect(second).toEqual(first);
    expect(second.settlements).toHaveLength(3);
  });

  test("แก้ผลหลังอนุมัติผลแล้ว: คำนวณใหม่ตรงกับผลใหม่ ไม่มียอดจ่ายค้างจากผู้ถูกรางวัลเดิม แล้วปิดบัญชีได้", async () => {
    const s = await buildDraw();
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await verifyLedger(s, expectedFor(INITIAL_RESULTS));

    // ตรวจยอดผ่านไปแล้วก่อนพบว่าผลผิด — สถานะตรวจต้องถูกล้างเมื่อแก้ผล
    for (const settlement of await prisma.settlement.findMany({ where: { drawId: f.draw.id } })) {
      await reconcileSettlement(f.actors.ADMIN, settlement.id);
    }
    const before = await moneySnapshot();
    const oldWinners = before.items.filter((item) => item.isWinner).map((item) => item.id);

    // Admin เสนอแก้ Owner อนุมัติ ทีละรางวัล (3 ตัวบน และ 2 ตัวล่าง)
    for (const code of [1, 6] as const) {
      const { resultId, autoApproved } = await proposeResultCorrection(f.actors.ADMIN, {
        drawId: f.draw.id,
        prizeTypeId: s.prizeTypeIds[code],
        values: CORRECTED_RESULTS[code],
        reason: `ประกาศ${RULEBOOK[code].name}ผิด`,
      });
      expect(autoApproved).toBe(false);
      await approveResult(f.actors.OWNER, resultId);
    }
    const reset = await prisma.settlement.findMany({ where: { drawId: f.draw.id } });
    expect(reset.every((row) => row.status === "DRAFT" && row.reconciledById === null && row.reconciledAt === null)).toBe(true);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("RESULT_PENDING");

    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const expected = expectedFor(CORRECTED_RESULTS);
    await verifyLedger(s, expected);
    await verifyReports(s, expected);

    /*
     * ผู้ถูกรางวัลเดิมที่ไม่ถูกแล้วต้องเหลือศูนย์จริง ไม่ใช่ถูกเขียนทับเฉพาะคนที่ยังถูก
     * ตรวจด้วย id ของแถวที่เคยถูกรางวัล เพื่อไม่ให้ตัวตัดสินของเทสเป็นตัวเลือกแถวเอง
     */
    const after = await moneySnapshot();
    const afterById = new Map(after.items.map((item) => [item.id, item]));
    const stillWinning = new Set([...expected.items.entries()].filter(([, item]) => item.won).map(([key]) => key));
    const keyOfItem = (item: (typeof after.items)[number]) =>
      [...s.billIds.entries()].find(([, id]) => id === item.billId)![0];
    let cleared = 0;
    for (const id of oldWinners) {
      const item = afterById.get(id)!;
      if (!item.isWinner) {
        cleared += 1;
        expect([keyOfItem(item), item.number, item.payout]).toEqual([keyOfItem(item), item.number, 0n]);
      }
    }
    // 123 สองใบของ A1 กับ 45 ของ A1 และ A2 คือสี่รายการที่หลุดจากการถูกรางวัล
    expect(cleared).toBe(4);
    expect(stillWinning.size).toBe(after.items.filter((item) => item.isWinner).length);
    expect(after.prizes).toEqual([]);

    // ปิดบัญชีบนตัวเลขใหม่ แล้วตัวเลขต้องไม่ขยับระหว่างตรวจและอนุมัติ
    for (const settlement of await prisma.settlement.findMany({ where: { drawId: f.draw.id } })) {
      await reconcileSettlement(f.actors.ADMIN, settlement.id);
    }
    const reconciled = await moneySnapshot();
    await approveSettlement(f.actors.OWNER, f.draw.id);
    const closed = await moneySnapshot();
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("CLOSED");
    expect(closed.settlements.every((row) => row.status === "APPROVED")).toBe(true);
    const moneyOnly = (snap: typeof closed) => ({
      ...snap,
      settlements: snap.settlements.map((row) => ({ ...row, status: undefined })),
    });
    expect(moneyOnly(closed)).toEqual(moneyOnly(reconciled));
    await verifyLedger(s, expected);
  });
});

/**
 * การ์ดเงินหน้าแรกของ Owner (dashboard/management.ts)
 *
 * กราฟการเงินรายงวดและราย Agent ของหน้านี้อ่านจาก Settlement ตรง ๆ และผ่านการตรวจในชุดบน
 * แต่การ์ด "คอมมิชชัน" กับ "สุทธิ" ด้านบนสุด และกล่อง "สุทธิที่กิจการได้รับ"
 * คิดค่าคอมใหม่เองด้วย float จากยอดขาย × เรต โดยไม่อ่าน commission ของ Settlement
 */
describe("การ์ดเงินหน้าแรกเทียบกับ Settlement", () => {
  const top = () => f.prizeTypes.threeTop.id;

  /** งวดที่ไม่มีผู้ถูกรางวัล ยอดจ่ายเป็นศูนย์ จะได้เห็นเฉพาะผลของค่าคอม */
  async function settleWithoutWinners(bills: { actor: Actor; stakes: [string, string][] }[]) {
    for (const [index, bill] of bills.entries()) {
      await placeBill(bill.actor, {
        drawId: f.draw.id,
        title: `ลูกค้า ${index}`,
        items: bill.stakes.map(([number, stake]) => ({ prizeTypeId: top(), number, stake })),
      });
    }
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await enterResultsBatch(f.actors.ADMIN, { drawId: f.draw.id, results: [{ prizeTypeId: top(), values: ["000"] }] });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const settlements = await prisma.settlement.findMany({ where: { drawId: f.draw.id } });
    return {
      commission: settlements.reduce((sum, row) => sum + row.commission, 0n),
      net: settlements.reduce((sum, row) => sum + row.net, 0n),
      gross: settlements.reduce((sum, row) => sum + row.gross, 0n),
    };
  }

  /** A1 25% ขาย 1,234.50 ได้คอม 308.625 · A2 ปรับเป็น 12.5% ขาย 100.04 ได้คอม 12.505 */
  async function halfSatangDraw() {
    await prisma.agent.update({ where: { id: f.agents.agent2.id }, data: { commissionRate: toRateE4("12.5") } });
    return settleWithoutWinners([
      { actor: f.actors.AGENT1, stakes: [["555", "1000.00"], ["556", "234.50"]] },
      { actor: f.actors.AGENT2, stakes: [["557", "100.04"]] },
    ]);
  }

  test("Settlement ปัดค่าคอมครึ่งสตางค์ขึ้นราย Agent และกราฟรายงวดของหน้าแรกตรงกับ Settlement", async () => {
    const totals = await halfSatangDraw();
    // 308.625 → 308.63 และ 12.505 → 12.51 รวม 321.14 สุทธิ 1,334.54 − 321.14 = 1,013.40
    expect(totals).toEqual({ commission: 32_114n, net: 101_340n, gross: 133_454n });
    const dashboard = await loadManagementDashboard(f.actors.OWNER, { drawId: f.draw.id });
    const [finance] = dashboard.drawFinance;
    expect([shown(finance!.commission), shown(finance!.net)]).toEqual([totals.commission, totals.net]);
  });

  /*
   * แก้แล้ว (hotfix e9d5e65 + ปรับเป็นสตางค์บนสาขานี้) — เดิมต่าง 1 สตางค์ทุกครั้ง บันทึกไว้ด้านล่าง
   *
   * คาด: การ์ดคอมมิชชัน 321.14 สุทธิ 1,013.40 (= ผลรวม Settlement และ = กราฟรายงวดบนหน้าเดียวกัน)
   * ได้: การ์ดคอมมิชชัน 321.13 สุทธิ 1,013.41 · กล่อง "สุทธิที่กิจการได้รับ" ก็ 321.13 / 1,013.41
   *
   * ต้นเหตุ src/lib/dashboard/management.ts
   *   :186-189 summary.commission = Σ (ยอดขาย × เรต / 100) เป็น float ไม่ปัดราย Agent
   *            (308.625 + 12.505 = 321.13) ขณะที่ Settlement ปัดราย Agent ก่อนรวม (308.63 + 12.51)
   *   :202     summary.net = gross − payout − commission ตัวนั้น จึงเพี้ยนตาม
   *   :227-229 businessBreakdown ปัดครั้งเดียวที่ผลรวมของทุก Agent ได้ 321.13 เช่นกัน
   * งวดที่คำนวณแล้วควรอ่าน commission/net จาก Settlement เหมือน drawFinance (:291-303)
   */
  test("การ์ดคอมมิชชันและสุทธิหน้าแรกตรงกับ Settlement ทุกสตางค์", async () => {
    const totals = await halfSatangDraw();
    const dashboard = await loadManagementDashboard(f.actors.OWNER, { drawId: f.draw.id });
    expect([shown(dashboard.summary.commission), shown(dashboard.summary.net)]).toEqual([totals.commission, totals.net]);
    expect([shown(dashboard.businessBreakdown.settled.commission), shown(dashboard.businessBreakdown.settled.net)])
      .toEqual([totals.commission, totals.net]);
  });

  /** A1 25% ขาย 1,000.00 คอม 250.00 แล้ว Owner เปลี่ยนเรต A1 เป็น 40% หลังคำนวณ */
  async function rateChangedAfterSettlement() {
    const totals = await settleWithoutWinners([{ actor: f.actors.AGENT1, stakes: [["555", "1000.00"]] }]);
    expect(totals).toEqual({ commission: 25_000n, net: 75_000n, gross: 100_000n });
    await prisma.agent.update({ where: { id: f.agents.agent1.id }, data: { commissionRate: toRateE4("40") } });
    return totals;
  }

  test("เปลี่ยนเรต Agent หลังคำนวณแล้ว: Settlement รายงาน และกราฟหน้าแรกยังใช้ค่าคอมที่ snapshot ไว้", async () => {
    const totals = await rateChangedAfterSettlement();
    const summary = await drawSummary(f.actors.OWNER, f.draw.id);
    const owner = (await loadOwnerReport(f.actors.OWNER, f.draw.id))!;
    const [book] = (await loadAccountingReport(f.actors.OWNER, parseAccountingQuery({ period: "all" }))).draws;
    const dashboard = await loadManagementDashboard(f.actors.OWNER, { drawId: f.draw.id });
    expect([
      shown(summary.commission), shown(owner.selected!.commission), shown(book!.commission),
      shown(dashboard.drawFinance[0]!.commission), shown(dashboard.businessBreakdown.settled.commission),
    ]).toEqual([totals.commission, totals.commission, totals.commission, totals.commission, totals.commission]);
  });

  /*
   * แก้แล้ว (hotfix e9d5e65) — เดิมการ์ดคอมมิชชันของงวดที่คำนวณแล้วเปลี่ยนตามเรตปัจจุบันทุกครั้ง
   *
   * คาด: คอมมิชชัน 250.00 สุทธิ 750.00 (= Settlement ที่ snapshot เรต 25% ไว้)
   * ได้: คอมมิชชัน 400.00 สุทธิ 600.00 — ต่างกัน 150.00 บาท จากงวดเดียว Agent เดียว
   *
   * ต้นเหตุ src/lib/dashboard/management.ts:170-189 rateOf() อ่านเรตจากโปรไฟล์ Agent
   * ปัจจุบันผ่าน commissionDecision ทุกงวด ไม่เว้นงวดที่มี Settlement แล้ว
   * (ทั้งที่ businessBreakdown บนหน้าเดียวกัน :219-220 ใช้ commissionRateSnapshot ถูกต้องแล้ว)
   */
  test("การ์ดคอมมิชชันหน้าแรกของงวดที่คำนวณแล้วใช้ค่าคอมที่ Settlement บันทึก ไม่ใช่เรตปัจจุบัน", async () => {
    const totals = await rateChangedAfterSettlement();
    const dashboard = await loadManagementDashboard(f.actors.OWNER, { drawId: f.draw.id });
    expect([shown(dashboard.summary.commission), shown(dashboard.summary.net)]).toEqual([totals.commission, totals.net]);
  });
});

describe("เงินเดิมพันที่ส่งมาเกินสองตำแหน่ง", () => {
  /*
   * ช่องกรอกบนหน้าเว็บกันทศนิยมเกินสองตำแหน่ง (fieldChecks.ts) แต่ service ไม่กัน
   * คำขอที่ส่งตรงมาจึงถูกปัดครึ่งขึ้นเป็นสตางค์แบบเงียบ ๆ (1.005 → 1.01)
   * สิ่งที่ห้ามเกิดคือหัวบิลปัดจากผลรวมดิบ (2.01) ขณะที่บรรทัดปัดทีละรายการ (1.01 + 1.01)
   * เพราะ Settlement นับจากบรรทัด แต่รายงานนับจากหัวบิล ยอดสองฝั่งจะไม่เท่ากัน
   */
  test("ยืนยันได้ทั้งสองเส้นทาง แต่หัวบิลเท่ากับผลรวมบรรทัดเสมอ และยอดขายรายงานเท่ากับ Settlement", async () => {
    const top = f.prizeTypes.threeTop.id;
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "ส่งตรง",
      items: [{ prizeTypeId: top, number: "555", stake: "1.005" }, { prizeTypeId: top, number: "556", stake: "1.005" }],
    });
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ร่างส่งตรง" });
    await replaceDraftItems(f.actors.AGENT1, billId, [
      { prizeTypeId: top, number: "557", stake: "1.005" },
      { prizeTypeId: top, number: "558", stake: "1.005" },
    ]);
    await confirmBill(f.actors.AGENT1, billId);

    for (const id of [placed.billId, billId]) {
      const bill = await prisma.bill.findUniqueOrThrow({ where: { id }, include: { items: true } });
      expect(bill.items.map((item) => item.stake)).toEqual([101n, 101n]);
      expect(bill.totalStake).toBe(202n);
    }

    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await enterResultsBatch(f.actors.ADMIN, { drawId: f.draw.id, results: [{ prizeTypeId: top, values: ["555"] }] });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    const settlement = await prisma.settlement.findFirstOrThrow({ where: { drawId: f.draw.id } });
    // จ่ายจากยอดที่ปัดแล้ว 1.01 × 900 = 909.00 ไม่ใช่ 1.005 × 900 = 904.50
    expect([settlement.gross, settlement.payout]).toEqual([404n, 90_900n]);
    const summary = await drawSummary(f.actors.OWNER, f.draw.id);
    expect([shown(summary.gross), shown(summary.payout)]).toEqual([settlement.gross, settlement.payout]);
  });
});
