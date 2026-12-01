import { Prisma, type MatchRule, type RestrictionKind } from "@prisma/client";
import { prisma } from "@/lib/db";
import { auditStatement, BatchGuardError, execute, guard, guardClaimed, jsonTextSql, newToken, runBatch, table, type BatchStatement } from "@/lib/batch";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { normalizedNumber, permutations } from "@/lib/bills/betting";
import { moneyDecimal, moneyDecimalOrNull, rateDecimal, reducedPayoutRate, toRateE4, toRateE4OrNull, toSatang, toSatangOrNull } from "@/lib/money";

/**
 * เลขเต็มและเลขอั้นของงวด
 *
 * - เลขเต็ม (CLOSED): ปิดรับ ระบบปฏิเสธรายการตอนยืนยันบิล
 * - เลขอั้น (REDUCED_RATE): ยังรับได้ แต่ snapshot อัตราเลขอั้นของประเภทนั้นตอนยืนยันบิล
 *
 * เลขอั้นมีผลกับทั้งบิลเดิมและบิลใหม่ในงวดที่ยังไม่คำนวณผล
 * บิลที่ SETTLED/CANCELLED แล้วไม่ถูกย้อนแก้ เพื่อรักษาประวัติการเงิน
 */

export async function listRestrictions(actor: Actor, drawId: string) {
  return prisma.restrictedNumber.findMany({
    where: { ...orgScope(actor), drawId },
    orderBy: [{ kind: "asc" }, { prizeType: { code: "asc" } }, { number: "asc" }],
    select: {
      id: true,
      number: true,
      kind: true,
      payoutRate: true,
      prizeType: { select: { id: true, code: true, name: true, payoutRate: true } },
    },
  });
}

export type RestrictionInput = {
  drawId: string;
  prizeTypeId: string;
  number: string;
  kind: RestrictionKind;
};

export type RestrictionScope = "THREE_TOP" | "THREE_TOD" | "THREE_BOTH" | "TWO_TOP" | "TWO_BOTTOM" | "TWO_BOTH";

type RestrictionPrizeType = {
  id: string;
  code: number;
  name: string;
  digits: number;
  matchRule: MatchRule;
  payoutRate: bigint | Prisma.Decimal;
};

/** รายการที่ยืนยันแล้วของเลขนี้ (รวมเลขสลับหลักของรางวัลโต๊ด) ซึ่งอัตราจ่ายต้องเปลี่ยนตามเลขอั้น */
function pendingItemsWhere(actor: Actor, drawId: string, prizeType: RestrictionPrizeType, number: string): Prisma.Sql {
  const matchingNumbers = prizeType.matchRule === "PERMUTATION" ? permutations(number) : [number];
  return Prisma.sql`
    "organizationId" = ${actor.organizationId} AND "prizeTypeId" = ${prizeType.id} AND "number" IN (${Prisma.join(matchingNumbers)})
    AND "billId" IN (SELECT b."id" FROM ${table("bills")} b WHERE b."drawId" = ${drawId} AND b."status" IN ('CONFIRMED', 'LOCKED'))`;
}

function pendingItemRatesStatement(actor: Actor, drawId: string, prizeType: RestrictionPrizeType, number: string, payoutRate: Prisma.Decimal): BatchStatement {
  return execute(Prisma.sql`
    UPDATE ${table("bill_items")} SET "payoutRateSnapshot" = CAST(${toRateE4(payoutRate)} AS BIGINT)
     WHERE ${pendingItemsWhere(actor, drawId, prizeType, number)}`);
}

/** จำนวนรายการที่อัตราจ่ายเปลี่ยน นับใน SQL หลังคำสั่งเปลี่ยนอัตรา ใช้ใน audit */
function pendingItemCountSql(actor: Actor, drawId: string, prizeType: RestrictionPrizeType, number: string): Prisma.Sql {
  return Prisma.sql`CAST((SELECT COUNT(*) FROM ${table("bill_items")} WHERE ${pendingItemsWhere(actor, drawId, prizeType, number)}) AS TEXT)`;
}

/**
 * แตะแถวงวดเป็นคำสั่งแรกและตรวจว่างวดยังเปิดรับ ณ ตอนเขียน
 *
 * การยืนยันบิลแตะแถวงวดเป็นคำสั่งแรกเหมือนกัน สองฝั่งจึงต่อคิวกันที่แถวงวด ถ้าไม่แตะ บน Postgres การยืนยัน
 * ที่ยังไม่ commit กับการตั้งเลขอั้นที่ยังไม่ commit มองไม่เห็นกัน บิลที่ยืนยันพร้อมกันได้อัตราจ่ายเต็มทั้งที่
 * เลขนั้นเป็นเลขอั้นแล้ว (การยืนยันอ่านเลขอั้นใน SQL ตอนเขียนอยู่แล้ว ต้องการแค่ลำดับนี้)
 */
function openDrawStatements(drawId: string): BatchStatement[] {
  return [
    execute(Prisma.sql`UPDATE ${table("draws")} SET "status" = "status" WHERE "id" = ${drawId}`),
    guard("draw-open", Prisma.sql`EXISTS (SELECT 1 FROM ${table("draws")} d WHERE d."id" = ${drawId} AND d."status" = 'OPEN')`),
  ];
}

async function saveRestrictions(
  actor: Actor,
  draw: { id: string; status: string },
  prizeTypes: RestrictionPrizeType[],
  input: { number: string; kind: RestrictionKind },
): Promise<void> {
  if (draw.status !== "OPEN") throw new ConflictError("ตั้งเลขเต็ม/เลขอั้นได้เฉพาะงวดที่ยังเปิดรับ");
  if (prizeTypes.length === 0) throw new NotFoundError("ไม่พบประเภทรางวัล");

  const raw = input.number.trim();
  for (const prizeType of prizeTypes) {
    if (!/^\d+$/.test(raw) || raw.length !== prizeType.digits) {
      throw new ValidationError(`${prizeType.name} ต้องเป็นตัวเลข ${prizeType.digits} หลัก`);
    }
  }

  const now = new Date();
  const statements: BatchStatement[] = [...openDrawStatements(draw.id)];
  for (const prizeType of prizeTypes) {
    const payoutRate = input.kind === "REDUCED_RATE"
      ? reducedPayoutRate(rateDecimal(prizeType.payoutRate), prizeType.code)
      : null;
    const number = normalizedNumber(raw, prizeType.matchRule);
    const existing = await prisma.restrictedNumber.findUnique({
      where: { drawId_prizeTypeId_number: { drawId: draw.id, prizeTypeId: prizeType.id, number } },
      select: { id: true, kind: true, payoutRate: true },
    });
    const id = existing?.id ?? newToken();
    statements.push(
      execute(Prisma.sql`
        INSERT INTO ${table("restricted_numbers")} ("id", "organizationId", "drawId", "prizeTypeId", "number", "kind", "payoutRate", "createdById", "createdAt")
        VALUES (${id}, ${actor.organizationId}, ${draw.id}, ${prizeType.id}, ${number}, ${Prisma.raw(`'${input.kind}'`)},
                CAST(${toRateE4OrNull(payoutRate)} AS BIGINT), ${actor.userId}, ${now})
        ON CONFLICT ("drawId", "prizeTypeId", "number") DO UPDATE SET "kind" = excluded."kind", "payoutRate" = excluded."payoutRate"`),
      // แถวต้องเป็นแถวที่เราอ่าน (หรือที่เราสร้าง) ไม่งั้น audit จะชี้ id ผิด เช่นมีคนสร้างพร้อมกัน
      guard("restriction-row", Prisma.sql`EXISTS (SELECT 1 FROM ${table("restricted_numbers")} WHERE "id" = ${id})`),
      pendingItemRatesStatement(actor, draw.id, prizeType, number, rateDecimal(payoutRate ?? prizeType.payoutRate)),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: existing ? "UPDATE" : "CREATE",
        entityType: "RestrictedNumber",
        entityId: id,
        before: existing ? { kind: existing.kind, payoutRate: rateDecimal(existing.payoutRate)?.toFixed(4) ?? null } : undefined,
        after: jsonTextSql([
          `${JSON.stringify({ drawId: draw.id, prizeType: prizeType.name, number, kind: input.kind, payoutRate: payoutRate?.toFixed(4) ?? null }).slice(0, -1)},"affectedBillItems":`,
          pendingItemCountSql(actor, draw.id, prizeType, number),
          "}",
        ]),
      }, now),
    );
  }
  try {
    await runBatch(statements);
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError("งวดปิดรับหรือเลขนี้ถูกแก้พร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
    throw error;
  }
}

export async function addRestriction(actor: Actor, input: RestrictionInput): Promise<void> {
  requirePermission(actor, "draw.manage");

  const [draw, prizeType] = await Promise.all([
    prisma.draw.findFirst({ where: { ...orgScope(actor), id: input.drawId }, select: { id: true, status: true, lotteryType: true } }),
    prisma.prizeType.findFirst({
      where: { ...orgScope(actor), id: input.prizeTypeId, isActive: true },
      select: { id: true, code: true, name: true, digits: true, matchRule: true, payoutRate: true, lotteryType: true },
    }),
  ]);
  if (!draw) throw new NotFoundError("ไม่พบงวด");
  if (!prizeType) throw new NotFoundError("ไม่พบประเภทรางวัล");
  if (draw.lotteryType !== prizeType.lotteryType) throw new ValidationError("ประเภทรางวัลไม่ตรงกับประเภทหวยของงวด");
  await saveRestrictions(actor, draw, [prizeType], input);
}

export async function addScopedRestriction(
  actor: Actor,
  input: { drawId: string; scope: RestrictionScope; number: string; kind: RestrictionKind },
): Promise<void> {
  requirePermission(actor, "draw.manage");
  const codesByScope: Record<RestrictionScope, number[]> = {
    THREE_TOP: [1],
    THREE_TOD: [2],
    THREE_BOTH: [1, 2],
    TWO_TOP: [5],
    TWO_BOTTOM: [6],
    TWO_BOTH: [5, 6],
  };
  const codes = codesByScope[input.scope];
  const [draw, prizeTypes] = await Promise.all([
    prisma.draw.findFirst({ where: { ...orgScope(actor), id: input.drawId }, select: { id: true, status: true } }),
    prisma.prizeType.findMany({
      where: { ...orgScope(actor), code: { in: codes }, isActive: true },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, digits: true, matchRule: true, payoutRate: true },
    }),
  ]);
  if (!draw) throw new NotFoundError("ไม่พบงวด");
  if (prizeTypes.length !== codes.length) throw new NotFoundError("ประเภทรางวัลในขอบเขตนี้ยังเปิดใช้ไม่ครบ");
  await saveRestrictions(actor, draw, prizeTypes, input);
}

export async function removeRestriction(actor: Actor, restrictionId: string): Promise<{ drawId: string }> {
  requirePermission(actor, "draw.manage");

  const row = await prisma.restrictedNumber.findFirst({
    where: { ...orgScope(actor), id: restrictionId },
    select: {
      id: true,
      drawId: true,
      number: true,
      kind: true,
      prizeType: { select: { id: true, code: true, name: true, digits: true, matchRule: true, payoutRate: true } },
      draw: { select: { status: true } },
    },
  });
  if (!row) throw new NotFoundError("ไม่พบรายการเลขเต็ม/เลขอั้น");
  if (row.draw.status !== "OPEN") throw new ConflictError("แก้เลขเต็ม/เลขอั้นได้เฉพาะงวดที่ยังเปิดรับ");

  // batch เดียว: ลบแถวแล้วคืนอัตราจ่ายเต็มให้รายการที่ยืนยันแล้ว ลำดับล็อกแถวงวดเหมือนการตั้งเลขอั้น
  const now = new Date();
  try {
    await runBatch([
      ...openDrawStatements(row.drawId),
      guard("restriction-exists", Prisma.sql`EXISTS (SELECT 1 FROM ${table("restricted_numbers")} WHERE "id" = ${row.id})`),
      execute(Prisma.sql`DELETE FROM ${table("restricted_numbers")} WHERE "id" = ${row.id}`),
      pendingItemRatesStatement(actor, row.drawId, row.prizeType, row.number, rateDecimal(row.prizeType.payoutRate)),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "CANCEL",
        entityType: "RestrictedNumber",
        entityId: row.id,
        before: jsonTextSql([
          `${JSON.stringify({ drawId: row.drawId, prizeType: row.prizeType.name, number: row.number, kind: row.kind }).slice(0, -1)},"affectedBillItems":`,
          pendingItemCountSql(actor, row.drawId, row.prizeType, row.number),
          "}",
        ]),
        reason: "ยกเลิกเลขเต็ม/เลขอั้น",
      }, now),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError("งวดปิดรับหรือรายการนี้ถูกยกเลิกไปแล้ว");
    throw error;
  }
  return { drawId: row.drawId };
}

/**
 * เปลี่ยนเพดานรับต่อเลขของงวด (ค่าเริ่มต้น 2,000 บาท)
 *
 * มีผลกับบิลที่ยืนยันหลังจากนี้ บิลที่ยืนยันไปแล้วไม่ถูกย้อนแก้
 * เว้นว่าง = ไม่จำกัด
 */
export async function updateNumberCap(actor: Actor, drawId: string, rawValue: string): Promise<void> {
  requirePermission(actor, "draw.manage");
  const raw = rawValue.replace(/,/g, "").trim();
  let cap: Prisma.Decimal | null = null;
  if (raw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) <= 0) {
      throw new ValidationError("เพดานต่อเลขต้องเป็นจำนวนเงินมากกว่า 0 หรือเว้นว่างถ้าไม่จำกัด");
    }
    if (Number(raw) > 100_000_000) throw new ValidationError("เพดานต่อเลขสูงเกินไป");
    cap = new Prisma.Decimal(raw);
  }

  const draw = await prisma.draw.findFirst({
    where: { ...orgScope(actor), id: drawId },
    select: { id: true, status: true, numberCap: true, writeToken: true },
  });
  if (!draw) throw new NotFoundError("ไม่พบงวด");
  if (draw.status !== "OPEN") throw new ConflictError("แก้เพดานต่อเลขได้เฉพาะงวดที่ยังเปิดรับ");

  // batch เดียว: จองงวดที่ยังเปิดรับด้วยโทเคนที่อ่านมา ค่าเดิมใน audit จึงเป็นค่าก่อนเปลี่ยนจริง
  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("draws")} SET "numberCap" = CAST(${toSatangOrNull(cap)} AS BIGINT), "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${draw.id} AND "status" = 'OPEN' AND COALESCE("writeToken", '') = ${draw.writeToken ?? ""}`),
      guardClaimed("draws", draw.id, token),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "Draw",
        entityId: draw.id,
        before: { numberCap: moneyDecimalOrNull(draw.numberCap)?.toFixed(2) ?? null },
        after: { numberCap: cap?.toFixed(2) ?? null },
        reason: "เปลี่ยนเพดานรับต่อเลข",
      }, now),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) throw new ConflictError("งวดปิดรับหรือถูกแก้พร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
    throw error;
  }
}
