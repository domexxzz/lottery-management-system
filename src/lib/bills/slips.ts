import type { Prisma, BillStatus, LotteryType } from "@prisma/client";
import type { Actor } from "@/lib/auth/context";
import { withItemCounts } from "@/lib/bills/item-counts";
import { getBill } from "@/lib/bills/service";
import { prisma } from "@/lib/db";

/*
 * บิลเดียวหลายประเภทหวยเก็บเป็นบิลย่อยงวดละแถว (ดู slipId ใน schema.prisma) แต่ผู้ใช้เห็นเป็นใบเดียว
 *
 * หน้าที่ดึง prisma.bill มาแสดงตรง ๆ จะโชว์บิลใบเดียวเป็นหลายใบ (เลขบิลซ้ำกัน ยอดแยกกัน)
 * หน้าที่แสดงหรือนับ "บิล" ให้ผู้ใช้ดูต้องผ่านไฟล์นี้หรือ listBetBills ส่วนยอดเงินต่องวด
 * (settlement ค่าคอม เพดานเลข) ยังคิดจากบิลย่อยต่องวดเหมือนเดิม
 */

/** หน้าสร้างบิลเลือกได้ประเภทละหนึ่งงวด บิลใบหนึ่งจึงมีไม่เกินจำนวนประเภทหวย */
const MAX_PARTS = 3;
const TYPE_ORDER: Record<LotteryType, number> = { THAI_GOVERNMENT: 0, LAO: 1, LAO_SET: 2 };
/** สถานะของทั้งใบคือส่วนที่ยังคืบหน้าน้อยที่สุด นับเป็นยกเลิกเมื่อทุกส่วนถูกยกเลิก */
const STATUS_ORDER: readonly BillStatus[] = ["DRAFT", "CONFIRMED", "LOCKED", "SETTLED", "CANCELLED"];

export function slipStatus(parts: readonly { status: BillStatus }[]): BillStatus {
  return STATUS_ORDER.find((status) => parts.some((part) => part.status === status)) ?? "CANCELLED";
}

/** ส่วนที่นำมาคิดยอดและแสดง: ตัดส่วนที่ยกเลิกออก ถ้ายกเลิกทั้งใบให้แสดงทั้งหมด */
export function visibleSlipParts<T extends { status: BillStatus }>(parts: readonly T[]): T[] {
  const active = parts.filter((part) => part.status !== "CANCELLED");
  return active.length > 0 ? active : [...parts];
}

/** เรียงส่วนของบิล: หวยรัฐบาล หวยลาว แล้วแบบชุดของหวยลาว */
export function byLotteryType(left: { draw: { lotteryType: LotteryType }; createdAt: Date }, right: { draw: { lotteryType: LotteryType }; createdAt: Date }): number {
  return TYPE_ORDER[left.draw.lotteryType] - TYPE_ORDER[right.draw.lotteryType] || left.createdAt.getTime() - right.createdAt.getTime();
}

const SLIP_PART_SELECT = {
  id: true, slipId: true, drawSequence: true, title: true, status: true, totalStake: true, totalPayout: true, createdAt: true,
  agent: { select: { id: true, code: true, name: true } },
  draw: { select: { id: true, name: true, lotteryType: true } },
} satisfies Prisma.BillSelect;

/**
 * บิลล่าสุดแบบหนึ่งแถวต่อหนึ่งใบ
 *
 * where เลือกว่าใบไหนเข้าเงื่อนไข (ตรงแค่ส่วนเดียวก็พอ) แล้วแสดงทั้งใบ เหมือนหน้ารายการบิล
 */
export async function recentSlips(organizationId: string, where: Prisma.BillWhereInput, take: number) {
  const matched = await prisma.bill.findMany({
    where: { AND: [where, { organizationId }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take * MAX_PARTS,
    select: { id: true, slipId: true },
  });
  const ids = [...new Set(matched.map((bill) => bill.slipId ?? bill.id))].slice(0, take);
  if (ids.length === 0) return [];

  const rows = await withItemCounts(prisma.bill.findMany({
    where: { organizationId, OR: [{ id: { in: ids } }, { slipId: { in: ids } }] },
    select: SLIP_PART_SELECT,
  }));
  const bySlip = new Map<string, typeof rows>();
  for (const row of rows) {
    const id = row.slipId ?? row.id;
    bySlip.set(id, [...(bySlip.get(id) ?? []), row]);
  }
  return ids.flatMap((id) => {
    const parts = bySlip.get(id)?.sort(byLotteryType);
    if (!parts) return [];
    const primary = parts.find((part) => part.id === id) ?? parts[0]!;
    const visible = visibleSlipParts(parts);
    return [{
      ...primary,
      id,
      status: slipStatus(parts),
      totalStake: visible.reduce((sum, part) => sum + part.totalStake, 0n),
      totalPayout: visible.reduce((sum, part) => sum + part.totalPayout, 0n),
      _count: { items: visible.reduce((sum, part) => sum + part._count.items, 0) },
      parts: visible,
    }];
  });
}

/** รายละเอียดทุกส่วนของบิลใบเดียวกัน เรียงไทย ลาว ลาวชุด ส่ง id ของส่วนไหนมาก็ได้ */
export async function getSlipBills(actor: Actor, billId: string) {
  const bill = await getBill(actor, billId);
  const primaryId = bill.slipId ?? bill.id;
  const others = await prisma.bill.findMany({
    where: { organizationId: actor.organizationId, agentId: bill.agentId, OR: [{ id: primaryId }, { slipId: primaryId }], NOT: { id: bill.id } },
    select: { id: true },
  });
  const parts = [bill, ...await Promise.all(others.map((part) => getBill(actor, part.id)))];
  return { primaryId, parts: parts.sort(byLotteryType) };
}
