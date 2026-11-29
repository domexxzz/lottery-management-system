import { moneyDecimal, moneyText, toSatang } from "@/lib/money";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { auditStatement, BatchGuardError, execute, guardClaimed, newToken, runBatch, table } from "@/lib/batch";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { commissionDrawDateKey, resolveCommissionPeriod } from "./commission-period";

const number = (value: unknown) => Number(value ?? 0);

function monthDate(month: string): Date {
  const period = resolveCommissionPeriod({ period: "month", date: month });
  if (period.mode !== "month" || !period.value) throw new ValidationError("เดือนที่เลือกไม่ถูกต้อง");
  return new Date(`${period.value}-01T00:00:00.000Z`);
}

function auditValue(payment: {
  id: string;
  agentId: string;
  periodMonth: Date;
  /* สามคอลัมน์นี้เป็นจำนวนเต็มสตางค์ ประกาศชนิดให้ชัดเพื่อให้คอมไพเลอร์
     จับได้ถ้ามีใครอ่านตรง ๆ แทนที่จะผ่าน moneyText */
  thaiCommissionSnapshot: bigint;
  laoCommissionSnapshot: bigint;
  totalCommissionSnapshot: bigint;
  settlementCountSnapshot: number;
  paidAt: Date;
  paidById: string | null;
  voidedAt: Date | null;
  voidedById: string | null;
  note: string | null;
}) {
  return {
    id: payment.id,
    agentId: payment.agentId,
    month: payment.periodMonth.toISOString().slice(0, 7),
    thaiCommission: moneyText(payment.thaiCommissionSnapshot),
    laoCommission: moneyText(payment.laoCommissionSnapshot),
    totalCommission: moneyText(payment.totalCommissionSnapshot),
    settlementCount: payment.settlementCountSnapshot,
    paidAt: payment.paidAt.toISOString(),
    paidById: payment.paidById,
    voidedAt: payment.voidedAt?.toISOString() ?? null,
    voidedById: payment.voidedById,
    note: payment.note,
  };
}

/** ทำเครื่องหมายรายเดือนว่าได้จ่ายค่าคอมแล้ว พร้อม snapshot ยอดจริงในขณะนั้น */
export async function markAgentCommissionPaid(actor: Actor, input: { agentId: string; month: string; note?: string }) {
  requirePermission(actor, "commission.markPaid");
  const periodMonth = monthDate(input.month);
  const note = input.note?.trim().slice(0, 300) || null;

  const agent = await prisma.agent.findFirst({ where: { ...orgScope(actor), id: input.agentId }, select: { id: true, code: true, name: true } });
  if (!agent) throw new NotFoundError("ไม่พบ Agent");

  const draws = await prisma.draw.findMany({
    where: orgScope(actor),
    select: { id: true, lotteryType: true, drawDate: true, cutoffAt: true },
  });
  const monthDraws = draws.filter((draw) => commissionDrawDateKey(draw.drawDate ?? draw.cutoffAt).startsWith(input.month));
  const thaiIds = monthDraws.filter((draw) => draw.lotteryType === "THAI_GOVERNMENT").map((draw) => draw.id);
  const laoIds = monthDraws.filter((draw) => draw.lotteryType === "LAO" || draw.lotteryType === "LAO_SET").map((draw) => draw.id);
  const allIds = [...thaiIds, ...laoIds];
  if (allIds.length === 0) throw new ValidationError("เดือนนี้ไม่มีงวดที่ใช้คำนวณค่าคอม");

  const [overall, thai, lao] = await Promise.all([
    prisma.settlement.aggregate({
      where: { organizationId: actor.organizationId, agentId: agent.id, drawId: { in: allIds } },
      _count: { _all: true },
      _sum: { commission: true },
    }),
    thaiIds.length
      ? prisma.settlement.aggregate({ where: { organizationId: actor.organizationId, agentId: agent.id, drawId: { in: thaiIds } }, _sum: { commission: true } })
      : Promise.resolve({ _sum: { commission: null } }),
    laoIds.length
      ? prisma.settlement.aggregate({ where: { organizationId: actor.organizationId, agentId: agent.id, drawId: { in: laoIds } }, _sum: { commission: true } })
      : Promise.resolve({ _sum: { commission: null } }),
  ]);
  // ปัดสองตำแหน่งแล้วเก็บเป็นสตางค์ คอลัมน์ปลายทางเป็นจำนวนเต็ม
  const totalCommission = toSatang(moneyDecimal(overall._sum.commission).toDecimalPlaces(2));
  if (overall._count._all === 0) throw new ValidationError("Agent คนนี้ยังไม่มี Settlement ที่คำนวณแล้วในเดือนที่เลือก");

  const key = { organizationId_agentId_periodMonth: { organizationId: actor.organizationId, agentId: agent.id, periodMonth } };
  // ยอดทุกช่องเป็นจำนวนเต็มสตางค์ ตรงกับคอลัมน์ปลายทาง
  const snapshot = {
    thaiCommissionSnapshot: toSatang(moneyDecimal(thai._sum.commission)),
    laoCommissionSnapshot: toSatang(moneyDecimal(lao._sum.commission)),
    totalCommissionSnapshot: totalCommission,
    settlementCountSnapshot: overall._count._all,
  };
  /*
   * กดจ่ายซ้ำโดยยอดไม่เปลี่ยน คืนรายการเดิม ไม่เขียนเวลาจ่ายทับและไม่เขียน audit ซ้ำ (hotfix 69bdb97)
   * ยอดเปลี่ยน (คำนวณ Settlement ใหม่) หรือรายการถูกยกเลิกไปแล้ว ยังบันทึกใหม่ตามเดิม
   */
  const unchanged = (row: { voidedAt: Date | null; note: string | null; thaiCommissionSnapshot: bigint; laoCommissionSnapshot: bigint; totalCommissionSnapshot: bigint; settlementCountSnapshot: number }) =>
    row.voidedAt === null
    && row.note === note
    && row.thaiCommissionSnapshot === snapshot.thaiCommissionSnapshot
    && row.laoCommissionSnapshot === snapshot.laoCommissionSnapshot
    && row.totalCommissionSnapshot === snapshot.totalCommissionSnapshot
    && row.settlementCountSnapshot === snapshot.settlementCountSnapshot;

  const before = await prisma.agentCommissionPayment.findUnique({ where: key });
  if (before && unchanged(before)) return before;

  const now = new Date();
  const token = newToken();
  const reason = `ทำเครื่องหมายจ่ายค่าคอม ${input.month} ให้ ${agent.code} · ${agent.name}`;
  const paid = { ...snapshot, paidAt: now, paidById: actor.userId, note, voidedAt: null, voidedById: null };
  const payments = table("agent_commission_payments");
  /*
   * batch เดียว (Phase 3)
   *
   * ครั้งแรก: INSERT ... ON CONFLICT DO NOTHING แล้ว guard ว่าแถวที่เกิดเป็นของเรา กดพร้อมกันครั้งแรก
   * คำขอที่แพ้ถูกย้อน แล้วอ่านแถวของคำขอที่ชนะ ซึ่งยอดเท่ากัน จึงได้รายการเดิมคืน ไม่มี audit CREATE ซ้ำ
   * ครั้งถัดไป (ยอดเปลี่ยนหรือถูกยกเลิก): จองแถวด้วยโทเคนที่อ่านมา
   */
  const id = before?.id ?? newToken();
  const write = before
    ? execute(Prisma.sql`
      UPDATE ${payments} SET
        "thaiCommissionSnapshot" = CAST(${paid.thaiCommissionSnapshot} AS BIGINT), "laoCommissionSnapshot" = CAST(${paid.laoCommissionSnapshot} AS BIGINT),
        "totalCommissionSnapshot" = CAST(${paid.totalCommissionSnapshot} AS BIGINT), "settlementCountSnapshot" = CAST(${paid.settlementCountSnapshot} AS INTEGER),
        "paidAt" = ${now}, "paidById" = ${actor.userId}, "note" = ${note}, "voidedAt" = NULL, "voidedById" = NULL,
        "writeToken" = ${token}, "updatedAt" = ${now}
       WHERE "id" = ${id} AND COALESCE("writeToken", '') = ${before.writeToken ?? ""}`)
    : execute(Prisma.sql`
      INSERT INTO ${payments}
        ("id", "organizationId", "agentId", "periodMonth", "thaiCommissionSnapshot", "laoCommissionSnapshot", "totalCommissionSnapshot",
         "settlementCountSnapshot", "paidAt", "paidById", "note", "writeToken", "createdAt", "updatedAt")
      VALUES (${id}, ${actor.organizationId}, ${agent.id}, ${periodMonth}, CAST(${paid.thaiCommissionSnapshot} AS BIGINT),
              CAST(${paid.laoCommissionSnapshot} AS BIGINT), CAST(${paid.totalCommissionSnapshot} AS BIGINT),
              CAST(${paid.settlementCountSnapshot} AS INTEGER), ${now}, ${actor.userId}, ${note}, ${token}, ${now}, ${now})
      ON CONFLICT ("organizationId", "agentId", "periodMonth") DO NOTHING`);
  try {
    await runBatch([
      write,
      guardClaimed("agent_commission_payments", id, token),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        action: before ? "UPDATE" : "CREATE",
        entityType: "AgentCommissionPayment",
        entityId: id,
        before: before ? auditValue(before) : undefined,
        after: auditValue({ id, agentId: agent.id, periodMonth, ...paid }),
        reason,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // คำขออื่นบันทึกไประหว่างนั้น ถ้ายอดตรงกับที่เราจะบันทึกคือคำขอซ้ำที่แข่งกัน คืนรายการนั้น
    const current = await prisma.agentCommissionPayment.findUnique({ where: key });
    if (current && unchanged(current)) return current;
    throw new ConflictError("รายการจ่ายค่าคอมถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วตรวจยอดอีกครั้ง");
  }
  return prisma.agentCommissionPayment.findUniqueOrThrow({ where: key });
}

/** ยกเลิกเครื่องหมายโดยไม่ลบ record เพื่อให้ Audit ย้อนหลังได้ */
export async function unmarkAgentCommissionPaid(actor: Actor, input: { agentId: string; month: string }) {
  requirePermission(actor, "commission.markPaid");
  const periodMonth = monthDate(input.month);
  const payment = await prisma.agentCommissionPayment.findUnique({
    where: { organizationId_agentId_periodMonth: { organizationId: actor.organizationId, agentId: input.agentId, periodMonth } },
  });
  if (!payment || payment.voidedAt) throw new NotFoundError("ไม่พบรายการที่ทำเครื่องหมายว่าจ่ายแล้ว");

  // batch เดียว: จองแถวที่ยังไม่ถูกยกเลิกด้วยโทเคนที่อ่านมา ยกเลิกพร้อมกันได้ครั้งเดียว
  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("agent_commission_payments")} SET "voidedAt" = ${now}, "voidedById" = ${actor.userId}, "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${payment.id} AND "voidedAt" IS NULL AND COALESCE("writeToken", '') = ${payment.writeToken ?? ""}`),
      guardClaimed("agent_commission_payments", payment.id, token),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        action: "UPDATE",
        entityType: "AgentCommissionPayment",
        entityId: payment.id,
        before: auditValue(payment),
        after: auditValue({ ...payment, voidedAt: now, voidedById: actor.userId }),
        reason: `ยกเลิกเครื่องหมายจ่ายค่าคอม ${input.month}`,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    throw new NotFoundError("ไม่พบรายการที่ทำเครื่องหมายว่าจ่ายแล้ว");
  }
  return prisma.agentCommissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
}
