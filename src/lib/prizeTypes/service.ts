import { MatchRule, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { auditStatement, BatchGuardError, enumLiteral, execute, guard, runBatch, table } from "@/lib/batch";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { validatePrizeShape } from "@/lib/results/matching";
import { isSupportedLaoSetPrizeCode } from "@/lib/lao/rules";
import { moneyDecimal, moneyDecimalOrNull, rateDecimal, toRateE4, toSatang, toSatangOrNull } from "@/lib/money";

/**
 * Rulebook เก็บประเภทรางวัลทั้งหมดเพื่อรักษาประวัติ แต่หน้าแทงแสดงเฉพาะรายการที่เปิดใช้
 *
 * ค่าเริ่มต้นทางธุรกิจยืนยันแล้วใน seed และ migration ส่วนการแก้ภายหลังในหน้านี้
 * มีร่องรอยใน Audit Log ว่าใครเปลี่ยนอะไรเมื่อไร
 *
 * การแก้อัตราจ่ายไม่กระทบบิลที่ยืนยันไปแล้ว เพราะ BillItem เก็บ
 * payoutRateSnapshot ของตัวเองไว้ตั้งแต่ตอนยืนยัน
 */

export type PrizeTypeInput = {
  name: string;
  digits: string;
  /** เว้นว่าง = เท่ากับ digits · รางวัลวิ่งต้องกรอก */
  resultDigits: string;
  matchRule: MatchRule;
  payoutRate: string;
  maxStakePerItem: string;
  isActive: boolean;
};

const MIN_DIGITS = 1;
const MAX_DIGITS = 6;

function parsePayoutRate(raw: string): Prisma.Decimal {
  let value: Prisma.Decimal;
  try {
    value = new Prisma.Decimal(raw);
  } catch {
    throw new ValidationError("อัตราจ่ายต้องเป็นตัวเลข");
  }
  if (value.lessThanOrEqualTo(0)) {
    throw new ValidationError("อัตราจ่ายต้องมากกว่า 0");
  }
  return value;
}

function parseDigits(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_DIGITS || value > MAX_DIGITS) {
    throw new ValidationError(`จำนวนหลักต้องเป็นจำนวนเต็ม ${MIN_DIGITS} ถึง ${MAX_DIGITS}`);
  }
  return value;
}

/** เว้นว่าง = ใช้ค่าเดียวกับ digits ซึ่งถูกต้องสำหรับรางวัลที่เทียบเลขตรง */
function parseOptionalResultDigits(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_DIGITS || value > MAX_DIGITS) {
    throw new ValidationError(
      `จำนวนหลักของผลรางวัลต้องเป็นจำนวนเต็ม ${MIN_DIGITS} ถึง ${MAX_DIGITS} หรือเว้นว่าง`,
    );
  }
  return value;
}

function parseOptionalLimit(raw: string): Prisma.Decimal | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  let value: Prisma.Decimal;
  try {
    value = new Prisma.Decimal(trimmed);
  } catch {
    throw new ValidationError("วงเงินต่อรายการต้องเป็นตัวเลข");
  }
  if (value.lessThanOrEqualTo(0)) {
    throw new ValidationError("วงเงินต่อรายการต้องมากกว่า 0 หรือเว้นว่างเพื่อไม่จำกัด");
  }
  return value;
}

export async function listPrizeTypes(actor: Actor) {
  requirePermission(actor, "bill.viewOwn");

  return prisma.prizeType.findMany({
    where: orgScope(actor),
    orderBy: { code: "asc" },
    select: {
      id: true,
      code: true,
      lotteryType: true,
      name: true,
      digits: true,
      resultDigits: true,
      matchRule: true,
      payoutRate: true,
      maxStakePerItem: true,
      isActive: true,
      updatedAt: true,
      _count: { select: { billItems: true } },
    },
  });
}

export async function updatePrizeType(
  actor: Actor,
  prizeTypeId: string,
  input: PrizeTypeInput,
  reason: string,
): Promise<void> {
  // ใช้สิทธิ์เดียวกับการจัดการรอบ เพราะเป็นการตั้งกติกาของระบบเหมือนกัน
  requirePermission(actor, "draw.manage");

  const name = input.name.trim();
  if (name === "") throw new ValidationError("ต้องกรอกชื่อรางวัล");

  const trimmedReason = reason.trim();
  if (trimmedReason === "") {
    throw new ValidationError("ต้องระบุเหตุผล เพื่อให้ตรวจย้อนหลังได้ว่าแก้เพราะอะไร");
  }

  const digits = parseDigits(input.digits);
  const resultDigits = parseOptionalResultDigits(input.resultDigits);
  const payoutRate = parsePayoutRate(input.payoutRate);
  const maxStakePerItem = parseOptionalLimit(input.maxStakePerItem);

  // กันการตั้งค่าที่ทำให้รางวัลนั้นไม่มีทางถูกได้เลย หรือลงผลไม่ได้
  const shapeProblem = validatePrizeShape({ digits, resultDigits, matchRule: input.matchRule });
  if (shapeProblem) throw new ValidationError(shapeProblem);

  const existing = await prisma.prizeType.findFirst({
    where: { id: prizeTypeId, ...orgScope(actor) },
    select: {
      id: true,
      code: true,
      lotteryType: true,
      name: true,
      digits: true,
      resultDigits: true,
      matchRule: true,
      payoutRate: true,
      maxStakePerItem: true,
      isActive: true,
      updatedAt: true,
    },
  });
  if (!existing) throw new NotFoundError("ไม่พบประเภทรางวัล");
  if (existing.lotteryType === "LAO_SET" && input.isActive && !isSupportedLaoSetPrizeCode(existing.code)) {
    throw new ValidationError("หวยลาวชุดเปิดรับเป็นเลขชุด 4 หลักเพียงประเภทเดียว ระบบลุ้น 8 รางวัลให้อัตโนมัติ");
  }

  // batch เดียว (Phase 3): prize_types ไม่มี writeToken จึงจองด้วย updatedAt ที่อ่านมา ค่าเดิมใน audit
  // จึงเป็นค่าก่อนแก้จริง ถ้ามีคนแก้ตัดหน้า แถวไม่ถูกเขียนและ guard ย้อนทั้ง batch (ไม่มี audit ที่ before ผิด)
  const now = new Date();
  const payoutRateE4 = toRateE4(payoutRate);
  const maxStakeSatang = toSatangOrNull(maxStakePerItem);
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("prize_types")}
           SET "name" = ${name}, "digits" = CAST(${digits} AS INTEGER), "resultDigits" = CAST(${resultDigits} AS INTEGER),
               "matchRule" = ${enumLiteral(MatchRule, input.matchRule)}, "payoutRate" = CAST(${payoutRateE4} AS BIGINT),
               "maxStakePerItem" = CAST(${maxStakeSatang} AS BIGINT), "isActive" = ${input.isActive}, "updatedAt" = ${now}
         WHERE "id" = ${existing.id} AND "updatedAt" = ${existing.updatedAt}`),
      guard("prize-type-updated", Prisma.sql`
        EXISTS (SELECT 1 FROM ${table("prize_types")} WHERE "id" = ${existing.id} AND "updatedAt" = ${now} AND "payoutRate" = CAST(${payoutRateE4} AS BIGINT))`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "PrizeType",
        entityId: existing.id,
        before: {
          name: existing.name,
          digits: existing.digits,
          resultDigits: existing.resultDigits,
          matchRule: existing.matchRule,
          payoutRate: rateDecimal(existing.payoutRate).toFixed(4),
          maxStakePerItem: moneyDecimalOrNull(existing.maxStakePerItem)?.toFixed(2) ?? null,
          isActive: existing.isActive,
        },
        after: {
          name,
          digits,
          resultDigits,
          matchRule: input.matchRule,
          payoutRate: payoutRate.toFixed(4),
          maxStakePerItem: maxStakePerItem?.toFixed(2) ?? null,
          isActive: input.isActive,
        },
        reason: trimmedReason,
      }, now),
    ]);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.prizeType.findUnique({
      where: { id: existing.id },
      select: { name: true, digits: true, resultDigits: true, matchRule: true, payoutRate: true, maxStakePerItem: true, isActive: true },
    });
    if (!current) throw new NotFoundError("ไม่พบประเภทรางวัล");
    // คำขอซ้ำที่อีกคำขอบันทึกค่าเดียวกันไปแล้ว ผลเหมือนบันทึกสำเร็จ
    const sameAsRequested = current.name === name && current.digits === digits && current.resultDigits === resultDigits
      && current.matchRule === input.matchRule && current.payoutRate === payoutRateE4
      && current.maxStakePerItem === maxStakeSatang && current.isActive === input.isActive;
    if (sameAsRequested) return;
    throw new ConflictError("ประเภทรางวัลนี้ถูกแก้พร้อมกัน กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง");
  }
}
