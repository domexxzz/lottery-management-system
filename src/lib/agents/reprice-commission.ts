import { commissionDecision, agentPromotionOf, promotionGroupOf } from "@/lib/agents/commission";
import { execute, runBatch, table, type BatchStatement } from "@/lib/batch";
import { prisma } from "@/lib/db";
import { commissionOf, moneyDecimal, netOf, toRateE4, toSatang } from "@/lib/money";
import { commissionDrawDateKey } from "@/lib/reports/commission-period";
import { Prisma } from "@prisma/client";

/**
 * คำนวณค่าคอมย้อนหลังทันทีเมื่อแก้นโยบายค่าคอมของ Agent
 *
 * Settlement และรายการที่ทำเครื่องหมายว่าจ่ายแล้วต้องแสดงยอดเดียวกับเรตปัจจุบัน
 * จึงอัปเดต snapshot ทางการเงินทั้งหมด แต่ไม่เปลี่ยนสถานะการตรวจ/อนุมัติ เวลา
 * หรือผู้ที่ทำเครื่องหมายว่าจ่ายแล้ว
 */
export async function repriceAgentCommission(organizationId: string, agentId: string): Promise<void> {
  const [agent, settlements, payments] = await Promise.all([
    prisma.agent.findFirst({ where: { id: agentId, organizationId }, select: {
      commissionRate: true, laoCommissionRate: true,
      commissionPromotionStartsOn: true, commissionPromotionEndsOn: true,
      commissionPromotionThaiMinGross: true, commissionPromotionLaoMinGross: true,
      commissionPromotionThaiRate: true, commissionPromotionLaoRate: true,
    } }),
    prisma.settlement.findMany({
      where: { organizationId, agentId },
      select: { id: true, gross: true, payout: true, draw: { select: { lotteryType: true, drawDate: true, cutoffAt: true } } },
    }),
    prisma.agentCommissionPayment.findMany({ where: { organizationId, agentId, voidedAt: null }, select: { id: true, periodMonth: true } }),
  ]);
  if (!agent || settlements.length === 0) return;

  const policy = agentPromotionOf(agent);
  const startsOn = agent.commissionPromotionStartsOn?.toISOString().slice(0, 10) ?? null;
  const endsOn = agent.commissionPromotionEndsOn?.toISOString().slice(0, 10) ?? null;
  const promotionGross = { THAI: new Prisma.Decimal(0), LAO: new Prisma.Decimal(0) };
  for (const row of settlements) {
    const day = commissionDrawDateKey(row.draw.drawDate ?? row.draw.cutoffAt);
    if (startsOn && endsOn && day >= startsOn && day <= endsOn) {
      const group = promotionGroupOf(row.draw.lotteryType);
      promotionGross[group] = promotionGross[group].plus(moneyDecimal(row.gross));
    }
  }
  const repriced = settlements.map((row) => {
    const gross = moneyDecimal(row.gross);
    const payout = moneyDecimal(row.payout);
    const drawDay = commissionDrawDateKey(row.draw.drawDate ?? row.draw.cutoffAt);
    const decision = commissionDecision({
      agent: policy,
      lotteryType: row.draw.lotteryType,
      drawDay,
      gross,
      promotionGross: promotionGross[promotionGroupOf(row.draw.lotteryType)],
    });
    const commission = commissionOf({ gross, payout, commissionRatePercent: decision.rate });
    return {
      ...row,
      month: drawDay.slice(0, 7),
      commission: toSatang(commission),
      net: toSatang(netOf({ gross, payout, commission })),
      rate: toRateE4(decision.rate),
      baseRate: toRateE4(decision.baseRate),
      promotionApplied: decision.promotionApplied,
    };
  });

  const settlementsTable = table("settlements");
  const statements: BatchStatement[] = repriced.map((row) => execute(Prisma.sql`
    UPDATE ${settlementsTable} SET
      "commission" = CAST(${row.commission} AS BIGINT), "net" = CAST(${row.net} AS BIGINT),
      "commissionRateSnapshot" = CAST(${row.rate} AS BIGINT),
      "commissionBaseRateSnapshot" = CAST(${row.baseRate} AS BIGINT),
      "commissionPromotionApplied" = ${row.promotionApplied}
    WHERE "id" = ${row.id} AND "organizationId" = ${organizationId} AND "agentId" = ${agentId}`));

  const paymentsTable = table("agent_commission_payments");
  for (const payment of payments) {
    const month = commissionDrawDateKey(payment.periodMonth).slice(0, 7);
    const rows = repriced.filter((row) => row.month === month);
    const thai = rows.filter((row) => row.draw.lotteryType === "THAI_GOVERNMENT").reduce((sum, row) => sum + row.commission, 0n);
    const lao = rows.filter((row) => row.draw.lotteryType !== "THAI_GOVERNMENT").reduce((sum, row) => sum + row.commission, 0n);
    statements.push(execute(Prisma.sql`
      UPDATE ${paymentsTable} SET
        "thaiCommissionSnapshot" = CAST(${thai} AS BIGINT), "laoCommissionSnapshot" = CAST(${lao} AS BIGINT),
        "totalCommissionSnapshot" = CAST(${thai + lao} AS BIGINT),
        "settlementCountSnapshot" = CAST(${rows.length} AS INTEGER), "updatedAt" = ${new Date()}
      WHERE "id" = ${payment.id} AND "organizationId" = ${organizationId} AND "agentId" = ${agentId}`));
  }

  await runBatch(statements);
}
