import { Prisma } from "@prisma/client";
import { containsText, likeContainsPattern } from "@/lib/text-search";
import { rawRows } from "@/lib/raw-rows";
import { BillStatus as BillStatusEnum } from "@prisma/client";
import type { BillStatus, LotteryType } from "@prisma/client";
import { betStatusOf, entryLotteryLabel, groupLotteryParts, normalizedNumber, type BetTab } from "./betting";
import { withItemCounts } from "./item-counts";
import { prisma } from "@/lib/db";
import { billScope, orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { NO_AGENT_SENTINEL } from "@/lib/auth/scope";
import { databaseSchema } from "@/lib/db";
import { BillItemsRejectedError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { canTransition, transitionError } from "./lifecycle";
import {
  agentLimitsOf,
  dedupeKey,
  draftItemOf,
  totalStake,
  validateBill,
  type DraftItem,
  type NumberRestriction,
  type PrizeTypeRule,
} from "./validation";
import { loadCapOverrides, loadNumberUsage } from "@/lib/draws/number-cap";
import { numbersOverCap, releaseNumbersStatements, reserveNumbersStatements } from "@/lib/draws/number-usage";
import { inListSql,
  auditStatement,
  BatchConstraintError,
  BatchGuardError,
  chunked,
  enumLiteral,
  execute,
  guard,
  guardClaimed,
  jsonEscape,
  jsonTextSql,
  newToken,
  runBatch,
  table as batchTable,
  type BatchStatement,
} from "@/lib/batch";
import { getStorageConfig } from "@/lib/storage/config";
import { assertBillEvidenceReady } from "@/lib/evidence/service";
import { addedPartSequencePeriod, billSequencePeriod, buildInternalBillNumber } from "./numbering";
import { LAO_SET_ACTIVE_CODES } from "@/lib/lao/rules";
import { moneyDecimal, moneyDecimalOrNull, moneyText, rateDecimal, toRateE4, toSatang, toSatangOrNull } from "@/lib/money";
import { approveSettlement, calculateSettlement } from "@/lib/settlement/service";

export type ItemInput = {
  prizeTypeId: string;
  number: string;
  /** ราคาต่อหนึ่งชุดสำหรับหวยลาวชุด; หวยทั่วไปคือยอดเดิมพันตามปกติ */
  stake: string;
  quantity?: number;
};

const SOFT_DELETE_REASON = "ลบบิลก่อนปิดรับ";

type BillMutationDraw = {
  status: string;
  cutoffAt: Date;
  officialNumber: string | null;
  _count: { results: number; settlements: number };
};

function isBillManager(actor: Actor): boolean {
  return actor.role === "ADMIN" || actor.role === "OWNER";
}

/** Agent ต้องอยู่ก่อน cutoff; Admin/Owner แก้ย้อนหลังได้เฉพาะช่วงปิดรับแต่ยังไม่มีผล */
function assertBillMutationAllowed(actor: Actor, draw: BillMutationDraw): void {
  if (!isBillManager(actor)) {
    assertDrawStillOpen(draw);
    return;
  }
  if (draw.status !== "OPEN" && draw.status !== "LOCKED") {
    throw new ConflictError("แก้ไขหรือลบบิลได้เฉพาะก่อนกรอกผลรางวัล");
  }
  if (draw.officialNumber !== null || draw._count.results > 0 || draw._count.settlements > 0) {
    throw new ConflictError("งวดนี้มีผลรางวัลหรือคำนวณยอดแล้ว จึงแก้ไขหรือลบบิลไม่ได้");
  }
}

/** ผู้ใช้คนนี้แก้รายการของบิลย่อยนี้ได้ไหม กฎเดียวกับ planBillEdit ใช้ตัดสินว่าหน้าจอเปิดให้แก้ส่วนไหน */
export function canEditBillItems(actor: Actor, bill: { status: BillStatus; draw: BillMutationDraw }): boolean {
  if (!can(actor.role, "bill.editBeforeCutoff")) return false;
  if (actor.role === "OWNER") return bill.status !== "CANCELLED";
  if (bill.status !== "CONFIRMED" && bill.status !== "DRAFT" && !(isBillManager(actor) && bill.status === "LOCKED")) return false;
  try {
    assertBillMutationAllowed(actor, bill.draw);
    return true;
  } catch {
    return false;
  }
}

// รับทั้งค่าจากฐานข้อมูล (สตางค์) และค่าที่คำนวณในหน่วยบาท แปลงข้างในจุดเดียว
function itemSnapshot(item: { id?: string; prizeTypeId: string; number: string; stake: bigint | Prisma.Decimal; packagePrice?: bigint | Prisma.Decimal | null; quantity?: number; prizeType?: { name: string } }) {
  return {
    ...(item.id !== undefined && { id: item.id }),
    prizeTypeId: item.prizeTypeId,
    prizeTypeName: item.prizeType?.name,
    number: item.number,
    stake: moneyText(item.stake),
    packagePrice: item.packagePrice === null || item.packagePrice === undefined ? null : moneyText(item.packagePrice),
    quantity: item.quantity ?? 1,
  };
}

function parseItems(items: readonly ItemInput[], rules: ReadonlyMap<string, PrizeTypeRule>): DraftItem[] {
  return items.map((item) => {
    const rule = rules.get(item.prizeTypeId);
    const isLaoSet = rule !== undefined && LAO_SET_ACTIVE_CODES.some((code) => code === rule.code);
    const unitStake = toDecimal(item.stake);
    const quantity = isLaoSet ? (item.quantity ?? 1) : 1;
    return {
      prizeTypeId: item.prizeTypeId,
      number: item.number.trim(),
      stake: isLaoSet ? unitStake.mul(quantity) : unitStake,
      packagePrice: isLaoSet ? unitStake : null,
      quantity,
    };
  });
}


function assertDrawStillOpen(draw: { status: string; cutoffAt: Date }): void {
  if (draw.status !== "OPEN" || Date.now() >= draw.cutoffAt.getTime()) {
    throw new ConflictError("แก้ไขหรือลบบิลได้เฉพาะงวดที่ยังเปิดรับ");
  }
}

/**
 * Agent สร้างบิลให้ตัวเองเท่านั้น ส่วน Owner/Admin เลือกบัญชีผู้รับบิลได้
 * และระบบจะสร้าง Agent ภายในให้อัตโนมัติเมื่อบัญชี Owner/Admin รับบิลครั้งแรก
 */
type ResolvedAgent = {
  agentId: string;
  /** รหัสของ Agent ที่กำลังสร้างใน batch นี้ null ถ้ามีอยู่แล้ว */
  createdCode: string | null;
  /** คำสั่งสร้าง Agent อัตโนมัติ ต้องอยู่ใน batch เดียวกับบิล ว่างถ้า Agent มีอยู่แล้ว */
  statements: BatchStatement[];
};

/**
 * Agent ที่จะรับบิล และคำสั่งสร้าง Agent อัตโนมัติถ้าผู้รับบิลยังไม่มี
 *
 * เดิมสร้าง Agent ใน transaction ของตัวเองก่อนสร้างบิล ถ้าบิลล้มต่อจากนั้น Agent ที่สร้างไว้ค้างอยู่
 * ตอนนี้คืนเป็นคำสั่งให้ผู้เรียกใส่ batch เดียวกับบิล ล้มก็ย้อนพร้อมกัน
 * ถ้าสองคำขอสร้าง Agent ให้ผู้ใช้คนเดียวกันพร้อมกัน คำขอหลังชน unique ของ userId แล้วไม่สร้าง
 * (ON CONFLICT DO NOTHING) guard จึงย้อน batch ของคำขอนั้น ผู้เรียกลองใหม่ได้ครั้งเดียว
 * ซึ่งรอบนั้นจะเจอ Agent ที่มีแล้ว
 */
async function resolveAgent(
  actor: Actor,
  requestedAgentId: string | undefined,
  representativeUserId: string | undefined,
  now: Date,
): Promise<ResolvedAgent> {
  if (actor.role === "AGENT") {
    if (actor.agentId === null) {
      throw new ForbiddenError("บัญชีนี้ยังไม่ได้ผูกกับ Agent");
    }
    if (representativeUserId !== undefined && representativeUserId !== actor.userId) {
      throw new ForbiddenError("สร้างบิลแทนผู้ใช้งานรายอื่นไม่ได้");
    }
    if (requestedAgentId !== undefined && requestedAgentId !== actor.agentId) {
      throw new ForbiddenError("สร้างบิลแทน Agent รายอื่นไม่ได้");
    }
    return { agentId: actor.agentId, createdCode: null, statements: [] };
  }

  if (!representativeUserId) {
    throw new ValidationError("ต้องระบุผู้รับบิล");
  }

  const user = await prisma.user.findFirst({
    where: { id: representativeUserId, organizationId: actor.organizationId },
    select: {
      id: true,
      displayName: true,
      role: true,
      status: true,
      agent: { select: { id: true, status: true } },
    },
  });
  if (!user) throw new NotFoundError("ไม่พบผู้รับบิลที่เลือก");
  if (user.status !== "ACTIVE") throw new ConflictError("บัญชีผู้รับบิลถูกระงับอยู่");
  if (actor.role === "ADMIN" && user.role === "OWNER") {
    throw new ForbiddenError("Admin ไม่สามารถสร้างบิลในนาม Owner ได้");
  }
  if (user.agent?.status === "SUSPENDED") throw new ConflictError("Agent ของผู้รับบิลถูกระงับอยู่");
  if (user.agent) return { agentId: user.agent.id, createdCode: null, statements: [] };

  const agentId = newToken();
  const code = `SELF-${user.id}`;
  return {
    agentId,
    createdCode: code,
    statements: [
      execute(Prisma.sql`
        INSERT INTO ${batchTable("agents")}
          ("id", "organizationId", "userId", "code", "name", "commissionRate", "laoCommissionRate", "commissionRateUpdatedAt", "status", "createdAt", "updatedAt")
        VALUES (${agentId}, ${actor.organizationId}, ${user.id}, ${code}, ${user.displayName}, 0, 280000, ${now}, 'ACTIVE', ${now}, ${now})
        ON CONFLICT ("userId") DO NOTHING`),
      guard("agent-created", Prisma.sql`EXISTS (SELECT 1 FROM ${batchTable("agents")} WHERE "id" = ${agentId})`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "CREATE",
        entityType: "Agent",
        entityId: agentId,
        after: { id: agentId, code, name: user.displayName, status: "ACTIVE", userId: user.id, source: "AUTO_BILL_REPRESENTATIVE" },
        reason: "สร้าง Agent อัตโนมัติเมื่อผู้ใช้งานรับบิลครั้งแรก",
      }, now),
    ],
  };
}

export async function createDraftBill(
  actor: Actor,
  input: { drawId: string; title: string; agentId?: string; representativeUserId?: string },
): Promise<{ billId: string }> {
  requirePermission(actor, "bill.create");

  const title = input.title.trim();
  if (title.length === 0) {
    throw new ValidationError("ต้องกรอกชื่อบิลหรือรหัสอ้างอิงลูกค้า");
  }

  // ตรวจงวดก่อนสร้าง Agent ภายใน เพื่อไม่ให้คำขอที่เลือกงวดผิดทิ้งข้อมูลส่วนเกินไว้
  const draw = await prisma.draw.findFirst({
    where: { id: input.drawId, organizationId: actor.organizationId },
    select: { id: true, status: true, cutoffAt: true },
  });

  if (!draw) throw new NotFoundError("ไม่พบรอบที่เลือก");
  if (draw.status !== "OPEN") throw new ConflictError("รอบนี้ปิดรับรายการแล้ว");
  if (Date.now() >= draw.cutoffAt.getTime()) throw new ConflictError("เลยเวลาปิดรับของรอบนี้แล้ว");

  const attempt = async (retry: boolean): Promise<{ billId: string }> => {
    const now = new Date();
    const resolved = await resolveAgent(actor, input.agentId, input.representativeUserId, now);
    if (resolved.statements.length === 0) {
      const agent = await prisma.agent.findFirst({
        where: { id: resolved.agentId, organizationId: actor.organizationId },
        select: { id: true, status: true },
      });
      if (!agent) throw new NotFoundError("ไม่พบ Agent");
      if (agent.status !== "ACTIVE") throw new ConflictError("Agent รายนี้ถูกระงับอยู่");
    }

    const billId = newToken();
    try {
      await runBatch([
        ...resolved.statements,
        execute(Prisma.sql`
          INSERT INTO ${batchTable("bills")}
            ("id", "organizationId", "agentId", "drawId", "title", "status", "writeToken", "totalStake", "totalPayout", "createdById", "createdAt", "updatedAt")
          VALUES (${billId}, ${actor.organizationId}, ${resolved.agentId}, ${draw.id}, ${title}, 'DRAFT', ${newToken()}, 0, 0, ${actor.userId}, ${now}, ${now})`),
        // งวดยังเปิดและ Agent ยังใช้งานได้ ณ ตอนเขียน ไม่ใช่แค่ตอนอ่านด้านบน
        guard("draft-allowed", Prisma.sql`
          EXISTS (SELECT 1 FROM ${batchTable("draws")} d WHERE d."id" = ${draw.id} AND d."status" = 'OPEN' AND d."cutoffAt" > ${now})
          AND EXISTS (SELECT 1 FROM ${batchTable("agents")} a WHERE a."id" = ${resolved.agentId} AND a."status" = 'ACTIVE')`),
        auditStatement({
          organizationId: actor.organizationId,
          actorId: actor.userId,
          requestId: actor.requestId,
          ipAddress: actor.ipAddress,
          action: "CREATE",
          entityType: "Bill",
          entityId: billId,
          after: { id: billId, title, agentId: resolved.agentId, drawId: draw.id },
        }, now),
      ]);
    } catch (error) {
      if (!(error instanceof BatchGuardError)) throw error;
      // Agent ถูกสร้างพร้อมกันโดยอีกคำขอ ลองใหม่ครั้งเดียวจะเจอ Agent ที่มีแล้ว
      if (resolved.statements.length > 0 && !retry) return attempt(true);
      throw new ConflictError("รอบนี้ปิดรับหรือ Agent ถูกระงับระหว่างสร้างบิล");
    }
    return { billId };
  };
  return attempt(false);
}

async function loadPrizeRules(
  client: Prisma.TransactionClient | typeof prisma,
  organizationId: string,
  /** ส่งมาเมื่อรู้งวดแล้ว: รับเฉพาะรางวัลของประเภทหวยของงวดนั้น */
  lotteryType?: LotteryType,
): Promise<Map<string, PrizeTypeRule>> {
  const rows = await client.prizeType.findMany({
    where: {
      organizationId,
      isActive: true,
      ...(lotteryType ? { lotteryType } : {}),
      ...(lotteryType === "LAO_SET" ? { code: { in: [...LAO_SET_ACTIVE_CODES] } } : {}),
    },
    select: {
      id: true,
      code: true,
      name: true,
      digits: true,
      matchRule: true,
      payoutRate: true,
      maxStakePerItem: true,
    },
  });
  /*
   * payoutRate เป็นหน่วยหนึ่งในหมื่น และ maxStakePerItem เป็นสตางค์ ในฐานข้อมูล
   * ส่วนตรรกะโดเมน (validateBill, itemPayout) คิดบน Decimal หน่วยบาทและอัตราตรง
   * แปลงที่ตัวโหลดจุดเดียว โดเมนจึงไม่ต้องรู้ว่าฐานข้อมูลเก็บเป็นอะไร
   */
  return new Map(rows.map((r) => [r.id, {
    ...r,
    payoutRate: rateDecimal(r.payoutRate),
    maxStakePerItem: r.maxStakePerItem === null ? null : moneyDecimalOrNull(r.maxStakePerItem),
  }]));
}

/**
 * แทนที่รายการทั้งหมดของบิลร่าง
 *
 * ใช้วิธีแทนที่ยกชุดแทนการเพิ่มทีละรายการ เพราะกฎวงเงินต่อเลขและวงเงินรวม
 * ต้องตัดสินจากรายการทั้งใบพร้อมกัน ถ้าเพิ่มทีละรายการจะตรวจได้ไม่ครบ
 *
 * payoutRateSnapshot ที่เขียนตอนนี้เป็นค่าชั่วคราวเพื่อให้คอลัมน์ไม่เป็น null
 * ค่าที่ใช้จริงจะถูกเขียนทับตอนยืนยันบิล (ดู confirmBill)
 */
export async function replaceDraftItems(
  actor: Actor,
  billId: string,
  items: readonly ItemInput[],
): Promise<void> {
  requirePermission(actor, "bill.editBeforeCutoff");

  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: { id: true, status: true, organizationId: true, drawId: true },
  });

  if (!bill) throw new NotFoundError("ไม่พบบิล");
  if (bill.status !== "DRAFT") {
    throw new ConflictError("แก้ไขรายการได้เฉพาะบิลที่ยังเป็นร่าง");
  }

  const rules = await loadPrizeRules(prisma, actor.organizationId);
  const parsed = parseItems(items, rules);

  /*
   * batch เดียว: จองแถวบิลด้วยสถานะ DRAFT แล้วแทนรายการทั้งชุด
   *
   * เดิมตรวจสถานะนอก transaction แล้วลบ-สร้างรายการโดยไม่ล็อก กดบันทึกรัว ๆ หลายคำขอจึงได้
   * รายการซ้อนหลายชุด (hotfix e9d5e65 แก้บน production ด้วย UPDATE แบบมีเงื่อนไขใน transaction)
   * ตอนนี้เป็น batch: บน Postgres คำสั่งจองล็อกแถวบิล คำขอถัดไปรอ แล้วคำสั่งลบของมันเห็นรายการ
   * ของคำขอแรกและลบออก เหลือชุดเดียว บน D1 batch รันทีละก้อนอยู่แล้ว
   * ถ้าบิลถูกยืนยันไประหว่างนั้น การจองไม่สำเร็จ ไม่แก้รายการของบิลที่ยืนยันแล้ว
   */
  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${batchTable("bills")}
           SET "totalStake" = CAST(${toSatang(totalStake(parsed))} AS BIGINT), "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${bill.id} AND "status" = 'DRAFT'`),
      guardClaimed("bills", bill.id, token),
      ...replaceItemsStatements({ id: bill.id, organizationId: bill.organizationId, drawId: bill.drawId }, parsed, rules, now),
      auditStatement({
        organizationId: bill.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "Bill",
        entityId: bill.id,
        after: { itemCount: parsed.length, totalStake: totalStake(parsed).toFixed(2) },
        reason: "แก้ไขรายการในบิลร่าง",
      }, now),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError("แก้ไขรายการได้เฉพาะบิลที่ยังเป็นร่าง");
    throw error;
  }
}

/**
 * แก้เลขและยอดเดิมพันของบิลที่ยืนยันแล้วก่อนปิดรับ
 * มีผลทันทีโดยไม่ต้องรออนุมัติ และเก็บภาพก่อน/หลังทั้งชุดไว้ใน Audit
 */
export async function updateBillBeforeCutoff(
  actor: Actor,
  billId: string,
  input: { title: string; items: readonly ItemInput[] },
  reasonOverride?: string,
  allowItemRemoval = false,
  allowItemAddition = false,
): Promise<void> {
  await updateBillPartsBeforeCutoff(actor, { title: input.title, parts: [{ billId, items: input.items }] }, reasonOverride, allowItemRemoval, allowItemAddition);
}

/**
 * แก้หลายส่วนของบิลใบเดียวกันพร้อมกัน เช่นบิลหวยลาวที่มีทั้งเลข 2-3 ตัวและแบบชุด
 *
 * ทุกส่วนอยู่ใน batch เดียว ส่วนใดไม่ผ่าน (เลขเต็ม งวดปิด วงเงิน) ไม่มีส่วนใดถูกบันทึก
 */
export async function updateBillPartsBeforeCutoff(
  actor: Actor,
  input: { title: string; parts: readonly { billId: string; items: readonly ItemInput[] }[] },
  reasonOverride?: string,
  allowItemRemoval = false,
  allowItemAddition = false,
): Promise<void> {
  requirePermission(actor, "bill.editBeforeCutoff");
  const title = input.title.trim();
  if (!title) throw new ValidationError("กรุณากรอกชื่อลูกค้า");
  if (input.parts.length === 0 || input.parts.some((part) => part.items.length === 0)) throw new ValidationError("บิลต้องมีอย่างน้อยหนึ่งรายการ");

  const itemsByBill = new Map(input.parts.map((part) => [part.billId, part.items]));
  const billIds = await sameSlipBillIds(actor, input.parts.map((part) => part.billId));
  const planAll = async () => {
    const plans = [];
    for (const id of billIds) plans.push(await planBillEdit(actor, id, { title, items: itemsByBill.get(id)! }, allowItemRemoval, allowItemAddition));
    return plans;
  };

  // ส่วนที่ไม่ได้แก้ไม่ต้องเขียนทับ ประวัติการแก้ไขจึงมีเฉพาะส่วนที่เปลี่ยนจริง
  const now = new Date();
  const edits = (await planAll())
    .map((plan) => ({ ...plan, ...billEditBatch(actor, plan, title, reasonOverride, now) }))
    .filter((edit) => billIds.length === 1 || !sameBillContent(edit.before, edit.after));
  if (edits.length === 0) return;
  try {
    await runBatch(edits.flatMap((edit) => edit.statements));
  } catch (error) {
    if (error instanceof BatchGuardError) {
      /*
       * จองบิลไม่สำเร็จ: อ่านใหม่ ถ้าบิลมีเนื้อหาตรงกับที่ขอแก้อยู่แล้ว คือคำขอซ้ำที่แข่งกัน (กดซ้ำ
       * เน็ตส่งซ้ำ) ถือว่าสำเร็จ ไม่ใช่ข้อผิดพลาด ถ้าไม่ใช่ ตรวจใหม่ทั้งหมดเพื่อให้ได้เหตุผลจริง
       * (สถานะเปลี่ยน งวดปิด วงเงินเต็ม) ถ้าผ่าน แปลว่าบิลถูกแก้เป็นอย่างอื่นพร้อมกัน ให้ผู้ใช้ดูรายการ
       * ล่าสุดก่อน ไม่แก้ทับอัตโนมัติ
       */
      const current = new Map((await planAll()).map((plan) => [plan.bill.id, plan.before]));
      if (edits.every((edit) => sameBillContent(current.get(edit.bill.id)!, edit.after))) return;
      throw new ConflictError("บิลถูกแก้ไขพร้อมกัน กรุณาเปิดบิลใหม่แล้วแก้อีกครั้ง");
    }
    if (error instanceof BatchConstraintError && error.constraint === "number_usage_within_cap") {
      const over = (await Promise.all(edits.map(async ({ bill, reservations, rules }) =>
        (await numbersOverCap(prisma, { drawId: bill.drawId, reservations })).map((item) => `${rules.get(item.prizeTypeId)?.name ?? "รางวัล"} ${item.number}`)))).flat();
      throw new ValidationError(over.length > 0 ? `เลขเต็มแล้วระหว่างแก้บิล: ${over.join(" · ")}` : "เลขเต็มระหว่างแก้บิล กรุณาลองใหม่");
    }
    throw error;
  }
  // การคำนวณผลทำทั้งคู่งวดหวยลาวอยู่แล้ว จึงสั่งครั้งเดียวต่อคู่
  const recalculate = new Map(edits.filter((edit) => edit.shouldRecalculate).map(({ bill }) => [bill.draw.laoFamilyId ?? bill.drawId, bill.drawId]));
  for (const drawId of recalculate.values()) {
    await calculateSettlement(actor, drawId);
    await approveSettlement(actor, drawId);
  }
}

/** ยืนยันว่าทุก id เป็นส่วนของบิลใบเดียวกันที่ผู้ใช้เห็นได้ คืนลำดับเดียวกันเสมอเพื่อให้ทุกคำขอจองแถวเรียงกัน */
async function sameSlipBillIds(actor: Actor, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 1) return unique;
  const bills = await prisma.bill.findMany({
    where: { id: { in: unique }, ...billScope(actor) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, slipId: true },
  });
  if (bills.length === 0 || bills.length !== unique.length) throw new NotFoundError("ไม่พบบิล");
  if (new Set(bills.map((bill) => bill.slipId ?? bill.id)).size > 1) throw new ValidationError("รายการที่ส่งมาไม่ใช่บิลใบเดียวกัน");
  return bills.map((bill) => bill.id);
}

/**
 * คำสั่งทั้งชุดของการแก้บิลหนึ่งใบ ให้ผู้เรียกรันใน batch เดียว (แก้ใบเดียว หรือหลายส่วนของบิลเดียวกันพร้อมกัน)
 * ผู้เรียกต้องคำนวณ Settlement ใหม่หลัง batch เมื่อ shouldRecalculate
 */
function billEditBatch(
  actor: Actor,
  plan: Awaited<ReturnType<typeof planBillEdit>>,
  title: string,
  reasonOverride: string | undefined,
  now: Date,
) {
  const { bill, rules, numberCap, parsed, before, managerOverride } = plan;
  const ownerOverride = actor.role === "OWNER";
  const shouldRecalculate = ownerOverride && (
    bill.status === "SETTLED" || bill.draw.status === "CLOSED"
    || bill.draw._count.results > 0 || bill.draw._count.settlements > 0
  );
  const statusAfterWrite: BillStatus = shouldRecalculate ? "LOCKED" : bill.status;
  const token = newToken();
  const total = totalStake(parsed);
  const countedBeforeEdit = bill.status !== "DRAFT";
  const reservations = parsed.map((item) => {
    const rule = rules.get(item.prizeTypeId);
    if (!rule) throw new ValidationError("ไม่พบประเภทรางวัลที่เลือก");
    return {
      prizeTypeId: item.prizeTypeId,
      number: normalizedNumber(item.number, rule.matchRule),
      stake: item.stake,
      itemCount: 1,
      cap: ownerOverride ? null : numberCap.overrides.get(dedupeKey(item.prizeTypeId, item.number, rule.matchRule)) ?? numberCap.cap,
    };
  });
  const after = { title, totalStake: total.toFixed(2), items: parsed.map(itemSnapshot) };

  /*
   * batch เดียว (Phase 3)
   *
   * เดิมเป็น interactive transaction ที่อ่านบิลโดยไม่ล็อก แล้วคืนยอดของรายการชุดที่อ่านมา
   * การแก้พร้อมกันสองคำขอ (หรือแก้พร้อมกับลบ) จึงคืนยอดชุดเดิมซ้ำ ยอดต่อเลขติดลบ และเพดาน
   * รับยอดเกินจริง ตอนนี้จองบิลด้วยสถานะ + โทเคนที่อ่านมา คำขอที่แพ้ถูกย้อนทั้งก้อน
   *
   * แก้รายการของบิลที่นับยอดอยู่แล้ว ต้องคืนยอดเก่าแล้วจองยอดใหม่ในก้อนเดียวกัน ถ้าจองใหม่
   * เกินเพดาน constraint ปฏิเสธและทั้ง batch ย้อน ยอดที่คืนไปจึงกลับมาเอง บิลร่างไม่เคยจองยอด
   * จึงไม่คืนและไม่จอง การยืนยันภายหลังจะจองให้เอง
   */
  const statements: BatchStatement[] = [
    execute(Prisma.sql`
      UPDATE ${batchTable("bills")} SET
        "title" = ${title},
        "totalStake" = CAST(${toSatang(total)} AS BIGINT),
        "status" = ${enumLiteral(BillStatusEnum, statusAfterWrite)},
        "writeToken" = ${token},
        "updatedAt" = ${now}
      WHERE "id" = ${bill.id}
        AND "status" = ${enumLiteral(BillStatusEnum, bill.status)}
        AND COALESCE("writeToken", '') = ${bill.writeToken ?? ""}
        ${ownerOverride ? Prisma.empty : Prisma.sql`AND ${billMutationAllowedSql(actor, bill.drawId, now)}`}
        ${countedBeforeEdit && !ownerOverride ? Prisma.sql`AND ${creditLimitAllowsSql(bill, total)}` : Prisma.empty}`),
    guardClaimed("bills", bill.id, token),
    ...(countedBeforeEdit ? releaseNumbersStatements({
      drawId: bill.drawId,
      reservations: bill.items.map((item) => ({
        prizeTypeId: item.prizeTypeId,
        number: normalizedNumber(item.number, item.prizeType.matchRule),
        stake: moneyDecimal(item.stake),
        itemCount: 1,
        cap: null,
      })),
    }, now) : []),
    ...(countedBeforeEdit ? reserveNumbersStatements({ organizationId: bill.organizationId, drawId: bill.drawId, reservations }, now) : []),
    ...(shouldRecalculate ? [execute(Prisma.sql`
      UPDATE ${batchTable("draws")} SET "status" = 'RESULT_PENDING', "closedAt" = NULL, "updatedAt" = ${now}
       WHERE "organizationId" = ${bill.organizationId}
         AND ("id" = ${bill.drawId}${bill.draw.laoFamilyId ? Prisma.sql` OR "laoFamilyId" = ${bill.draw.laoFamilyId}` : Prisma.empty})`)] : []),
    ...replaceItemsStatements({ id: bill.id, organizationId: bill.organizationId, drawId: bill.drawId }, parsed, rules, now),
    auditStatement({
      organizationId: bill.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "UPDATE",
      entityType: "Bill",
      entityId: bill.id,
      before,
      after,
      reason: reasonOverride ?? (ownerOverride && shouldRecalculate
        ? "Owner แก้ไขบิลหลังปิดงวดและคำนวณผลใหม่"
        : managerOverride && (bill.draw.status !== "OPEN" || Date.now() >= bill.draw.cutoffAt.getTime())
        ? "ผู้ดูแลแก้ไขบิลหลังปิดรับก่อนกรอกผล"
        : "แก้ไขบิลก่อนปิดรับ"),
    }, now),
  ];
  return { statements, after, reservations, shouldRecalculate };
}

/** ชื่อ ยอดรวม และรายการเหมือนกันทุกช่อง ไม่สนลำดับรายการ */
function sameBillContent(a: { title: string; totalStake: string; items: unknown[] }, b: { title: string; totalStake: string; items: unknown[] }): boolean {
  // เทียบเฉพาะเนื้อหาทางธุรกิจ ไม่เทียบ id และชื่อประเภทรางวัล ซึ่งมีแต่ฝั่งที่อ่านจากฐานข้อมูล
  const items = (list: unknown[]) => list.map((item) => {
    const { prizeTypeId, number, stake, packagePrice, quantity } = item as Record<string, unknown>;
    return JSON.stringify([prizeTypeId, number, stake, packagePrice, quantity]);
  }).sort();
  return a.title === b.title && a.totalStake === b.totalStake && JSON.stringify(items(a.items)) === JSON.stringify(items(b.items));
}

/** อ่านและตรวจการแก้บิล ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function planBillEdit(
  actor: Actor,
  billId: string,
  input: { title: string; items: readonly ItemInput[] },
  allowItemRemoval: boolean,
  allowItemAddition = false,
  allowCancelled = false,
) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    include: {
      draw: {
        select: {
          status: true,
          cutoffAt: true,
          numberCap: true,
          lotteryType: true,
          officialNumber: true,
          laoFamilyId: true,
          _count: { select: { results: true, settlements: true } },
        },
      },
      agent: { select: { creditLimit: true, perNumberLimit: true } },
      items: {
        orderBy: { createdAt: "asc" },
        include: { prizeType: { select: { name: true, matchRule: true } } },
      },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");
  const managerOverride = isBillManager(actor);
  const ownerOverride = actor.role === "OWNER";
  if (bill.status !== "CONFIRMED" && bill.status !== "DRAFT" && !(managerOverride && bill.status === "LOCKED")
    && !(ownerOverride && bill.status === "SETTLED") && !(allowCancelled && bill.status === "CANCELLED")) {
    throw new ConflictError("บิลนี้แก้ไขไม่ได้แล้ว");
  }
  if (!allowCancelled && !ownerOverride) assertBillMutationAllowed(actor, bill.draw);

  // ราคา 30/60/120 คือประเภทย่อยของหวยลาวชุด ไม่ใช่ยอดที่แก้ภายหลังได้
  // ตรวจซ้ำฝั่ง server เพื่อกันการแก้ hidden field หรือยิง Server Action โดยตรง
  if (bill.draw.lotteryType === "LAO_SET" && !ownerOverride) {
    const signature = (prizeTypeId: string, packagePrice: Prisma.Decimal) => `${prizeTypeId}:${packagePrice.toFixed(2)}`;
    const existingCounts = new Map<string, number>();
    for (const item of bill.items) {
      const key = signature(item.prizeTypeId, moneyDecimal(item.packagePrice ?? item.stake));
      existingCounts.set(key, (existingCounts.get(key) ?? 0) + 1);
    }
    const nextCounts = new Map<string, number>();
    for (const item of input.items) {
      const key = signature(item.prizeTypeId, toDecimal(item.stake));
      nextCounts.set(key, (nextCounts.get(key) ?? 0) + 1);
    }
    const changedPackage = (!allowItemRemoval && !allowItemAddition && input.items.length !== bill.items.length)
      || (!allowItemAddition && input.items.length > bill.items.length)
      || (!allowItemAddition && [...nextCounts].some(([key, count]) => count > (existingCounts.get(key) ?? 0)))
      || (!allowItemRemoval && [...existingCounts].some(([key, count]) => count !== (nextCounts.get(key) ?? 0)));
    if (changedPackage) throw new ValidationError("หวยลาวชุดแก้ได้เฉพาะตัวเลข ประเภทชุด 30/60/120 บาทและประเภทตรง/โต๊ดแก้ไม่ได้");
  }

  const rules = await loadPrizeRules(prisma, bill.organizationId, bill.draw.lotteryType);
  const restrictions = ownerOverride ? new Map<string, NumberRestriction>() : await loadRestrictions(prisma, bill.drawId);
  const numberCap = ownerOverride
    ? { cap: null, used: new Map<string, Prisma.Decimal>(), overrides: new Map<string, Prisma.Decimal>() }
    : await loadNumberCapInTx(prisma, bill.drawId, moneyDecimalOrNull(bill.draw.numberCap), bill.id, input.items.map((item) => item.prizeTypeId));
  const parsed = parseItems(input.items, rules);
  const committed = await prisma.bill.aggregate({
    where: {
      organizationId: bill.organizationId,
      agentId: bill.agentId,
      drawId: bill.drawId,
      id: { not: bill.id },
      status: { in: ["CONFIRMED", "LOCKED", "SETTLED"] },
    },
    _sum: { totalStake: true },
  });
  const issues = validateBill({
    items: parsed,
    rules,
    agent: ownerOverride ? { creditLimit: null, perNumberLimit: null } : agentLimitsOf(bill.agent),
    draw: bill.draw,
    existingStakeInDraw: moneyDecimal(moneyDecimal(committed._sum.totalStake)),
    now: new Date(),
    ignoreDrawWindow: managerOverride,
    restrictions,
    numberCap,
  });
  if (issues.length > 0) throw new ValidationError(issues.map((issue) => issue.message).join(" · "));

  const before = {
    title: bill.title,
    totalStake: moneyDecimal(bill.totalStake).toFixed(2),
    items: bill.items.map(itemSnapshot),
  };
  return { bill, rules, numberCap, parsed, before, managerOverride };
}

function editableItemInput(item: {
  prizeTypeId: string;
  number: string;
  stake: bigint | Prisma.Decimal;
  packagePrice: bigint | Prisma.Decimal | null;
  quantity: number;
}): ItemInput {
  return {
    prizeTypeId: item.prizeTypeId,
    number: item.number,
    stake: moneyText(item.packagePrice ?? item.stake),
    quantity: item.quantity,
  };
}

/** แก้รายการเดียวจากการ์ด โดยยังตรวจทั้งบิลและเก็บ Audit แบบเดียวกับหน้าแก้บิล */
export async function updateBillItemBeforeCutoff(
  actor: Actor,
  billId: string,
  itemId: string,
  input: { number: string; stake: string; quantity?: number },
): Promise<void> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: {
      title: true,
      items: { orderBy: { createdAt: "asc" }, select: { id: true, prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true } },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");
  if (!bill.items.some((item) => item.id === itemId)) throw new NotFoundError("ไม่พบรายการเลขในบิล");
  await updateBillBeforeCutoff(actor, billId, {
    title: bill.title,
    items: bill.items.map((item) => item.id === itemId
      ? { ...editableItemInput(item), number: input.number, stake: input.stake, quantity: input.quantity ?? item.quantity }
      : editableItemInput(item)),
  }, `แก้ไขรายการเลข ${input.number} จากการ์ดบิล`);
}

/** เพิ่มรายการใหม่เข้าบิลเดิม โดยตรวจวงเงิน เลขอั้น และเพดานด้วยกฎเดียวกับการแก้ไขทั้งบิล */
export async function addBillItemBeforeCutoff(actor: Actor, billId: string, input: ItemInput): Promise<void> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: {
      title: true,
      items: { orderBy: { createdAt: "asc" }, select: { prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true } },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");
  await updateBillBeforeCutoff(actor, billId, {
    title: bill.title,
    items: [...bill.items.map(editableItemInput), input],
  }, `เพิ่มรายการเลข ${input.number} เข้าบิล`, false, true);
}

/** ลบเฉพาะรายการเดียวจากบิล รายการสุดท้ายต้องใช้การลบทั้งบิลเพื่อคงประวัติให้ครบ */
export async function deleteBillItemBeforeCutoff(actor: Actor, billId: string, itemId: string): Promise<void> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: {
      id: true, slipId: true, organizationId: true, agentId: true,
      title: true,
      draw: { select: { name: true, lotteryType: true, drawDate: true } },
      items: { orderBy: { createdAt: "asc" }, select: { id: true, prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true } },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");
  if (!bill.items.some((item) => item.id === itemId)) throw new NotFoundError("ไม่พบรายการเลขในบิล");
  if (bill.items.length <= 1) {
    // บิลหวยลาวเก็บเลข 2-3 ตัวกับแบบชุดแยกส่วนกัน ถ้าอีกส่วนยังมีรายการ ผู้ใช้เห็นว่าบิลยังไม่หมด จึงลบส่วนนี้ให้
    const primaryId = bill.slipId ?? bill.id;
    const siblings = await prisma.bill.findMany({
      where: {
        organizationId: bill.organizationId, agentId: bill.agentId, status: { not: "CANCELLED" },
        OR: [{ id: primaryId }, { slipId: primaryId }], NOT: { id: bill.id },
      },
      select: { draw: { select: { name: true, lotteryType: true, drawDate: true } } },
    });
    if (siblings.some((sibling) => groupLotteryParts([bill, sibling]).length === 1)) return softDeleteBillBeforeCutoff(actor, bill.id);
  }
  if (bill.items.length <= 1) throw new ValidationError("รายการสุดท้ายลบแยกไม่ได้ กรุณาใช้เมนูจัดการบิลเพื่อลบทั้งบิล");
  const removed = bill.items.find((item) => item.id === itemId)!;
  await updateBillBeforeCutoff(actor, billId, {
    title: bill.title,
    items: bill.items.filter((item) => item.id !== itemId).map(editableItemInput),
  }, `ลบรายการเลข ${removed.number} ออกจากบิล`, true);
}

/**
 * เงื่อนไขของ assertBillMutationAllowed ใน SQL ตรวจ ณ ตอนเขียน ไม่ใช่ค่าที่อ่านไว้
 */
function billMutationAllowedSql(actor: Actor, drawId: string, now: Date): Prisma.Sql {
  const draw = Prisma.sql`d."id" = ${drawId}`;
  if (!isBillManager(actor)) {
    return Prisma.sql`EXISTS (SELECT 1 FROM ${batchTable("draws")} d WHERE ${draw} AND d."status" = 'OPEN' AND d."cutoffAt" > ${now})`;
  }
  return Prisma.sql`EXISTS (
    SELECT 1 FROM ${batchTable("draws")} d
     WHERE ${draw} AND d."status" IN ('OPEN', 'LOCKED') AND d."officialNumber" IS NULL
       AND NOT EXISTS (SELECT 1 FROM ${batchTable("results")} r WHERE r."drawId" = ${drawId})
       AND NOT EXISTS (SELECT 1 FROM ${batchTable("settlements")} s WHERE s."drawId" = ${drawId}))`;
}

/**
 * ลบเชิงระบบ: เก็บบิล รายการเลข และหลักฐานไว้ แต่ตัดออกจากการคำนวณทันที
 *
 * batch เดียว (Phase 3): จองบิลด้วยสถานะและโทเคนที่อ่านมา แล้วคืนยอดต่อเลขตามรายการ
 * ชุดนั้น การลบพร้อมกันหลายครั้งจึงจองได้ครั้งเดียวและคืนยอดครั้งเดียว ของเดิม
 * (interactive transaction ไม่ล็อกแถว) คืนยอดซ้ำได้จนยอดสะสมติดลบ ซึ่งทำให้เพดานเลข
 * ยอมรับยอดเกินจริง
 */
export async function softDeleteBillBeforeCutoff(actor: Actor, billId: string): Promise<void> {
  await softDeleteBillPartsBeforeCutoff(actor, [billId]);
}

/** ลบหลายส่วนของบิลใบเดียวกันใน batch เดียว ส่วนใดลบไม่ได้ ไม่มีส่วนใดถูกลบ ส่วนที่ลบไปแล้วข้ามไป */
export async function softDeleteBillPartsBeforeCutoff(actor: Actor, billIds: readonly string[]): Promise<void> {
  requirePermission(actor, "bill.delete");
  if (billIds.length === 0) throw new NotFoundError("ไม่พบบิล");
  const ids = await sameSlipBillIds(actor, billIds);
  const loadAll = async () => {
    const parts = [];
    for (const id of ids) {
      const loaded = await loadBillForDeletion(actor, id);
      if (loaded !== "already-deleted") parts.push(loaded);
    }
    return parts;
  };
  const parts = await loadAll();
  if (parts.length === 0) return;

  const deletedAt = new Date();
  try {
    await runBatch(parts.flatMap(({ bill, deleteReason }) => billDeleteStatements(actor, bill, deleteReason, deletedAt)));
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // ลบซ้ำที่แข่งกัน: อีกคำขอลบไปแล้ว ถือว่าสำเร็จเหมือนลบซ้ำตามลำดับ
    // ถ้าไม่ใช่ ตรวจใหม่เพื่อให้ได้เหตุผลจริง (งวดปิด มีผลรางวัล สถานะเปลี่ยน)
    if ((await loadAll()).length === 0) return;
    throw new ConflictError("บิลถูกแก้ไขระหว่างลบ กรุณาลองใหม่");
  }
}

function billDeleteStatements(
  actor: Actor,
  bill: Exclude<Awaited<ReturnType<typeof loadBillForDeletion>>, "already-deleted">["bill"],
  deleteReason: string,
  deletedAt: Date,
): BatchStatement[] {
  const token = newToken();
  return [
    execute(Prisma.sql`
      UPDATE ${batchTable("bills")} SET
        "status" = 'CANCELLED',
        "cancelledById" = ${actor.userId},
        "cancelledAt" = ${deletedAt},
        "cancelReason" = ${deleteReason},
        "writeToken" = ${token},
        "updatedAt" = ${deletedAt}
      WHERE "id" = ${bill.id}
        AND "status" = ${enumLiteral(BillStatusEnum, bill.status)}
        AND COALESCE("writeToken", '') = ${bill.writeToken ?? ""}
        AND ${billMutationAllowedSql(actor, bill.drawId, deletedAt)}`),
    guardClaimed("bills", bill.id, token),
    /*
     * คืนยอดที่บิลนี้จองไว้ เลขนั้นจึงรับเพิ่มได้ทันที
     *
     * คืนเฉพาะบิลที่เคยถูกนับ บิลร่างไม่เคยจองยอดจึงไม่มีอะไรให้คืน
     * ถ้าคืนยอดของบิลร่างด้วย ยอดสะสมจะติดลบและเพดานจะคุมผิด
     * รายการที่คืนคือชุดที่อ่านมา ซึ่งการจองด้านบนรับประกันว่ายังเป็นชุดเดิม
     */
    ...(bill.status === "DRAFT" ? [] : releaseNumbersStatements({
      drawId: bill.drawId,
      reservations: bill.items.map((item) => ({
        prizeTypeId: item.prizeTypeId,
        number: normalizedNumber(item.number, item.prizeType.matchRule),
        stake: moneyDecimal(item.stake),
        itemCount: 1,
        cap: null,
      })),
    }, deletedAt)),
    auditStatement({
      organizationId: bill.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "DELETE",
      entityType: "Bill",
      entityId: bill.id,
      before: {
        status: bill.status,
        title: bill.title,
        totalStake: moneyDecimal(bill.totalStake).toFixed(2),
        items: bill.items.map(itemSnapshot),
      },
      after: { status: "CANCELLED", deletedAt: deletedAt.toISOString(), excludedFromCalculation: true },
      reason: deleteReason,
    }, deletedAt),
  ];
}

/**
 * Owner ดึงบิลที่ลบเชิงระบบกลับมา พร้อมจองยอดต่อเลขและนำกลับเข้าการคำนวณ
 *
 * บิลที่ถูกลบพร้อมกันหลายส่วน (เช่นหวยลาวที่มีทั้งเลข 2-3 ตัวและแบบชุด) กลับมาพร้อมกันทุกส่วน
 */
export async function restoreDeletedBill(actor: Actor, billId: string): Promise<void> {
  requirePermission(actor, "audit.viewDeletions");
  const opened = await prisma.bill.findFirst({
    where: { id: billId, ...orgScope(actor), status: "CANCELLED" },
    select: { id: true, slipId: true, agentId: true, cancelledAt: true },
  });
  if (!opened) throw new NotFoundError("ไม่พบบิลที่สามารถดึงกลับได้");
  const primaryId = opened.slipId ?? opened.id;
  const together = opened.cancelledAt === null ? [opened] : await prisma.bill.findMany({
    where: {
      ...orgScope(actor), agentId: opened.agentId, status: "CANCELLED", cancelledAt: opened.cancelledAt,
      OR: [{ id: primaryId }, { slipId: primaryId }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  const now = new Date();
  const parts = [];
  for (const part of together) parts.push(await planBillRestore(actor, part.id, now));
  try {
    await runBatch(parts.flatMap((part) => part.statements));
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError("บิลถูกเปลี่ยนแปลงหรือไม่สามารถดึงกลับได้แล้ว");
    throw error;
  }
  // งวดที่ปิดบัญชีแล้วต้องคำนวณผลและ Settlement ใหม่ทั้งคู่ ก่อนปิดบัญชีกลับอัตโนมัติ
  const recalculate = new Map(parts.filter((part) => part.shouldRecalculate).map((part) => [part.laoFamilyId ?? part.drawId, part.drawId]));
  for (const drawId of recalculate.values()) {
    await calculateSettlement(actor, drawId);
    await approveSettlement(actor, drawId);
  }
}

async function planBillRestore(actor: Actor, billId: string, now: Date) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...orgScope(actor), status: "CANCELLED" },
    select: {
      id: true, title: true, drawId: true,
      draw: {
        select: {
          status: true, laoFamilyId: true,
          _count: { select: { results: true, settlements: true } },
        },
      },
      items: {
        orderBy: { createdAt: "asc" },
        select: {
          prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true,
        },
      },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิลที่สามารถดึงกลับได้");
  const deleted = await prisma.auditEvent.findFirst({
    where: { organizationId: actor.organizationId, entityType: "Bill", entityId: bill.id, action: "DELETE" },
    orderBy: { createdAt: "desc" }, select: { before: true },
  });
  const beforeStatus = deleted?.before && typeof deleted.before === "object" && !Array.isArray(deleted.before)
    ? (deleted.before as Record<string, unknown>).status : null;
  // การดึงกลับเป็นคำสั่งของ Owner โดยตรง จึงไม่ใช้ด่านแก้บิลปกติ (เวลาปิดรับ วงเงิน
  // เลขอั้น และเพดานเลข) ซึ่งเป็นสาเหตุที่ปุ่มแสดงแต่ดึงไม่ได้ ทั้งที่ข้อมูลเดิมยังครบ
  const shouldRecalculate = bill.draw.status === "CLOSED" || bill.draw._count.results > 0 || bill.draw._count.settlements > 0;
  const restoredStatus: BillStatus = shouldRecalculate || bill.draw.status !== "OPEN"
    ? "LOCKED"
    : beforeStatus === "DRAFT" ? "DRAFT" : "CONFIRMED";
  const token = newToken();
  const prizeRules = new Map((await prisma.prizeType.findMany({
    where: { organizationId: actor.organizationId, id: { in: bill.items.map((item) => item.prizeTypeId) } },
    select: { id: true, matchRule: true },
  })).map((rule) => [rule.id, rule.matchRule]));
  const reservations = bill.items.map((item) => {
    const matchRule = prizeRules.get(item.prizeTypeId);
    if (!matchRule) throw new ValidationError("ไม่พบประเภทรางวัลเดิมของบิล");
    return {
      prizeTypeId: item.prizeTypeId,
      number: normalizedNumber(item.number, matchRule),
      stake: moneyDecimal(item.stake),
      itemCount: 1,
      // ดึงข้อมูลเดิมกลับโดยไม่บล็อกเพดาน แม้หลังลบจะมีบิลอื่นใช้โควตาไปแล้ว
      cap: null,
    };
  });
  const statements: BatchStatement[] = [
    execute(Prisma.sql`
      UPDATE ${batchTable("bills")} SET "status" = ${enumLiteral(BillStatusEnum, restoredStatus)},
        "cancelledById" = NULL, "cancelledAt" = NULL, "cancelReason" = NULL,
        "writeToken" = ${token}, "updatedAt" = ${now}
      WHERE "id" = ${bill.id} AND "organizationId" = ${actor.organizationId} AND "status" = 'CANCELLED'
    `),
    guardClaimed("bills", bill.id, token),
    ...(restoredStatus === "DRAFT" ? [] : reserveNumbersStatements({ organizationId: actor.organizationId, drawId: bill.drawId, reservations }, now)),
    ...(shouldRecalculate ? [execute(Prisma.sql`
      UPDATE ${batchTable("draws")} SET "status" = 'RESULT_PENDING', "closedAt" = NULL, "updatedAt" = ${now}
       WHERE "organizationId" = ${actor.organizationId}
         AND ("id" = ${bill.drawId}${bill.draw.laoFamilyId ? Prisma.sql` OR "laoFamilyId" = ${bill.draw.laoFamilyId}` : Prisma.empty})`)] : []),
    auditStatement({
      organizationId: actor.organizationId, actorId: actor.userId, requestId: actor.requestId, ipAddress: actor.ipAddress,
      action: "UPDATE", entityType: "Bill", entityId: bill.id,
      before: { status: "CANCELLED" }, after: { status: restoredStatus, restoredAt: now.toISOString() },
      reason: "Owner ดึงบิลที่ลบกลับมา",
    }, now),
  ];
  return { statements, shouldRecalculate, drawId: bill.drawId, laoFamilyId: bill.draw.laoFamilyId };
}

/** อ่านและตรวจบิลที่จะลบ ใช้ทั้งก่อน batch และหลัง batch ถูกย้อนเพื่อหาเหตุผล */
async function loadBillForDeletion(actor: Actor, billId: string) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    include: {
      draw: {
        select: {
          status: true,
          cutoffAt: true,
          officialNumber: true,
          _count: { select: { results: true, settlements: true } },
        },
      },
      items: { orderBy: { createdAt: "asc" }, include: { prizeType: { select: { name: true, matchRule: true } } } },
    },
  });
  if (!bill) throw new NotFoundError("ไม่พบบิล");

  /*
   * ลบซ้ำบิลที่ลบไปแล้ว ถือว่าสำเร็จ ไม่ต้องทำอะไรเพิ่ม
   *
   * ถ้าปล่อยให้ตกไปที่ด่านข้างล่างจะได้ ConflictError ซึ่งผู้ใช้อ่านว่าลบไม่สำเร็จ
   * ทั้งที่บิลถูกลบแล้ว และถ้าปล่อยให้เขียนทับจะได้บันทึกการลบสองรายการ
   * ทำให้หน้าประวัติการลบที่ Owner ใช้ตรวจแสดงว่าบิลใบเดียวถูกลบสองครั้ง
   * พร้อมเขียนทับเวลาและผู้ลบของครั้งแรกทิ้งไป ซึ่งคือการทำลายหลักฐาน
   */
  if (bill.status === "CANCELLED") return "already-deleted" as const;

  const managerOverride = isBillManager(actor);
  if (bill.status !== "CONFIRMED" && bill.status !== "DRAFT" && !(managerOverride && bill.status === "LOCKED")) {
    throw new ConflictError("บิลนี้ลบไม่ได้แล้ว");
  }
  assertBillMutationAllowed(actor, bill.draw);
  const deleteReason = managerOverride && (bill.draw.status !== "OPEN" || Date.now() >= bill.draw.cutoffAt.getTime())
    ? "ผู้ดูแลลบบิลหลังปิดรับก่อนกรอกผล"
    : SOFT_DELETE_REASON;
  return { bill, deleteReason };
}

function toDecimal(raw: string): Prisma.Decimal {
  try {
    return new Prisma.Decimal(raw);
  } catch {
    throw new ValidationError(`ยอดเดิมพัน "${raw}" ไม่ใช่ตัวเลขที่ถูกต้อง`);
  }
}

/**
 * ยืนยันบิล
 *
 * Transaction boundary ที่ห้ามแยก (เอกสารบทที่ 6):
 * ออกเลขบิล + เขียน payout snapshot + เปลี่ยนสถานะ + AuditEvent
 * ต้องอยู่ในทรานแซกชันเดียวกันทั้งหมด
 */
export async function confirmBill(
  actor: Actor,
  billId: string,
): Promise<{ billNumber: string; drawSequence: number; totalStake: string }> {
  requirePermission(actor, "bill.confirm");
  const options = { requireEvidence: true };
  const prepared = await planConfirmation(prisma, actor, billId, options);
  if (prepared.kind === "done") return prepared.result;
  const { plan } = prepared;

  try {
    await runBatch(confirmStatements(actor, plan, { ...options, token: newToken(), now: new Date() }));
  } catch (error) {
    if (error instanceof BatchGuardError) {
      /*
       * การจองบิลไม่สำเร็จ แปลว่ามีอะไรเปลี่ยนระหว่างที่อ่านไปตรวจกับตอนเขียน
       *
       * ถ้าบิลกลายเป็นยืนยันแล้ว คือคำขอซ้ำที่แข่งกัน (กดสองครั้ง เน็ตส่งซ้ำ) คืนผลเดิม
       * เหมือนการเรียกซ้ำตามลำดับ ไม่ใช่ตอบ error ให้ผู้ใช้ไปสร้างบิลซ้ำ
       * ถ้าไม่ใช่ ตรวจใหม่ทั้งหมดเพื่อให้ได้เหตุผลจริง (งวดปิด วงเงินเต็ม เลขถูกปิด ฯลฯ)
       * ถ้าตรวจใหม่แล้วผ่าน แปลว่ารายการถูกแก้ระหว่างนั้น ให้ผู้ใช้ตรวจรายการใหม่ก่อน
       * ไม่ยืนยันซ้ำอัตโนมัติ เพราะรายการที่จะยืนยันไม่ใช่ชุดที่ผู้ใช้เห็นแล้ว
       */
      const retry = await planConfirmation(prisma, actor, billId, options);
      if (retry.kind === "done") return retry.result;
      throw new ConflictError("บิลถูกแก้ไขระหว่างยืนยัน กรุณาตรวจรายการแล้วยืนยันอีกครั้ง");
    }
    if (error instanceof BatchConstraintError && error.constraint === "number_usage_within_cap") {
      throw await overCapError(plan, "ยืนยัน");
    }
    throw error;
  }

  const confirmed = confirmedResultOf(await prisma.bill.findUniqueOrThrow({ where: { id: billId } }));
  if (!confirmed) throw new Error("ยืนยันบิลสำเร็จแต่อ่านเลขบิลไม่ได้");
  return confirmed;
}

/**
 * ข้อความเลขเต็มหลัง batch ถูกปฏิเสธด้วย constraint เพดาน
 * อ่านยอดใหม่เพื่อบอกว่าเลขไหน ถ้าหาไม่เจอ (ยอดเปลี่ยนอีกแล้ว) ตอบแบบทั่วไป
 */
async function overCapError(plan: { bill: { drawId: string }; rules: ConfirmPlan["rules"]; reservations: ConfirmPlan["reservations"] }, verb: string): Promise<Error> {
  const over = await numbersOverCap(prisma, { drawId: plan.bill.drawId, reservations: plan.reservations });
  if (over.length === 0) return new ConflictError(`เลขเต็มระหว่าง${verb} กรุณาลองใหม่`);
  const names = over.map((item) => plan.rules.get(item.prizeTypeId)?.name ?? "รางวัล");
  return new BillItemsRejectedError(
    `เลขเต็มแล้วระหว่าง${verb}: ${over.map((item, index) => `${names[index]} ${item.number}`).join(" · ")}`,
    over.map((item, index) => ({ prizeTypeId: item.prizeTypeId, number: item.number, reason: `${names[index]} ${item.number} รับเต็มเพดานแล้ว` })),
  );
}

/**
 * เพดานรับต่อเลขของงวด พร้อมยอดที่บิลใบอื่นแทงไปแล้ว
 *
 * ล็อกงวดก่อนอ่านยอด บิลที่ยืนยันพร้อมกันจึงไม่รวมกันเกินเพดาน
 */
async function loadNumberCapInTx(
  tx: Prisma.TransactionClient,
  drawId: string,
  cap: Prisma.Decimal | null,
  billId: string,
  prizeTypeIds: readonly string[],
): Promise<{ cap: Prisma.Decimal | null; used: Map<string, Prisma.Decimal>; overrides: Map<string, Prisma.Decimal> }> {
  const types = [...new Set(prizeTypeIds)];
  const overrides = await loadCapOverrides(tx, drawId, types);
  if (cap === null && overrides.size === 0) return { cap, used: new Map(), overrides };
  /*
   * ไม่ล็อกงวดอีกแล้ว ยอดที่อ่านมานี้ใช้ตรวจล่วงหน้าเพื่อให้ข้อความที่ผู้ใช้
   * อ่านรู้เรื่องเท่านั้น ตัวตัดสินความถูกต้องคือการจองใน reserveNumbers
   * ซึ่งตรวจเพดานในคำสั่งเดียวกับที่เขียนยอด
   */
  return { cap, overrides, used: await loadNumberUsage(tx, drawId, { excludeBillId: billId, prizeTypeIds: types }) };
}


/** เลขเต็ม/เลขอั้นของงวด คีย์ตาม dedupeKey */
export async function loadRestrictions(
  client: Prisma.TransactionClient | typeof prisma,
  drawId: string,
): Promise<Map<string, NumberRestriction>> {
  const rows = await client.restrictedNumber.findMany({
    where: { drawId },
    select: { prizeTypeId: true, number: true, kind: true, payoutRate: true },
  });
  // number ถูกเก็บแบบ normalize แล้วตั้งแต่ตอนบันทึก จึงประกอบคีย์ได้ตรง ๆ
  return new Map(rows.map((row) => [`${row.prizeTypeId}:${row.number}`, {
    kind: row.kind,
    // อัตราจ่ายของเลขอั้นเก็บเป็นหน่วยหนึ่งในหมื่น แปลงที่ขอบเหมือนตัวโหลดอื่น
    payoutRate: row.payoutRate === null ? null : rateDecimal(row.payoutRate),
  }]));
}


/**
 * ตรวจและยืนยันบิลภายใน transaction ที่ส่งเข้ามา
 *
 * requireEvidence = false ใช้กับหน้าแทงเลขของ Agent ซึ่งยืนยันได้ทันที
 * แล้วแนบหลักฐานภายหลังที่หน้ารายละเอียดโพย
 */
type ConfirmResult = { billNumber: string; drawSequence: number; sequencePeriod: string; totalStake: string };

/**
 * อ่านและตรวจทุกอย่างที่การยืนยันต้องใช้ โดยยังไม่เขียนอะไร
 *
 * ใช้ทั้งเส้นทาง batch (confirmBill) และเส้นทางเดิมใน transaction (placeSlip)
 * ในเส้นทาง batch ผลการตรวจตรงนี้มีไว้ให้ข้อความ error อ่านรู้เรื่องเท่านั้น
 * ตัวตัดสินจริงคือเงื่อนไขใน confirmStatements ซึ่งตรวจซ้ำใน SQL ของ batch
 */
/** ข้อมูลบิลที่การยืนยันต้องใช้ อ่านจากฐานข้อมูล หรือประกอบในหน่วยความจำสำหรับบิลที่กำลังสร้าง (placeSlip) */
type ConfirmableBill = {
  id: string;
  organizationId: string;
  agentId: string;
  drawId: string;
  status: BillStatus;
  writeToken: string | null;
  billNumber: string | null;
  drawSequence: number | null;
  sequencePeriod: string | null;
  totalStake: bigint;
  items: { id: string; prizeTypeId: string; number: string; stake: bigint; packagePrice: bigint | null; quantity: number }[];
  draw: { id: string; status: string; cutoffAt: Date; drawDate: Date | null; lotteryType: LotteryType; numberCap: bigint | null };
  agent: { id: string; code: string; status: string; creditLimit: bigint | null; perNumberLimit: bigint | null };
};

async function planConfirmation(
  tx: Prisma.TransactionClient,
  actor: Actor,
  source: string | ConfirmableBill,
  options: { requireEvidence: boolean },
) {
  const bill: ConfirmableBill | null = typeof source !== "string" ? source : await tx.bill.findFirst({
    where: { id: source, ...billScope(actor) },
    include: {
      items: { select: { id: true, prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true } },
      draw: { select: { id: true, status: true, cutoffAt: true, drawDate: true, lotteryType: true, numberCap: true } },
      agent: { select: { id: true, code: true, status: true, creditLimit: true, perNumberLimit: true } },
    },
  });

  if (!bill) throw new NotFoundError("ไม่พบบิล");

  /*
   * เรียกซ้ำบนบิลที่ยืนยันไปแล้ว ให้คืนคำตอบเดิม ไม่ใช่ตอบว่าทำไม่ได้
   *
   * เน็ตมือถือหลุดตอนรอคำตอบเป็นเรื่องปกติ ผู้ใช้กดยืนยันอีกครั้งแล้วคำขอที่สอง
   * มาถึงทั้งที่คำขอแรกสำเร็จไปแล้ว ถ้าตอบ error ผู้ใช้จะเห็นว่า "ยืนยันไม่สำเร็จ"
   * ทั้งที่บิลถูกยืนยันแล้ว แล้วไปสร้างบิลใหม่ กลายเป็นบิลซ้ำสองใบในงวดเดียว
   *
   * ถ้าไม่ตัดที่นี่ การเรียกซ้ำจะไปจองเลขบิลใหม่ (reserveDrawSequence) ทำให้
   * เลขที่ผู้ใช้เห็นเปลี่ยนไปและกินเลขของงวดนั้นทิ้งหนึ่งเลข
   *
   * confirmInTx ถูกเรียกจากสองที่เท่านั้น คือ confirmBill และ placeSlip ซึ่ง
   * เรียกบนบิลที่เพิ่งสร้าง จึงไม่มีเส้นทางที่ต้องการให้ยืนยันซ้ำของจริง
   */
  const done = confirmedResultOf(bill);
  if (done) return { kind: "done" as const, result: done };

  if (!canTransition(bill.status, "CONFIRMED")) {
    throw new ConflictError(transitionError(bill.status, "CONFIRMED"));
  }
  if (bill.agent.status !== "ACTIVE") {
    throw new ConflictError("Agent รายนี้ถูกระงับอยู่");
  }

  // ตรวจซ้ำฝั่ง Server ใน transaction เดียวกับการออกเลขบิล
  // เพื่อไม่ให้ข้ามกฎหลักฐานด้วยการเรียก Action โดยตรง
  if (options.requireEvidence) await assertBillEvidenceReady(tx, bill.id);

  const rules = await loadPrizeRules(tx, bill.organizationId, bill.draw.lotteryType);
  const restrictions = await loadRestrictions(tx, bill.drawId);
  const numberCap = await loadNumberCapInTx(tx, bill.drawId, moneyDecimalOrNull(bill.draw.numberCap), bill.id, bill.items.map((item) => item.prizeTypeId));

  // ยอดที่ Agent ใช้ไปแล้วในรอบนี้ นับเฉพาะบิลที่มีผลผูกพัน ไม่รวมร่างและบิลที่ลบแล้ว
  const committed = await tx.bill.aggregate({
    where: {
      organizationId: bill.organizationId,
      agentId: bill.agentId,
      drawId: bill.drawId,
      id: { not: bill.id },
      status: { in: ["CONFIRMED", "LOCKED", "SETTLED"] },
    },
    _sum: { totalStake: true },
  });

  const draftItems: DraftItem[] = bill.items.map((item) => draftItemOf({
    prizeTypeId: item.prizeTypeId,
    number: item.number,
    stake: toSatang(moneyDecimal(item.stake)),
    packagePrice: toSatangOrNull(moneyDecimalOrNull(item.packagePrice)),
    quantity: item.quantity,
  }));

  const issues = validateBill({
    items: draftItems,
    rules,
    agent: agentLimitsOf(bill.agent),
    draw: { status: bill.draw.status, cutoffAt: bill.draw.cutoffAt, lotteryType: bill.draw.lotteryType },
    existingStakeInDraw: moneyDecimal(moneyDecimal(committed._sum.totalStake)),
    now: new Date(),
    restrictions,
    numberCap,
  });

  if (issues.length > 0) {
    const message = issues.map((i) => i.message).join(" · ");
    // ปัญหารายเลข (เช่นเลขเต็มระหว่างที่ผู้ใช้กรอก) ส่งกลับเป็นประเภท + เลข
    // หน้าสร้างบิลจะไฮไลต์และให้ลบเฉพาะเลขนั้นได้ ไม่ต้องเริ่มบิลใหม่
    const rejected = issues.flatMap((issue) => {
      const item = issue.itemIndex === null ? undefined : draftItems[issue.itemIndex];
      return item ? [{ prizeTypeId: item.prizeTypeId, number: item.number, reason: issue.message }] : [];
    });
    throw rejected.length > 0 ? new BillItemsRejectedError(message, rejected) : new ValidationError(message);
  }

  /*
   * จองยอดรับของแต่ละเลข — ด่านเพดานตัวจริง
   *
   * validateBill ด้านบนตรวจเพดานด้วยการอ่านยอดมาเทียบ ซึ่งยังมีประโยชน์มาก
   * เพราะบอกผู้ใช้ได้ว่าเลขไหนเต็มก่อนที่จะเขียนอะไรลงฐานข้อมูล แต่การอ่าน
   * มาเทียบเชื่อถือไม่ได้เมื่อมีคนยืนยันพร้อมกัน เพราะทั้งสองคนอ่านยอดเดิม
   *
   * การจองนี้ตัดสินเพดานในคำสั่งเดียวกับที่เขียนยอด จึงไม่มีช่องให้แทรกกลางทาง
   * ของเดิมใช้ pg_advisory_xact_lock แทน ซึ่งถูกต้องแต่ย้ายไป D1 ไม่ได้
   *
   * เรียกหลัง validateBill ไม่ใช่แทน เพื่อให้ผู้ใช้ได้ข้อความที่อ่านรู้เรื่อง
   * ก่อน แล้วด่านนี้เป็นตัวรับประกันความถูกต้องในกรณีที่แข่งกันเขียนจริง
   */
  const reservations = bill.items.map((item) => {
    const rule = rules.get(item.prizeTypeId);
    if (!rule) throw new ValidationError("ประเภทรางวัลในบิลถูกปิดใช้งานไปแล้ว");
    return {
      prizeTypeId: item.prizeTypeId,
      number: normalizedNumber(item.number, rule.matchRule),
      stake: moneyDecimal(item.stake),
      itemCount: 1,
      // เพดานเฉพาะเลขทับเพดานทั้งงวด คีย์ของ overrides คือ dedupeKey
      cap: numberCap.overrides.get(dedupeKey(item.prizeTypeId, item.number, rule.matchRule)) ?? numberCap.cap,
    };
  });

  return { kind: "plan" as const, plan: { bill, rules, restrictions, draftItems, reservations, total: totalStake(draftItems) } };
}

type ConfirmPlan = Extract<Awaited<ReturnType<typeof planConfirmation>>, { kind: "plan" }>["plan"];

/** คำตอบของบิลที่ยืนยันแล้ว null ถ้ายังไม่ยืนยัน */
function confirmedResultOf(bill: {
  status: BillStatus;
  billNumber: string | null;
  drawSequence: number | null;
  sequencePeriod: string | null;
  totalStake: bigint;
}): ConfirmResult | null {
  if (bill.status !== "CONFIRMED" || bill.billNumber === null || bill.drawSequence === null || bill.sequencePeriod === null) return null;
  return {
    billNumber: bill.billNumber,
    drawSequence: bill.drawSequence,
    sequencePeriod: bill.sequencePeriod,
    totalStake: moneyDecimal(bill.totalStake).toFixed(2),
  };
}

/** เลขลำดับในเลขบิลภายใน กว้างอย่างน้อย 4 หลัก เหมือน padStart ใน buildInternalBillNumber */
function paddedSequenceSql(sequence: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE WHEN length(CAST(${sequence} AS TEXT)) >= 4 THEN CAST(${sequence} AS TEXT)
    ELSE substr('0000' || CAST(${sequence} AS TEXT), length(CAST(${sequence} AS TEXT)) + 1) END`;
}

/**
 * เงื่อนไขหลักฐานใน SQL ตรงกับ assertBillEvidenceReady
 * หลักฐาน "ที่ใช้อยู่" คือรายการที่ยังไม่มีรายการอื่นมาแทน (ไม่มีแถวไหน replacesId ชี้มา)
 */
function evidenceReadySql(billId: string): Prisma.Sql {
  const active = Prisma.sql`a."billId" = ${billId} AND NOT EXISTS (SELECT 1 FROM ${batchTable("bill_attachments")} r WHERE r."replacesId" = a."id")`;
  const requireOrder = getStorageConfig().requireOrderEvidence;
  return Prisma.sql`
    ${requireOrder
      ? Prisma.sql`EXISTS (SELECT 1 FROM ${batchTable("bill_attachments")} a WHERE ${active} AND a."type" = 'ORDER_EVIDENCE' AND a."status" <> 'REJECTED') AND`
      : Prisma.empty}
    NOT EXISTS (SELECT 1 FROM ${batchTable("bill_attachments")} a WHERE ${active} AND a."status" = 'REJECTED')
    AND NOT EXISTS (SELECT 1 FROM ${batchTable("bill_attachments")} a WHERE ${active} AND a."type" = 'PAYMENT_EVIDENCE' AND a."paymentId" IS NULL)`;
}

/**
 * อัตราจ่ายของทุกรายการในบิล คำนวณใน SQL ณ ตอนเขียน จากเลขอั้น (REDUCED_RATE) และประเภทรางวัล
 * ไม่ใช่ค่าที่อ่านไว้ก่อน batch เพราะเลขอั้นอาจถูกตั้งระหว่างนั้น ต้องรันหลัง numberKey ถูกเขียนแล้ว
 */
function payoutRatesStatement(bill: { id: string; drawId: string }): BatchStatement {
  return execute(Prisma.sql`
    UPDATE ${batchTable("bill_items")} AS bi SET "payoutRateSnapshot" = COALESCE(
      (SELECT r."payoutRate" FROM ${batchTable("restricted_numbers")} r
        WHERE r."drawId" = ${bill.drawId} AND r."prizeTypeId" = bi."prizeTypeId" AND r."number" = bi."numberKey"
          AND r."kind" = 'REDUCED_RATE' AND r."payoutRate" IS NOT NULL),
      (SELECT pt."payoutRate" FROM ${batchTable("prize_types")} pt WHERE pt."id" = bi."prizeTypeId"))
    WHERE bi."billId" = ${bill.id}`);
}

/** วงเงินของ Agent ยังพอสำหรับยอดใหม่ของบิลนี้ ตรวจใน SQL ณ ตอนเขียน (ไม่นับบิลนี้เอง) */
function creditLimitAllowsSql(bill: { id: string; organizationId: string; agentId: string; drawId: string }, total: Prisma.Decimal): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM ${batchTable("agents")} a
     WHERE a."id" = ${bill.agentId}
       AND (a."creditLimit" IS NULL OR COALESCE((
             SELECT SUM(o."totalStake") FROM ${batchTable("bills")} o
              WHERE o."organizationId" = ${bill.organizationId} AND o."agentId" = ${bill.agentId}
                AND o."drawId" = ${bill.drawId} AND o."id" <> ${bill.id}
                AND o."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')), 0) + CAST(${toSatang(total)} AS BIGINT) <= a."creditLimit"))`;
}

/** พารามิเตอร์ต่อแถวของ insertItemsStatements */
const ITEM_PARAMS_PER_ROW = 10;

/**
 * แทนรายการทั้งบิลด้วยชุดใหม่: ลบทั้งหมดแล้วใส่ใหม่ แบ่งคำสั่งตามเพดานพารามิเตอร์
 *
 * id สุ่มใน TS เพราะ batch อ่านค่ากลับกลางทางไม่ได้ createdAt เพิ่มทีละมิลลิวินาทีตามลำดับที่
 * ผู้ใช้กรอก หน้าบิลเรียงรายการตาม createdAt ลำดับจึงคงเดิม อัตราจ่ายเขียนชั่วคราวเป็นของประเภท
 * รางวัล แล้ว payoutRatesStatement คำนวณจริงอีกครั้งใน SQL
 */
function replaceItemsStatements(
  bill: { id: string; organizationId: string; drawId: string },
  items: readonly DraftItem[],
  rules: ReadonlyMap<string, PrizeTypeRule>,
  now: Date,
  /** id ของแต่ละรายการ เมื่อผู้เรียกต้องรู้ล่วงหน้า (placeSlip ใช้ในคำสั่งยืนยัน) */
  ids?: readonly string[],
): BatchStatement[] {
  const rows = items.map((item, index) => {
    const rule = rules.get(item.prizeTypeId);
    return {
      id: ids?.[index] ?? newToken(),
      prizeTypeId: item.prizeTypeId,
      number: item.number,
      numberKey: rule ? normalizedNumber(item.number, rule.matchRule) : item.number,
      stake: toSatang(item.stake),
      packagePrice: toSatangOrNull(item.packagePrice),
      quantity: item.quantity,
      rate: toRateE4(rateDecimal(rule?.payoutRate ?? null)),
      createdAt: new Date(now.getTime() + index),
    };
  });
  return [
    execute(Prisma.sql`DELETE FROM ${batchTable("bill_items")} WHERE "billId" = ${bill.id}`),
    ...chunked(rows, ITEM_PARAMS_PER_ROW, (part) => execute(Prisma.sql`
      INSERT INTO ${batchTable("bill_items")}
        ("id", "organizationId", "billId", "prizeTypeId", "number", "numberKey", "stake", "packagePrice", "quantity", "payoutRateSnapshot", "isWinner", "payout", "createdAt")
      VALUES ${Prisma.join(part.map((row) => Prisma.sql`(
        ${row.id}, ${bill.organizationId}, ${bill.id}, ${row.prizeTypeId}, ${row.number}, ${row.numberKey},
        CAST(${row.stake} AS BIGINT), CAST(${row.packagePrice} AS BIGINT), CAST(${row.quantity} AS INTEGER),
        CAST(${row.rate} AS BIGINT), FALSE, 0, ${row.createdAt})`), ", ")}`), 2),
    payoutRatesStatement(bill),
  ];
}

/**
 * คำสั่งทั้งหมดของการยืนยันบิลหนึ่งใบ เป็น batch เดียว
 *
 * ลำดับมีความหมาย (ดูหัวไฟล์ batch.ts เรื่อง READ COMMITTED):
 *   1. แตะแถวงวด: ล็อกแถวงวดไว้จนจบ batch การปิดงวด (lockDraw) ที่แก้แถวงวดก่อนจึงรอ
 *      หรือถูกรอ ไม่มีทางที่บิลถูกยืนยันในงวดที่ปิดไปแล้วโดยไม่ถูกล็อกตาม
 *   2. ตัวนับเลขบิลของ Agent ในงวดนี้ ต่อจากเลขสูงสุดที่เคยออก ไม่ใช้เลขซ้ำ
 *   3. numberKey ของรายการด้วยกฎจริง (ใช้ในข้อ 4 และ 6)
 *   4. จองบิล: เปลี่ยนเป็น CONFIRMED เฉพาะเมื่อยังเป็นร่างที่ไม่ถูกแก้ตั้งแต่อ่าน (writeToken)
 *      และงวดยังเปิด Agent ยังใช้งานได้ วงเงินยังพอ ไม่มีเลขปิด ประเภทรางวัลยังเปิด
 *      หลักฐานครบ ทุกข้อตรวจใน SQL ณ ตอนเขียน ไม่ใช่ค่าที่อ่านไว้ก่อน
 *      เลขลำดับและเลขบิลคำนวณจากตัวนับในข้อ 2 ใน SQL เพราะ batch อ่านค่ากลางทางไม่ได้
 *   5. guard: ถ้าบิลไม่มีโทเคนของเรา (ข้อ 4 ไม่สำเร็จ) ย้อนทั้ง batch รวมตัวนับในข้อ 2
 *   6. อัตราจ่ายของแต่ละรายการคำนวณใน SQL จากเลขอั้นและประเภทรางวัล ณ ตอนเขียน
 *   7. จองยอดต่อเลข constraint number_usage_within_cap ปฏิเสธถ้าเกินเพดาน = ย้อนทั้งหมด
 *   8. AuditEvent
 */
/**
 * ขยับตัวนับเลขบิลของ Agent ในงวด ต่อจากเลขสูงสุดที่เคยออก ไม่ใช้เลขซ้ำ
 * บิลเก่าที่ออกเลขรายเดือนยังอยู่ จึงเทียบกับ MAX(drawSequence) ของงวดด้วย
 */
function counterStatement(organizationId: string, agentId: string, drawId: string, now: Date): BatchStatement {
  const counters = batchTable("agent_bill_counters");
  return execute(Prisma.sql`
    INSERT INTO ${counters} ("organizationId", "agentId", "period", "lastSequence", "updatedAt")
    VALUES (
      ${organizationId}, ${agentId}, ${billSequencePeriod(drawId)},
      COALESCE((SELECT MAX(b."drawSequence") FROM ${batchTable("bills")} b
                 WHERE b."organizationId" = ${organizationId} AND b."agentId" = ${agentId}
                   AND b."drawId" = ${drawId} AND b."drawSequence" IS NOT NULL), 0) + 1,
      ${now}
    )
    ON CONFLICT ("agentId", "period") DO UPDATE
       SET "lastSequence" = CASE WHEN ${counters}."lastSequence" + 1 > excluded."lastSequence"
                                 THEN ${counters}."lastSequence" + 1 ELSE excluded."lastSequence" END,
           "updatedAt" = excluded."updatedAt"`);
}

const touchDrawStatement = (drawId: string) => execute(Prisma.sql`UPDATE ${batchTable("draws")} SET "status" = "status" WHERE "id" = ${drawId}`);

function confirmStatements(
  actor: Actor,
  plan: ConfirmPlan,
  options: {
    requireEvidence: boolean;
    token: string;
    now: Date;
    /** false เมื่อผู้เรียกแตะแถวงวดและขยับตัวนับเองแล้ว (placeSlip ใช้เลขร่วมหลายงวด) */
    prepareSequence?: boolean;
    /** เลขบิลเดิม เมื่อเป็นประเภทหวยที่เพิ่มเข้าบิลที่ออกเลขแล้ว ไม่ใช้ตัวนับของงวด */
    existingSequence?: number;
  },
): BatchStatement[] {
  const { bill, rules, reservations, total } = plan;
  const { token, now } = options;
  const joinsSlip = options.existingSequence !== undefined;
  const period = joinsSlip ? addedPartSequencePeriod(bill.id) : billSequencePeriod(bill.drawId);
  const counters = batchTable("agent_bill_counters");
  const bills = batchTable("bills");
  const sequence = joinsSlip ? Prisma.sql`CAST(${options.existingSequence} AS INTEGER)` : Prisma.sql`(SELECT c."lastSequence" FROM ${counters} c WHERE c."agentId" = ${bill.agentId} AND c."period" = ${period})`;
  // ส่วนหน้าและหลังของเลขบิลไม่ขึ้นกับเลขลำดับ คำนวณใน TS ด้วยฟังก์ชันเดียวกับเส้นทางเดิม
  const sample = buildInternalBillNumber({ agentCode: bill.agent.code, lotteryType: bill.draw.lotteryType, issuedAt: now, drawSequence: 0, drawId: bill.drawId });
  const drawSuffix = `-${bill.drawId}`;
  const prefix = sample.slice(0, sample.length - drawSuffix.length - 4);
  // เลขภายในต้องไม่ซ้ำทั้งองค์กร ส่วนที่เพิ่มทีหลังอาจมีเลขลำดับตรงกับบิลอื่นของงวด จึงต่อด้วย id ของตัวเอง
  const suffix = joinsSlip ? `${drawSuffix}-${bill.id}` : drawSuffix;

  const numberKeys = bill.items.map((item) => {
    const rule = rules.get(item.prizeTypeId);
    if (!rule) throw new ValidationError("ประเภทรางวัลในบิลถูกปิดใช้งานไปแล้ว");
    return { id: item.id, numberKey: normalizedNumber(item.number, rule.matchRule) };
  });

  return [
    ...(options.prepareSequence === false ? [] : [touchDrawStatement(bill.drawId), counterStatement(bill.organizationId, bill.agentId, bill.drawId, now)]),
    ...chunked(numberKeys, 2, (rows) => execute(Prisma.sql`
      WITH v (id, number_key) AS (VALUES ${Prisma.join(rows.map((row) => Prisma.sql`(${row.id}, ${row.numberKey})`), ", ")})
      UPDATE ${batchTable("bill_items")} AS bi SET "numberKey" = v.number_key
        FROM v WHERE bi."id" = v.id AND bi."billId" = ${bill.id}`), 1),
    execute(Prisma.sql`
      UPDATE ${bills} SET
        "status" = 'CONFIRMED',
        "writeToken" = ${token},
        "drawSequence" = ${sequence},
        "sequencePeriod" = ${period},
        "billNumber" = ${prefix} || ${paddedSequenceSql(sequence)} || ${suffix},
        "totalStake" = CAST(${toSatang(total)} AS BIGINT),
        "confirmedAt" = ${now},
        "updatedAt" = ${now}
      WHERE "id" = ${bill.id}
        AND "organizationId" = ${bill.organizationId}
        AND "status" = 'DRAFT'
        AND COALESCE("writeToken", '') = ${bill.writeToken ?? ""}
        AND EXISTS (SELECT 1 FROM ${batchTable("draws")} d WHERE d."id" = ${bill.drawId} AND d."status" = 'OPEN' AND d."cutoffAt" > ${now})
        AND EXISTS (
          SELECT 1 FROM ${batchTable("agents")} a
           WHERE a."id" = ${bill.agentId} AND a."status" = 'ACTIVE'
             AND (a."creditLimit" IS NULL OR COALESCE((
                   SELECT SUM(o."totalStake") FROM ${bills} o
                    WHERE o."organizationId" = ${bill.organizationId} AND o."agentId" = ${bill.agentId}
                      AND o."drawId" = ${bill.drawId} AND o."id" <> ${bill.id}
                      AND o."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')), 0) + CAST(${toSatang(total)} AS BIGINT) <= a."creditLimit"))
        AND NOT EXISTS (
          SELECT 1 FROM ${batchTable("bill_items")} bi
            JOIN ${batchTable("prize_types")} pt ON pt."id" = bi."prizeTypeId"
           WHERE bi."billId" = ${bill.id} AND NOT pt."isActive")
        AND NOT EXISTS (
          SELECT 1 FROM ${batchTable("bill_items")} bi
            JOIN ${batchTable("restricted_numbers")} r
              ON r."drawId" = ${bill.drawId} AND r."prizeTypeId" = bi."prizeTypeId" AND r."number" = bi."numberKey" AND r."kind" = 'CLOSED'
           WHERE bi."billId" = ${bill.id})
        ${options.requireEvidence ? Prisma.sql`AND ${evidenceReadySql(bill.id)}` : Prisma.empty}`),
    guardClaimed("bills", bill.id, token),
    payoutRatesStatement(bill),
    ...reserveNumbersStatements({ organizationId: bill.organizationId, drawId: bill.drawId, reservations }, now),
    auditStatement({
      organizationId: bill.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "CONFIRM",
      entityType: "Bill",
      entityId: bill.id,
      before: { status: "DRAFT", billNumber: null },
      // เลขบิลและเลขลำดับคำนวณใน SQL จึงประกอบ JSON ใน SQL ด้วย ส่วนที่มาจาก SQL เป็นตัวเลขล้วน
      after: jsonTextSql([
        `{"status":"CONFIRMED","billNumber":"${jsonEscape(prefix)}`,
        paddedSequenceSql(sequence),
        `${jsonEscape(suffix)}","drawSequence":`,
        Prisma.sql`CAST(${sequence} AS TEXT)`,
        `,"sequencePeriod":${JSON.stringify(period)}}`,
      ]),
    }, now),
  ];
}

/**
 * แทงเลขจากหน้าโพย: สร้างบิล ใส่รายการ และยืนยันในทรานแซกชันเดียว
 *
 * ถ้าข้อใดไม่ผ่าน ทุกอย่าง rollback จึงไม่มีบิลร่างค้างในระบบ
 * บิลประเภทเดียว เรียกผ่าน placeSlip ด้วยงวดเดียว
 */
export async function placeBill(
  actor: Actor,
  input: {
    drawId: string;
    title: string;
    items: readonly ItemInput[];
    representativeUserId?: string;
    /** รหัสการกดยืนยันจาก browser คำขอซ้ำด้วยรหัสเดิมได้บิลเดิมคืน */
    submissionKey?: string;
  },
): Promise<{ billId: string; billNumber: string; drawSequence: number; duplicate?: boolean }> {
  const placed = await placeSlip(actor, {
    title: input.title,
    representativeUserId: input.representativeUserId,
    submissionKey: input.submissionKey,
    parts: [{ drawId: input.drawId, items: input.items }],
  });
  const first = placed.bills[0]!;
  return { billId: first.billId, billNumber: first.billNumber, drawSequence: placed.drawSequence, ...(placed.duplicate ? { duplicate: true } : {}) };
}

export type SlipPartInput = { drawId: string; items: readonly ItemInput[] };
export type PlacedSlip = {
  /** id ของบิลใบหลัก (ส่วนแรก) เมื่อบิลมีหลายประเภทหวย null เมื่อมีประเภทเดียว */
  slipId: string | null;
  /** เลขบิลที่ผู้ใช้เห็น ใช้ร่วมกันทุกส่วนของบิล */
  drawSequence: number;
  /** บิลย่อยต่องวด เรียงตามลำดับที่ส่งมา ใบแรกเป็นใบหลัก (เก็บหลักฐาน) */
  bills: { billId: string; drawId: string; billNumber: string }[];
  duplicate?: boolean;
};

/**
 * บิลเดียวหลายประเภทหวย: ผู้ใช้กดยืนยันครั้งเดียว ได้เลขบิลเดียว
 * ระบบเก็บเป็นบิลย่อยต่องวดที่ผูกด้วย slipId และใช้เลขบิลเดียวกัน
 * การตัดสินผล เพดานเลข เลขอั้น และรายงานจึงทำงานต่องวดเหมือนบิลปกติทุกอย่าง
 *
 * ทุกส่วนอยู่ใน transaction เดียว ส่วนใดไม่ผ่าน (เช่นเลขเต็ม) ทั้งบิลไม่ถูกสร้าง
 */
export async function placeSlip(
  actor: Actor,
  input: {
    title: string;
    representativeUserId?: string;
    submissionKey?: string;
    parts: readonly SlipPartInput[];
  },
): Promise<PlacedSlip> {
  requirePermission(actor, "bill.create");
  requirePermission(actor, "bill.confirm");

  // กดยืนยันซ้ำ/เน็ตส่งซ้ำหลังบิลแรกสำเร็จแล้ว: คืนบิลเดิม ไม่ตรวจกฎซ้ำ (เช่นเลขเต็มเพราะบิลแรกเอง)
  const key = input.submissionKey;
  if (key) {
    const existing = await findSubmittedSlip(actor, key);
    if (existing) return existing;
  }

  try {
    return await placeSlipOnce(actor, input);
  } catch (error) {
    // สองคำขอเข้ามาพร้อมกัน: คำขอหลังรอ unique index จนคำขอแรก commit แล้วชน P2002
    const duplicateKey = (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
      || (error instanceof BatchConstraintError && error.constraint === "bills_organizationId_submissionKey_drawId_key");
    if (key && duplicateKey) {
      const existing = await findSubmittedSlip(actor, key);
      if (existing) return existing;
    }
    throw error;
  }
}

async function findSubmittedSlip(actor: Actor, submissionKey: string): Promise<PlacedSlip | null> {
  const bills = await prisma.bill.findMany({
    where: { organizationId: actor.organizationId, submissionKey },
    orderBy: { createdAt: "asc" },
    select: { id: true, drawId: true, billNumber: true, drawSequence: true, createdById: true, slipId: true },
  });
  const first = bills[0];
  if (!first) return null;
  // รหัสสุ่มจาก browser ของผู้ใช้เอง ถ้าเป็นของคนอื่นถือว่าผิดปกติ ไม่คืนบิลของคนอื่นให้
  if (bills.some((bill) => bill.createdById !== actor.userId || bill.drawSequence === null)) {
    throw new ConflictError("คำขอนี้ถูกใช้ไปแล้ว กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
  return {
    slipId: bills.length > 1 ? first.id : null,
    drawSequence: first.drawSequence!,
    bills: bills.map((bill) => ({ billId: bill.id, drawId: bill.drawId, billNumber: bill.billNumber ?? "" })),
    duplicate: true,
  };
}

async function placeSlipOnce(
  actor: Actor,
  input: { title: string; representativeUserId?: string; submissionKey?: string; parts: readonly SlipPartInput[] },
): Promise<PlacedSlip> {
  const title = input.title.trim();
  if (title.length === 0) throw new ValidationError("กรุณากรอกชื่อลูกค้า");

  // รวมส่วนของงวดเดียวกันเข้าด้วยกัน และตัดส่วนที่ไม่มีรายการทิ้ง
  const byDraw = new Map<string, ItemInput[]>();
  for (const part of input.parts) byDraw.set(part.drawId, [...(byDraw.get(part.drawId) ?? []), ...part.items]);
  const parts = [...byDraw.entries()].filter(([, items]) => items.length > 0);
  if (parts.length === 0) throw new ValidationError("ยังไม่มีรายการแทง");

  const draws = await prisma.draw.findMany({
    where: { id: { in: parts.map(([drawId]) => drawId) }, organizationId: actor.organizationId },
    select: { id: true, status: true, cutoffAt: true },
  });
  const drawById = new Map(draws.map((draw) => [draw.id, draw]));
  for (const [drawId] of parts) {
    const draw = drawById.get(drawId);
    if (!draw) throw new NotFoundError("ไม่พบงวดที่เลือก");
    if (draw.status !== "OPEN" || Date.now() >= draw.cutoffAt.getTime()) {
      throw new ConflictError("หมดเวลาการเดิมพันสำหรับงวดนี้");
    }
  }

  return placeSlipBatch(actor, input, title, parts, false);
}

/** ประกอบบิลย่อยใหม่ในหน่วยความจำและตรวจด้วยกฎเดียวกับ confirmBill */
async function planNewPart(actor: Actor, input: {
  id: string;
  agent: ConfirmableBill["agent"];
  draw: ConfirmableBill["draw"];
  items: readonly ItemInput[];
  rules: ReadonlyMap<string, PrizeTypeRule>;
}) {
  const parsed = parseItems(input.items, input.rules);
  const bill: ConfirmableBill = {
    id: input.id,
    organizationId: actor.organizationId,
    agentId: input.agent.id,
    drawId: input.draw.id,
    status: "DRAFT",
    writeToken: newToken(),
    billNumber: null,
    drawSequence: null,
    sequencePeriod: null,
    totalStake: toSatang(totalStake(parsed)),
    items: parsed.map((item) => ({
      id: newToken(),
      prizeTypeId: item.prizeTypeId,
      number: item.number,
      stake: toSatang(item.stake),
      packagePrice: toSatangOrNull(item.packagePrice),
      quantity: item.quantity ?? 1,
    })),
    draw: input.draw,
    agent: input.agent,
  };
  const prepared = await planConfirmation(prisma, actor, bill, { requireEvidence: false });
  if (prepared.kind === "done") throw new Error("บิลที่กำลังสร้างถูกมองว่ายืนยันแล้ว");
  return { bill, parsed, plan: prepared.plan };
}

/** สร้างบิลย่อยพร้อมรายการและ audit แล้วยืนยันด้วยคำสั่งชุดเดียวกับ confirmBill ผู้เรียกแตะแถวงวดและตัวนับเอง */
function newPartStatements(
  actor: Actor,
  { bill, parsed, plan }: Awaited<ReturnType<typeof planNewPart>>,
  options: {
    title: string;
    slipId: string | null;
    submissionKey: string | null;
    source: "BET_SLIP" | "ADD_TO_SLIP";
    rules: ReadonlyMap<string, PrizeTypeRule>;
    now: Date;
    createdAt: Date;
    existingSequence?: number;
  },
): BatchStatement[] {
  const { title, slipId, now, createdAt } = options;
  return [
    execute(Prisma.sql`
      INSERT INTO ${batchTable("bills")}
        ("id", "organizationId", "agentId", "drawId", "title", "status", "writeToken", "totalStake", "totalPayout",
         "createdById", "submissionKey", "slipId", "createdAt", "updatedAt")
      VALUES (${bill.id}, ${bill.organizationId}, ${bill.agentId}, ${bill.drawId}, ${title}, 'DRAFT', ${bill.writeToken},
              CAST(${bill.totalStake} AS BIGINT), 0, ${actor.userId}, ${options.submissionKey}, ${slipId}, ${createdAt}, ${createdAt})`),
    ...replaceItemsStatements(bill, parsed, options.rules, now, bill.items.map((item) => item.id)),
    auditStatement({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "CREATE",
      entityType: "Bill",
      entityId: bill.id,
      after: { id: bill.id, title, agentId: bill.agentId, drawId: bill.drawId, slipId, itemCount: parsed.length, source: options.source },
    }, now),
    ...confirmStatements(actor, plan, {
      requireEvidence: false, token: newToken(), now, prepareSequence: false, existingSequence: options.existingSequence,
    }),
  ];
}

/**
 * สร้างและยืนยันทุกส่วนของบิลใน batch เดียว (Phase 3)
 *
 * ลำดับคำสั่ง: สร้าง Agent อัตโนมัติ (ถ้าต้อง) → แตะแถวงวดทุกงวดเรียงตาม id (ลำดับล็อกเดียวกับ
 * confirmBill จึงไม่ติดตายกัน) → ขยับตัวนับทุกงวด → ปรับตัวนับทุกงวดให้เท่ากันที่ค่าสูงสุด (เลขบิล
 * เดียวกันทุกส่วน) → ต่อส่วน: สร้างบิลร่างพร้อมรายการและ audit แล้วยืนยันด้วยคำสั่งชุดเดียวกับ
 * confirmBill ส่วนใดไม่ผ่าน (เลขเต็ม งวดปิด วงเงิน) ทั้งบิลย้อน ไม่มีบิลร่างค้าง
 *
 * ตรวจทุกอย่างล่วงหน้าด้วย planConfirmation บนบิลที่ประกอบในหน่วยความจำ เพื่อให้ข้อความ error
 * เหมือนเดิม ตัวตัดสินจริงคือเงื่อนไขในคำสั่งยืนยันของแต่ละส่วน
 */
async function placeSlipBatch(
  actor: Actor,
  input: { submissionKey?: string; representativeUserId?: string },
  title: string,
  parts: [string, ItemInput[]][],
  retry: boolean,
): Promise<PlacedSlip> {
  const now = new Date();
  // Agent ส่ง representativeUserId มาไม่ได้ resolveAgent ปฏิเสธถ้าไม่ใช่ตัวเอง
  const resolved = await resolveAgent(actor, undefined, actor.role === "AGENT" ? undefined : input.representativeUserId, now);
  const agent = resolved.createdCode !== null
    ? { id: resolved.agentId, code: resolved.createdCode, status: "ACTIVE", creditLimit: null, perNumberLimit: null }
    : await prisma.agent.findFirstOrThrow({
      where: { id: resolved.agentId, organizationId: actor.organizationId },
      select: { id: true, code: true, status: true, creditLimit: true, perNumberLimit: true },
    });
  const rules = await loadPrizeRules(prisma, actor.organizationId);
  const draws = await prisma.draw.findMany({
    where: { id: { in: parts.map(([drawId]) => drawId) }, organizationId: actor.organizationId },
    select: { id: true, status: true, cutoffAt: true, drawDate: true, lotteryType: true, numberCap: true },
  });
  const drawById = new Map(draws.map((draw) => [draw.id, draw]));

  const firstBillId = newToken();
  const planned = [];
  for (const [index, [drawId, items]] of parts.entries()) {
    const draw = drawById.get(drawId);
    if (!draw) throw new NotFoundError("ไม่พบงวดที่เลือก");
    const part = await planNewPart(actor, { id: index === 0 ? firstBillId : newToken(), agent, draw, items, rules });
    planned.push({ ...part, slipId: index === 0 ? null : firstBillId });
  }

  const drawIds = [...new Set(parts.map(([drawId]) => drawId))].sort();
  const periods = drawIds.map(billSequencePeriod);
  const counters = batchTable("agent_bill_counters");
  const statements: BatchStatement[] = [
    ...resolved.statements,
    ...drawIds.map(touchDrawStatement),
    ...drawIds.map((drawId) => counterStatement(actor.organizationId, resolved.agentId, drawId, now)),
    ...(periods.length > 1 ? [execute(Prisma.sql`
      UPDATE ${counters}
         SET "lastSequence" = (SELECT MAX(c."lastSequence") FROM ${counters} c
                                WHERE c."agentId" = ${resolved.agentId} AND c."period" IN (${Prisma.join(periods)})),
             "updatedAt" = ${now}
       WHERE "agentId" = ${resolved.agentId} AND "period" IN (${Prisma.join(periods)})`)] : []),
  ];
  for (const [index, { slipId, ...part }] of planned.entries()) {
    /* createdAt ต่างกันทีละมิลลิวินาทีตามลำดับส่วน findSubmittedSlip และหน้าจอถือว่าบิลที่สร้างก่อน
       คือใบหลัก ถ้าเวลาเท่ากันลำดับจะไม่แน่นอน แล้วคำขอซ้ำอาจได้ใบหลักผิดใบ */
    statements.push(...newPartStatements(actor, part, {
      title, slipId, submissionKey: input.submissionKey ?? null, source: "BET_SLIP", rules, now, createdAt: new Date(now.getTime() + index),
    }));
  }

  try {
    await runBatch(statements);
  } catch (error) {
    if (error instanceof BatchGuardError) {
      if (resolved.statements.length > 0 && !retry) return placeSlipBatch(actor, input, title, parts, true);
      throw new ConflictError("งวดปิดรับหรือข้อมูลเปลี่ยนระหว่างบันทึกบิล กรุณาลองใหม่");
    }
    if (error instanceof BatchConstraintError && error.constraint === "number_usage_within_cap") {
      for (const { plan } of planned) {
        const rejected = await overCapError(plan, "บันทึกบิล");
        if (rejected instanceof BillItemsRejectedError) throw rejected;
      }
      throw new ConflictError("เลขเต็มระหว่างบันทึกบิล กรุณาลองใหม่");
    }
    throw error;
  }

  const saved = await prisma.bill.findMany({
    where: { id: { in: planned.map(({ bill }) => bill.id) } },
    select: { id: true, drawId: true, billNumber: true, drawSequence: true },
  });
  const savedById = new Map(saved.map((bill) => [bill.id, bill]));
  const bills = planned.map(({ bill }) => ({ billId: bill.id, drawId: bill.drawId, billNumber: savedById.get(bill.id)?.billNumber ?? "" }));
  const drawSequence = savedById.get(firstBillId)?.drawSequence;
  if (drawSequence === null || drawSequence === undefined) throw new Error("บันทึกบิลสำเร็จแต่อ่านเลขบิลไม่ได้");
  return { slipId: bills.length > 1 ? firstBillId : null, drawSequence, bills };
}

/** รุ่นของบิลทั้งใบ เปลี่ยนเมื่อส่วนใดถูกแก้ เพิ่ม หรือลบ หน้าเพิ่มรายการส่งกลับมาเพื่อไม่ให้บันทึกทับของที่เพิ่งแก้ */
export function slipVersion(parts: readonly { id: string; updatedAt: Date }[]): string {
  return parts.map((part) => `${part.id}:${part.updatedAt.getTime()}`).sort().join("|");
}

const slipItemKey = (item: ItemInput) => JSON.stringify([item.prizeTypeId, item.number.trim(), toDecimal(item.stake).toFixed(2), item.quantity ?? 1]);
const sameItems = (left: readonly ItemInput[], right: readonly ItemInput[]) =>
  left.length === right.length && JSON.stringify(left.map(slipItemKey).sort()) === JSON.stringify(right.map(slipItemKey).sort());

type AddToSlipInput = { title: string; parts: readonly SlipPartInput[]; version?: string };

/**
 * เทียบรายการที่ส่งมากับบิลทั้งใบ แล้วตรวจเฉพาะส่วนที่เปลี่ยน
 * คืน null เมื่อบิลตรงกับที่ขออยู่แล้ว (กดบันทึกซ้ำ เน็ตส่งซ้ำ หรือไม่ได้เพิ่มอะไร)
 */
async function planAddToSlip(actor: Actor, billId: string, title: string, input: AddToSlipInput) {
  const opened = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    select: { id: true, slipId: true, agentId: true },
  });
  if (!opened) throw new NotFoundError("ไม่พบบิล");
  const primaryId = opened.slipId ?? opened.id;
  const all = await prisma.bill.findMany({
    where: { organizationId: actor.organizationId, agentId: opened.agentId, OR: [{ id: primaryId }, { slipId: primaryId }] },
    orderBy: { createdAt: "asc" },
    select: {
      id: true, title: true, status: true, drawId: true, drawSequence: true, writeToken: true, updatedAt: true,
      draw: {
        select: {
          status: true, cutoffAt: true, officialNumber: true, lotteryType: true,
          _count: { select: { results: true, settlements: true } },
        },
      },
      items: { select: { prizeTypeId: true, number: true, stake: true, packagePrice: true, quantity: true } },
    },
  });
  const primary = all.find((part) => part.id === primaryId);
  const parts = all.filter((part) => part.status !== "CANCELLED");
  if (!primary || parts.length === 0) throw new ConflictError("บิลนี้ถูกลบแล้ว");
  if (!parts.some((part) => canEditBillItems(actor, part))) {
    throw new ConflictError("ทุกงวดในบิลนี้ปิดรับแล้ว เพิ่มรายการไม่ได้ กรุณาสร้างบิลใหม่");
  }

  const byDraw = new Map<string, ItemInput[]>();
  for (const part of input.parts) {
    if (part.items.length > 0) byDraw.set(part.drawId, [...(byDraw.get(part.drawId) ?? []), ...part.items]);
  }
  const renamed = !parts.some((part) => part.title === title);
  const changed: { id: string; items: ItemInput[] }[] = [];
  for (const part of parts) {
    const label = entryLotteryLabel(part.draw.lotteryType);
    const editable = canEditBillItems(actor, part);
    const items = byDraw.get(part.drawId);
    byDraw.delete(part.drawId);
    if (!editable && renamed) throw new ConflictError(`เปลี่ยนชื่อลูกค้าไม่ได้ เพราะ${label}ในบิลนี้ปิดรับแล้ว`);
    if (!items) {
      // ส่วนที่ปิดรับแล้วหน้าจอไม่ส่งมา คงไว้ตามเดิม ส่วนที่ยังแก้ได้ต้องส่งมาครบเสมอ
      if (editable) throw new ValidationError(`รายการเดิมของ${label}หายไป หน้านี้เพิ่มได้อย่างเดียว กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง`);
      continue;
    }
    if (sameItems(items, part.items.map(editableItemInput)) && (part.title === title || !editable)) continue;
    if (items.length < part.items.length) throw new ValidationError("หน้าสำหรับเพิ่มรายการไม่สามารถลบรายการเดิมได้");
    changed.push({ id: part.id, items });
  }
  const added = [...byDraw.entries()];
  if (changed.length === 0 && added.length === 0) return null;
  if (input.version !== undefined && input.version !== slipVersion(all)) {
    throw new ConflictError("บิลนี้ถูกแก้ไขหลังจากเปิดหน้านี้ กรุณาโหลดหน้าใหม่แล้วเพิ่มรายการอีกครั้ง");
  }

  const edits = [];
  for (const { id, items } of changed) edits.push(await planBillEdit(actor, id, { title, items }, false, true));

  const rules = added.length > 0 ? await loadPrizeRules(prisma, actor.organizationId) : new Map<string, PrizeTypeRule>();
  const additions = [];
  if (added.length > 0) {
    requirePermission(actor, "bill.create");
    requirePermission(actor, "bill.confirm");
    if (primary.drawSequence === null) throw new ConflictError("ยืนยันบิลร่างก่อน แล้วจึงเพิ่มหวยประเภทอื่น");
    const [agent, draws] = await Promise.all([
      prisma.agent.findFirstOrThrow({
        where: { id: opened.agentId, organizationId: actor.organizationId },
        select: { id: true, code: true, status: true, creditLimit: true, perNumberLimit: true },
      }),
      prisma.draw.findMany({
        where: { id: { in: added.map(([drawId]) => drawId) }, organizationId: actor.organizationId },
        select: { id: true, status: true, cutoffAt: true, drawDate: true, lotteryType: true, numberCap: true },
      }),
    ]);
    // บิลหนึ่งใบมีได้ประเภทละหนึ่งงวด เหมือนตอนสร้างบิล
    const types = new Set(parts.map((part) => part.draw.lotteryType));
    for (const [drawId, items] of added) {
      const draw = draws.find((row) => row.id === drawId);
      if (!draw) throw new NotFoundError("ไม่พบงวดที่เลือก");
      if (types.has(draw.lotteryType)) throw new ConflictError(`บิลนี้มี${entryLotteryLabel(draw.lotteryType)}งวดอื่นอยู่แล้ว กรุณาสร้างบิลใหม่สำหรับงวดนี้`);
      types.add(draw.lotteryType);
      if (draw.status !== "OPEN" || Date.now() >= draw.cutoffAt.getTime()) throw new ConflictError("หมดเวลาการเดิมพันสำหรับงวดนี้");
      additions.push(await planNewPart(actor, { id: newToken(), agent, draw, items, rules }));
    }
  }
  return { primary, edits, additions, rules };
}

/**
 * เพิ่มรายการเข้าบิลที่บันทึกแล้ว ได้ทุกประเภทหวย ไม่ว่าบิลนั้นมีประเภทนั้นอยู่แล้วหรือไม่
 *
 * ประเภทที่มีอยู่แล้วแก้ผ่านเส้นทางแก้บิลเดิม ประเภทใหม่เป็นบิลย่อยที่ชี้ใบหลักและใช้เลขบิลเดิม ทุกส่วนอยู่ใน
 * batch เดียว ส่วนใดไม่ผ่าน (เลขเต็ม งวดปิด วงเงิน) ไม่มีส่วนใดถูกบันทึก
 *
 * จองใบหลักด้วย writeToken ทุกครั้ง คำขอที่แข่งกันจึงสำเร็จได้คำขอเดียว ไม่มีทางได้ประเภทเดียวกันสองส่วน
 */
export async function addItemsToSlip(actor: Actor, billId: string, input: AddToSlipInput): Promise<void> {
  requirePermission(actor, "bill.editBeforeCutoff");
  const title = input.title.trim();
  if (!title) throw new ValidationError("กรุณากรอกชื่อลูกค้า");

  const plan = await planAddToSlip(actor, billId, title, input);
  if (!plan) return;
  const { primary, additions } = plan;
  const now = new Date();
  const edits = plan.edits.map((edit) => ({ ...edit, ...billEditBatch(actor, edit, title, "เพิ่มรายการเข้าบิลจากหน้าสร้างบิล", now) }));
  const token = newToken();
  try {
    await runBatch([
      ...additions.map(({ bill }) => bill.drawId).sort().map(touchDrawStatement),
      ...(edits.some(({ bill }) => bill.id === primary.id) ? [] : [
        execute(Prisma.sql`
          UPDATE ${batchTable("bills")} SET "writeToken" = ${token}, "updatedAt" = ${now}
           WHERE "id" = ${primary.id} AND COALESCE("writeToken", '') = ${primary.writeToken ?? ""}`),
        guardClaimed("bills", primary.id, token),
      ]),
      ...edits.flatMap(({ statements }) => statements),
      ...additions.flatMap((part, index) => newPartStatements(actor, part, {
        title, slipId: primary.id, submissionKey: null, source: "ADD_TO_SLIP", rules: plan.rules, now,
        createdAt: new Date(now.getTime() + index), existingSequence: primary.drawSequence!,
      })),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) {
      // แพ้คำขอที่แข่งกัน: ถ้าบิลตรงกับที่ขอแล้วคือกดซ้ำ ถือว่าสำเร็จ ถ้าไม่ใช่ ตรวจใหม่เพื่อให้ได้เหตุผลจริง
      if (await planAddToSlip(actor, billId, title, input) === null) return;
      throw new ConflictError("บิลถูกแก้ไขพร้อมกัน กรุณาโหลดหน้าใหม่แล้วเพิ่มรายการอีกครั้ง");
    }
    if (error instanceof BatchConstraintError && error.constraint === "number_usage_within_cap") {
      for (const part of [...edits, ...additions.map((addition) => addition.plan)]) {
        const rejected = await overCapError(part, "เพิ่มรายการ");
        if (rejected instanceof BillItemsRejectedError) throw rejected;
      }
      throw new ConflictError("เลขเต็มระหว่างเพิ่มรายการ กรุณาลองใหม่");
    }
    throw error;
  }
  for (const { bill, shouldRecalculate } of edits) {
    if (!shouldRecalculate) continue;
    await calculateSettlement(actor, bill.drawId);
    await approveSettlement(actor, bill.drawId);
  }
}

export async function listBills(actor: Actor, filter: { drawId?: string; status?: BillStatus }) {
  requirePermission(actor, "bill.viewOwn");

  return withItemCounts(prisma.bill.findMany({
    where: {
      ...billScope(actor),
      ...(filter.drawId !== undefined && { drawId: filter.drawId }),
      ...(filter.status !== undefined && { status: filter.status }),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      billNumber: true,
      drawSequence: true,
      title: true,
      status: true,
      cancelReason: true,
      totalStake: true,
      createdAt: true,
      agent: { select: { code: true, name: true } },
      draw: { select: { name: true } },
    },
  }));
}

export async function getBill(actor: Actor, billId: string) {
  requirePermission(actor, "bill.viewOwn");

  const bill = await prisma.bill.findFirst({
    where: { id: billId, ...billScope(actor) },
    include: {
      items: {
        orderBy: { createdAt: "asc" },
        include: {
          prizeType: { select: { code: true, name: true, digits: true } },
          winningPrizes: {
            orderBy: [{ payout: "desc" }, { prizeKey: "asc" }],
            select: { id: true, prizeKey: true, prizeLabelSnapshot: true, payoutRateSnapshot: true, payout: true, isPaid: true },
          },
        },
      },
      agent: { select: { code: true, name: true } },
      draw: {
        select: {
          name: true,
          cutoffAt: true,
          status: true,
          drawDate: true,
          lotteryType: true,
          officialNumber: true,
          _count: { select: { results: true, settlements: true } },
        },
      },
      createdBy: { select: { displayName: true } },
      cancelledBy: { select: { displayName: true } },
      cancelRequestedBy: { select: { displayName: true } },
      attachments: {
        orderBy: { createdAt: "asc" },
        include: {
          uploadedBy: { select: { displayName: true } },
          verifiedBy: { select: { displayName: true } },
          replacedBy: { select: { id: true } },
        },
      },
      payment: {
        select: {
          amount: true,
          paidAt: true,
          paymentMethod: true,
          bankName: true,
          transactionReference: true,
          note: true,
          verificationStatus: true,
        },
      },
    },
  });

  if (!bill) throw new NotFoundError("ไม่พบบิล");
  return bill;
}

// ---------------------------------------------------------------- โพยของ Agent

export type BetBillFilter = {
  tab: BetTab;
  lotteryType?: LotteryType;
  lotteryTypes?: LotteryType[];
  query?: string;
  dateFrom?: Date;
  dateTo?: Date;
  drawId?: string;
  /** เงื่อนไขงวดของขอบเขตงวดปัจจุบัน/ย้อนหลัง */
  drawWhere?: Prisma.DrawWhereInput;
  /**
   * รายการงวดที่รู้ id อยู่แล้ว ใช้แทน drawWhere เมื่อผู้เรียกหางวดมาก่อนแล้ว
   * ประหยัดการถามฐานข้อมูลอีกหนึ่งรอบ ซึ่งบน Hyperdrive คือค่าหน่วงหนึ่งรอบเต็ม
   */
  drawIds?: string[];
  /** ใช้ได้เฉพาะผู้ที่เห็นทุก Agent — Agent ถูก billScope บังคับอยู่แล้ว */
  agentId?: string;
  sort?: "newest" | "oldest" | "stake_desc" | "payout_desc";
};

export const BET_PAGE_SIZE = 10;

const BET_HISTORY_SELECT = {
  id: true, slipId: true, billNumber: true, drawSequence: true, title: true,
  status: true, cancelReason: true, totalStake: true, totalPayout: true,
  createdAt: true, confirmedAt: true,
  agent: { select: { code: true, name: true } },
  draw: { select: { name: true, drawDate: true, cutoffAt: true, lotteryType: true, status: true } },
} satisfies Prisma.BillSelect;

type BetHistoryPart = Prisma.BillGetPayload<{ select: typeof BET_HISTORY_SELECT }> & { _count: { items: number } };
const BET_HISTORY_CORE_SELECT = {
  id: true, slipId: true, status: true, totalStake: true, totalPayout: true, createdAt: true, drawSequence: true,
} satisfies Prisma.BillSelect;
type BetHistoryCore = Prisma.BillGetPayload<{ select: typeof BET_HISTORY_CORE_SELECT }>;

function slipFacts(id: string, parts: BetHistoryCore[]) {
  const primary = parts.find((part) => part.id === id) ?? parts[0]!;
  const active = parts.filter((part) => part.status !== "CANCELLED");
  const visible = active.length > 0 ? active : parts;
  const totalStake = visible.reduce((sum, part) => sum.plus(moneyDecimal(part.totalStake)), new Prisma.Decimal(0));
  const totalPayout = visible.reduce((sum, part) => sum.plus(moneyDecimal(part.totalPayout)), new Prisma.Decimal(0));
  const hasWon = active.some((part) => part.status === "SETTLED" && part.totalPayout > 0n);
  const hasPending = active.some((part) => part.status === "CONFIRMED" || part.status === "LOCKED");
  const status: BillStatus = active.length === 0 ? "CANCELLED" : hasWon ? "SETTLED" : hasPending ? "CONFIRMED" : "SETTLED";
  return { id, status, totalStake, totalPayout, createdAt: primary.createdAt };
}

function groupBetSlip(id: string, parts: BetHistoryPart[]) {
  const primary = parts.find((part) => part.id === id) ?? parts[0]!;
  const facts = slipFacts(id, parts);
  const active = parts.filter((part) => part.status !== "CANCELLED");
  const visible = active.length > 0 ? active : parts;
  const typeOrder: Record<LotteryType, number> = { THAI_GOVERNMENT: 0, LAO: 1, LAO_SET: 2 };
  return {
    ...primary, ...facts,
    _count: { items: visible.reduce((sum, part) => sum + part._count.items, 0) },
    parts: [...parts].sort((left, right) => typeOrder[left.draw.lotteryType] - typeOrder[right.draw.lotteryType] || left.createdAt.getTime() - right.createdAt.getTime()).map((part) => ({ id: part.id, status: part.status, draw: part.draw, itemCount: part._count.items })),
  };
}

function betBaseWhere(actor: Actor, filter: BetBillFilter): Prisma.BillWhereInput {
  const query = filter.query?.trim();
  return {
    ...billScope(actor),
    ...(filter.agentId && actor.role !== "AGENT" && { agentId: filter.agentId }),
    ...(filter.drawId && { drawId: filter.drawId }),
    ...((filter.lotteryType !== undefined || filter.lotteryTypes !== undefined || filter.drawWhere) && {
      draw: {
        ...filter.drawWhere,
        ...(filter.lotteryType !== undefined && { lotteryType: filter.lotteryType }),
        ...(filter.lotteryTypes !== undefined && { lotteryType: { in: filter.lotteryTypes } }),
      },
    }),
    ...(query && {
      OR: [
        { billNumber: containsText(query) },
        { title: containsText(query) },
      ],
    }),
    ...((filter.dateFrom || filter.dateTo) && {
      createdAt: {
        ...(filter.dateFrom && { gte: filter.dateFrom }),
        ...(filter.dateTo && { lte: filter.dateTo }),
      },
    }),
  };
}

/*
 * $queryRaw ไม่ได้ schema จาก Prisma adapter ติดไปด้วย ถ้าปล่อยชื่อตารางเปล่า ๆ
 * Postgres จะหาใน search_path ซึ่งคือ public ทำให้ integration test ที่รันใน
 * schema แยกไปอ่านฐาน development แทนโดยไม่มี error
 * ชื่อ schema มาจาก DATABASE_URL ไม่ได้มาจากผู้ใช้ และกรองอักขระก่อนใส่
 */
function table(name: string): Prisma.Sql {
  return Prisma.raw(`"${databaseSchema().replace(/[^A-Za-z0-9_]/g, "")}"."${name}"`);
}

/** ประวัติที่นับบิลหลายประเภทเป็นหนึ่งใบก่อนแบ่งหน้าและนับจำนวนในแต่ละแท็บ */
export async function listBetBills(actor: Actor, filter: BetBillFilter & { page?: number; pageSize?: number }) {
  requirePermission(actor, "bill.viewOwn");

  const pageSize = filter.pageSize ?? BET_PAGE_SIZE;
  const scope = billScope(actor);
  const agentFilter = actor.role === "AGENT" ? actor.agentId ?? NO_AGENT_SENTINEL : filter.agentId;

  /*
   * แปลตัวกรองงวดเป็นรายการ id ก่อน
   *
   * drawWhere ที่ผู้เรียกส่งมาเป็น Prisma where ที่ซ้อน AND/OR/NOT และเทียบวันที่
   * (ดู drawWhereOf ใน draw-scope.ts) การแปลเป็น SQL ด้วยมือคือจุดที่เงื่อนไข
   * สองฝั่งจะเพี้ยนจากกันเงียบ ๆ จึงให้ Prisma หาเป็น id มาให้ก่อน ตาราง draws
   * มีราว 24 แถวต่อปี คิวรีนี้จึงเล็กมากและไม่โตตามจำนวนบิล
   */
  const needsDrawLookup = filter.drawIds === undefined && (
    filter.drawId !== undefined
    || filter.drawWhere !== undefined
    || filter.lotteryType !== undefined
    || filter.lotteryTypes !== undefined
  );
  const drawIds = filter.drawIds !== undefined
    ? filter.drawIds
    : needsDrawLookup
    ? (await prisma.draw.findMany({
        where: {
          ...orgScope(actor),
          ...filter.drawWhere,
          ...(filter.drawId !== undefined && { id: filter.drawId }),
          ...(filter.lotteryType !== undefined && { lotteryType: filter.lotteryType }),
          ...(filter.lotteryTypes !== undefined && { lotteryType: { in: filter.lotteryTypes } }),
        },
        select: { id: true },
      })).map((draw) => draw.id)
    : null;

  const query = filter.query?.trim();
  // LOWER ทั้งสองข้างแทน ILIKE (SQLite ไม่มี) และ % กับ _ เป็นอักขระแทนตัวอื่น ต้อง escape
  // escape แล้วตัดให้ไม่เกินเพดาน LIKE 50 ไบต์ของ D1 (ดู likeContainsPattern)
  const likePattern = query ? likeContainsPattern(query) : null;

  /*
   * นับ จัดกลุ่ม เรียง และแบ่งหน้าในฐานข้อมูลด้วยคิวรีเดียว
   *
   * ของเดิมดึงบิลทุกใบที่เข้าตัวกรองขึ้นมาสองรอบ (รอบแรกเอา id รอบสองเอารายละเอียด)
   * แล้วนับแท็บ รวมยอด เรียง และตัดหน้าในหน่วยความจำ ซึ่งไม่มีเพดาน Agent ที่ใช้
   * ระบบมาหลายปีจะดึงบิลทั้งหมดที่เคยทำมาทุกครั้งที่เปิดหน้าประวัติ
   *
   * ย้ายมาทำใน SQL ทั้งหมด สิ่งที่ส่งกลับมาจึงมีแค่ยอดนับและ id ของหน้าที่แสดง
   * ตรรกะการจำแนกสถานะต้องตรงกับ slipFacts กับ betStatusOf เป๊ะ ๆ มี
   * bet-history.integration.test.ts ล็อกไว้ทุกกรณี
   */
  /*
   * ธงสถานะเก็บเป็น 0/1 ไม่ใช่ boolean
   *
   * SQLite ไม่มี bool_or และไม่มีชนิด boolean จริง ส่วน Postgres ไม่ยอมให้เอา
   * จำนวนเต็มมาใช้เป็นเงื่อนไขตรง ๆ การเทียบ = 1 จึงเป็นรูปเดียวที่ทั้งสองฐานรับ
   */
  const tabColumn = Prisma.sql`CASE
    WHEN has_active = 0 THEN 'CANCELLED'
    WHEN has_won = 1 THEN 'WON'
    WHEN has_pending = 1 THEN 'PENDING'
    ELSE 'LOST'
  END`;
  const tabFilter = filter.tab === "ALL"
    ? Prisma.sql`has_active = 1`
    : Prisma.sql`tab = ${filter.tab}`;
  const page = Math.max(1, Math.floor(filter.page ?? 1));
  const order = {
    oldest: Prisma.sql`created_at ASC, slip_id ASC`,
    stake_desc: Prisma.sql`total_stake DESC, created_at DESC, slip_id DESC`,
    payout_desc: Prisma.sql`total_payout DESC, created_at DESC, slip_id DESC`,
    newest: Prisma.sql`created_at DESC, slip_id DESC`,
  }[filter.sort ?? "newest"];

  /*
   * คืนผลเป็นแถวที่มีคอลัมน์บอกชนิด ไม่ใช่ JSON ก้อนเดียว
   *
   * ของเดิมประกอบ json_build_object + json_object_agg + json_agg ซึ่งเป็น
   * ฟังก์ชันของ Postgres ที่ SQLite ไม่มี (ชื่อต่างและรับอาร์กิวเมนต์ต่าง)
   * การแยกเป็นแถวแบบ UNION ALL ใช้ได้ทั้งสองฐานและยังเป็นคิวรีเดียวเหมือนเดิม
   * จึงไม่เสียรอบเดินทางที่ตั้งใจประหยัดไว้
   */
  const summaryRows = await rawRows<{
    kind: string;
    key: string | null;
    /** จำนวนเต็ม: ยอดเงินเป็นสตางค์ ส่วนที่เหลือเป็นจำนวนนับ */
    num: bigint | null;
    ord: number;
  }>(Prisma.sql`
    WITH matched AS (
      SELECT DISTINCT COALESCE(b."slipId", b."id") AS slip_id
      FROM ${table("bills")} b
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" <> 'DRAFT'
        ${agentFilter ? Prisma.sql`AND b."agentId" = ${agentFilter}` : Prisma.empty}
        ${drawIds === null
          ? Prisma.empty
          : drawIds.length === 0
            ? Prisma.sql`AND FALSE`
            : Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}`}
        ${likePattern === null
          ? Prisma.empty
          : Prisma.sql`AND (LOWER(b."billNumber") LIKE LOWER(${likePattern}) ESCAPE '\\' OR LOWER(b."title") LIKE LOWER(${likePattern}) ESCAPE '\\')`}
        ${filter.dateFrom ? Prisma.sql`AND b."createdAt" >= ${filter.dateFrom}` : Prisma.empty}
        ${filter.dateTo ? Prisma.sql`AND b."createdAt" <= ${filter.dateTo}` : Prisma.empty}
    ),
    /*
     * ดึงบิลย่อยทุกใบของโพยที่เข้าตัวกรอง แม้ใบนั้นจะไม่ตรงเงื่อนไขเอง
     * เพราะตัวกรองประเภทหวยหรืองวดอาจตรงแค่บิลย่อยใบหนึ่ง แต่โพยต้องมาทั้งใบ
     * เงื่อนไขที่นี่จึงมีแค่ขอบเขตผู้ใช้ ตรงกับของเดิม
     */
    parts AS (
      SELECT COALESCE(b."slipId", b."id") AS slip_id,
             b."id", b."status", b."totalStake" AS "totalStake", b."totalPayout" AS "totalPayout", b."createdAt", b."drawSequence"
      FROM ${table("bills")} b
      JOIN matched m ON m.slip_id = COALESCE(b."slipId", b."id")
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" <> 'DRAFT'
        ${agentFilter ? Prisma.sql`AND b."agentId" = ${agentFilter}` : Prisma.empty}
    ),
    slips AS (
      SELECT slip_id,
             MAX(CASE WHEN "status" <> 'CANCELLED' THEN 1 ELSE 0 END) AS has_active,
             MAX(CASE WHEN "status" = 'SETTLED' AND "totalPayout" > 0 THEN 1 ELSE 0 END) AS has_won,
             MAX(CASE WHEN "status" IN ('CONFIRMED', 'LOCKED') THEN 1 ELSE 0 END) AS has_pending,
             -- ยอดเงินนับจากบิลย่อยที่ยังไม่ถูกยกเลิก ถ้าถูกยกเลิกหมดจึงนับทั้งหมด
             COALESCE(CAST(SUM("totalStake") FILTER (WHERE "status" <> 'CANCELLED') AS BIGINT), CAST(SUM("totalStake") AS BIGINT)) AS total_stake,
             COALESCE(CAST(SUM("totalPayout") FILTER (WHERE "status" <> 'CANCELLED') AS BIGINT), CAST(SUM("totalPayout") AS BIGINT)) AS total_payout,
             -- วันที่ของโพยคือวันที่ของบิลใบหลัก ซึ่งเป็นใบที่ id ตรงกับ slip_id
             COALESCE(MAX("createdAt") FILTER (WHERE "id" = slip_id), MIN("createdAt")) AS created_at,
             MAX("drawSequence") AS highest_sequence
      FROM parts
      GROUP BY slip_id
    ),
    classified AS (SELECT *, ${tabColumn} AS tab FROM slips),
    chosen AS (SELECT * FROM classified WHERE ${tabFilter}),
    paging AS (
      -- เพดานหน้าแบบจำนวนเต็มล้วน GREATEST/LEAST และ CEIL กับ numeric เป็นของ
      -- Postgres เท่านั้น การปัดขึ้นด้วย (n + s - 1) / s ใช้ได้ทั้งสองฐาน
      SELECT CAST(COUNT(*) AS INTEGER) AS total,
             CASE WHEN COUNT(*) = 0 THEN 1
                  ELSE CAST((COUNT(*) + ${pageSize} - 1) / ${pageSize} AS INTEGER) END AS page_count
      FROM chosen
    ),
    -- หน้าที่ขอเกินจำนวนที่มีให้ถอยมาหน้าสุดท้าย ไม่ใช่คืนหน้าว่าง
    shown AS (
      SELECT CASE WHEN ${page} > page_count THEN page_count ELSE ${page} END AS page, page_count, total
      FROM paging
    ),
    picked AS (
      SELECT slip_id, ROW_NUMBER() OVER (ORDER BY ${order}) AS ord
      FROM chosen
      ORDER BY ${order}
      LIMIT ${pageSize}
      OFFSET (SELECT (page - 1) * ${pageSize} FROM shown)
    ),
    /*
     * ค่าสรุปทั้งหกอยู่ในแถวเดียว แล้วกระจายเป็นแถวละค่าด้วย kinds
     * D1 รับ compound SELECT ได้ไม่เกิน 5 term (วัดบน D1 ของ Miniflare: 6 term ถูกปฏิเสธ
     * "too many terms in compound SELECT") เดิม UNION ALL 8 term ใช้บน D1 ไม่ได้ ตอนนี้เหลือ 3 term
     * VALUES หลายแถวไม่ใช่ compound term จึงไม่ติดเพดานนี้
     */
    scalars AS (
      SELECT (SELECT COALESCE(CAST(SUM(total_stake) AS BIGINT), 0) FROM classified WHERE has_active = 1) AS active_stake,
             (SELECT COALESCE(CAST(SUM(total_payout) AS BIGINT), 0) FROM classified WHERE has_active = 1) AS active_payout,
             (SELECT CAST(MAX(highest_sequence) AS BIGINT) FROM classified) AS highest_sequence,
             CAST(total AS BIGINT) AS total, CAST(page_count AS BIGINT) AS page_count, CAST(page AS BIGINT) AS page
      FROM shown
    ),
    kinds (kind) AS (VALUES ('active_stake'), ('active_payout'), ('highest_sequence'), ('total'), ('page_count'), ('page'))
    SELECT 'tally' AS kind, tab AS key, CAST(COUNT(*) AS BIGINT) AS num, 0 AS ord
    FROM classified GROUP BY tab
    UNION ALL
    SELECT k.kind, NULL,
           CASE k.kind
             WHEN 'active_stake' THEN s.active_stake
             WHEN 'active_payout' THEN s.active_payout
             WHEN 'highest_sequence' THEN s.highest_sequence
             WHEN 'total' THEN s.total
             WHEN 'page_count' THEN s.page_count
             ELSE s.page
           END, 0
    FROM kinds k CROSS JOIN scalars s
    UNION ALL SELECT 'page_id', slip_id, CAST(0 AS BIGINT), CAST(ord AS INTEGER) FROM picked
  `, { num: "bigint" });

  const scalar = (kind: string): bigint | null => summaryRows.find((row) => row.kind === kind)?.num ?? null;
  const tally = new Map<string, number>(
    summaryRows.filter((row) => row.kind === "tally" && row.key !== null).map((row) => [row.key!, Number(row.num ?? 0)]),
  );
  const pageIds = summaryRows
    .filter((row) => row.kind === "page_id" && row.key !== null)
    .sort((left, right) => left.ord - right.ord)
    .map((row) => row.key!);
  const payload = {
    activeStake: scalar("active_stake") ?? 0n,
    activePayout: scalar("active_payout") ?? 0n,
    // เลขรันของบิลเป็นจำนวนนับ ผู้เรียกคาด number ไม่ใช่ bigint
    highestSequence: ((value) => value === null ? null : Number(value))(scalar("highest_sequence")),
    total: Number(scalar("total") ?? 0n),
    page: Number(scalar("page") ?? 1n),
    pageCount: Number(scalar("page_count") ?? 1n),
  };

  const counts: Record<BetTab, number> = {
    ALL: (tally.get("PENDING") ?? 0) + (tally.get("WON") ?? 0) + (tally.get("LOST") ?? 0),
    PENDING: tally.get("PENDING") ?? 0,
    WON: tally.get("WON") ?? 0,
    LOST: tally.get("LOST") ?? 0,
    CANCELLED: tally.get("CANCELLED") ?? 0,
  };

  /*
   * ดึงรายละเอียดเฉพาะโพยของหน้าที่แสดง จำนวนแถวจึงถูกคุมด้วย pageSize เสมอ
   * ไม่ว่า Agent จะมีประวัติยาวแค่ไหน
   */
  /*
   * D1 รับ query parameters ได้สูงสุด 100 ค่า ขณะที่ OR ด้านล่างใช้ id ชุดเดียวกัน
   * สองครั้ง (id และ slipId) ถ้าส่งออก 75 บิลจะกลายเป็นอย่างน้อย 150 parameters
   * และ endpoint ตอบ 500 แบ่งครั้งละ 40 จึงเหลือพื้นที่ให้ organization/agent/status
   * โดยหน้าปกติที่มี 5–100 รายการยังได้ผลลัพธ์เหมือนเดิมทุกประการ
   */
  const displayedParts: BetHistoryPart[] = [];
  const detailChunkSize = 40;
  for (let offset = 0; offset < pageIds.length; offset += detailChunkSize) {
    const ids = pageIds.slice(offset, offset + detailChunkSize);
    displayedParts.push(...await withItemCounts(prisma.bill.findMany({
      where: {
        ...scope,
        ...(filter.agentId && actor.role !== "AGENT" && { agentId: filter.agentId }),
        status: { not: "DRAFT" },
        OR: [{ id: { in: ids } }, { slipId: { in: ids } }],
      },
      select: BET_HISTORY_SELECT,
    })));
  }
  const displayedBySlip = new Map<string, BetHistoryPart[]>();
  for (const part of displayedParts) {
    const id = part.slipId ?? part.id;
    displayedBySlip.set(id, [...(displayedBySlip.get(id) ?? []), part]);
  }
  const bills = pageIds.flatMap((id) => {
    const group = displayedBySlip.get(id);
    return group?.length ? [groupBetSlip(id, group)] : [];
  });

  return {
    bills,
    counts,
    page: payload.page ?? 1,
    pageCount: payload.pageCount ?? 1,
    pageSize,
    total: payload.total ?? 0,
    totals: {
      stake: moneyDecimal(payload.activeStake),
      payout: moneyDecimal(payload.activePayout),
    },
    sequence: {
      highest: payload.highestSequence ?? null,
    },
  };
}

/** ส่งออกบิลตามตัวกรองและการรวมบิลเดียวกับหน้าประวัติ จำกัดจำนวนแถวในไฟล์ */
export async function exportBetBills(actor: Actor, filter: BetBillFilter, limit = 1000) {
  const result = await listBetBills(actor, { ...filter, page: 1, pageSize: limit });
  return result.bills;
}

/** ชื่อลูกค้าเดิมของ Agent คนหนึ่ง เรียงจากที่ใช้ล่าสุด จัดกลุ่มในฐานข้อมูลแทนการดึงบิลหลายพันใบ */
export async function recentCustomerNames(actor: Actor, agentId: string, limit = 100): Promise<string[]> {
  requirePermission(actor, "bill.viewOwn");
  const rows = await prisma.bill.groupBy({
    by: ["title"],
    where: { ...billScope(actor), agentId, status: { not: "DRAFT" } },
    _max: { createdAt: true },
    orderBy: { _max: { createdAt: "desc" } },
    take: limit,
  });
  return rows.map((row) => row.title.trim()).filter(Boolean);
}
