"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { login } from "@/lib/auth/login";
import { SESSION_COOKIE_NAME, sessionCookieOptions } from "@/lib/auth/session";
import { REQUEST_ID_HEADER } from "@/lib/requestId";
import { logger } from "@/lib/logger";
import { isReadOnlyMaintenance, MaintenanceError } from "@/lib/maintenance";

const LoginInput = z.object({
  login: z.string().trim().min(1, "กรุณากรอกชื่อผู้ใช้").max(64),
  password: z.string().min(1, "กรุณากรอกรหัสผ่าน").max(256),
});

export type LoginState = { error: string | null };

/**
 * P1 ใช้องค์กรเดียวก่อน จึงเลือกองค์กรที่ active รายแรก
 * เมื่อรองรับหลายองค์กรจริง ให้ตัดสินจาก subdomain หรือรหัสองค์กรในฟอร์มแทน
 */
async function resolveOrganizationId(): Promise<string | null> {
  const org = await prisma.organization.findFirst({
    where: { isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return org?.id ?? null;
}

export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const parsed = LoginInput.safeParse({
    login: formData.get("login"),
    password: formData.get("password"),
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง" };
  }

  // ปิดปรับปรุงระหว่างย้ายข้อมูล: เข้าระบบต้องสร้าง session (เขียน) จึงเข้าใหม่ไม่ได้ ผู้ที่เข้าอยู่แล้วยังดูข้อมูลได้
  if (isReadOnlyMaintenance()) return { error: new MaintenanceError().message };

  const organizationId = await resolveOrganizationId();
  if (!organizationId) {
    return { error: "ยังไม่ได้ตั้งค่าองค์กรในระบบ กรุณารัน seed ก่อน" };
  }

  const h = await headers();
  const requestId = h.get(REQUEST_ID_HEADER) ?? undefined;
  const ipAddress = h.get("x-forwarded-for")?.split(",")[0]?.trim();

  const result = await login({
    organizationId,
    // ชื่อผู้ใช้เก็บเป็นตัวพิมพ์เล็กเสมอ พิมพ์ A7 หรือ a7 ก็เข้าได้
    loginName: parsed.data.login.toLowerCase(),
    password: parsed.data.password,
    ipAddress,
    userAgent: h.get("user-agent") ?? undefined,
    requestId,
  });

  if (!result.ok) {
    logger.warn("login failed", { requestId, login: parsed.data.login, ipAddress });
    return { error: result.message };
  }

  logger.info("login succeeded", { requestId, login: parsed.data.login, ipAddress });

  (await cookies()).set(
    SESSION_COOKIE_NAME,
    result.token,
    sessionCookieOptions(result.expiresAt),
  );

  redirect(result.mustChangePassword ? "/change-password" : result.role === "AGENT" ? "/bills" : "/");
}
