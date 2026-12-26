import { redirect } from "next/navigation";
import type { LotteryType } from "@prisma/client";
import { getActor, orgScope } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db";
import { compactRate, drawDisplayName } from "@/lib/bills/betting";
import { rateDecimal } from "@/lib/money";
import { parseHistoryFilter, type HistoryParams } from "@/lib/bills/history-filter";
import { resolveHistoryScope } from "@/lib/bills/history-scope";
import { fullNumbersByDraw } from "@/lib/draws/number-cap";
import { topNumbersByDigits, type ExposureRow } from "@/lib/draws/number-exposure";
import { groupReportDraws } from "@/lib/reports/draw-groups";
import { AgentBillBoard, TOP_NUMBER_COUNT, type RestrictionAnnouncement } from "./AgentBillBoard";
import "./slip-board.css";

export const dynamic = "force-dynamic";

const ANNOUNCE_DRAW_SELECT = { id: true, name: true, drawDate: true, opensAt: true, cutoffAt: true, numberCap: true, lotteryType: true, laoFamilyId: true, status: true } as const;

/** จำนวนหลักที่หวยแต่ละประเภทเปิดขาย (1 = เลขวิ่ง) */
const SOLD_DIGIT_GROUPS: Record<LotteryType, readonly number[]> = { THAI_GOVERNMENT: [2, 3, 1], LAO: [2, 3], LAO_SET: [4] };

export default async function BillsPage({ searchParams }: { searchParams: Promise<HistoryParams> }) {
  const actor = await getActor();
  if (!actor) redirect("/login");
  if (actor.mustChangePassword) redirect("/change-password");

  const filter = parseHistoryFilter(await searchParams);
  const canSeeAllAgents = can(actor.role, "report.viewAllAgents");

  // ขอบเขตงวด (ค่าเริ่มต้นคืองวดปัจจุบันที่ต้องทำ) และ Agent ที่ยังใช้งานสำหรับตัวกรอง
  const [scope, agents, openDraws] = await Promise.all([
    resolveHistoryScope(actor, filter),
    canSeeAllAgents
      ? prisma.agent.findMany({
          where: { ...orgScope(actor), status: { not: "CLOSED" } },
          orderBy: { code: "asc" },
          select: { id: true, code: true, name: true },
        })
      : Promise.resolve(null),
    prisma.draw.findMany({
      where: {
        ...orgScope(actor),
        status: "OPEN",
        cutoffAt: { gt: new Date() },
        ...(filter.lotteryType === "LAO_COMBINED"
          ? { lotteryType: { in: ["LAO", "LAO_SET"] } }
          : filter.lotteryType ? { lotteryType: filter.lotteryType } : {}),
      },
      orderBy: { cutoffAt: "asc" },
      select: ANNOUNCE_DRAW_SELECT,
    }),
  ]);

  // ประกาศตามประเภทหวยและงวดที่เลือก: เลือกงวดแล้วประกาศเฉพาะงวดนั้น ไม่งั้นทุกงวดที่เปิดรับของประเภทที่เลือก
  const pinnedDrawIds = scope.drawId ? scope.drawIds ?? [] : [];
  const announceDraws = pinnedDrawIds.length > 0
    ? await prisma.draw.findMany({ where: { ...orgScope(actor), id: { in: pinnedDrawIds } }, select: ANNOUNCE_DRAW_SELECT })
    : openDraws;
  const drawIds = announceDraws.map((draw) => draw.id);
  const [restrictedNumbers, fullByDraw, topByDraw] = drawIds.length === 0
    ? [[], new Map(), new Map<string, Map<number, ExposureRow[]>>()]
    : await Promise.all([
        prisma.restrictedNumber.findMany({
          where: { ...orgScope(actor), drawId: { in: drawIds } },
          orderBy: [{ prizeType: { code: "asc" } }, { number: "asc" }],
          select: {
            id: true,
            drawId: true,
            number: true,
            kind: true,
            payoutRate: true,
            prizeType: { select: { name: true, payoutRate: true } },
          },
        }),
        fullNumbersByDraw(prisma, actor.organizationId, announceDraws),
        // เลขที่มีคนซื้อมากที่สุด (รวมทุก Agent) แยกตามจำนวนหลัก คิวรีเดียวต่องวด
        Promise.all(announceDraws.map(async (draw) => [
          draw.id,
          await topNumbersByDigits(prisma, { drawId: draw.id, cap: draw.numberCap, organizationId: actor.organizationId }, TOP_NUMBER_COUNT),
        ] as const)).then((entries) => new Map(entries)),
      ]);

  // เลขอั้นและเลขเต็มแยกกล่อง เลขเต็มรวมทั้งเลขที่ยอดครบเพดานและเลขที่ตั้งปิดไว้เอง
  const announcementByDraw = new Map(announceDraws.map((draw) => {
    const rows = restrictedNumbers.filter((row) => row.drawId === draw.id);
    const autoFull = [...(fullByDraw.get(draw.id) ?? [])]
      .sort((a, b) => a.prizeTypeCode - b.prizeTypeCode || a.number.localeCompare(b.number))
      .map((row) => ({
        id: `cap:${row.prizeTypeId}:${row.number}`,
        number: row.number,
        prizeTypeName: row.prizeTypeName,
      }));
    const fullByNumber = new Map<string, { id: string; number: string; prizeTypeName: string }>();
    for (const entry of [
      ...rows.filter((row) => row.kind === "CLOSED").map((row) => ({ id: row.id, number: row.number, prizeTypeName: row.prizeType.name })),
      ...autoFull,
    ]) if (!fullByNumber.has(entry.number)) fullByNumber.set(entry.number, entry);
    const top = topByDraw.get(draw.id) ?? new Map<number, ExposureRow[]>();
    // กลุ่มที่หวยประเภทนั้นเปิดขายแสดงเสมอแม้ยังไม่มีคนซื้อ กลุ่มอื่นแสดงเมื่อมียอดจริง เลขวิ่ง (1) อยู่ท้ายสุด
    const digitGroups = [...new Set([...SOLD_DIGIT_GROUPS[draw.lotteryType], ...top.keys()])]
      .sort((a, b) => (a === 1 ? 99 : a) - (b === 1 ? 99 : b));
    const announcement: RestrictionAnnouncement = {
      drawId: draw.id,
      drawName: drawDisplayName(draw.name),
      lotteryType: draw.lotteryType,
      open: draw.status === "OPEN" && draw.cutoffAt.getTime() > Date.now(),
      drawDate: draw.drawDate,
      opensAt: draw.opensAt,
      cutoffAt: draw.cutoffAt,
      reduced: rows
        .filter((row) => row.kind === "REDUCED_RATE")
        .map((row) => ({
          id: row.id,
          number: row.number,
          prizeTypeName: row.prizeType.name,
          payoutRate: row.payoutRate ? compactRate(rateDecimal(row.payoutRate)) : "-",
          normalRate: compactRate(rateDecimal(row.prizeType.payoutRate)),
        })),
      full: [...fullByNumber.values()],
      top: digitGroups.map((digits) => ({
        key: String(digits),
        label: digits === 1 ? "เลขวิ่ง" : `${digits} ตัว`,
        rows: (top.get(digits) ?? []).map((row) => ({
          id: `top:${row.prizeTypeId}:${row.number}`,
          number: row.number,
          // หัวกลุ่มบอก "2 ตัว" แล้ว ในแถวเหลือแค่ "บน" "ล่าง" "บนโต๊ด"
          kind: row.prizeTypeName.replace(/^\d ตัว/, "").trim() || row.prizeTypeName,
          used: Number(row.used).toLocaleString("th-TH", { maximumFractionDigits: 2 }),
        })),
      })),
    };
    return [draw.id, announcement] as const;
  }));
  // งวดหวยลาวเก็บเป็นสองงวดคู่กัน ประกาศรวมเป็นกล่องเดียว (2 ตัว 3 ตัว และ 4 ตัวของชุด)
  const announcements = groupReportDraws(announceDraws)
    .sort((a, b) => a.cutoffAt.getTime() - b.cutoffAt.getTime())
    .map((draw): RestrictionAnnouncement => {
      const parts = [draw.id, ...draw.memberIds.filter((id) => id !== draw.id)].map((id) => announcementByDraw.get(id)!);
      return {
        ...parts[0]!,
        open: parts.some((part) => part.open),
        reduced: parts.flatMap((part) => part.reduced),
        full: parts.flatMap((part) => part.full),
        top: parts.flatMap((part) => part.top).sort((a, b) => (a.key === "1" ? 99 : Number(a.key)) - (b.key === "1" ? 99 : Number(b.key))),
      };
    });

  return (
    <main className="workspace-page bills-page slip-board-page">
      <AgentBillBoard
        actor={actor}
        filter={filter}
        scope={scope}
        agents={agents?.map((agent) => ({ value: agent.id, label: `${agent.code} ${agent.name}` })) ?? null}
        announcements={announcements}
      />
    </main>
  );
}
