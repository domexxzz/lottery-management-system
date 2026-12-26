"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orgScope, requireActor } from "@/lib/auth/context";
import { countDrawSlips, createDraw, deleteDrawPermanently, lockDrawManually, reopenDrawManually, updateThaiDrawSchedule } from "@/lib/draws/service";
import { createLaoDraws } from "@/lib/lao/service";
import { AppError, ValidationError } from "@/lib/errors";
import { addRestriction } from "@/lib/draws/restrictions";
import { prisma } from "@/lib/db";
import type { LotteryType } from "@prisma/client";

export type ActionState = { error: string | null; message: string | null };

const CreateSchema = z.object({
  drawDate: z.string().min(1, "กรุณาเลือกงวด"),
  opensAt: z.string().min(1, "กรุณาระบุเวลาเปิดรับ"),
  cutoffAt: z.string().min(1, "กรุณาระบุเวลาปิดรับ"),
});

const CreationRestrictionSchema = z.object({
  prizeTypeId: z.string().min(1, "กรุณาเลือกประเภทรางวัล"),
  number: z.string().regex(/^\d{1,6}$/, "เลขอั้น/เลขเต็มไม่ถูกต้อง"),
  kind: z.enum(["REDUCED_RATE", "CLOSED"]),
});

type CreationRestriction = z.infer<typeof CreationRestrictionSchema>;

function readCreationRestrictions(formData: FormData): { data: CreationRestriction[]; error: string | null } {
  try {
    const raw = JSON.parse(String(formData.get("restrictions") ?? "[]"));
    const parsed = CreationRestrictionSchema.array().max(500, "ตั้งเลขอั้น/เลขเต็มได้ไม่เกิน 500 รายการต่อครั้ง").safeParse(raw);
    if (!parsed.success) return { data: [], error: parsed.error.issues[0]?.message ?? "ข้อมูลเลขอั้น/เลขเต็มไม่ถูกต้อง" };
    return { data: parsed.data, error: null };
  } catch {
    return { data: [], error: "ข้อมูลเลขอั้น/เลขเต็มไม่ถูกต้อง" };
  }
}

async function validateCreationRestrictions(
  actor: Awaited<ReturnType<typeof requireActor>>,
  restrictions: CreationRestriction[],
  allowedLotteryTypes: LotteryType[],
) {
  const ids = Array.from(new Set(restrictions.map((row) => row.prizeTypeId)));
  if (ids.length === 0) return new Map<string, { lotteryType: LotteryType }>();
  const prizeTypes = await prisma.prizeType.findMany({
    where: { ...orgScope(actor), id: { in: ids }, isActive: true, lotteryType: { in: allowedLotteryTypes } },
    select: { id: true, lotteryType: true, digits: true, name: true },
  });
  const byId = new Map(prizeTypes.map((row) => [row.id, row]));
  for (const restriction of restrictions) {
    const prizeType = byId.get(restriction.prizeTypeId);
    if (!prizeType) throw new ValidationError("ไม่พบประเภทรางวัลที่เลือก หรือประเภทหวยไม่ตรงกับงวด");
    if (restriction.number.length !== prizeType.digits) throw new ValidationError(`${prizeType.name} ต้องเป็นตัวเลข ${prizeType.digits} หลัก`);
  }
  return byId;
}

export async function createDrawAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();

  const parsed = CreateSchema.safeParse({
    drawDate: formData.get("drawDate"),
    opensAt: formData.get("opensAt"),
    cutoffAt: formData.get("cutoffAt"),
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง", message: null };
  }
  const restrictions = readCreationRestrictions(formData);
  if (restrictions.error) return { error: restrictions.error, message: null };

  try {
    await validateCreationRestrictions(actor, restrictions.data, ["THAI_GOVERNMENT"]);
    const outcome = await createDraw(actor, parsed.data);
    for (const restriction of restrictions.data) {
      await addRestriction(actor, { drawId: outcome.drawId, ...restriction });
    }
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    return {
      error: null,
      message: outcome.duplicate ? "สร้างงวดซ้ำแล้ว ระบบเก็บเป็นคนละงวด" : "สร้างงวดแล้ว",
    };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }

}

export async function lockDrawAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const drawId = String(formData.get("drawId") ?? "");

  try {
    const outcome = await lockDrawManually(actor, drawId);
    const slips = await countDrawSlips(actor, drawId, "LOCKED");
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    return {
      error: null,
      message: `ปิดงวด "${outcome.drawName}" แล้ว · ล็อกบิล ${slips} ใบ · ยกเลิกร่างค้าง ${outcome.draftsCancelled} ใบ`,
    };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }
}

/** แก้วันออกผลและเวลาเปิด/ปิดรับของงวดหวยรัฐบาลที่ยังเปิดรับ */
export async function updateDrawScheduleAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const parsed = CreateSchema.extend({ drawId: z.string().min(1, "ไม่พบงวด") }).safeParse({
    drawId: formData.get("drawId"),
    drawDate: formData.get("drawDate"),
    opensAt: formData.get("opensAt"),
    cutoffAt: formData.get("cutoffAt"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง", message: null };

  try {
    const { drawId, ...input } = parsed.data;
    const outcome = await updateThaiDrawSchedule(actor, drawId, input);
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    revalidatePath(`/draws/${drawId}`);
    revalidatePath("/bills");
    revalidatePath("/bills/new");
    return { error: null, message: `บันทึกวันและเวลาของ "${outcome.drawName}" แล้ว` };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }
}

export async function reopenDrawAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const parsed = z.object({
    drawId: z.string().min(1, "ไม่พบงวด"),
    cutoffAt: z.string().min(1, "กรุณาระบุเวลาปิดรับใหม่"),
  }).safeParse({
    drawId: formData.get("drawId"),
    cutoffAt: formData.get("cutoffAt"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง", message: null };

  try {
    const outcome = await reopenDrawManually(actor, parsed.data.drawId, parsed.data.cutoffAt);
    const slips = await countDrawSlips(actor, parsed.data.drawId, "CONFIRMED");
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    revalidatePath(`/draws/${parsed.data.drawId}`);
    revalidatePath("/bills");
    revalidatePath("/bills/new");
    return {
      error: null,
      message: `เปิดรับ "${outcome.drawName}" อีกครั้งแล้ว · คืนสถานะบิล ${slips} ใบ`,
    };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }
}

export async function deleteDrawAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await requireActor();
  const drawId = String(formData.get("drawId") ?? "");

  try {
    const outcome = await deleteDrawPermanently(actor, drawId);
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    revalidatePath("/bills");
    revalidatePath("/reports");
    return {
      error: null,
      message: `ลบงวด “${outcome.drawName}” และบิล ${outcome.slipsDeleted} ใบแล้ว`,
    };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }
}

/** สร้างงวดหวยลาวของวันที่เลือก ปกติเปิดรับทั้งเลข 2-3 ตัวและแบบชุด */
export async function createLaoDrawAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await requireActor();
  const lotteryTypes = formData.getAll("lotteryType").map(String).filter((value): value is "LAO" | "LAO_SET" => value === "LAO" || value === "LAO_SET");
  const restrictions = readCreationRestrictions(formData);
  if (restrictions.error) return { error: restrictions.error, message: null };
  try {
    const prizeTypes = await validateCreationRestrictions(actor, restrictions.data, lotteryTypes);
    const { drawIds, duplicates } = await createLaoDraws(actor, {
      drawDate: String(formData.get("drawDate") ?? ""),
      opensAt: String(formData.get("opensAt") ?? ""),
      cutoffAt: String(formData.get("cutoffAt") ?? ""),
      resultAt: String(formData.get("resultAt") ?? "") || undefined,
      lotteryTypes,
    });
    const drawByLotteryType = new Map(lotteryTypes.map((lotteryType, index) => [lotteryType, drawIds[index]]));
    for (const restriction of restrictions.data) {
      const lotteryType = prizeTypes.get(restriction.prizeTypeId)?.lotteryType;
      const drawId = lotteryType ? drawByLotteryType.get(lotteryType as "LAO" | "LAO_SET") : undefined;
      if (!drawId) throw new ValidationError("ไม่พบงวดสำหรับเลขอั้น/เลขเต็มที่เลือก");
      await addRestriction(actor, { drawId, ...restriction });
    }
    revalidatePath("/draws");
    revalidatePath("/draws/all");
    revalidatePath("/bills/new");
    return {
      error: null,
      message: duplicates.length > 0
        ? "สร้างงวดซ้ำแล้ว (หวยลาวของวันนี้มีอยู่แล้ว ระบบเก็บเป็นคนละงวด)"
        : "สร้างงวดหวยลาวแล้ว",
    };
  } catch (error) {
    if (error instanceof AppError) return { error: error.message, message: null };
    throw error;
  }
}
