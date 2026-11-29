import type { Actor } from "@/lib/auth/context";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { BatchGuardError, execute, guard, newToken, runBatch, table } from "@/lib/batch";
import type { OwnerChatMessage } from "./schema";

const HISTORY_LIMIT = 30;
const MODEL_CONTEXT_LIMIT = 19;
const TITLE_LIMIT = 72;

export type OwnerConversationSummary = {
  id: string;
  title: string;
  updatedAt: string;
};

export type OwnerConversationDetail = OwnerConversationSummary & {
  messages: Array<OwnerChatMessage & { id: string }>;
};

function titleFrom(message: string): string {
  const oneLine = message.replace(/\s+/g, " ").trim();
  if (oneLine.length <= TITLE_LIMIT) return oneLine;
  return `${oneLine.slice(0, TITLE_LIMIT - 1).trimEnd()}…`;
}

function summary(row: { id: string; title: string; updatedAt: Date }): OwnerConversationSummary {
  return { id: row.id, title: row.title, updatedAt: row.updatedAt.toISOString() };
}

export async function listOwnerConversations(actor: Actor): Promise<OwnerConversationSummary[]> {
  const rows = await prisma.ownerChatConversation.findMany({
    where: { organizationId: actor.organizationId, ownerId: actor.userId },
    orderBy: { updatedAt: "desc" },
    take: HISTORY_LIMIT,
    select: { id: true, title: true, updatedAt: true },
  });
  return rows.map(summary);
}

export async function getOwnerConversation(
  actor: Actor,
  conversationId: string,
): Promise<OwnerConversationDetail | null> {
  const row = await prisma.ownerChatConversation.findFirst({
    where: {
      id: conversationId,
      organizationId: actor.organizationId,
      ownerId: actor.userId,
    },
    select: {
      id: true,
      title: true,
      updatedAt: true,
      messages: {
        orderBy: { sequence: "asc" },
        select: { id: true, role: true, content: true },
      },
    },
  });
  if (!row) return null;
  return {
    ...summary(row),
    messages: row.messages.map((message) => ({
      id: message.id,
      role: message.role === "USER" ? "user" : "assistant",
      content: message.content,
    })),
  };
}

/** คืนบริบทล่าสุดของห้อง โดยตรวจ owner และ organization ใน query เดียว */
export async function getOwnerConversationContext(
  actor: Actor,
  conversationId: string,
): Promise<OwnerChatMessage[] | null> {
  const row = await prisma.ownerChatConversation.findFirst({
    where: {
      id: conversationId,
      organizationId: actor.organizationId,
      ownerId: actor.userId,
    },
    select: {
      messages: {
        orderBy: { sequence: "desc" },
        take: MODEL_CONTEXT_LIMIT,
        select: { role: true, content: true },
      },
    },
  });
  if (!row) return null;
  return row.messages.reverse().map((message) => ({
    role: message.role === "USER" ? "user" : "assistant",
    content: message.content,
  }));
}

/**
 * บันทึกเป็นคู่หลัง AI ตอบสำเร็จ เพื่อไม่ให้ประวัติมีคำถามที่ไม่มีคำตอบค้างอยู่
 *
 * batch เดียว (Phase 3): ห้องใหม่สร้างพร้อมข้อความทั้งคู่ ห้องเดิมจองแถวห้องด้วย UPDATE ก่อน
 * (UPDATE ล็อกแถว คำขอถามต่อในห้องเดียวกันพร้อมกันจึงรอกัน) แล้วคำนวณลำดับข้อความใน SQL ตอนเขียน
 * ไม่ใช่จากค่าที่อ่านไว้ก่อน ไม่อย่างนั้นสองคำขอได้ลำดับเดียวกันแล้วชน unique ของ (conversationId, sequence)
 * guard ตรวจว่าห้องยังเป็นของ Owner คนนี้ ถ้าห้องหายไประหว่างนั้นทั้งก้อนย้อนและคืน null เหมือนห้องที่ไม่พบ
 */
export async function saveOwnerChatExchange(
  actor: Actor,
  input: {
    conversationId?: string;
    userContent: string;
    assistantContent: string;
  },
): Promise<OwnerConversationSummary | null> {
  const now = new Date();
  const conversations = table("owner_chat_conversations");
  const messages = table("owner_chat_messages");

  if (input.conversationId) {
    // อ่านก่อนเพื่อคืน null ทันทีและเอาชื่อห้องไปตอบ ความถูกต้องอยู่ที่เงื่อนไขใน batch
    const existing = await prisma.ownerChatConversation.findFirst({
      where: {
        id: input.conversationId,
        organizationId: actor.organizationId,
        ownerId: actor.userId,
      },
      select: { id: true, title: true },
    });
    if (!existing) return null;

    const nextSequence = Prisma.sql`(SELECT COALESCE(MAX(m."sequence"), 0) + 1 FROM ${messages} m WHERE m."conversationId" = ${existing.id})`;
    try {
      await runBatch([
        execute(Prisma.sql`
          UPDATE ${conversations} SET "updatedAt" = ${now}
           WHERE "id" = ${existing.id} AND "organizationId" = ${actor.organizationId} AND "ownerId" = ${actor.userId}`),
        guard("claimed:owner_chat_conversations", Prisma.sql`EXISTS (
          SELECT 1 FROM ${conversations}
           WHERE "id" = ${existing.id} AND "organizationId" = ${actor.organizationId} AND "ownerId" = ${actor.userId})`),
        execute(Prisma.sql`
          INSERT INTO ${messages} ("id", "conversationId", "role", "content", "sequence", "createdAt")
          VALUES (${newToken()}, ${existing.id}, 'USER', ${input.userContent}, ${nextSequence}, ${now})`),
        execute(Prisma.sql`
          INSERT INTO ${messages} ("id", "conversationId", "role", "content", "sequence", "createdAt")
          VALUES (${newToken()}, ${existing.id}, 'ASSISTANT', ${input.assistantContent}, ${nextSequence}, ${now})`),
      ]);
    } catch (error) {
      if (error instanceof BatchGuardError) return null;
      throw error;
    }
    return summary({ id: existing.id, title: existing.title, updatedAt: now });
  }

  const id = newToken();
  const title = titleFrom(input.userContent);
  await runBatch([
    execute(Prisma.sql`
      INSERT INTO ${conversations} ("id", "organizationId", "ownerId", "title", "createdAt", "updatedAt")
      VALUES (${id}, ${actor.organizationId}, ${actor.userId}, ${title}, ${now}, ${now})`),
    execute(Prisma.sql`
      INSERT INTO ${messages} ("id", "conversationId", "role", "content", "sequence", "createdAt")
      VALUES (${newToken()}, ${id}, 'USER', ${input.userContent}, 1, ${now})`),
    execute(Prisma.sql`
      INSERT INTO ${messages} ("id", "conversationId", "role", "content", "sequence", "createdAt")
      VALUES (${newToken()}, ${id}, 'ASSISTANT', ${input.assistantContent}, 2, ${now})`),
  ]);
  return summary({ id, title, updatedAt: now });
}
