import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { removeCapOverride, setCapOverride } from "@/lib/lao/service";
import { updatePrizeType, type PrizeTypeInput } from "@/lib/prizeTypes/service";
import { createAgent, setAgentStatus } from "@/lib/agents/service";

/**
 * Phase 3 — เพดานเฉพาะเลข ประเภทรางวัล และ Agent ที่ย้ายจาก interactive transaction มาเป็น batch
 *
 * ทั้งสามตารางไม่มี writeToken การจองจึงใช้ค่าที่อ่านมา (updatedAt หรือสถานะ) เทสนี้ยิงคำขอพร้อมกัน
 * แล้วตรวจว่าห่วงโซ่ audit ต่อกันได้เสมอ: before ของรายการถัดไปเท่ากับ after ของรายการก่อน และ after
 * ของรายการสุดท้ายเท่ากับค่าในแถวจริง ถ้าการจองหลุด คำขอที่อ่านค่าเก่าจะเขียน audit ที่ before ผิด
 */

let f: Fixtures;
beforeEach(async () => { f = await freshFixtures(); });
afterAll(async () => { await prisma.$disconnect(); });

async function auditsOf(entityType: string, entityId: string) {
  return prisma.auditEvent.findMany({ where: { entityType, entityId }, orderBy: { id: "asc" } });
}

type Json = Record<string, unknown>;

describe("เพดานเฉพาะเลข", () => {
  test("ตั้งใหม่แล้วแก้ค่า audit บันทึกค่าเดิมถูก", async () => {
    const input = { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "123", cap: "3000" };
    await setCapOverride(f.actors.OWNER, input);
    await setCapOverride(f.actors.OWNER, { ...input, cap: "1500.50" });
    const row = await prisma.numberCapOverride.findFirstOrThrow({ where: { drawId: f.draw.id, number: "123" } });
    expect(row.cap).toBe(150050n);
    const audits = await auditsOf("NumberCapOverride", row.id);
    expect(audits.map((audit) => audit.action)).toEqual(["CREATE", "UPDATE"]);
    expect((audits[1]!.before as Json).cap).toBe("3000.00");
    expect((audits[1]!.after as Json).cap).toBe("1500.50");
  });

  test("ตั้งพร้อมกันหลายค่า ห่วงโซ่ audit ต่อกันและตรงกับค่าจริง", async () => {
    const caps = ["100", "200", "300", "400", "500"];
    const outcomes = await Promise.allSettled(caps.map((cap) =>
      setCapOverride(f.actors.OWNER, { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "777", cap })));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") expect(String(outcome.reason)).toMatch(/ถูกแก้พร้อมกัน/);
    }
    const rows = await prisma.numberCapOverride.findMany({ where: { drawId: f.draw.id, number: "777" } });
    expect(rows).toHaveLength(1);
    const audits = await auditsOf("NumberCapOverride", rows[0]!.id);
    expect(audits.length).toBe(outcomes.filter((outcome) => outcome.status === "fulfilled").length);
    expect(audits[0]!.action).toBe("CREATE");
    for (let i = 1; i < audits.length; i += 1) {
      expect((audits[i]!.before as Json).cap).toBe((audits[i - 1]!.after as Json).cap);
    }
    expect((audits.at(-1)!.after as Json).cap).toBe((Number(rows[0]!.cap) / 100).toFixed(2));
  });

  test("ตั้งค่าเดียวกันพร้อมกันสำเร็จทุกคำขอ และยกเลิกซ้ำพร้อมกันได้ audit เดียว", async () => {
    const input = { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "555", cap: "50" };
    await Promise.all([setCapOverride(f.actors.OWNER, input), setCapOverride(f.actors.OWNER, input)]);
    const row = await prisma.numberCapOverride.findFirstOrThrow({ where: { drawId: f.draw.id, number: "555" } });
    expect((await auditsOf("NumberCapOverride", row.id))[0]!.action).toBe("CREATE");

    const removed = await Promise.all([removeCapOverride(f.actors.OWNER, row.id), removeCapOverride(f.actors.OWNER, row.id)]);
    expect(removed.map((outcome) => outcome.drawId)).toEqual([f.draw.id, f.draw.id]);
    expect(await prisma.numberCapOverride.count({ where: { id: row.id } })).toBe(0);
    expect((await auditsOf("NumberCapOverride", row.id)).filter((audit) => audit.action === "CANCEL")).toHaveLength(1);
    expect(await prisma.batchGuard.count()).toBe(0);
  });

  test("งวดที่ปิดแล้วตั้งหรือยกเลิกไม่ได้", async () => {
    const input = { drawId: f.draw.id, prizeTypeId: f.prizeTypes.threeTop.id, number: "999", cap: "10" };
    await setCapOverride(f.actors.OWNER, input);
    const row = await prisma.numberCapOverride.findFirstOrThrow({ where: { drawId: f.draw.id, number: "999" } });
    await prisma.draw.update({ where: { id: f.draw.id }, data: { status: "LOCKED" } });
    await expect(setCapOverride(f.actors.OWNER, { ...input, cap: "20" })).rejects.toThrow(/เฉพาะงวดที่ยังเปิดรับ/);
    await expect(removeCapOverride(f.actors.OWNER, row.id)).rejects.toThrow(/เฉพาะงวดที่ยังเปิดรับ/);
  });
});

describe("ประเภทรางวัล", () => {
  const input = (payoutRate: string): PrizeTypeInput => ({
    name: "3 ตัวบน",
    digits: "3",
    resultDigits: "",
    matchRule: "EXACT",
    payoutRate,
    maxStakePerItem: "",
    isActive: true,
  });

  test("แก้พร้อมกัน ห่วงโซ่ audit ต่อกันและตรงกับค่าจริง", async () => {
    const rates = ["800", "750", "700", "650"];
    const outcomes = await Promise.allSettled(rates.map((rate) =>
      updatePrizeType(f.actors.ADMIN, f.prizeTypes.threeTop.id, input(rate), "ปรับอัตรา")));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") expect(String(outcome.reason)).toMatch(/ถูกแก้พร้อมกัน/);
    }
    const audits = await auditsOf("PrizeType", f.prizeTypes.threeTop.id);
    expect(audits.length).toBe(outcomes.filter((outcome) => outcome.status === "fulfilled").length);
    expect((audits[0]!.before as Json).payoutRate).toBe("900.0000");
    for (let i = 1; i < audits.length; i += 1) {
      expect((audits[i]!.before as Json).payoutRate).toBe((audits[i - 1]!.after as Json).payoutRate);
    }
    const row = await prisma.prizeType.findUniqueOrThrow({ where: { id: f.prizeTypes.threeTop.id } });
    expect((audits.at(-1)!.after as Json).payoutRate).toBe((Number(row.payoutRate) / 10_000).toFixed(4));
  });

  test("แก้ค่าครบทุกช่องบันทึกถูกต้อง", async () => {
    await updatePrizeType(f.actors.ADMIN, f.prizeTypes.runTop.id, {
      name: "วิ่งบนใหม่", digits: "1", resultDigits: "3", matchRule: "CONTAINS_DIGIT", payoutRate: "3.25", maxStakePerItem: "99.50", isActive: false,
    }, "ทดสอบ");
    const row = await prisma.prizeType.findUniqueOrThrow({ where: { id: f.prizeTypes.runTop.id } });
    expect(row).toMatchObject({ name: "วิ่งบนใหม่", digits: 1, resultDigits: 3, matchRule: "CONTAINS_DIGIT", payoutRate: 32_500n, maxStakePerItem: 9_950n, isActive: false });
  });
});

describe("Agent", () => {
  const agentInput = { code: "N001", name: "ตัวแทนใหม่", commissionRate: "25", creditLimit: "", perNumberLimit: "500" };

  test("สร้างรหัสเดียวกันพร้อมกันได้รายเดียว อีกคำขอได้ข้อความรหัสซ้ำ", async () => {
    const outcomes = await Promise.allSettled([createAgent(f.actors.OWNER, agentInput), createAgent(f.actors.OWNER, agentInput)]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/ถูกใช้ไปแล้ว/);
    const agents = await prisma.agent.findMany({ where: { organizationId: f.org.id, code: "N001" } });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ commissionRate: 250_000n, laoCommissionRate: 280_000n, creditLimit: null, perNumberLimit: 50_000n, status: "ACTIVE" });
    expect(await auditsOf("Agent", agents[0]!.id)).toHaveLength(1);
    expect(await prisma.batchGuard.count()).toBe(0);
  });

  test("ระงับพร้อมกันสำเร็จครั้งเดียว อีกคำขอได้ข้อความสถานะเดิม", async () => {
    const outcomes = await Promise.allSettled([
      setAgentStatus(f.actors.OWNER, f.agents.agent1.id, "SUSPENDED", "ทดสอบ"),
      setAgentStatus(f.actors.OWNER, f.agents.agent1.id, "SUSPENDED", "ทดสอบ"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/อยู่ในสถานะนี้อยู่แล้ว/);
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: f.agents.agent1.id } })).status).toBe("SUSPENDED");
    const audits = await auditsOf("Agent", f.agents.agent1.id);
    expect(audits.map((audit) => [audit.action, (audit.before as Json).status])).toEqual([["SUSPEND", "ACTIVE"]]);

    await setAgentStatus(f.actors.OWNER, f.agents.agent1.id, "ACTIVE", "คืนสิทธิ์");
    expect((await auditsOf("Agent", f.agents.agent1.id)).at(-1)!.action).toBe("REACTIVATE");
  });
});
