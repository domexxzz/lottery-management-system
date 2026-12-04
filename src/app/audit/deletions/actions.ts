"use server";

import { revalidatePath } from "next/cache";
import { requireActor } from "@/lib/auth/context";
import { restoreDeletedBill } from "@/lib/bills/service";
import { AppError } from "@/lib/errors";

export type RestoreState = { error: string | null; restored?: boolean };

export async function restoreDeletedBillAction(_state: RestoreState, formData: FormData): Promise<RestoreState> {
  const actor = await requireActor();
  const billId = String(formData.get("billId") ?? "");
  if (!billId) return { error: "ไม่พบรหัสบิล" };
  try {
    await restoreDeletedBill(actor, billId);
  } catch (error) {
    if (error instanceof AppError) return { error: error.message };
    throw error;
  }
  revalidatePath("/audit/deletions");
  revalidatePath("/bills");
  revalidatePath("/reports");
  return { error: null, restored: true };
}
