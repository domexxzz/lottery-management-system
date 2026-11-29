import { AgentStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { auditStatement, BatchGuardError, enumLiteral, execute, guard, newToken, runBatch, table } from "@/lib/batch";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { revokeAllSessionsForUser } from "@/lib/auth/session";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { toRateE4, toSatang, toSatangOrNull } from "@/lib/money";

export type AgentInput = {
  code: string;
  name: string;
  commissionRate: string;
  laoCommissionRate?: string;
  creditLimit: string;
  perNumberLimit: string;
};

function parseRate(raw: string): Prisma.Decimal {
  let value: Prisma.Decimal;
  try {
    value = new Prisma.Decimal(raw);
  } catch {
    throw new ValidationError("อัตราคอมมิชชันต้องเป็นตัวเลข");
  }
  if (value.lessThan(0) || value.greaterThan(100)) {
    throw new ValidationError("อัตราคอมมิชชันต้องอยู่ระหว่าง 0 ถึง 100");
  }
  return value;
}

/** ช่องวงเงินที่เว้นว่างหมายถึงไม่จำกัด ไม่ใช่ศูนย์ */
function parseOptionalLimit(raw: string, label: string): Prisma.Decimal | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  let value: Prisma.Decimal;
  try {
    value = new Prisma.Decimal(trimmed);
  } catch {
    throw new ValidationError(`${label}ต้องเป็นตัวเลข`);
  }
  if (value.lessThanOrEqualTo(0)) {
    throw new ValidationError(`${label}ต้องมากกว่า 0 หรือเว้นว่างเพื่อไม่จำกัด`);
  }
  return value;
}

export async function listAgents(actor: Actor) {
  requirePermission(actor, "report.viewAllAgents");

  return prisma.agent.findMany({
    where: orgScope(actor),
    orderBy: { code: "asc" },
    select: {
      id: true,
      code: true,
      name: true,
      commissionRate: true,
      laoCommissionRate: true,
      creditLimit: true,
      perNumberLimit: true,
      status: true,
      user: { select: { login: true, displayName: true } },
      _count: { select: { bills: true } },
    },
  });
}

export async function createAgent(actor: Actor, input: AgentInput): Promise<{ agentId: string }> {
  requirePermission(actor, "agent.manage");

  const code = input.code.trim().toUpperCase();
  const name = input.name.trim();
  if (code === "") throw new ValidationError("ต้องกรอกรหัส Agent");
  if (name === "") throw new ValidationError("ต้องกรอกชื่อ Agent");

  const commissionRate = parseRate(input.commissionRate);
  const laoCommissionRate = parseRate(input.laoCommissionRate?.trim() || "28");
  const creditLimit = parseOptionalLimit(input.creditLimit, "วงเงินรวมต่อรอบ");
  const perNumberLimit = parseOptionalLimit(input.perNumberLimit, "วงเงินต่อเลข");

  const duplicate = await prisma.agent.findFirst({
    where: { ...orgScope(actor), code },
    select: { id: true },
  });
  if (duplicate) throw new ConflictError(`รหัส Agent "${code}" ถูกใช้ไปแล้ว`);

  // batch เดียว (Phase 3): ตรวจรหัสซ้ำด้านบนเพื่อข้อความที่อ่านรู้เรื่องเท่านั้น ถ้ามีคนสร้างรหัสเดียวกันตัดหน้า
  // ON CONFLICT ทำให้ไม่มีแถวของเรา guard ย้อนทั้ง batch (รวม audit) แล้วตอบข้อความรหัสซ้ำเดิม
  const now = new Date();
  const agentId = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        INSERT INTO ${table("agents")}
          ("id", "organizationId", "code", "name", "commissionRate", "laoCommissionRate", "commissionRateUpdatedAt",
           "creditLimit", "perNumberLimit", "status", "createdAt", "updatedAt")
        VALUES (${agentId}, ${actor.organizationId}, ${code}, ${name}, CAST(${toRateE4(commissionRate)} AS BIGINT),
                CAST(${toRateE4(laoCommissionRate)} AS BIGINT), ${now}, CAST(${toSatangOrNull(creditLimit)} AS BIGINT),
                CAST(${toSatangOrNull(perNumberLimit)} AS BIGINT), 'ACTIVE', ${now}, ${now})
        ON CONFLICT ("organizationId", "code") DO NOTHING`),
      guard("agent-created", Prisma.sql`EXISTS (SELECT 1 FROM ${table("agents")} WHERE "id" = ${agentId})`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "CREATE",
        entityType: "Agent",
        entityId: agentId,
        after: { id: agentId, code, name, status: "ACTIVE" },
      }, now),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError(`รหัส Agent "${code}" ถูกใช้ไปแล้ว`);
    throw error;
  }

  return { agentId };
}

/**
 * เปลี่ยนสถานะ Agent
 *
 * ระงับแล้วต้องตัด session ของผู้ใช้ที่ผูกอยู่ด้วย ไม่งั้นคนที่ login ค้างไว้
 * ยังสร้างบิลต่อได้จนกว่า session จะหมดอายุเอง
 */
export async function setAgentStatus(
  actor: Actor,
  agentId: string,
  status: AgentStatus,
  reason: string,
): Promise<void> {
  requirePermission(actor, "agent.manage");

  const trimmed = reason.trim();
  if (trimmed === "") throw new ValidationError("ต้องระบุเหตุผล");

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, ...orgScope(actor) },
    select: { id: true, status: true, userId: true, code: true },
  });
  if (!agent) throw new NotFoundError("ไม่พบ Agent");
  if (agent.status === status) {
    throw new ConflictError("Agent อยู่ในสถานะนี้อยู่แล้ว");
  }

  // batch เดียว (Phase 3): agents ไม่มี writeToken จึงจองด้วยสถานะที่อ่านมา สถานะเดิมใน audit จึงตรงกับ
  // ที่ถูกเปลี่ยนจริง guard ตรวจผลด้วยเวลาของการเขียนครั้งนี้ด้วย ไม่ใช่แค่สถานะปลายทาง เพราะคำขอที่ตั้ง
  // สถานะเดียวกันตัดหน้าก็ทำให้สถานะตรงได้โดยที่คำขอนี้ไม่ได้เปลี่ยนอะไร
  const now = new Date();
  const statusSql = enumLiteral(AgentStatus, status);
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("agents")} SET "status" = ${statusSql}, "updatedAt" = ${now}
         WHERE "id" = ${agent.id} AND "status" = ${enumLiteral(AgentStatus, agent.status)}`),
      guard("agent-status-changed", Prisma.sql`
        EXISTS (SELECT 1 FROM ${table("agents")} WHERE "id" = ${agent.id} AND "status" = ${statusSql} AND "updatedAt" = ${now})`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: status === "ACTIVE" ? "REACTIVATE" : "SUSPEND",
        entityType: "Agent",
        entityId: agent.id,
        before: { status: agent.status },
        after: { status },
        reason: trimmed,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.agent.findUnique({ where: { id: agent.id }, select: { status: true } });
    if (!current) throw new NotFoundError("ไม่พบ Agent");
    // อีกคำขอเปลี่ยนเป็นสถานะนี้ไปก่อน ตอบเหมือนเรียกซ้ำทีละครั้ง (คำขอนั้นตัด session ให้เองแล้ว)
    if (current.status === status) throw new ConflictError("Agent อยู่ในสถานะนี้อยู่แล้ว");
    throw new ConflictError("สถานะ Agent ถูกเปลี่ยนพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }

  if (status !== "ACTIVE" && agent.userId !== null) {
    await revokeAllSessionsForUser(agent.userId);
  }
}
