import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { changePassword } from "@/lib/auth/login";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { confirmBill, createDraftBill, replaceDraftItems } from "@/lib/bills/service";
import { saveOwnerChatExchange } from "@/lib/chat/history";
import {
  applyCommissionPromotion,
  createManagedUser,
  deleteManagedUser,
  setManagedUserPassword,
  setManagedUserStatus,
  updateManagedUser,
} from "@/lib/users/service";

/**
 * Phase 3 — บัญชีผู้ใช้ รหัสผ่าน และประวัติแชทย้ายจาก interactive transaction มาเป็น batch
 *
 * ยิงคำขอเดียวกันพร้อมกันแล้วตรวจ invariant ไม่ใช่ลำดับเวลา เพราะลำดับที่คำขอแข่งกันกำหนดไม่ได้
 * คำขอซ้ำต้องได้ผลสำเร็จเหมือนคำขอเดียว และมี audit หนึ่งรายการต่อการเปลี่ยนจริงหนึ่งครั้ง
 */

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const auditCount = (entityId: string, action: "UPDATE" | "DELETE" | "SUSPEND" | "CREATE") =>
  prisma.auditEvent.count({ where: { organizationId: f.org.id, entityId, action } });

async function agentWithBill() {
  const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title: "บิลก่อนลบ" });
  await replaceDraftItems(f.actors.AGENT1, billId, [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }]);
  await confirmBill(f.actors.AGENT1, billId);
  return f.users.agentUser1.id;
}

describe("คำขอซ้ำพร้อมกันของการจัดการบัญชี", () => {
  test("สร้าง Agent พร้อมกันได้เลขไม่ซ้ำ และทุกบัญชีมี Agent ของตัวเอง", async () => {
    const created = await Promise.all([1, 2, 3].map((n) =>
      createManagedUser(f.actors.OWNER, { role: "AGENT", displayName: `ตัวแทน ${n}`, password: "1" })));
    expect(new Set(created.map((row) => row.login)).size).toBe(3);
    expect(new Set(created.map((row) => row.agentCode)).size).toBe(3);
    for (const row of created) {
      const user = await prisma.user.findFirstOrThrow({ where: { organizationId: f.org.id, login: row.login }, include: { agent: true } });
      expect(user.agent?.code).toBe(row.agentCode);
      expect(await auditCount(user.id, "CREATE")).toBe(1);
    }
  });

  test("ลบบัญชีที่ยังไม่ใช้งานพร้อมกัน: ทุกคำขอได้ erased และมี audit ลบรายการเดียว", async () => {
    const unused = await createManagedUser(f.actors.OWNER, { role: "AGENT", displayName: "ยังไม่ใช้งาน", password: "1" });
    const user = await prisma.user.findFirstOrThrow({ where: { organizationId: f.org.id, login: unused.login } });
    const results = await Promise.all([1, 2, 3].map(() => deleteManagedUser(f.actors.OWNER, user.id)));
    expect(results).toEqual([{ mode: "erased" }, { mode: "erased" }, { mode: "erased" }]);
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
    expect(await auditCount(user.id, "DELETE")).toBe(1);
  });

  test("ลบบัญชีที่มีบิลพร้อมกัน: ทุกคำขอได้ hidden มี audit รายการเดียว และ session ถูกตัด", async () => {
    const userId = await agentWithBill();
    await createSession({ userId, userAgent: "ก่อนลบ" });
    const results = await Promise.all([1, 2, 3].map(() => deleteManagedUser(f.actors.OWNER, userId)));
    expect(results).toEqual([{ mode: "hidden" }, { mode: "hidden" }, { mode: "hidden" }]);
    const hidden = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { agent: true } });
    expect(hidden.deletedAt).not.toBeNull();
    expect(hidden.status).toBe("SUSPENDED");
    expect(hidden.agent?.status).toBe("CLOSED");
    expect(await auditCount(userId, "DELETE")).toBe(1);
    expect(await prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
  });

  test("แก้ไขบัญชีแข่งกับการลบ: บัญชีที่ถูกซ่อนไม่ถูกเปิดกลับเป็น ACTIVE", async () => {
    const userId = await agentWithBill();
    await setManagedUserStatus(f.actors.OWNER, userId, "SUSPENDED", "ทดสอบ");
    const [deleted, updated] = await Promise.allSettled([
      deleteManagedUser(f.actors.OWNER, userId),
      updateManagedUser(f.actors.OWNER, userId, { displayName: "ชื่อใหม่", role: "AGENT", status: "ACTIVE" }),
    ]);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { agent: true } });
    // ลำดับไหนก็ได้ แต่ห้ามจบที่บัญชีถูกซ่อนและ ACTIVE พร้อมกัน (เดิมการแก้ไขที่มาทีหลังเขียนทับได้)
    if (after.deletedAt) {
      expect(deleted.status).toBe("fulfilled");
      expect(after.status).toBe("SUSPENDED");
      expect(after.agent?.status).toBe("CLOSED");
    } else {
      expect(updated.status).toBe("fulfilled");
      expect(after.status).toBe("ACTIVE");
      expect(after.displayName).toBe("ชื่อใหม่");
    }
  });

  test("ระงับบัญชีพร้อมกัน: สำเร็จทุกคำขอ มี audit SUSPEND รายการเดียว", async () => {
    const userId = f.users.agentUser2.id;
    await createSession({ userId, userAgent: "ก่อนระงับ" });
    const results = await Promise.allSettled([1, 2, 3].map(() => setManagedUserStatus(f.actors.OWNER, userId, "SUSPENDED", "ทดสอบพร้อมกัน")));
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);
    expect(await auditCount(userId, "SUSPEND")).toBe(1);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { agent: true } });
    expect(user.status).toBe("SUSPENDED");
    expect(user.agent?.status).toBe("SUSPENDED");
    expect(await prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
  });

  test("แก้ไขบัญชีซ้ำพร้อมกันด้วยข้อมูลเดียวกัน: สำเร็จทุกคำขอ และไม่มี Agent ซ้ำ", async () => {
    const userId = f.users.agentUser2.id;
    const input = { displayName: "ชื่อพร้อมกัน", role: "AGENT" as const, status: "ACTIVE" as const, agentName: "สาขาพร้อมกัน", creditLimit: "5000" };
    const results = await Promise.allSettled([1, 2, 3].map(() => updateManagedUser(f.actors.OWNER, userId, input)));
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { agent: true } });
    expect(user.displayName).toBe("ชื่อพร้อมกัน");
    expect(user.agent?.name).toBe("สาขาพร้อมกัน");
    expect(await prisma.agent.count({ where: { userId } })).toBe(1);
  });

  test("Owner ตั้งรหัสผ่านซ้ำพร้อมกัน: ใช้รหัสใหม่ได้ และ session เดิมถูกตัด", async () => {
    const userId = f.users.agentUser2.id;
    await createSession({ userId, userAgent: "ก่อนตั้งรหัส" });
    const results = await Promise.allSettled([1, 2].map(() => setManagedUserPassword(f.actors.OWNER, userId, "new-pass")));
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(await verifyPassword(user.passwordHash, "new-pass")).toBe(true);
    expect(await prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
  });

  test("ตั้งโปรโมชั่นชุดเดียวกันพร้อมกัน: สำเร็จทุกคำขอ และมี audit รายการเดียวต่อ Agent", async () => {
    const campaign = {
      commissionPromotionStartsOn: "2026-12-01",
      commissionPromotionEndsOn: "2026-12-31",
      commissionPromotionThaiMinGross: "20000",
      commissionPromotionThaiRate: "32",
    };
    const ids = [f.agents.agent1.id, f.agents.agent2.id];
    const results = await Promise.all([1, 2, 3].map(() => applyCommissionPromotion(f.actors.OWNER, ids, campaign)));
    expect(results).toEqual([2, 2, 2]);
    for (const id of ids) expect(await auditCount(id, "UPDATE")).toBe(1);
  });
});

describe("เปลี่ยนรหัสผ่านของตัวเองแบบ batch", () => {
  test("กดเปลี่ยนซ้ำพร้อมกัน: สำเร็จทุกคำขอ มี audit รายการเดียว และ session ถูกตัดทั้งหมด", async () => {
    const user = f.users.agentUser1;
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword("Current-123"), mustChangePassword: true } });
    await createSession({ userId: user.id, userAgent: "เครื่องเดิม" });
    const before = await auditCount(user.id, "UPDATE");

    const results = await Promise.allSettled([1, 2].map(() =>
      changePassword({ userId: user.id, currentPassword: "Current-123", newPassword: "Changed-456" })));
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await verifyPassword(updated.passwordHash, "Changed-456")).toBe(true);
    expect(updated.mustChangePassword).toBe(false);
    expect(await auditCount(user.id, "UPDATE")).toBe(before + 1);
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
  });

  test("รหัสผ่านถูกเปลี่ยนเป็นค่าอื่นพร้อมกัน: คำขอที่แพ้ถูกปฏิเสธ ไม่เขียนทับ", async () => {
    const user = f.users.agentUser1;
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword("Current-123") } });
    const results = await Promise.allSettled([
      changePassword({ userId: user.id, currentPassword: "Current-123", newPassword: "First-456" }),
      changePassword({ userId: user.id, currentPassword: "Current-123", newPassword: "Second-789" }),
    ]);
    expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1);
    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const firstWon = await verifyPassword(updated.passwordHash, "First-456");
    const secondWon = await verifyPassword(updated.passwordHash, "Second-789");
    expect(firstWon !== secondWon).toBe(true);
    expect(results[firstWon ? 0 : 1]?.status).toBe("fulfilled");
  });
});

describe("ประวัติแชทแบบ batch", () => {
  test("ถามต่อในห้องเดียวกันพร้อมกัน: ทุกคำขอบันทึกได้ ลำดับข้อความไม่ซ้ำและต่อเนื่อง", async () => {
    const created = await saveOwnerChatExchange(f.actors.OWNER, { userContent: "เริ่ม", assistantContent: "ตอบ" });
    const saved = await Promise.all([1, 2, 3].map((n) =>
      saveOwnerChatExchange(f.actors.OWNER, { conversationId: created!.id, userContent: `ถาม ${n}`, assistantContent: `ตอบ ${n}` })));
    expect(saved.every((row) => row?.id === created!.id)).toBe(true);
    const messages = await prisma.ownerChatMessage.findMany({ where: { conversationId: created!.id }, orderBy: { sequence: "asc" } });
    expect(messages.map((row) => row.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // แต่ละคู่คำถามและคำตอบอยู่ติดกัน ไม่สลับกับคำขออื่น
    for (let index = 2; index < messages.length; index += 2) {
      expect(messages[index]?.role).toBe("USER");
      expect(messages[index + 1]?.content).toBe(messages[index]!.content.replace("ถาม", "ตอบ"));
    }
  });

  test("ห้องของ Owner คนอื่นบันทึกต่อไม่ได้ คืน null", async () => {
    const created = await saveOwnerChatExchange(f.actors.OWNER, { userContent: "เริ่ม", assistantContent: "ตอบ" });
    const other = { ...f.actors.OWNER, userId: f.actors.ADMIN.userId };
    await expect(saveOwnerChatExchange(other, { conversationId: created!.id, userContent: "แอบ", assistantContent: "ไม่ควรบันทึก" })).resolves.toBeNull();
    expect(await prisma.ownerChatMessage.count({ where: { conversationId: created!.id } })).toBe(2);
  });
});
