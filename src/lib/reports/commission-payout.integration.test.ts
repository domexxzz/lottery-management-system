import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { toRateE4, toSatang } from "@/lib/money";
import { loadCommissionPayoutReport } from "./commission-payout";

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("อัตราค่าคอมในรายงานเตรียมจ่าย", () => {
  test("แยกอัตราที่ใช้จริงของหวยไทยและหวยลาว", async () => {
    const laoDraw = await prisma.draw.create({
      data: {
        organizationId: f.org.id,
        name: "งวดลาวทดสอบ",
        lotteryType: "LAO",
        drawDate: f.draw.drawDate,
        opensAt: f.draw.opensAt,
        cutoffAt: f.draw.cutoffAt,
        status: "LOCKED",
      },
    });
    await prisma.settlement.createMany({
      data: [
        {
          organizationId: f.org.id, drawId: f.draw.id, agentId: f.agents.agent1.id,
          gross: toSatang("1000"), payout: toSatang("0"), commission: toSatang("320"), net: toSatang("680"),
          commissionRateSnapshot: toRateE4("32"), commissionPromotionApplied: true,
        },
        {
          organizationId: f.org.id, drawId: laoDraw.id, agentId: f.agents.agent1.id,
          gross: toSatang("1000"), payout: toSatang("0"), commission: toSatang("300"), net: toSatang("700"),
          commissionRateSnapshot: toRateE4("30"), commissionPromotionApplied: false,
        },
      ],
    });

    const report = await loadCommissionPayoutReport(f.actors.ADMIN, {});
    expect(report.rows[0]).toMatchObject({
      thaiBaseRates: [], thaiPromotionRates: [32], thaiPromotionDrawCount: 1,
      laoBaseRates: [30], laoPromotionRates: [], laoPromotionDrawCount: 0,
    });
  });
});
