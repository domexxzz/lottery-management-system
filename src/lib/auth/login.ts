import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { createSession } from "./session";
import { hashPassword, validatePasswordStrength, verifyPassword } from "./password";
import { ValidationError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { Prisma, type Role } from "@prisma/client";
import { auditStatement, BatchGuardError, execute, guard, runBatch, table } from "@/lib/batch";

export type LoginResult =
  | { ok: true; token: string; expiresAt: Date; mustChangePassword: boolean; role: Role }
  | { ok: false; message: string };

/**
 * ตรวจรหัสผ่านและเปิด session
 *
 * ข้อความตอบกลับเมื่อไม่ผ่านเป็นข้อความเดียวเสมอ ไม่บอกว่า login ผิดหรือรหัสผ่านผิด
 * เพื่อไม่ให้ใช้หน้านี้ไล่เดาว่ามีบัญชีใดอยู่บ้าง
 */
export async function login(input: {
  organizationId: string;
  loginName: string;
  password: string;
  ipAddress?: string | undefined;
  userAgent?: string | undefined;
  requestId?: string | undefined;
}): Promise<LoginResult> {
  const GENERIC_FAILURE = "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง";

  const user = await prisma.user.findUnique({
    where: {
      organizationId_login: {
        organizationId: input.organizationId,
        login: input.loginName,
      },
    },
  });

  if (!user) {
    await writeAudit(prisma, {
      organizationId: input.organizationId,
      actorId: null,
      action: "LOGIN_FAILED",
      entityType: "User",
      entityId: input.loginName,
      reason: "ไม่พบบัญชีผู้ใช้",
      ipAddress: input.ipAddress,
      requestId: input.requestId,
    });
    return { ok: false, message: GENERIC_FAILURE };
  }

  const passwordOk = await verifyPassword(user.passwordHash, input.password);

  if (!passwordOk || user.status !== "ACTIVE") {
    await writeAudit(prisma, {
      organizationId: user.organizationId,
      actorId: user.id,
      action: "LOGIN_FAILED",
      entityType: "User",
      entityId: user.id,
      reason: passwordOk ? "บัญชีถูกระงับ" : "รหัสผ่านไม่ถูกต้อง",
      ipAddress: input.ipAddress,
      requestId: input.requestId,
    });
    return { ok: false, message: GENERIC_FAILURE };
  }

  logger.info("login stage", { requestId: input.requestId, stage: "create_session_start" });
  const { token, expiresAt } = await createSession({
    userId: user.id,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
  });
  logger.info("login stage", { requestId: input.requestId, stage: "create_session_done" });

  // Interactive transactions remain open on a dedicated PostgreSQL connection.
  // Cloudflare Hyperdrive does not preserve that connection across the callback,
  // causing a successful login request to hang until Workers cancels it.
  // These two writes are telemetry only; the session was already created above.
  logger.info("login stage", { requestId: input.requestId, stage: "update_user_start" });
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });
  logger.info("login stage", { requestId: input.requestId, stage: "update_user_done" });
  logger.info("login stage", { requestId: input.requestId, stage: "audit_start" });
  await writeAudit(prisma, {
    organizationId: user.organizationId,
    actorId: user.id,
    action: "LOGIN",
    entityType: "User",
    entityId: user.id,
    ipAddress: input.ipAddress,
    requestId: input.requestId,
  });
  logger.info("login stage", { requestId: input.requestId, stage: "audit_done" });

  return {
    ok: true,
    token,
    expiresAt,
    mustChangePassword: user.mustChangePassword,
    role: user.role,
  };
}

/**
 * เปลี่ยนรหัสผ่าน และตัด session อื่นทั้งหมดของผู้ใช้รายนั้น
 * ใช้ทั้งกรณีบังคับเปลี่ยนครั้งแรก และกรณีผู้ใช้เปลี่ยนเอง
 */
export async function changePassword(input: {
  userId: string;
  currentPassword: string;
  newPassword: string;
  ipAddress?: string | undefined;
  requestId?: string | undefined;
}): Promise<void> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: input.userId } });

  const currentOk = await verifyPassword(user.passwordHash, input.currentPassword);
  if (!currentOk) {
    throw new ValidationError("รหัสผ่านปัจจุบันไม่ถูกต้อง");
  }

  const weakness = validatePasswordStrength(input.newPassword);
  if (weakness) throw new ValidationError(weakness);

  if (input.newPassword === input.currentPassword) {
    throw new ValidationError("รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม");
  }

  const newHash = await hashPassword(input.newPassword);

  const now = new Date();
  const users = table("users");
  /*
   * batch เดียว (Phase 3): เขียนรหัสผ่าน audit และตัด session ทั้งหมดรวมถึงของตัวเองพร้อมกัน
   * ผู้ใช้ต้อง login ใหม่ด้วยรหัสผ่านใหม่ เดิมตัด session หลัง commit ถ้าขั้นนั้นล้ม session เดิมยังใช้ได้
   *
   * users ไม่มี writeToken จึงจองแถวด้วย hash ที่อ่านมาและตรวจรหัสเดิมกับมัน ถ้าระหว่างนั้นรหัสผ่านถูกเปลี่ยน
   * (อีกแท็บ หรือ Owner ตั้งให้ใหม่) รหัสเดิมที่ตรวจผ่านไม่ใช่รหัสปัจจุบันแล้ว การจองไม่สำเร็จและทั้งก้อนย้อน
   * guard ตรวจว่าแถวมี hash ใหม่ของคำขอนี้ ซึ่งมี salt สุ่มจึงไม่ซ้ำกับคำขออื่น
   */
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${users} SET "passwordHash" = ${newHash}, "mustChangePassword" = FALSE, "updatedAt" = ${now}
         WHERE "id" = ${user.id} AND "passwordHash" = ${user.passwordHash}`),
      guard("claimed:users", Prisma.sql`EXISTS (SELECT 1 FROM ${users} WHERE "id" = ${user.id} AND "passwordHash" = ${newHash})`),
      auditStatement({
        organizationId: user.organizationId,
        actorId: user.id,
        action: "UPDATE",
        entityType: "User",
        entityId: user.id,
        reason: "เปลี่ยนรหัสผ่าน",
        ipAddress: input.ipAddress,
        requestId: input.requestId,
      }, now),
      execute(Prisma.sql`
        UPDATE ${table("sessions")} SET "revokedAt" = ${now} WHERE "userId" = ${user.id} AND "revokedAt" IS NULL`),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // คำขอซ้ำ (กดส่งสองครั้ง) ที่ชนะไปก่อนตั้งรหัสใหม่เดียวกันแล้ว ผลเป็นอย่างที่ขอ
    const current = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { passwordHash: true } });
    if (await verifyPassword(current.passwordHash, input.newPassword)) return;
    throw new ValidationError("รหัสผ่านปัจจุบันไม่ถูกต้อง");
  }
}
