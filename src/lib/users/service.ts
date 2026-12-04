import type { AgentStatus } from "@prisma/client";
import { Prisma, Role, UserStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  auditStatement,
  BatchGuardError,
  chunked,
  enumLiteral,
  execute,
  guard,
  guardClaimed,
  newToken,
  runBatch,
  table,
  type BatchStatement,
} from "@/lib/batch";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { parseDay, todayInBangkok } from "@/lib/draws/range";
import { agentPromotionOf, promotionStatus, type PromotionStatus } from "@/lib/agents/commission";
import { repriceAgentCommission } from "@/lib/agents/reprice-commission";
import { agentIdentityAfter, validateOwnerSetPassword } from "./identity";
import { moneyDecimal, moneyDecimalOrNull, rateDecimal, rateDecimalOrNull, rateText, toRateE4, toRateE4OrNull, toSatang, toSatangOrNull } from "@/lib/money";

export type ManagedRole = Extract<Role, "ADMIN" | "AGENT">;

export type CreateManagedUserInput = {
  /** ใช้กับ Admin เท่านั้น — Agent ได้ชื่อผู้ใช้อัตโนมัติ A1, A2, … */
  login?: string;
  displayName: string;
  password: string;
  role: ManagedRole;
  agentCode?: string;
  commissionRate?: string;
  laoCommissionRate?: string;
  creditLimit?: string;
  perNumberLimit?: string;
};

export type UpdateManagedUserInput = {
  displayName: string;
  role: ManagedRole;
  status: UserStatus;
  password?: string;
  agentCode?: string;
  agentName?: string;
  commissionRate?: string;
  laoCommissionRate?: string;
  commissionPromotionStartsOn?: string;
  commissionPromotionEndsOn?: string;
  commissionPromotionThaiMinGross?: string;
  commissionPromotionLaoMinGross?: string;
  commissionPromotionThaiRate?: string;
  commissionPromotionLaoRate?: string;
  creditLimit?: string;
  perNumberLimit?: string;
};

const AGENT_COMMISSION_RATE = new Prisma.Decimal(30);
const AGENT_LAO_COMMISSION_RATE = new Prisma.Decimal(28);

function decimal(raw: string | undefined, label: string, optional = false): Prisma.Decimal | null {
  const value = raw?.trim() ?? "";
  if (optional && value === "") return null;
  try {
    const parsed = new Prisma.Decimal(value);
    if (parsed.lessThan(0) || (!optional && parsed.greaterThan(100))) {
      throw new Error();
    }
    if (optional && parsed.lessThanOrEqualTo(0)) throw new Error();
    return parsed;
  } catch {
    throw new ValidationError(optional ? `${label}ต้องมากกว่า 0 หรือเว้นว่าง` : `${label}ต้องอยู่ระหว่าง 0 ถึง 100`);
  }
}

/** ช่องโปรโมชั่นดิบจากฟอร์ม ใช้ร่วมกันทั้งแก้ทีละคนและตั้งรวมหลายคน */
export type CommissionPromotionInput = {
  commissionPromotionStartsOn?: string;
  commissionPromotionEndsOn?: string;
  commissionPromotionThaiMinGross?: string;
  commissionPromotionLaoMinGross?: string;
  commissionPromotionThaiRate?: string;
  commissionPromotionLaoRate?: string;
};

function commissionPromotion(input: CommissionPromotionInput) {
  const raw = {
    startsOn: input.commissionPromotionStartsOn?.trim() ?? "",
    endsOn: input.commissionPromotionEndsOn?.trim() ?? "",
    thaiMinGross: input.commissionPromotionThaiMinGross?.trim() ?? "",
    laoMinGross: input.commissionPromotionLaoMinGross?.trim() ?? "",
    thaiRate: input.commissionPromotionThaiRate?.trim() ?? "",
    laoRate: input.commissionPromotionLaoRate?.trim() ?? "",
  };
  const values = Object.values(raw);
  if (values.every((value) => value === "")) {
    return { startsOn: null, endsOn: null, thaiMinGross: null, laoMinGross: null, thaiRate: null, laoRate: null };
  }
  if (!raw.startsOn || !raw.endsOn) throw new ValidationError("กรุณากรอกช่วงวันโปรโมชั่นให้ครบ");
  if (Boolean(raw.thaiMinGross) !== Boolean(raw.thaiRate)) throw new ValidationError("กรุณากรอกยอดขั้นต่ำและค่าคอมหวยรัฐบาลให้ครบทั้งคู่");
  if (Boolean(raw.laoMinGross) !== Boolean(raw.laoRate)) throw new ValidationError("กรุณากรอกยอดขั้นต่ำและค่าคอมหวยลาว Family ให้ครบทั้งคู่");
  if (!raw.thaiMinGross && !raw.laoMinGross) throw new ValidationError("กรุณาตั้งโปรโมชั่นหวยรัฐบาลหรือหวยลาวอย่างน้อยหนึ่งประเภท");
  const startsOn = parseDay(raw.startsOn);
  const endsOn = parseDay(raw.endsOn);
  if (!startsOn || !endsOn) throw new ValidationError("วันที่โปรโมชั่นไม่ถูกต้อง");
  if (endsOn < startsOn) throw new ValidationError("วันสิ้นสุดโปรโมชั่นต้องไม่ก่อนวันเริ่มต้น");
  const thaiMinGross = decimal(raw.thaiMinGross, "ยอดขายขั้นต่ำหวยรัฐบาล", true);
  const laoMinGross = decimal(raw.laoMinGross, "ยอดขายขั้นต่ำหวยลาว Family", true);
  const thaiRate = raw.thaiRate ? decimal(raw.thaiRate, "ค่าคอมโปรโมชั่นหวยรัฐบาล") : null;
  const laoRate = raw.laoRate ? decimal(raw.laoRate, "ค่าคอมโปรโมชั่นหวยลาว Family") : null;
  return {
    startsOn: new Date(`${startsOn}T00:00:00.000Z`),
    endsOn: new Date(`${endsOn}T00:00:00.000Z`),
    thaiMinGross,
    laoMinGross,
    thaiRate,
    laoRate,
  };
}

export async function listManagedUsers(actor: Actor) {
  requirePermission(actor, "user.manage");
  return prisma.user.findMany({
    where: {
      organizationId: actor.organizationId,
      deletedAt: null,
      role: { in: ["ADMIN", "AGENT"] as Role[] },
    },
    orderBy: [{ role: "asc" }, { createdAt: "desc" }],
    select: {
      id: true,
      login: true,
      displayName: true,
      role: true,
      status: true,
      mustChangePassword: true,
      lastLoginAt: true,
      createdAt: true,
      agent: { select: { id: true, code: true, name: true, status: true } },
    },
  });
}

/** ชื่อผู้ใช้และรหัส Agent ถัดไปขององค์กร (นับรวมบัญชีที่ถูกซ่อน จึงไม่ใช้เลขของบัญชีที่มีประวัติซ้ำ) */
export async function nextAgentIdentity(
  organizationId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{ login: string; code: string }> {
  const [users, agents] = await Promise.all([
    client.user.findMany({ where: { organizationId, login: { startsWith: "a" } }, select: { login: true } }),
    client.agent.findMany({ where: { organizationId, code: { startsWith: "A" } }, select: { code: true } }),
  ]);
  return agentIdentityAfter(users.map((user) => user.login), agents.map((agent) => agent.code));
}

/** ข้อความทั้งหมดของ error รวม meta และ cause ที่ driver adapter ซ้อนไว้ */
function errorText(error: unknown, depth = 0): string {
  if (depth > 5 || error === null || error === undefined) return "";
  if (typeof error !== "object") return String(error);
  const record = error as { message?: unknown; cause?: unknown; meta?: unknown };
  return [
    typeof record.message === "string" ? record.message : "",
    record.meta ? JSON.stringify(record.meta) : "",
    errorText(record.cause, depth + 1),
  ].join(" ");
}

/*
 * ทำไมตรวจทั้งรหัส Prisma และข้อความ
 *
 * คำสั่ง raw ใน batch ไม่ได้ P2002/P2003 แบบ ORM แต่ได้ P2010 ที่มีรหัส Postgres (23505/23503)
 * และชนิดของ driver adapter ซ้อนอยู่ใน meta ส่วน D1 (Phase 5) บอกเป็นข้อความของ SQLite
 * จึงต้องรู้จักทุกรูปแบบ ไม่อย่างนั้นการลองเลข Agent ถัดไปและการซ่อนบัญชีแทนการลบจะไม่ทำงาน
 */
function isUniqueViolation(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return true;
  const text = errorText(error);
  return text.includes("UniqueConstraintViolation") || text.includes("23505") || text.includes("UNIQUE constraint failed");
}

function isForeignKeyViolation(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2003" || error.code === "P2014")) return true;
  const text = errorText(error);
  return text.includes("ForeignKeyConstraintViolation") || text.includes("23503") || text.includes("FOREIGN KEY constraint failed");
}

/**
 * ตัด session ที่ค้างอยู่ทั้งหมดของผู้ใช้ ในรูปคำสั่งของ batch
 *
 * อยู่ในก้อนเดียวกับการเปลี่ยนรหัสผ่าน ระงับ หรือซ่อนบัญชี เดิมตัดหลัง transaction commit แล้ว
 * ถ้าการตัดล้ม รหัสผ่านเปลี่ยนแล้วแต่ session เดิมยังใช้ได้ ตอนนี้สำเร็จหรือย้อนพร้อมกัน
 */
function revokeSessionsStatement(userId: string, now: Date): BatchStatement {
  return execute(Prisma.sql`
    UPDATE ${table("sessions")} SET "revokedAt" = ${now} WHERE "userId" = ${userId} AND "revokedAt" IS NULL`);
}

type AgentRowValues = {
  code: string;
  name: string;
  commissionRate: bigint;
  laoCommissionRate: bigint;
  commissionPromotionStartsOn: Date | null;
  commissionPromotionEndsOn: Date | null;
  commissionPromotionThaiMinGross: bigint | null;
  commissionPromotionLaoMinGross: bigint | null;
  commissionPromotionThaiRate: bigint | null;
  commissionPromotionLaoRate: bigint | null;
  creditLimit: bigint | null;
  perNumberLimit: bigint | null;
  status: "ACTIVE" | "SUSPENDED";
  userId: string;
};

const nullableBigInt = (value: bigint | null) => Prisma.sql`CAST(${value} AS BIGINT)`;
const agentStatusLiteral = (status: "ACTIVE" | "SUSPENDED" | "CLOSED") =>
  Prisma.raw(status === "ACTIVE" ? "'ACTIVE'" : status === "SUSPENDED" ? "'SUSPENDED'" : "'CLOSED'");

/** สร้างแถว Agent ด้วย VALUES ทุกคอลัมน์ NOT NULL ที่ไม่มีค่าเริ่มต้นในฐานข้อมูลต้องใส่เอง */
function insertAgentStatement(organizationId: string, id: string, values: AgentRowValues, now: Date): BatchStatement {
  return execute(Prisma.sql`
    INSERT INTO ${table("agents")}
      ("id", "organizationId", "code", "name", "commissionRate", "laoCommissionRate", "commissionRateUpdatedAt",
       "commissionPromotionStartsOn", "commissionPromotionEndsOn", "commissionPromotionThaiMinGross", "commissionPromotionLaoMinGross",
       "commissionPromotionThaiRate", "commissionPromotionLaoRate", "creditLimit", "perNumberLimit", "status", "userId", "createdAt", "updatedAt")
    VALUES (${id}, ${organizationId}, ${values.code}, ${values.name}, CAST(${values.commissionRate} AS BIGINT), CAST(${values.laoCommissionRate} AS BIGINT), ${now},
            ${values.commissionPromotionStartsOn}, ${values.commissionPromotionEndsOn}, ${nullableBigInt(values.commissionPromotionThaiMinGross)},
            ${nullableBigInt(values.commissionPromotionLaoMinGross)}, ${nullableBigInt(values.commissionPromotionThaiRate)},
            ${nullableBigInt(values.commissionPromotionLaoRate)}, ${nullableBigInt(values.creditLimit)}, ${nullableBigInt(values.perNumberLimit)},
            ${agentStatusLiteral(values.status)}, ${values.userId}, ${now}, ${now})`);
}

/** Agent ในรูปที่ audit เดิมบันทึก (ค่าที่เป็น BigInt แปลงเป็นข้อความเหมือนเดิม) */
function agentAuditValue(id: string, values: AgentRowValues) {
  const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;
  return {
    id,
    code: values.code,
    name: values.name,
    status: values.status,
    commissionRate: rateText(values.commissionRate),
    laoCommissionRate: rateText(values.laoCommissionRate),
    commissionPromotionStartsOn: day(values.commissionPromotionStartsOn),
    commissionPromotionEndsOn: day(values.commissionPromotionEndsOn),
    commissionPromotionThaiMinGross: values.commissionPromotionThaiMinGross?.toString() ?? null,
    commissionPromotionLaoMinGross: values.commissionPromotionLaoMinGross?.toString() ?? null,
    commissionPromotionThaiRate: values.commissionPromotionThaiRate?.toString() ?? null,
    commissionPromotionLaoRate: values.commissionPromotionLaoRate?.toString() ?? null,
    creditLimit: values.creditLimit?.toString() ?? null,
    perNumberLimit: values.perNumberLimit?.toString() ?? null,
  };
}

const sameDate = (a: Date | null, b: Date | null) => (a === null || b === null ? a === b : a.getTime() === b.getTime());

/**
 * Owner สร้างบัญชี Admin หรือ Agent
 *
 * - Agent: ชื่อผู้ใช้และรหัส Agent ตั้งอัตโนมัติ (A1, A2, …)
 * - รหัสผ่านตั้งได้ตามต้องการ และไม่บังคับเปลี่ยนตอนเข้าครั้งแรก เพราะ Owner เป็นผู้ดูแลรหัสผ่านให้
 */
export async function createManagedUser(
  actor: Actor,
  input: CreateManagedUserInput,
): Promise<{ login: string; agentCode: string | null }> {
  requirePermission(actor, "user.manage");

  const displayName = input.displayName.trim();
  if (!displayName) throw new ValidationError("กรุณากรอกชื่อที่แสดง");
  const passwordError = validateOwnerSetPassword(input.password);
  if (passwordError) throw new ValidationError(passwordError);
  if (input.role !== "ADMIN" && input.role !== "AGENT") throw new ForbiddenError("Owner กำหนดได้เฉพาะบทบาท Admin หรือ Agent");

  let adminLogin = "";
  if (input.role === "ADMIN") {
    adminLogin = (input.login ?? "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,64}$/.test(adminLogin)) throw new ValidationError("ชื่อผู้ใช้ต้องมี 3–64 ตัว และใช้ a-z, 0-9, จุด ขีดกลาง หรือขีดล่าง");
    const duplicateLogin = await prisma.user.findUnique({
      where: { organizationId_login: { organizationId: actor.organizationId, login: adminLogin } },
      select: { id: true },
    });
    if (duplicateLogin) throw new ConflictError(`ชื่อผู้ใช้ "${adminLogin}" ถูกใช้แล้ว`);
  }

  const passwordHash = await hashPassword(input.password);
  // อัตราธุรกิจคงที่ 30% จากยอดเดิมพันรวม ไม่เชื่อค่าที่แก้จากฝั่ง client
  const commissionRate = input.role === "AGENT" ? AGENT_COMMISSION_RATE : null;
  const laoCommissionRate = input.role === "AGENT" ? AGENT_LAO_COMMISSION_RATE : null;
  const creditLimit = input.role === "AGENT" ? decimal(input.creditLimit, "วงเงินรวมต่องวด", true) : null;
  const perNumberLimit = input.role === "AGENT" ? decimal(input.perNumberLimit, "วงเงินต่อเลข", true) : null;

  /*
   * สร้างพร้อมกันสองคนอาจได้เลขเดียวกัน — unique constraint จะกันไว้ แล้วลองเลขถัดไป
   *
   * batch เดียว (Phase 3): เลขถัดไปอ่านก่อน batch (อ่านอย่างเดียว ใช้ตัดสินไม่ได้) ความถูกต้องอยู่ที่
   * unique ของ (organizationId, login) และ (organizationId, code) ซึ่งตรวจตอนเขียนจริง ชนเมื่อไร
   * ทั้งก้อนย้อน ไม่มีผู้ใช้ที่ไม่มี Agent หรือ audit ของบัญชีที่ไม่ได้สร้างค้างอยู่
   */
  for (let attempt = 0; ; attempt += 1) {
    try {
      const identity = input.role === "AGENT" ? await nextAgentIdentity(actor.organizationId) : null;
      const login = identity?.login ?? adminLogin;
      const now = new Date();
      const userId = newToken();
      const statements: BatchStatement[] = [
        execute(Prisma.sql`
          INSERT INTO ${table("users")}
            ("id", "organizationId", "login", "displayName", "passwordHash", "role", "status", "mustChangePassword", "createdAt", "updatedAt")
          VALUES (${userId}, ${actor.organizationId}, ${login}, ${displayName}, ${passwordHash}, ${enumLiteral(Role, input.role)},
                  'ACTIVE', FALSE, ${now}, ${now})`),
        auditStatement({
          organizationId: actor.organizationId,
          actorId: actor.userId,
          requestId: actor.requestId,
          ipAddress: actor.ipAddress,
          action: "CREATE",
          entityType: "User",
          entityId: userId,
          after: { login, displayName, role: input.role, status: "ACTIVE" },
        }, now),
      ];

      if (identity) {
        const agentId = newToken();
        const values: AgentRowValues = {
          code: identity.code,
          name: displayName,
          commissionRate: toRateE4(commissionRate!),
          laoCommissionRate: toRateE4(laoCommissionRate!),
          commissionPromotionStartsOn: null,
          commissionPromotionEndsOn: null,
          commissionPromotionThaiMinGross: null,
          commissionPromotionLaoMinGross: null,
          commissionPromotionThaiRate: null,
          commissionPromotionLaoRate: null,
          creditLimit: toSatangOrNull(creditLimit),
          perNumberLimit: toSatangOrNull(perNumberLimit),
          status: "ACTIVE",
          userId,
        };
        statements.push(
          insertAgentStatement(actor.organizationId, agentId, values, now),
          auditStatement({
            organizationId: actor.organizationId,
            actorId: actor.userId,
            requestId: actor.requestId,
            ipAddress: actor.ipAddress,
            action: "CREATE",
            entityType: "Agent",
            entityId: agentId,
            after: { id: agentId, code: values.code, name: values.name, status: values.status, userId },
          }, now),
        );
      }
      await runBatch(statements);
      return { login, agentCode: identity?.code ?? null };
    } catch (error) {
      if (input.role === "AGENT" && attempt < 3 && isUniqueViolation(error)) continue;
      if (isUniqueViolation(error)) throw new ConflictError("ชื่อผู้ใช้หรือรหัส Agent ถูกใช้แล้ว กรุณาลองอีกครั้ง");
      throw error;
    }
  }
}

/** บัญชีที่ Owner จัดการได้: องค์กรเดียวกัน ยังไม่ถูกลบ และเป็น Admin หรือ Agent */
async function findManageableUser(actor: Actor, userId: string) {
  const user = await prisma.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, deletedAt: null },
    select: {
      id: true,
      login: true,
      displayName: true,
      role: true,
      status: true,
      mustChangePassword: true,
      // ใช้เป็นเงื่อนไขจองแถวตอนเขียน: เขียนได้เฉพาะเมื่อแถวยังเป็นอย่างที่อ่านและบันทึกเป็น before
      updatedAt: true,
      agent: {
        select: {
          id: true,
          code: true,
          name: true,
          status: true,
          updatedAt: true,
          commissionRate: true,
          laoCommissionRate: true,
          commissionPromotionStartsOn: true,
          commissionPromotionEndsOn: true,
          commissionPromotionThaiMinGross: true,
          commissionPromotionLaoMinGross: true,
          commissionPromotionThaiRate: true,
          commissionPromotionLaoRate: true,
          creditLimit: true,
          perNumberLimit: true,
        },
      },
    },
  });
  if (!user) throw new NotFoundError("ไม่พบบัญชีผู้ใช้");
  if (user.role === "OWNER") throw new ForbiddenError("ไม่สามารถจัดการบัญชี Owner จากหน้านี้ได้");
  return user;
}

/** อ่านข้อมูลสำหรับหน้าแก้ไข โดยยังใช้ขอบเขตและกฎเดียวกับ mutation */
export async function getManagedUser(actor: Actor, userId: string) {
  requirePermission(actor, "user.manage");
  return findManageableUser(actor, userId);
}

/**
 * Owner แก้ข้อมูลบัญชีได้ทุกช่องที่เกี่ยวกับการใช้งาน ยกเว้น username
 *
 * input จงใจไม่มี login และคำสั่ง update ไม่แตะคอลัมน์ login แม้ client จะส่งค่าเกินมา
 * การเปลี่ยนบทบาท Agent -> Admin จะปิด Agent เดิมไว้เพื่อรักษาบิลและรายงานย้อนหลัง
 */
export async function updateManagedUser(actor: Actor, userId: string, input: UpdateManagedUserInput): Promise<{ login: string }> {
  requirePermission(actor, "user.manage");
  const user = await findManageableUser(actor, userId);
  const displayName = input.displayName.trim();
  if (!displayName) throw new ValidationError("กรุณากรอกชื่อที่แสดง");
  if (input.role !== "ADMIN" && input.role !== "AGENT") throw new ForbiddenError("Owner กำหนดได้เฉพาะบทบาท Admin หรือ Agent");
  if (input.status !== "ACTIVE" && input.status !== "SUSPENDED") throw new ValidationError("สถานะไม่ถูกต้อง");

  // รหัสผ่านเป็นข้อมูลตรงตัว จึงไม่ trim ช่องว่างที่ Owner ตั้งใจใช้
  const password = input.password ?? "";
  if (password) {
    const passwordError = validateOwnerSetPassword(password);
    if (passwordError) throw new ValidationError(passwordError);
  }
  const passwordHash = password ? await hashPassword(password) : undefined;

  const requestedAgentCode = input.agentCode?.trim().toUpperCase() ?? "";
  if (input.role === "AGENT" && requestedAgentCode && !/^[A-Z0-9._-]{1,32}$/.test(requestedAgentCode)) {
    throw new ValidationError("รหัส Agent ใช้ได้เฉพาะ A-Z, 0-9, จุด ขีดกลาง หรือขีดล่าง");
  }
  const agentName = input.agentName?.trim() || displayName;
  const commissionRate = input.role === "AGENT"
    ? decimal(input.commissionRate?.trim() || AGENT_COMMISSION_RATE.toString(), "ค่าคอมหวยรัฐบาล")!
    : null;
  const laoCommissionRate = input.role === "AGENT"
    ? decimal(input.laoCommissionRate?.trim() || AGENT_LAO_COMMISSION_RATE.toString(), "ค่าคอมหวยลาวและหวยลาวชุด")!
    : null;
  const promotion = input.role === "AGENT" ? commissionPromotion(input) : null;
  const creditLimit = input.role === "AGENT" ? decimal(input.creditLimit, "วงเงินรวมต่องวด", true) : null;
  const perNumberLimit = input.role === "AGENT" ? decimal(input.perNumberLimit, "วงเงินต่อเลข", true) : null;
  const before = {
    login: user.login,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    agent: user.agent ? {
      code: user.agent.code,
      name: user.agent.name,
      status: user.agent.status,
      commissionRate: rateDecimal(user.agent.commissionRate).toString(),
      laoCommissionRate: rateDecimal(user.agent.laoCommissionRate).toString(),
      commissionPromotionStartsOn: user.agent.commissionPromotionStartsOn?.toISOString().slice(0, 10) ?? null,
      commissionPromotionEndsOn: user.agent.commissionPromotionEndsOn?.toISOString().slice(0, 10) ?? null,
      commissionPromotionThaiMinGross: user.agent.commissionPromotionThaiMinGross?.toString() ?? null,
      commissionPromotionLaoMinGross: user.agent.commissionPromotionLaoMinGross?.toString() ?? null,
      commissionPromotionThaiRate: user.agent.commissionPromotionThaiRate?.toString() ?? null,
      commissionPromotionLaoRate: user.agent.commissionPromotionLaoRate?.toString() ?? null,
      creditLimit: user.agent.creditLimit?.toString() ?? null,
      perNumberLimit: user.agent.perNumberLimit?.toString() ?? null,
    } : null,
  };

  // อ่านก่อน batch: ใช้หาเลข Agent ถัดไปเท่านั้น ความถูกต้องอยู่ที่ unique ของรหัส Agent ตอนเขียน
  const identity = input.role === "AGENT" && !user.agent && !requestedAgentCode ? await nextAgentIdentity(actor.organizationId) : null;
  /*
   * agentValues เขียนลงฐานข้อมูลตรง ๆ จึงต้องเป็นหน่วยที่ฐานข้อมูลเก็บ
   * คือจำนวนเต็มสตางค์และหน่วยหนึ่งในหมื่น ส่วนค่าที่ผู้ใช้กรอกเข้ามา
   * เป็น Decimal หน่วยบาทและเปอร์เซ็นต์ตรง ๆ แปลงที่จุดเขียนจุดเดียว
   */
  const agentValues: AgentRowValues | null = input.role === "AGENT" ? {
    code: requestedAgentCode || user.agent?.code || identity!.code,
    name: agentName,
    commissionRate: toRateE4(commissionRate!),
    laoCommissionRate: toRateE4(laoCommissionRate!),
    commissionPromotionStartsOn: promotion!.startsOn,
    commissionPromotionEndsOn: promotion!.endsOn,
    commissionPromotionThaiMinGross: toSatangOrNull(promotion!.thaiMinGross),
    commissionPromotionLaoMinGross: toSatangOrNull(promotion!.laoMinGross),
    commissionPromotionThaiRate: toRateE4OrNull(promotion!.thaiRate),
    commissionPromotionLaoRate: toRateE4OrNull(promotion!.laoRate),
    creditLimit: toSatangOrNull(creditLimit),
    perNumberLimit: toSatangOrNull(perNumberLimit),
    status: input.status === "ACTIVE" ? "ACTIVE" : "SUSPENDED",
    userId: user.id,
  } : null;
  const rateChanged = Boolean(user.agent && agentValues && (
    !rateDecimal(user.agent.commissionRate).equals(commissionRate!) || !rateDecimal(user.agent.laoCommissionRate).equals(laoCommissionRate!)
  ));
  const commissionPolicyChanged = Boolean(user.agent && agentValues && (rateChanged
    || !sameDate(user.agent.commissionPromotionStartsOn, agentValues.commissionPromotionStartsOn)
    || !sameDate(user.agent.commissionPromotionEndsOn, agentValues.commissionPromotionEndsOn)
    || user.agent.commissionPromotionThaiMinGross !== agentValues.commissionPromotionThaiMinGross
    || user.agent.commissionPromotionLaoMinGross !== agentValues.commissionPromotionLaoMinGross
    || user.agent.commissionPromotionThaiRate !== agentValues.commissionPromotionThaiRate
    || user.agent.commissionPromotionLaoRate !== agentValues.commissionPromotionLaoRate));
  const revokeSessions = Boolean(passwordHash) || user.role !== input.role || user.status !== input.status;

  /*
   * batch เดียว (Phase 3)
   *
   * จองแถวด้วย "updatedAt" ที่อ่านมา: เขียนได้เฉพาะเมื่อแถวยัง
   * เป็นอย่างที่อ่านและบันทึกเป็น before ใน audit เดิมเขียนทับโดยไม่ตรวจ ถ้าระหว่างนั้นบัญชีถูกลบ (ซ่อน)
   * การแก้ไขจะเปิดบัญชีที่ถูกซ่อนกลับเป็น ACTIVE ได้ จองแถวผู้ใช้เป็นคำสั่งแรกเพื่อให้คำขอที่แข่งกันรอกัน
   * guard ตรวจว่าแถวมีโทเคนของคำขอนี้ (เวลาตรวจแทนไม่ได้: คำขอในมิลลิวินาทีเดียวกันได้เวลาเท่ากัน)
   */
  const now = new Date();
  const token = newToken();
  const users = table("users");
  const agents = table("agents");
  const statements: BatchStatement[] = [
    execute(Prisma.sql`
      UPDATE ${users} SET "displayName" = ${displayName}, "role" = ${enumLiteral(Role, input.role)}, "status" = ${enumLiteral(UserStatus, input.status)},
             ${passwordHash ? Prisma.sql`"passwordHash" = ${passwordHash},` : Prisma.empty} "writeToken" = ${token}, "updatedAt" = ${now}
       WHERE "id" = ${user.id} AND "organizationId" = ${actor.organizationId} AND "deletedAt" IS NULL AND "updatedAt" = ${user.updatedAt}`),
    guardClaimed("users", user.id, token),
  ];

  let agentAfter: Record<string, unknown> | null = null;
  if (agentValues && user.agent) {
    statements.push(
      execute(Prisma.sql`
        UPDATE ${agents} SET "code" = ${agentValues.code}, "name" = ${agentValues.name},
               "commissionRate" = CAST(${agentValues.commissionRate} AS BIGINT), "laoCommissionRate" = CAST(${agentValues.laoCommissionRate} AS BIGINT),
               ${rateChanged ? Prisma.sql`"commissionRateUpdatedAt" = ${now},` : Prisma.empty}
               "commissionPromotionStartsOn" = ${agentValues.commissionPromotionStartsOn}, "commissionPromotionEndsOn" = ${agentValues.commissionPromotionEndsOn},
               "commissionPromotionThaiMinGross" = ${nullableBigInt(agentValues.commissionPromotionThaiMinGross)},
               "commissionPromotionLaoMinGross" = ${nullableBigInt(agentValues.commissionPromotionLaoMinGross)},
               "commissionPromotionThaiRate" = ${nullableBigInt(agentValues.commissionPromotionThaiRate)},
               "commissionPromotionLaoRate" = ${nullableBigInt(agentValues.commissionPromotionLaoRate)},
               "creditLimit" = ${nullableBigInt(agentValues.creditLimit)}, "perNumberLimit" = ${nullableBigInt(agentValues.perNumberLimit)},
               "status" = ${agentStatusLiteral(agentValues.status)}, "userId" = ${user.id}, "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${user.agent.id} AND "updatedAt" = ${user.agent.updatedAt}`),
      guardClaimed("agents", user.agent.id, token),
    );
    agentAfter = agentAuditValue(user.agent.id, agentValues);
  } else if (agentValues) {
    // Agent ใหม่: unique ของ userId และ (organizationId, code) กันการสร้างซ้ำจากคำขอที่แข่งกัน
    const agentId = newToken();
    statements.push(insertAgentStatement(actor.organizationId, agentId, agentValues, now));
    agentAfter = agentAuditValue(agentId, agentValues);
  } else if (user.agent) {
    // Agent -> Admin: ปิด Agent เดิมไว้เพื่อรักษาบิลและรายงานย้อนหลัง
    statements.push(
      execute(Prisma.sql`
        UPDATE ${agents} SET "userId" = NULL, "status" = 'CLOSED', "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${user.agent.id} AND "updatedAt" = ${user.agent.updatedAt}`),
      guardClaimed("agents", user.agent.id, token),
    );
    agentAfter = { id: user.agent.id, code: user.agent.code, name: user.agent.name, status: "CLOSED" };
  }

  statements.push(auditStatement({
    organizationId: actor.organizationId,
    actorId: actor.userId,
    requestId: actor.requestId,
    ipAddress: actor.ipAddress,
    action: "UPDATE",
    entityType: "User",
    entityId: user.id,
    before,
    after: {
      // login แสดงเพื่อยืนยันว่าไม่เปลี่ยน แต่ไม่มีวันรับค่าจากฟอร์ม
      login: user.login,
      displayName,
      role: input.role,
      status: input.status,
      mustChangePassword: user.mustChangePassword,
      password: passwordHash ? "changed" : "unchanged",
      agent: agentAfter,
    },
    reason: "Owner แก้ไขบัญชีผู้ใช้",
  }, now));
  if (revokeSessions) statements.push(revokeSessionsStatement(user.id, now));

  try {
    await runBatch(statements);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError("รหัส Agent นี้ถูกใช้แล้ว");
    if (!(error instanceof BatchGuardError)) throw error;
    // จองไม่ได้: อ่านใหม่เพื่อบอกเหตุผล ถ้าบัญชีเป็นอย่างที่ขออยู่แล้ว (กดส่งซ้ำ) ถือว่าสำเร็จ
    if (await managedUserMatches(actor, user.id, { displayName, role: input.role, status: input.status, password, agentValues, autoCode: Boolean(identity) })) {
      return { login: user.login };
    }
    const current = await prisma.user.findFirst({ where: { id: user.id, organizationId: actor.organizationId, deletedAt: null }, select: { id: true } });
    if (!current) throw new NotFoundError("ไม่พบบัญชีผู้ใช้");
    throw new ConflictError("บัญชีนี้ถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
  if (commissionPolicyChanged && user.agent) {
    await repriceAgentCommission(actor.organizationId, user.agent.id);
  }
  return { login: user.login };
}

/** บัญชีตอนนี้ตรงกับที่คำขอแก้ไขต้องการแล้วหรือไม่ (ใช้ตัดสินคำขอซ้ำหลัง batch ถูกย้อน) */
async function managedUserMatches(
  actor: Actor,
  userId: string,
  wanted: {
    displayName: string;
    role: ManagedRole;
    status: UserStatus;
    password: string;
    agentValues: AgentRowValues | null;
    /** รหัส Agent มาจากเลขถัดไปอัตโนมัติ คำขอที่ชนะอาจได้เลขอื่น จึงไม่เทียบรหัส */
    autoCode: boolean;
  },
): Promise<boolean> {
  const current = await prisma.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, deletedAt: null },
    select: { displayName: true, role: true, status: true, passwordHash: true, agent: true },
  });
  if (!current) return false;
  if (current.displayName !== wanted.displayName || current.role !== wanted.role || current.status !== wanted.status) return false;
  if (wanted.password && !(await verifyPassword(current.passwordHash, wanted.password))) return false;
  const want = wanted.agentValues;
  if (!want) return current.agent === null;
  const agent = current.agent;
  if (!agent) return false;
  return (wanted.autoCode || agent.code === want.code)
    && agent.name === want.name
    && agent.status === want.status
    && agent.commissionRate === want.commissionRate
    && agent.laoCommissionRate === want.laoCommissionRate
    && sameDate(agent.commissionPromotionStartsOn, want.commissionPromotionStartsOn)
    && sameDate(agent.commissionPromotionEndsOn, want.commissionPromotionEndsOn)
    && agent.commissionPromotionThaiMinGross === want.commissionPromotionThaiMinGross
    && agent.commissionPromotionLaoMinGross === want.commissionPromotionLaoMinGross
    && agent.commissionPromotionThaiRate === want.commissionPromotionThaiRate
    && agent.commissionPromotionLaoRate === want.commissionPromotionLaoRate
    && agent.creditLimit === want.creditLimit
    && agent.perNumberLimit === want.perNumberLimit;
}

/**
 * Owner ตั้งรหัสผ่านใหม่ให้บัญชีอื่น
 *
 * ระบบไม่เก็บรหัสผ่านแบบอ่านย้อนได้ Owner เห็นรหัสผ่านตอนตั้งเท่านั้น ลืมก็ตั้งใหม่ได้ทุกเมื่อ
 * บัญชีนั้นถูกออกจากระบบทุกอุปกรณ์ เพื่อให้ต้องใช้รหัสผ่านใหม่ทันที
 */
export async function setManagedUserPassword(actor: Actor, userId: string, password: string): Promise<{ login: string }> {
  requirePermission(actor, "user.manage");
  const passwordError = validateOwnerSetPassword(password);
  if (passwordError) throw new ValidationError(passwordError);
  const user = await findManageableUser(actor, userId);
  if (user.id === actor.userId) throw new ForbiddenError("เปลี่ยนรหัสผ่านของตัวเองได้ที่หน้าเปลี่ยนรหัสผ่าน");

  const passwordHash = await hashPassword(password);
  const now = new Date();
  const users = table("users");
  /*
   * batch เดียว (Phase 3): เขียนรหัสผ่าน audit และตัด session พร้อมกัน
   *
   * เงื่อนไขที่อ่านมาตรวจซ้ำใน SQL ตอนเขียน: บัญชียังไม่ถูกลบ (ซ่อน) และไม่ใช่ Owner ไม่อย่างนั้นบัญชีที่ถูก
   * ซ่อนระหว่างนั้นจะได้รหัสผ่านใหม่ guard ตรวจว่าแถวมี hash ของคำขอนี้ ซึ่งมี salt สุ่มจึงไม่ซ้ำกับคำขออื่น
   */
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${users} SET "passwordHash" = ${passwordHash}, "mustChangePassword" = FALSE, "updatedAt" = ${now}
         WHERE "id" = ${user.id} AND "organizationId" = ${actor.organizationId} AND "deletedAt" IS NULL AND "role" <> 'OWNER'`),
      guard("claimed:users", Prisma.sql`EXISTS (SELECT 1 FROM ${users} WHERE "id" = ${user.id} AND "passwordHash" = ${passwordHash})`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "User",
        entityId: user.id,
        // ไม่บันทึกรหัสผ่านลง Audit
        after: { password: "changed" },
        reason: "Owner ตั้งรหัสผ่านใหม่",
      }, now),
      revokeSessionsStatement(user.id, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.user.findFirst({
      where: { id: user.id, organizationId: actor.organizationId, deletedAt: null },
      select: { passwordHash: true },
    });
    if (!current) throw new NotFoundError("ไม่พบบัญชีผู้ใช้");
    // คำขอซ้ำที่แข่งกันตั้งรหัสเดียวกันไปแล้ว ผลเป็นอย่างที่ขอ
    if (await verifyPassword(current.passwordHash, password)) return { login: user.login };
    throw new ConflictError("บัญชีนี้ถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
  return { login: user.login };
}

/** การลบถูกย้อนเพราะจองแถวไม่ได้: ถ้าบัญชีถูกลบไปแล้ว (คำขอซ้ำ) คืนผลนั้นแทน error */
async function previousDeletion(actor: Actor, userId: string): Promise<{ mode: "erased" | "hidden" }> {
  const current = await prisma.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId },
    select: { deletedAt: true },
  });
  if (!current) return { mode: "erased" };
  if (current.deletedAt) return { mode: "hidden" };
  throw new ConflictError("บัญชีนี้ถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
}

/**
 * Owner ลบบัญชี
 *
 * - บัญชีที่ยังไม่มีประวัติ (ไม่เคยเข้าระบบ ไม่มีบิล) ถูกลบจริง
 * - บัญชีที่มีประวัติถูกซ่อน: เข้าระบบไม่ได้และหายจากรายการ แต่บิล รายงาน และ Audit ยังอ้างถึงได้ถูกต้อง
 */
export async function deleteManagedUser(actor: Actor, userId: string): Promise<{ mode: "erased" | "hidden" }> {
  requirePermission(actor, "user.manage");
  const user = await findManageableUser(actor, userId);
  if (user.id === actor.userId) throw new ForbiddenError("ไม่สามารถลบบัญชีที่กำลังใช้งานอยู่ได้");
  const before = {
    login: user.login,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    agentCode: user.agent?.code ?? null,
  };
  const users = table("users");
  const agents = table("agents");
  /*
   * จองแถวผู้ใช้ด้วย UPDATE เป็นคำสั่งแรกของทั้งสอง batch (ไม่ใช่แค่ตรวจว่ามีอยู่) เพราะ UPDATE ล็อกแถว
   * คำขอลบพร้อมกันคำขอถัดไปจะรอ แล้วพบว่าบัญชีถูกลบหรือซ่อนไปแล้ว การจองไม่สำเร็จและ batch ย้อน
   * ไม่มี audit การลบซ้ำ เงื่อนไข "updatedAt" ที่อ่านมาทำให้ before ใน audit ตรงกับแถวที่ลบจริง
   */
  const claim = (now: Date, token: string) => execute(Prisma.sql`
    UPDATE ${users} SET "writeToken" = ${token}, "updatedAt" = ${now}
     WHERE "id" = ${user.id} AND "organizationId" = ${actor.organizationId} AND "deletedAt" IS NULL AND "updatedAt" = ${user.updatedAt}`);

  const eraseAt = new Date();
  const eraseToken = newToken();
  try {
    await runBatch([
      claim(eraseAt, eraseToken),
      guardClaimed("users", user.id, eraseToken),
      ...(user.agent ? [execute(Prisma.sql`DELETE FROM ${agents} WHERE "id" = ${user.agent.id} AND "userId" = ${user.id}`)] : []),
      execute(Prisma.sql`DELETE FROM ${users} WHERE "id" = ${user.id}`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "DELETE",
        entityType: "User",
        entityId: user.id,
        before,
        after: { deleted: "erased" },
      }, eraseAt),
    ]);
    return { mode: "erased" };
  } catch (error) {
    if (error instanceof BatchGuardError) return previousDeletion(actor, user.id);
    // มีข้อมูลอื่นอ้างถึงบัญชีนี้ (บิล ผลรางวัล ฯลฯ) ทั้ง batch ย้อน จึงซ่อนแทนการลบจริง
    if (!isForeignKeyViolation(error)) throw error;
  }

  const hideAt = new Date();
  const hideToken = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${users} SET "status" = 'SUSPENDED', "deletedAt" = ${hideAt}, "writeToken" = ${hideToken}, "updatedAt" = ${hideAt}
         WHERE "id" = ${user.id} AND "organizationId" = ${actor.organizationId} AND "deletedAt" IS NULL AND "updatedAt" = ${user.updatedAt}`),
      guardClaimed("users", user.id, hideToken),
      ...(user.agent ? [execute(Prisma.sql`
        UPDATE ${agents} SET "status" = 'CLOSED', "updatedAt" = ${hideAt} WHERE "id" = ${user.agent.id}`)] : []),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "DELETE",
        entityType: "User",
        entityId: user.id,
        before,
        after: { deleted: "hidden", status: "SUSPENDED" },
      }, hideAt),
      revokeSessionsStatement(user.id, hideAt),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    return previousDeletion(actor, user.id);
  }
  return { mode: "hidden" };
}

export async function setManagedUserStatus(actor: Actor, userId: string, status: UserStatus, reason: string): Promise<void> {
  requirePermission(actor, "user.manage");
  const trimmedReason = reason.trim();
  if (!trimmedReason) throw new ValidationError("กรุณาระบุเหตุผล");

  const user = await prisma.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, deletedAt: null },
    select: { id: true, login: true, role: true, status: true, agent: { select: { id: true, status: true } } },
  });
  if (!user) throw new NotFoundError("ไม่พบบัญชีผู้ใช้");
  if (user.role === "OWNER") throw new ForbiddenError("ไม่สามารถจัดการบัญชี Owner จากหน้านี้ได้");
  if (user.id === actor.userId && status === "SUSPENDED") {
    throw new ForbiddenError("ไม่สามารถระงับบัญชีที่กำลังใช้งานอยู่ได้");
  }
  if (user.status === status) throw new ConflictError("บัญชีอยู่ในสถานะนี้แล้ว");

  const now = new Date();
  const token = newToken();
  const users = table("users");
  /*
   * batch เดียว (Phase 3): จองแถวด้วยสถานะที่อ่านมา เปลี่ยนสถานะได้ครั้งเดียวต่อการเปลี่ยนจริง
   * คำขอระงับพร้อมกันสองครั้งจึงได้ audit SUSPEND รายการเดียว และบัญชีที่ถูกซ่อนระหว่างนั้นไม่ถูกเปิดกลับ
   */
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${users} SET "status" = ${enumLiteral(UserStatus, status)}, "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${user.id} AND "organizationId" = ${actor.organizationId} AND "deletedAt" IS NULL
           AND "status" = ${enumLiteral(UserStatus, user.status)} AND "role" <> 'OWNER'`),
      guardClaimed("users", user.id, token),
      ...(user.agent ? [execute(Prisma.sql`
        UPDATE ${table("agents")} SET "status" = ${agentStatusLiteral(status === "ACTIVE" ? "ACTIVE" : "SUSPENDED")}, "updatedAt" = ${now}
         WHERE "id" = ${user.agent.id} AND "userId" = ${user.id}`)] : []),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: status === "ACTIVE" ? "REACTIVATE" : "SUSPEND",
        entityType: "User",
        entityId: user.id,
        before: { status: user.status },
        after: { status },
        reason: trimmedReason,
      }, now),
      ...(status === "SUSPENDED" ? [revokeSessionsStatement(user.id, now)] : []),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.user.findFirst({
      where: { id: user.id, organizationId: actor.organizationId, deletedAt: null },
      select: { status: true },
    });
    if (!current) throw new NotFoundError("ไม่พบบัญชีผู้ใช้");
    // คำขอซ้ำที่แข่งกันเปลี่ยนเป็นสถานะเดียวกันไปแล้ว ผลเป็นอย่างที่ขอ
    if (current.status === status) return;
    throw new ConflictError("บัญชีนี้ถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
}

/** ข้อมูลโปรโมชั่นของ Agent หนึ่งคนสำหรับหน้าจัดการโปรโมชั่น */
export type AgentPromotionRow = {
  agentId: string;
  userId: string | null;
  code: string;
  name: string;
  status: AgentStatus;
  commissionRate: string;
  laoCommissionRate: string;
  promotion: PromotionStatus;
};

/**
 * รายชื่อ Agent พร้อมสถานะโปรโมชั่น
 *
 * อ่านทีเดียวทั้งองค์กร เพราะคำถามที่ต้องตอบคือ "ใครได้โปรฯ บ้าง" และ
 * "อันไหนใกล้หมด" ซึ่งตอบไม่ได้ถ้าดูทีละคน
 */
export async function listAgentPromotions(actor: Actor, today = todayInBangkok()): Promise<AgentPromotionRow[]> {
  requirePermission(actor, "user.manage");
  const agents = await prisma.agent.findMany({
    where: {
      ...orgScope(actor),
      status: { not: "CLOSED" },
      OR: [{ userId: null }, { user: { deletedAt: null } }],
    },
    orderBy: { code: "asc" },
    select: {
      id: true,
      userId: true,
      code: true,
      name: true,
      status: true,
      commissionRate: true,
      laoCommissionRate: true,
      commissionPromotionStartsOn: true,
      commissionPromotionEndsOn: true,
      commissionPromotionThaiMinGross: true,
      commissionPromotionLaoMinGross: true,
      commissionPromotionThaiRate: true,
      commissionPromotionLaoRate: true,
    },
  });
  return agents.map((agent) => ({
    agentId: agent.id,
    userId: agent.userId,
    code: agent.code,
    name: agent.name,
    status: agent.status,
    commissionRate: rateDecimal(agent.commissionRate).toString(),
    laoCommissionRate: rateDecimal(agent.laoCommissionRate).toString(),
    promotion: promotionStatus(agentPromotionOf(agent), today),
  }));
}

type PromotionFields = {
  commissionPromotionStartsOn: Date | null;
  commissionPromotionEndsOn: Date | null;
  commissionPromotionThaiMinGross: Prisma.Decimal | null;
  commissionPromotionLaoMinGross: Prisma.Decimal | null;
  commissionPromotionThaiRate: Prisma.Decimal | null;
  commissionPromotionLaoRate: Prisma.Decimal | null;
};

/** เขียนโปรโมชั่นชุดเดียวกันให้ Agent หลายคน พร้อม Audit รายคน */
/*
 * ฟิลด์โปรโมชันในหน่วยที่ฐานข้อมูลเก็บ (สตางค์ และหน่วยหนึ่งในหมื่น)
 *
 * ผู้เรียกส่ง Decimal หน่วยบาทและเปอร์เซ็นต์ตรง ๆ เข้ามา เพราะนั่นคือหน่วยที่
 * ผู้ใช้กรอกและที่ตรรกะโดเมนใช้ แปลงที่นี่จุดเดียวก่อนเขียน
 */
function promotionFieldsForDb(fields: PromotionFields) {
  return {
    commissionPromotionStartsOn: fields.commissionPromotionStartsOn,
    commissionPromotionEndsOn: fields.commissionPromotionEndsOn,
    commissionPromotionThaiMinGross: toSatangOrNull(fields.commissionPromotionThaiMinGross),
    commissionPromotionLaoMinGross: toSatangOrNull(fields.commissionPromotionLaoMinGross),
    commissionPromotionThaiRate: toRateE4OrNull(fields.commissionPromotionThaiRate),
    commissionPromotionLaoRate: toRateE4OrNull(fields.commissionPromotionLaoRate),
  };
}

async function writePromotionToAgents(actor: Actor, agentIds: string[], fields: PromotionFields, reason: string): Promise<number> {
  const targets = await prisma.agent.findMany({
    where: { ...orgScope(actor), id: { in: agentIds }, status: { not: "CLOSED" } },
    select: {
      id: true,
      code: true,
      // เงื่อนไขจองแถวตอนเขียน ดูคำอธิบายของ batch ด้านล่าง
      updatedAt: true,
      commissionPromotionStartsOn: true,
      commissionPromotionEndsOn: true,
      commissionPromotionThaiMinGross: true,
      commissionPromotionLaoMinGross: true,
      commissionPromotionThaiRate: true,
      commissionPromotionLaoRate: true,
    },
  });
  if (targets.length === 0) throw new ValidationError("ไม่พบ Agent ที่เลือก");

  const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;
  const money = (value: Prisma.Decimal | null) => value?.toString() ?? null;
  // รับทั้ง PromotionFields (บาท) และแถวจากฐานข้อมูล (สตางค์) เพราะ money()
  // แปลงให้ทั้งสองแบบ
  const snapshot = (row: {
    commissionPromotionStartsOn: Date | null;
    commissionPromotionEndsOn: Date | null;
    commissionPromotionThaiMinGross: bigint | Prisma.Decimal | null;
    commissionPromotionLaoMinGross: bigint | Prisma.Decimal | null;
    commissionPromotionThaiRate: bigint | Prisma.Decimal | null;
    commissionPromotionLaoRate: bigint | Prisma.Decimal | null;
  }) => ({
    commissionPromotionStartsOn: day(row.commissionPromotionStartsOn),
    commissionPromotionEndsOn: day(row.commissionPromotionEndsOn),
    commissionPromotionThaiMinGross: money(moneyDecimalOrNull(row.commissionPromotionThaiMinGross)),
    commissionPromotionLaoMinGross: money(moneyDecimalOrNull(row.commissionPromotionLaoMinGross)),
    // เรตใช้ rateDecimal เพราะหน่วยคนละสเกลกับเงิน
    commissionPromotionThaiRate: money(rateDecimalOrNull(row.commissionPromotionThaiRate)),
    commissionPromotionLaoRate: money(rateDecimalOrNull(row.commissionPromotionLaoRate)),
  });

  /*
   * เขียนทั้งชุดใน batch เดียว (Phase 3)
   *
   * การตั้งแคมเปญที่สำเร็จครึ่งเดียวแย่กว่าไม่สำเร็จเลย เพราะ Agent บางคน
   * ได้เรตพิเศษและบางคนไม่ได้ โดยไม่มีใครรู้ว่าใครอยู่ฝั่งไหน
   *
   * จองแต่ละแถวด้วย "updatedAt" ที่อ่านมาและสถานะที่ยังไม่ปิด แล้วเขียนโทเคนของคำขอนี้
   * (เดิมเขียนทับทุก id โดยไม่ตรวจซ้ำ Agent ที่ถูกปิดระหว่างนั้นยังได้โปรฯ และ before ใน audit อาจไม่ตรง)
   * guard นับว่าทุกแถวที่อ่านมาถูกจองครบ ขาดแม้แถวเดียวทั้งก้อนย้อน คำสั่งจองมาก่อนเพื่อล็อกแถวที่แข่งกัน
   */
  const now = new Date();
  const token = newToken();
  const agents = table("agents");
  const db = promotionFieldsForDb(fields);
  const claims = chunked(targets, 2, (rows) => execute(Prisma.sql`
    UPDATE ${agents} SET
           "commissionPromotionStartsOn" = ${db.commissionPromotionStartsOn}, "commissionPromotionEndsOn" = ${db.commissionPromotionEndsOn},
           "commissionPromotionThaiMinGross" = ${nullableBigInt(db.commissionPromotionThaiMinGross)},
           "commissionPromotionLaoMinGross" = ${nullableBigInt(db.commissionPromotionLaoMinGross)},
           "commissionPromotionThaiRate" = ${nullableBigInt(db.commissionPromotionThaiRate)},
           "commissionPromotionLaoRate" = ${nullableBigInt(db.commissionPromotionLaoRate)}, "writeToken" = ${token}, "updatedAt" = ${now}
     WHERE "organizationId" = ${actor.organizationId} AND "status" <> 'CLOSED'
       AND (${Prisma.join(rows.map((row) => Prisma.sql`("id" = ${row.id} AND "updatedAt" = ${row.updatedAt})`), " OR ")})`), 8);
  const guards = chunked(targets, 1, (rows) => guard("claimed:agents", Prisma.sql`
    (SELECT COUNT(*) FROM ${agents} WHERE "id" IN (${Prisma.join(rows.map((row) => row.id))}) AND "writeToken" = ${token})
      = CAST(${rows.length} AS INTEGER)`), 2);
  const audits = targets.map((target) => auditStatement({
    organizationId: actor.organizationId,
    actorId: actor.userId,
    requestId: actor.requestId,
    ipAddress: actor.ipAddress,
    action: "UPDATE",
    entityType: "Agent",
    entityId: target.id,
    before: snapshot(target),
    after: snapshot(db),
    reason,
  }, now));

  try {
    await runBatch([...claims, ...guards, ...audits]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // คำขอซ้ำที่แข่งกันเขียนชุดเดียวกันไปแล้ว: ทุกคนที่อ่านมามีโปรฯ ตามที่ขอและยังไม่ถูกปิด ถือว่าสำเร็จ
    const current = await prisma.agent.findMany({
      where: { ...orgScope(actor), id: { in: targets.map((row) => row.id) }, status: { not: "CLOSED" } },
      select: {
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    });
    const applied = current.length === targets.length && current.every((row) =>
      sameDate(row.commissionPromotionStartsOn, db.commissionPromotionStartsOn)
      && sameDate(row.commissionPromotionEndsOn, db.commissionPromotionEndsOn)
      && row.commissionPromotionThaiMinGross === db.commissionPromotionThaiMinGross
      && row.commissionPromotionLaoMinGross === db.commissionPromotionLaoMinGross
      && row.commissionPromotionThaiRate === db.commissionPromotionThaiRate
      && row.commissionPromotionLaoRate === db.commissionPromotionLaoRate);
    if (applied) {
      await Promise.all(targets.map((target) => repriceAgentCommission(actor.organizationId, target.id)));
      return targets.length;
    }
    throw new ConflictError("ข้อมูล Agent ถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
  // โปรโมชั่นมีผลกับ Settlement และรายงานเดิมทันที ไม่ต้องรอคำนวณงวดใหม่
  await Promise.all(targets.map((target) => repriceAgentCommission(actor.organizationId, target.id)));
  return targets.length;
}

/** ตั้งโปรโมชั่นชุดเดียวให้ Agent ที่เลือกพร้อมกัน ใช้การตรวจค่าชุดเดียวกับการแก้ทีละคน */
export async function applyCommissionPromotion(
  actor: Actor,
  agentIds: string[],
  input: CommissionPromotionInput,
): Promise<number> {
  requirePermission(actor, "user.manage");
  if (agentIds.length === 0) throw new ValidationError("กรุณาเลือก Agent อย่างน้อยหนึ่งคน");
  const promotion = commissionPromotion(input);
  if (!promotion.startsOn) throw new ValidationError("กรุณากรอกช่วงวันโปรโมชั่นให้ครบ");
  return writePromotionToAgents(actor, agentIds, {
    commissionPromotionStartsOn: promotion.startsOn,
    commissionPromotionEndsOn: promotion.endsOn,
    commissionPromotionThaiMinGross: promotion.thaiMinGross,
    commissionPromotionLaoMinGross: promotion.laoMinGross,
    commissionPromotionThaiRate: promotion.thaiRate,
    commissionPromotionLaoRate: promotion.laoRate,
  }, "ตั้งโปรโมชั่นค่าคอมพร้อมกันหลายคน");
}

/** ล้างโปรโมชั่นของ Agent ที่เลือก กลับไปใช้อัตราปกติ */
export async function clearCommissionPromotion(actor: Actor, agentIds: string[]): Promise<number> {
  requirePermission(actor, "user.manage");
  if (agentIds.length === 0) throw new ValidationError("กรุณาเลือก Agent อย่างน้อยหนึ่งคน");
  return writePromotionToAgents(actor, agentIds, {
    commissionPromotionStartsOn: null,
    commissionPromotionEndsOn: null,
    commissionPromotionThaiMinGross: null,
    commissionPromotionLaoMinGross: null,
    commissionPromotionThaiRate: null,
    commissionPromotionLaoRate: null,
  }, "ล้างโปรโมชั่นค่าคอมพร้อมกันหลายคน");
}
