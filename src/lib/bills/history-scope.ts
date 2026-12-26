import type { DrawStatus, LotteryType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { orgScope, type Actor } from "@/lib/auth/context";
import { groupReportDraws, reportCategoryLabel, type LogicalReportDraw } from "@/lib/reports/draw-groups";
import { drawDateLabel } from "./betting";
import { drawWhereOf, pickCurrentDraw, scopeOfDraw } from "./draw-scope";
import type { DrawScope, ParsedHistoryFilter } from "./history-filter";

const DRAW_SELECT = { id: true, name: true, drawDate: true, status: true, opensAt: true, cutoffAt: true, lotteryType: true, laoFamilyId: true } as const;

export type ScopeDraw = { id: string; name: string; drawDate: Date | null; status: DrawStatus; opensAt: Date; cutoffAt: Date; lotteryType: LotteryType; laoFamilyId: string | null };

/** งวดที่ผู้ใช้เห็น งวดหวยลาวหนึ่งงวดรวมงวดจริงทั้งคู่ไว้ใน memberIds */
type LogicalScopeDraw = ScopeDraw & Pick<LogicalReportDraw, "category" | "memberIds">;

/** จำนวนงวดในช่องเลือกงวด */
const OPTION_LIMIT = 24;

export type ResolvedHistoryScope = {
  scope: DrawScope;
  /** งวดที่ใช้กรองจริง: งวดที่ผู้ใช้เลือก หรืองวดที่เปิดรับอยู่ของขอบเขตปัจจุบัน; "" = ไม่จำกัดงวดเดียว */
  drawId: string;
  /** งวดจริงทั้งหมดของงวดที่เลือก (งวดหวยลาวมีสองงวดคู่กัน); undefined = ไม่ได้เจาะจงงวด */
  drawIds: string[] | undefined;
  /** เงื่อนไขงวดเมื่อไม่ได้เลือกงวดเดียว */
  drawWhere: Prisma.DrawWhereInput | undefined;
  /** งวดที่แสดงป้ายบนหัวหน้า */
  focusDraw: ScopeDraw | null;
  /** ตัวเลือกในช่องงวดตามขอบเขต (เฉพาะประเภทหวยที่เลือก) */
  drawOptions: { value: string; label: string; lotteryType: LotteryType }[];
  /** ขอบเขตงวดปัจจุบันแต่ไม่มีงวดที่ค้างอยู่เลย (ของประเภทหวยที่เลือก) */
  noCurrentDraw: boolean;
};

function lotteryWhere(lotteryType: ParsedHistoryFilter["lotteryType"]): Prisma.DrawWhereInput {
  if (lotteryType === "LAO_COMBINED") return { lotteryType: { in: ["LAO", "LAO_SET"] } };
  return lotteryType ? { lotteryType } : {};
}

/** รวมคู่งวดหวยลาวเป็นงวดเดียว โดยคงลำดับเดิมของรายการที่ส่งมา */
function toLogicalDraws(draws: readonly ScopeDraw[]): LogicalScopeDraw[] {
  const order = new Map(draws.map((draw, index) => [draw.id, index]));
  const firstIndex = (draw: LogicalReportDraw) => Math.min(...draw.memberIds.map((id) => order.get(id)!));
  const byId = new Map(draws.map((draw) => [draw.id, draw]));
  return groupReportDraws(draws)
    .sort((a, b) => firstIndex(a) - firstIndex(b))
    .map((draw) => ({ ...byId.get(draw.id)!, category: draw.category, memberIds: draw.memberIds }));
}

/** ตัวเลือกช่องงวด: งวดเปิดรับเรียงตามปิดรับก่อน งวดอื่นเรียงล่าสุดก่อน */
async function drawsForScope(actor: Actor, scope: DrawScope, now: Date, lotteryType?: ParsedHistoryFilter["lotteryType"]): Promise<LogicalScopeDraw[]> {
  const draws = await prisma.draw.findMany({
    where: { ...orgScope(actor), ...drawWhereOf(scope, now), ...lotteryWhere(lotteryType) },
    orderBy: { cutoffAt: scope === "current" ? "asc" : "desc" },
    // งวดหวยลาวหนึ่งงวดเก็บเป็นสองแถว จึงดึงเผื่อเท่าตัวแล้วค่อยตัดหลังรวม
    take: OPTION_LIMIT * 2,
    select: DRAW_SELECT,
  });
  return toLogicalDraws(draws).slice(0, OPTION_LIMIT);
}

/** งวดที่เลือกพร้อมคู่งวดหวยลาว ลิงก์ที่ชี้งวดเดียวของคู่จึงเห็นบิลหวยลาวครบทั้งงวด */
async function selectDraws(actor: Actor, ids: string[]): Promise<LogicalScopeDraw[]> {
  const selected = await prisma.draw.findMany({ where: { ...orgScope(actor), id: { in: ids } }, orderBy: { cutoffAt: "desc" }, select: DRAW_SELECT });
  const families = [...new Set(selected.flatMap((draw) => draw.laoFamilyId ? [draw.laoFamilyId] : []))];
  const siblings = families.length === 0 ? [] : await prisma.draw.findMany({
    where: { ...orgScope(actor), laoFamilyId: { in: families }, id: { notIn: selected.map((draw) => draw.id) } },
    select: DRAW_SELECT,
  });
  return toLogicalDraws([...selected, ...siblings]);
}

/** ดูทุกประเภทหวยอยู่: เติมชื่อประเภทหน้าวันที่ ไม่ให้งวดวันเดียวกันของคนละหวยสับสน */
function toOptions(draws: LogicalScopeDraw[], withLottery: boolean) {
  return draws.map((draw) => ({
    value: draw.id,
    label: withLottery ? `${reportCategoryLabel(draw.category)} · งวด ${drawDateLabel(draw)}` : `งวด ${drawDateLabel(draw)}`,
    lotteryType: draw.lotteryType,
  }));
}

/** เติมงวดที่เลือกไว้ท้ายตัวเลือก เมื่องวดนั้นไม่อยู่ในรายการของขอบเขตนี้ */
function withSelected(draws: LogicalScopeDraw[], selected: LogicalScopeDraw[]) {
  return [...draws, ...selected.filter((draw) => !draws.some((item) => item.id === draw.id))];
}

/**
 * แปลงตัวกรองของหน้าประวัติเป็นเงื่อนไขงวดที่ใช้จริง
 *
 * - เลือกงวดเอง: ใช้งวดนั้น และขอบเขตตามงวด (ยกเว้นอยู่ในโหมดทุกงวด)
 * - งวดปัจจุบัน (ค่าเริ่มต้น): เลือกประเภทหวยแล้ว = งวดของประเภทนั้นที่ปิดรับเร็วที่สุด
 *   ดูทุกประเภท = ทุกงวดปัจจุบันของทุกประเภทหวยพร้อมกัน
 * - งวดย้อนหลัง / ทุกงวด: ทุกงวดในขอบเขตนั้น
 */
export async function resolveHistoryScope(actor: Actor, filter: ParsedHistoryFilter, now = new Date()): Promise<ResolvedHistoryScope> {
  const lotteryType = filter.lotteryType;
  const withLottery = !lotteryType;
  if (filter.drawIds.length > 0) {
    const [selected, draws] = await Promise.all([selectDraws(actor, filter.drawIds), drawsForScope(actor, "all", now, lotteryType)]);
    const single = selected.length === 1 ? selected[0]! : null;
    return {
      scope: "all",
      drawId: single?.id ?? "",
      drawIds: selected.flatMap((draw) => draw.memberIds),
      drawWhere: undefined,
      focusDraw: single,
      drawOptions: toOptions(withSelected(draws, selected), withLottery),
      noCurrentDraw: false,
    };
  }
  if (filter.drawId) {
    const [draw] = await selectDraws(actor, [filter.drawId]);
    if (draw) {
      const scope: DrawScope = filter.scope === "all" ? "all" : scopeOfDraw(draw, now);
      const draws = await drawsForScope(actor, scope, now, lotteryType);
      return { scope, drawId: draw.id, drawIds: draw.memberIds, drawWhere: undefined, focusDraw: draw, drawOptions: toOptions(withSelected(draws, [draw]), withLottery), noCurrentDraw: false };
    }
    // งวดที่ไม่มีอยู่หรือไม่ใช่ขององค์กรนี้: ไม่มีงวดให้ดู จึงไม่พบรายการ
    const draws = await drawsForScope(actor, filter.scope, now, lotteryType);
    return { scope: filter.scope, drawId: filter.drawId, drawIds: [], drawWhere: undefined, focusDraw: null, drawOptions: toOptions(draws, withLottery), noCurrentDraw: false };
  }

  const draws = await drawsForScope(actor, filter.scope, now, lotteryType);
  // ปักงวดเดียวเฉพาะตอนเลือกประเภทหวยแล้ว ถ้าดูทุกประเภทให้เห็นบิลงวดปัจจุบันของทุกประเภทพร้อมกัน
  const focusDraw = filter.scope === "current" && lotteryType ? pickCurrentDraw(draws, now) : null;
  const noCurrentDraw = filter.scope === "current" && (lotteryType ? !focusDraw : draws.length === 0);
  return {
    scope: filter.scope,
    drawId: focusDraw?.id ?? "",
    drawIds: focusDraw?.memberIds,
    drawWhere: drawWhereOf(filter.scope, now),
    focusDraw,
    drawOptions: toOptions(draws, withLottery),
    noCurrentDraw,
  };
}
