import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { orgScope, type Actor } from "@/lib/auth/context";
import { drawDisplayName } from "@/lib/bills/betting";
import { NotFoundError } from "@/lib/errors";
import { groupReportDraws, isLaoLottery, type LogicalReportDraw } from "@/lib/reports/draw-groups";

/**
 * งวดหวยลาวหนึ่งงวดที่ผู้ใช้เห็น เก็บเป็นสองแถวในตาราง draws (เลข 2-3 ตัว กับแบบชุด) ที่มี laoFamilyId เดียวกัน
 * หน้าจอ การลบ และไฟล์ส่งออกต้องทำกับทั้งคู่เสมอ
 */

/** ชื่องวดเดียวของทั้งคู่ เช่น "หวยลาว 18 พฤศจิกายน 2569" */
export function familyDrawName(names: readonly string[]): string {
  return [...new Set(names.map(drawDisplayName))].join(" + ");
}

/** ชื่อเรียกแต่ละฝั่งของหวยลาว ใช้เฉพาะจุดที่ต้องแยกกันจริง เช่น เพดานต่อเลขและผลรางวัล */
export const laoSideLabel = (lotteryType: string) => lotteryType === "LAO_SET" ? "แบบชุด" : "เลข 2-3 ตัว";

/** id ของทุกแถวที่เป็นงวดเดียวกันกับ drawId เรียงเลข 2-3 ตัวก่อนแบบชุด งวดที่ไม่มีคู่ได้ตัวเอง */
export async function drawFamilyIds(actor: Actor, drawId: string): Promise<string[]> {
  const selected = await prisma.draw.findFirst({
    where: { id: drawId, ...orgScope(actor) },
    select: { id: true, lotteryType: true, laoFamilyId: true },
  });
  if (!selected) throw new NotFoundError("ไม่พบงวด");
  if (!isLaoLottery(selected.lotteryType) || !selected.laoFamilyId) return [selected.id];
  const members = await prisma.draw.findMany({
    where: { ...orgScope(actor), laoFamilyId: selected.laoFamilyId, lotteryType: { in: ["LAO", "LAO_SET"] } },
    select: { id: true, lotteryType: true },
  });
  return members
    .sort((a, b) => Number(a.lotteryType === "LAO_SET") - Number(b.lotteryType === "LAO_SET") || a.id.localeCompare(b.id))
    .map((draw) => draw.id);
}

/** เหมือน drawFamilyIds แต่งวดที่ไม่มีอยู่ได้ id เดิมกลับไป ตัวกรองรายงานจึงไม่พบรายการแทนการแจ้งข้อผิดพลาด */
export async function drawFilterIds(actor: Actor, drawId: string): Promise<string[]> {
  try {
    return await drawFamilyIds(actor, drawId);
  } catch (error) {
    if (error instanceof NotFoundError) return [drawId];
    throw error;
  }
}

type MergeableDraw = {
  id: string;
  name: string;
  lotteryType: string;
  laoFamilyId: string | null;
  status: string;
  opensAt: Date;
  cutoffAt: Date;
  lockedAt: Date | null;
  settlements: { status: string }[];
  slipCount: number;
  _count: { bills: number; results: number };
};

const STATUS_ORDER = ["OPEN", "LOCKED", "RESULT_PENDING", "SETTLED", "CLOSED"];
/** ยิ่งน้อยยิ่งยังมีงานค้าง งวดที่รวมแล้วใช้สถานะของฝั่งที่ยังไปไม่ถึงปลายทาง */
const progress = (status: string) => {
  const index = STATUS_ORDER.indexOf(status);
  return index === -1 ? STATUS_ORDER.length : index;
};

export type MergedDraw<T> = T & { memberIds: string[]; billCount: number };

/**
 * รวมสองฝั่งของงวดหวยลาวเป็นแถวเดียว ลำดับเดิมคงไว้ตามแถวแรกของแต่ละงวด
 * แถวตัวแทนคือฝั่งที่ยังมีงานค้าง ปุ่มปิดรับ เปิดรับ และกรอกผลจึงทำงานกับงวดที่ถูกต้อง
 */
export function mergeLaoDraws<T extends MergeableDraw>(draws: readonly T[]): MergedDraw<T>[] {
  const groups = new Map<string, T[]>();
  for (const draw of draws) {
    const key = isLaoLottery(draw.lotteryType) && draw.laoFamilyId ? `lao:${draw.laoFamilyId}` : draw.id;
    groups.set(key, [...(groups.get(key) ?? []), draw]);
  }
  return [...groups.values()].map((members) => {
    const lead = [...members].sort((a, b) => progress(a.status) - progress(b.status) || Number(a.lotteryType === "LAO_SET") - Number(b.lotteryType === "LAO_SET"))[0]!;
    return {
      ...lead,
      name: familyDrawName([lead.name]),
      memberIds: members.map((draw) => draw.id),
      settlements: members.flatMap((draw) => draw.settlements),
      // slipCount ของทุกแถวในคู่เป็นจำนวนบิลของทั้งงวดอยู่แล้ว ไม่บวกกัน บิลที่มีทั้งสองฝั่งจึงนับใบเดียว
      billCount: Math.max(...members.map((draw) => draw.slipCount)),
      _count: { bills: members.reduce((sum, draw) => sum + draw._count.bills, 0), results: members.reduce((sum, draw) => sum + draw._count.results, 0) },
    };
  });
}

/** จำนวนงวดที่ผู้ใช้เห็น สองฝั่งของหวยลาวนับเป็นหนึ่งงวด */
export async function countVisibleDraws(where: Prisma.DrawWhereInput): Promise<number> {
  const rows = await prisma.draw.findMany({ where, select: { id: true, laoFamilyId: true } });
  return new Set(rows.map((draw) => draw.laoFamilyId ?? draw.id)).size;
}

export const VISIBLE_DRAW_SELECT = { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true } as const;
type VisibleDrawRow = Prisma.DrawGetPayload<{ select: typeof VISIBLE_DRAW_SELECT }>;

/**
 * รวมแถวที่หามาได้เป็นงวดที่ผู้ใช้เห็น เรียงล่าสุดก่อน
 * เติมฝั่งของหวยลาวที่ไม่ติดมากับเงื่อนไขให้ครบคู่ id ตัวแทนและยอดของงวดจึงเหมือนกันทุกหน้า
 */
export async function visibleDraws(organizationId: string, found: readonly VisibleDrawRow[]): Promise<LogicalReportDraw[]> {
  const families = [...new Set(found.flatMap((draw) => draw.laoFamilyId ?? []))];
  const siblings = families.length
    ? await prisma.draw.findMany({ where: { organizationId, laoFamilyId: { in: families } }, select: VISIBLE_DRAW_SELECT })
    : [];
  return groupReportDraws([...new Map([...found, ...siblings].map((draw) => [draw.id, draw])).values()]);
}

/** งวดล่าสุดตามจำนวนที่ผู้ใช้เห็น หวยลาวหนึ่งงวดมีสองแถวจึงดึงเผื่อไว้สองเท่า */
export async function recentVisibleDraws(organizationId: string, take: number, where: Prisma.DrawWhereInput = {}): Promise<LogicalReportDraw[]> {
  const found = await prisma.draw.findMany({
    where: { AND: [where, { organizationId }] },
    orderBy: [{ cutoffAt: "desc" }, { id: "desc" }],
    take: take * 2,
    select: VISIBLE_DRAW_SELECT,
  });
  return (await visibleDraws(organizationId, found)).slice(0, take);
}
