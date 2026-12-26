import { Prisma, type DrawStatus, type LotteryType } from "@prisma/client";
import { rawRows } from "@/lib/raw-rows";
import { inListSql } from "@/lib/batch";
import { moneyDecimal } from "@/lib/money";
import { drawDisplayName } from "@/lib/bills/betting";
import { drawFamilyKey, drawFamilySql, slipCountsByDraw, slipKeySql } from "@/lib/bills/slip-sql";
import { databaseSchema, prisma } from "@/lib/db";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { bangkokToday } from "./accounting-period";
import { drawDay, inRange, parseDay } from "@/lib/draws/range";
import {
  REPORT_LOTTERIES,
  groupReportDraws,
  isAllReportLotteries,
  normalizeReportLotteries,
  reportCategoryOf,
  type LogicalReportDraw,
  type ReportCategory,
  type ReportLottery,
  type ReportLotteryType,
} from "./draw-groups";

/**
 * รายงานสำหรับ Owner/Admin: ตอบ 2 คำถาม
 * 1) งวดนี้ได้หรือเสีย  2) เงินมาจากไหน ไปไหน
 *
 * ออกแบบให้เร็วแม้ข้อมูลเยอะ:
 * - ดูทีละงวด (ค่าเริ่มต้นคืองวดล่าสุดที่คำนวณแล้ว) ไม่รวมประวัติทั้งหมดทุกครั้งที่เปิดหน้า
 * - ยอดเงินรวมจากตาราง bills (ยอดรวมต่อบิลเก็บไว้แล้ว) และ settlements (แถวเดียวต่อ Agent ต่องวด)
 *   ไม่ต้องไล่รายการแทงทีละรายการ ยกเว้นสรุปประเภทรางวัลซึ่งจำกัดอยู่ในงวดเดียว
 * - แนวโน้มดูแค่ 12 งวดล่าสุด
 *
 * สูตรเดียวกับการคำนวณปิดงวด: กำไร = ยอดขาย − จ่ายรางวัล − ค่าคอม (netOf)
 */

export const TREND_DRAWS = 12;
export const TOP_ROWS = 5;
const PICKER_DRAWS = 24;

const SETTLED: readonly DrawStatus[] = ["SETTLED", "CLOSED"];

type Table = "bills" | "bill_items" | "prize_types" | "settlements" | "agents" | "draws";
function table(name: Table) {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

/** เงื่อนไขกรองบิลตามขอบเขต (อ้าง alias b ของตาราง bills) */
function billScopeSql(actor: Actor, scope: ReportScope) {
  if (scope.kind === "draw") return Prisma.sql`${inListSql(Prisma.sql`b."drawId"`, scope.drawIds)}`;
  if (isAllLotteries(scope.lotteries)) return Prisma.sql`TRUE`;
  return Prisma.sql`b."drawId" IN (
    SELECT d.id FROM ${table("draws")} d
    WHERE d."organizationId" = ${actor.organizationId} AND CAST(d."lotteryType" AS TEXT) IN (${Prisma.join(scope.lotteries)})
  )`;
}

/** งวดที่คำนวณแล้วในขอบเขต "ทุกงวด" ใช้รวมค่าคอมและกำไรของ Agent */
function settledDrawsSql(actor: Actor, lotteries: ReportLottery) {
  return Prisma.sql`SELECT d.id FROM ${table("draws")} d
    WHERE d."organizationId" = ${actor.organizationId}
      AND CAST(d.status AS TEXT) IN ('SETTLED', 'CLOSED')
      ${isAllLotteries(lotteries) ? Prisma.empty : Prisma.sql`AND CAST(d."lotteryType" AS TEXT) IN (${Prisma.join(lotteries)})`}`;
}

/*
 * แปลงเป็น Decimal หน่วยบาท รับได้ทั้งสตางค์ (bigint จาก raw SQL) และบาท
 *
 * raw SQL ไม่หารกลับเป็นบาทให้ เพราะ SQLite ไม่มีทศนิยมแบบ exact จุดแปลง
 * หน่วยจึงอยู่ที่นี่ที่เดียว และ bigint แปลว่าสตางค์เสมอ
 */
const dec = (value: bigint | Prisma.Decimal | string | number | null | undefined) =>
  typeof value === "bigint" ? moneyDecimal(value) : value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value ?? 0);

export type ReportDraw = LogicalReportDraw;

export type DrawMoney = {
  draw: ReportDraw;
  /** คำนวณผลแล้ว ตัวเลขจ่ายรางวัล ค่าคอม และกำไรเชื่อถือได้ */
  settled: boolean;
  billCount: number;
  agentCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
};

export type AgentMoney = {
  agentId: string;
  code: string;
  name: string;
  billCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
};

export type PrizeMoney = {
  code: number;
  name: string;
  itemCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  /** ยอดขายของงวดที่คำนวณแล้ว ใช้หาส่วนที่เหลือหลังจ่ายรางวัลโดยไม่ปนยอดงวดที่ยังไม่ออกผล */
  settledGross: Prisma.Decimal;
  payout: Prisma.Decimal;
};

/** ผลรวมเมื่อเลือก "ทุกงวด" กำไร จ่ายรางวัล และค่าคอม นับเฉพาะงวดที่คำนวณแล้ว */
export type AllDrawsMoney = {
  drawCount: number;
  settledCount: number;
  billCount: number;
  agentCount: number;
  /** ยอดขายทุกงวด รวมงวดที่ยังไม่คำนวณ */
  gross: Prisma.Decimal;
  /** ยอดขายเฉพาะงวดที่คำนวณแล้ว ใช้ในสมการ ยอดขาย − จ่าย − คอม = กำไร ให้ลงตัว */
  settledGross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
  firstDraw: ReportDraw | null;
  lastDraw: ReportDraw | null;
};

export type OwnerReport = {
  draws: ReportDraw[];
  /** งวดที่เลือก null เมื่อดูทุกงวด */
  selected: DrawMoney | null;
  /** ผลรวมทุกงวด มีค่าเมื่อเลือก "ทุกงวด" */
  all: AllDrawsMoney | null;
  previous: DrawMoney | null;
  /** เก่า → ใหม่ จบที่งวดที่เลือก */
  trend: DrawMoney[];
  agents: AgentMoney[];
  agentTotal: number;
  prizes: PrizeMoney[];
  /** ประเภทหวยที่กรองอยู่ เลือกได้หลายประเภท (ครบทุกประเภท = ทุกประเภท) */
  lotteries: ReportLottery;
  /** ยอด 30 วันล่าสุดแยกตามประเภทหวย (แสดงเมื่อดูทุกประเภท) */
  breakdown: LotteryBreakdown[];
  /** ช่วงวันที่ (เวลาไทย) ของ breakdown ใช้ลิงก์ไปสรุปบัญชีช่วงเดียวกัน */
  breakdownRange: { from: string; to: string };
  winners: WinnerSummary;
};

/** ผู้ถูกรางวัลในขอบเขตที่ดู */
export type WinnerSummary = {
  billCount: number;
  itemCount: number;
  customerCount: number;
  payout: Prisma.Decimal;
  /** บิลที่ได้รางวัลมากสุด */
  top: {
    billId: string;
    sequence: number | null;
    customer: string;
    agentCode: string;
    agentName: string;
    drawLabel: string;
    winningItems: number;
    payout: Prisma.Decimal;
  }[];
};

/** ขอบเขตของรายงาน: งวดเดียว หรือทุกงวดของประเภทหวยที่เลือก */
type ReportScope = { kind: "draw"; drawIds: string[] } | { kind: "all"; lotteries: ReportLottery };

/** ค่า draw ใน URL ของ "ทุกงวด" */
export const ALL_DRAWS = "all";

/** ประเภทหวยที่เลือก เรียงตามลำดับมาตรฐานเสมอ ไม่ว่าง (ครบสามประเภท = ทุกประเภท) */
export type { ReportLottery, ReportLotteryType };
export const isAllLotteries = isAllReportLotteries;
export const BREAKDOWN_DAYS = 30;

/**
 * ช่วงของ breakdown: 30 วันล่าสุดรวมวันนี้ (เวลาไทย)
 * นับงวดจากวันออกผลแบบเดียวกับสรุปบัญชี ลิงก์ไปสรุปบัญชีจึงได้ตัวเลขชุดเดียวกัน
 */
export function breakdownRange(now = new Date()): { from: string; to: string } {
  return { from: bangkokToday(new Date(now.getTime() - (BREAKDOWN_DAYS - 1) * 86_400_000)), to: bangkokToday(now) };
}

export type LotteryBreakdown = {
  lotteryType: ReportCategory;
  drawCount: number;
  settledCount: number;
  /** ยอดขายทุกงวดในช่วง */
  gross: Prisma.Decimal;
  /** ยอดขายของงวดที่คำนวณแล้ว ฐานเดียวกับจ่ายรางวัล ค่าคอม และกำไร */
  settledGross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
};

/** ?lottery=LAO หรือ ?lottery=THAI_GOVERNMENT,LAO ค่าว่าง/ผิด = ทุกประเภท */
export function parseReportLottery(raw: string | undefined): ReportLottery {
  return normalizeReportLotteries((raw ?? "").split(","));
}

/** ค่า lottery ใน URL ("" = ทุกประเภท) */
export function reportLotteryParam(lotteries: ReportLottery): string {
  return isAllLotteries(lotteries) ? "" : lotteries.join(",");
}

/** งวดเริ่มต้น: งวดล่าสุดที่คำนวณแล้ว ถ้ายังไม่มีเลยใช้งวดล่าสุด */
export function defaultReportDraw<T extends { status: DrawStatus }>(draws: readonly T[]): T | null {
  return draws.find((draw) => SETTLED.includes(draw.status)) ?? draws[0] ?? null;
}

async function moneyByDraw(actor: Actor, draws: readonly ReportDraw[]): Promise<Map<string, DrawMoney>> {
  if (draws.length === 0) return new Map();
  const ids = [...new Set(draws.flatMap((draw) => draw.memberIds))];
  const [rows, agentPairs, slipsByFamily] = await Promise.all([rawRows<{
    drawId: string;
    gross: bigint | null; payout: bigint | null;
    settlementCount: number; commission: bigint | null; net: bigint | null;
  }>(Prisma.sql`
    WITH bill_agg AS (
      SELECT b."drawId",
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${table("bills")} b
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        AND ${inListSql(Prisma.sql`b."drawId"`, ids)}
      GROUP BY b."drawId"
    ), settlement_agg AS (
      SELECT s."drawId", CAST(COUNT(*) AS INTEGER) AS "settlementCount",
             COALESCE(CAST(SUM(s.commission) AS BIGINT), 0) AS commission,
             COALESCE(CAST(SUM(s.net) AS BIGINT), 0) AS net
      FROM ${table("settlements")} s
      WHERE s."organizationId" = ${actor.organizationId}
        AND ${inListSql(Prisma.sql`s."drawId"`, ids)}
      GROUP BY s."drawId"
    )
    SELECT ba."drawId", ba.gross, ba.payout,
           CAST(COALESCE(sa."settlementCount", 0) AS INTEGER) AS "settlementCount",
           COALESCE(sa.commission, 0) AS commission,
           COALESCE(sa.net, 0) AS net
    FROM bill_agg ba
    LEFT JOIN settlement_agg sa ON sa."drawId" = ba."drawId"
  `, { gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" }), prisma.$queryRaw<{ drawId: string; agentId: string }[]>(Prisma.sql`
    SELECT DISTINCT b."drawId", b."agentId"
    FROM ${table("bills")} b
    WHERE b."organizationId" = ${actor.organizationId}
      AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      AND ${inListSql(Prisma.sql`b."drawId"`, ids)}
  `),
  // นับบิลเป็นใบต่องวดที่ผู้ใช้เห็น บิลที่มีทั้งเลข 2-3 ตัวและแบบชุดของหวยลาวเป็นใบเดียว
  slipCountsByDraw({ organizationId: actor.organizationId, drawIds: ids })]);
  const byId = new Map(rows.map((row) => [row.drawId, row]));
  return new Map(draws.map((draw) => {
    const memberRows = draw.memberIds.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row));
    const settlementCount = memberRows.reduce((sum, row) => sum + row.settlementCount, 0);
    const settled = draw.allSettled && settlementCount > 0;
    const gross = memberRows.reduce((sum, row) => sum.plus(dec(row.gross)), new Prisma.Decimal(0));
    const payout = memberRows.reduce((sum, row) => sum.plus(dec(row.payout)), new Prisma.Decimal(0));
    const commission = settled ? memberRows.reduce((sum, row) => sum.plus(dec(row.commission)), new Prisma.Decimal(0)) : new Prisma.Decimal(0);
    const agentCount = new Set(agentPairs.filter((pair) => draw.memberIds.includes(pair.drawId)).map((pair) => pair.agentId)).size;
    return [draw.id, {
      draw,
      settled,
      billCount: slipsByFamily.get(drawFamilyKey(draw)) ?? 0,
      agentCount,
      gross,
      payout,
      commission,
      net: settled ? memberRows.reduce((sum, row) => sum.plus(dec(row.net)), new Prisma.Decimal(0)) : new Prisma.Decimal(0),
    }];
  }));
}

async function agentsOf(actor: Actor, scope: ReportScope): Promise<{ rows: AgentMoney[]; total: number; billCount: number }> {
  // งวดเดียวใช้ Settlement ของงวดนั้นตามเดิม ทุกงวดรวมเฉพาะ Settlement ของงวดที่คำนวณแล้ว
  const settlementFilter = scope.kind === "draw"
    ? Prisma.sql`${inListSql(Prisma.sql`s."drawId"`, scope.drawIds)}`
    : Prisma.sql`s."drawId" IN (${settledDrawsSql(actor, scope.lotteries)})`;
  const rows = await rawRows<{
    agentId: string; code: string; name: string; billCount: number;
    gross: bigint | null; payout: bigint | null; commission: bigint | null; net: bigint | null; total: number; allBills: number;
  }>(Prisma.sql`
    WITH bill_agg AS (
      SELECT b."agentId", CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS "billCount",
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${table("bills")} b
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        AND ${billScopeSql(actor, scope)}
      GROUP BY b."agentId"
    ), settlement_agg AS (
      SELECT s."agentId", COALESCE(CAST(SUM(s.commission) AS BIGINT), 0) AS commission, COALESCE(CAST(SUM(s.net) AS BIGINT), 0) AS net
      FROM ${table("settlements")} s
      WHERE s."organizationId" = ${actor.organizationId} AND ${settlementFilter}
      GROUP BY s."agentId"
    )
    SELECT ba."agentId", a.code, a.name, ba."billCount", ba.gross, ba.payout,
           COALESCE(sa.commission, 0) AS commission, COALESCE(sa.net, 0) AS net,
           CAST((COUNT(*) OVER ()) AS INTEGER) AS total,
           CAST((SUM(ba."billCount") OVER ()) AS INTEGER) AS "allBills"
    FROM bill_agg ba
    JOIN ${table("agents")} a ON a.id = ba."agentId"
    LEFT JOIN settlement_agg sa ON sa."agentId" = ba."agentId"
    ORDER BY ba.gross DESC, a.code ASC
    LIMIT ${TOP_ROWS}
  `, { gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" });
  return {
    total: rows[0]?.total ?? 0,
    billCount: rows[0]?.allBills ?? 0,
    rows: rows.map((row) => ({
      agentId: row.agentId,
      code: row.code,
      name: row.name,
      billCount: row.billCount,
      gross: dec(row.gross),
      payout: dec(row.payout),
      commission: dec(row.commission),
      net: dec(row.net),
    })),
  };
}

async function prizesOf(actor: Actor, scope: ReportScope): Promise<PrizeMoney[]> {
  const rows = await rawRows<{
    code: number; name: string; itemCount: number; winnerCount: number;
    gross: bigint | null; settledGross: bigint | null; payout: bigint | null;
  }>(Prisma.sql`
    SELECT pt.code, pt.name,
           CAST(COUNT(i.id) AS INTEGER) AS "itemCount",
           CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS "winnerCount",
           COALESCE(CAST(SUM(i.stake) AS BIGINT), 0) AS gross,
           COALESCE(CAST(SUM(i.stake) FILTER (WHERE CAST(d.status AS TEXT) IN ('SETTLED', 'CLOSED')) AS BIGINT), 0) AS "settledGross",
           COALESCE(CAST(SUM(i.payout) AS BIGINT), 0) AS payout
    FROM ${table("bills")} b
    JOIN ${table("draws")} d ON d.id = b."drawId"
    JOIN ${table("bill_items")} i ON i."billId" = b.id
    JOIN ${table("prize_types")} pt ON pt.id = i."prizeTypeId"
    WHERE b."organizationId" = ${actor.organizationId}
      AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      AND ${billScopeSql(actor, scope)}
    GROUP BY pt.id, pt.code, pt.name
    ORDER BY payout DESC, gross DESC, pt.code ASC
  `, { gross: "bigint", settledGross: "bigint", payout: "bigint" });
  return rows.map((row) => ({ ...row, gross: dec(row.gross), settledGross: dec(row.settledGross), payout: dec(row.payout) }));
}

async function winnersOf(actor: Actor, scope: ReportScope): Promise<WinnerSummary> {
  const [totals, top] = await Promise.all([
    rawRows<{ billCount: number; itemCount: number; customerCount: number; payout: bigint | null }>(Prisma.sql`
      SELECT CAST(COUNT(DISTINCT ${slipKeySql}) FILTER (WHERE b."totalPayout" > 0) AS INTEGER) AS "billCount",
             CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS "itemCount",
             -- คู่ (agent, ลูกค้า) ต่อเป็นข้อความเดียว เพราะ SQLite ไม่รับ COUNT(DISTINCT (a, b))
             -- agentId เป็น cuid ไม่มีเครื่องหมาย : จึงไม่มีสองคู่ไหนต่อแล้วได้ข้อความเดียวกัน
             CAST(COUNT(DISTINCT b."agentId" || ':' || LOWER(TRIM(b.title))) FILTER (WHERE b."totalPayout" > 0) AS INTEGER) AS "customerCount",
             COALESCE(CAST(SUM(i.payout) FILTER (WHERE i."isWinner") AS BIGINT), 0) AS payout
      FROM ${table("bills")} b
      JOIN ${table("bill_items")} i ON i."billId" = b.id
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        AND ${billScopeSql(actor, scope)}
    `, { payout: "bigint" }),
    rawRows<{
      billId: string; sequence: number | null; customer: string; agentCode: string; agentName: string;
      drawName: string; drawDate: Date | null; winningItems: number; payout: bigint | null;
    }>(Prisma.sql`
      SELECT MIN(${slipKeySql}) AS "billId", MIN(b."drawSequence") AS sequence, MIN(b.title) AS customer,
             MIN(a.code) AS "agentCode", MIN(a.name) AS "agentName",
             MIN(d.name) AS "drawName", MIN(d."drawDate") AS "drawDate",
             CAST(SUM((SELECT COUNT(*) FROM ${table("bill_items")} wi WHERE wi."billId" = b.id AND wi."isWinner")) AS INTEGER) AS "winningItems",
             CAST(SUM(b."totalPayout") AS BIGINT) AS payout
      FROM ${table("bills")} b
      JOIN ${table("agents")} a ON a.id = b."agentId"
      JOIN ${table("draws")} d ON d.id = b."drawId"
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        AND b."totalPayout" > 0
        AND ${billScopeSql(actor, scope)}
      -- หนึ่งแถวต่อบิลต่องวดที่เห็น ส่วนหวยลาวทั้งสองแบบของบิลเดียวกันรวมเป็นรางวัลเดียว
      GROUP BY ${slipKeySql}, ${drawFamilySql}
      ORDER BY SUM(b."totalPayout") DESC, MIN(b."createdAt") ASC
      LIMIT ${TOP_ROWS}
    `, { drawDate: "date", payout: "bigint" }),
  ]);
  const row = totals[0];
  return {
    billCount: row?.billCount ?? 0,
    itemCount: row?.itemCount ?? 0,
    customerCount: row?.customerCount ?? 0,
    payout: dec(row?.payout),
    top: top.map((item) => ({
      billId: item.billId,
      sequence: item.sequence,
      customer: item.customer,
      agentCode: item.agentCode,
      agentName: item.agentName,
      drawLabel: drawShortLabel({ drawDate: item.drawDate, name: item.drawName }),
      winningItems: item.winningItems,
      payout: dec(item.payout),
    })),
  };
}

const DAY = new Intl.DateTimeFormat("th-TH", { day: "numeric", month: "short", year: "2-digit", timeZone: "UTC" });
export function drawShortLabel(draw: Pick<ReportDraw, "drawDate" | "name">): string {
  return draw.drawDate ? DAY.format(draw.drawDate) : drawDisplayName(draw.name).replace(/^งวด\s*/, "");
}

/** ยอดของงวดในช่วงที่กำหนดแยกตามประเภทหวย กำไรนับเฉพาะงวดที่คำนวณแล้ว */
async function lotteryBreakdown(actor: Actor, range: { from: string; to: string }, lotteries: ReportLottery): Promise<LotteryBreakdown[]> {
  // นับตามวันออกผล = COALESCE(drawDate, วันที่ไทยของ cutoffAt) เหมือนสรุปบัญชี (งวดที่ยังเปิดรับวันนี้ก็นับ)
  const draws = await prisma.draw.findMany({
    where: {
      ...orgScope(actor),
      lotteryType: { in: [...lotteries] },
      OR: [
        { drawDate: { gte: new Date(`${range.from}T00:00:00Z`), lte: new Date(`${range.to}T00:00:00Z`) } },
        { drawDate: null, cutoffAt: { gte: new Date(`${range.from}T00:00:00+07:00`), lt: new Date(new Date(`${range.to}T00:00:00+07:00`).getTime() + 86_400_000) } },
      ],
    },
    select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
  });
  const logicalDraws = groupReportDraws(draws);
  const money = await moneyByDraw(actor, logicalDraws);
  const zero = () => new Prisma.Decimal(0);
  const categories: ReportCategory[] = isAllLotteries(lotteries)
    ? ["THAI_GOVERNMENT", "LAO_COMBINED"]
    : lotteries.includes("THAI_GOVERNMENT") ? ["THAI_GOVERNMENT"] : ["LAO_COMBINED"];
  return categories.map((lotteryType) => {
    const rows = logicalDraws.filter((draw) => draw.category === lotteryType).map((draw) => money.get(draw.id)!);
    return rows.reduce<LotteryBreakdown>((sum, row) => ({
      ...sum,
      drawCount: sum.drawCount + 1,
      settledCount: sum.settledCount + (row.settled ? 1 : 0),
      gross: sum.gross.plus(row.gross),
      settledGross: row.settled ? sum.settledGross.plus(row.gross) : sum.settledGross,
      payout: sum.payout.plus(row.settled ? row.payout : 0),
      commission: sum.commission.plus(row.commission),
      net: sum.net.plus(row.net),
    }), { lotteryType, drawCount: 0, settledCount: 0, gross: zero(), settledGross: zero(), payout: zero(), commission: zero(), net: zero() });
  });
}

export async function loadOwnerReport(actor: Actor, drawParam?: string, lotteryParam?: string, dateFromParam?: string, dateToParam?: string): Promise<OwnerReport | null> {
  requirePermission(actor, "report.viewAllAgents");
  const lotteries = parseReportLottery(lotteryParam);
  const dateFrom = parseDay(dateFromParam);
  const dateTo = parseDay(dateToParam);
  const physicalDraws = await prisma.draw.findMany({
    where: { ...orgScope(actor), ...(isAllLotteries(lotteries) ? {} : { lotteryType: { in: [...lotteries] } }) },
    orderBy: { cutoffAt: "desc" },
    take: PICKER_DRAWS * 2,
    select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
  });
  const draws = groupReportDraws(physicalDraws).slice(0, PICKER_DRAWS);
  // ค่าเริ่มต้นของรายงานคือทุกงวดตามที่ผู้ใช้เลือกไว้ หากระบุ draw จึงค่อยเจาะจงงวด
  if (!drawParam || drawParam === ALL_DRAWS) return loadAllDrawsReport(actor, lotteries, draws, dateFrom, dateTo);

  let chosenLogical = draws.find((draw) => draw.id === drawParam);
  if (!chosenLogical) {
    const chosenPhysical = await prisma.draw.findFirst({
      where: { ...orgScope(actor), id: drawParam },
      select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
    });
    if (!chosenPhysical) return loadAllDrawsReport(actor, lotteries, draws, dateFrom, dateTo);
    const family = chosenPhysical.laoFamilyId
      ? await prisma.draw.findMany({
          where: { ...orgScope(actor), laoFamilyId: chosenPhysical.laoFamilyId, lotteryType: { in: ["LAO", "LAO_SET"] } },
          select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
        })
      : [chosenPhysical];
    chosenLogical = groupReportDraws(family)[0];
  }
  if (!chosenLogical) return loadAllDrawsReport(actor, lotteries, draws, dateFrom, dateTo);
  if (!inRange(drawDay(chosenLogical), dateFrom, dateTo)) return null;
  const selectedLotteries: ReportLottery = chosenLogical.category === "LAO_COMBINED" ? ["LAO", "LAO_SET"] : ["THAI_GOVERNMENT"];

  // 12 งวดย้อนหลังนับจากงวดที่เลือก (รวมงวดที่เลือก) เรียงเก่า → ใหม่
  // ใช้ประเภทหวยเดียวกับงวดที่เลือก เทียบ "งวดก่อน" ได้ตรงประเภท
  const trendPhysical = await prisma.draw.findMany({
    where: {
      ...orgScope(actor),
      lotteryType: chosenLogical.category === "LAO_COMBINED" ? { in: ["LAO", "LAO_SET"] } : "THAI_GOVERNMENT",
      cutoffAt: { lte: chosenLogical.cutoffAt },
    },
    orderBy: { cutoffAt: "desc" },
    take: TREND_DRAWS * 2,
    select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
  });
  const trendDraws = groupReportDraws(trendPhysical).slice(0, TREND_DRAWS).reverse();

  const range = breakdownRange();
  const scope: ReportScope = { kind: "draw", drawIds: chosenLogical.memberIds };
  const [money, agents, prizes, breakdown, winners] = await Promise.all([
    moneyByDraw(actor, trendDraws),
    agentsOf(actor, scope),
    prizesOf(actor, scope),
    Promise.resolve([]),
    winnersOf(actor, scope),
  ]);
  const trend = trendDraws.map((draw) => money.get(draw.id)!);
  const selected = money.get(chosenLogical.id)!;
  const previous = trend.length > 1 ? trend[trend.length - 2]! : null;
  const pickerDraws = draws.some((draw) => draw.id === chosenLogical.id) ? draws : [chosenLogical, ...draws];

  return {
    draws: pickerDraws,
    selected,
    all: null,
    previous,
    trend,
    agents: agents.rows,
    agentTotal: agents.total,
    prizes,
    lotteries: selectedLotteries,
    breakdown,
    breakdownRange: range,
    winners,
  };
}

/**
 * "ทุกงวด" ของประเภทหวยที่เลือก (หรือทุกประเภท)
 * ยอดขายรวมทุกงวด ส่วนจ่ายรางวัล ค่าคอม และกำไร รวมเฉพาะงวดที่คำนวณแล้ว
 * ตัวเลขกำไรจึงเท่ากับผลรวมของรายงานรายงวด ไม่เดาจากงวดที่ยังไม่ออกผล
 */
async function loadAllDrawsReport(actor: Actor, lotteries: ReportLottery, pickerDraws: ReportDraw[], dateFrom?: string, dateTo?: string): Promise<OwnerReport | null> {
  const physicalDraws = (await prisma.draw.findMany({
    where: { ...orgScope(actor), ...(isAllLotteries(lotteries) ? {} : { lotteryType: { in: [...lotteries] } }) },
    orderBy: { cutoffAt: "asc" },
    select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, lotteryType: true, laoFamilyId: true },
  })).filter((draw) => inRange(drawDay(draw), dateFrom, dateTo));
  const allDraws = groupReportDraws(physicalDraws).reverse();
  if (allDraws.length === 0) return null;

  const range = dateFrom || dateTo ? { from: dateFrom ?? drawDay(allDraws[0]!), to: dateTo ?? drawDay(allDraws.at(-1)!) } : breakdownRange();
  const scope: ReportScope = dateFrom || dateTo
    ? { kind: "draw", drawIds: allDraws.flatMap((draw) => draw.memberIds) }
    : { kind: "all", lotteries };
  const [money, agents, prizes, breakdown, winners] = await Promise.all([
    moneyByDraw(actor, allDraws),
    agentsOf(actor, scope),
    prizesOf(actor, scope),
    lotteries.length > 1 ? lotteryBreakdown(actor, range, lotteries) : Promise.resolve([]),
    winnersOf(actor, scope),
  ]);
  const rows = allDraws.map((draw) => money.get(draw.id)!);
  const zero = new Prisma.Decimal(0);
  const all = rows.reduce<AllDrawsMoney>((sum, row) => ({
    ...sum,
    settledCount: sum.settledCount + (row.settled ? 1 : 0),
    gross: sum.gross.plus(row.gross),
    settledGross: row.settled ? sum.settledGross.plus(row.gross) : sum.settledGross,
    payout: row.settled ? sum.payout.plus(row.payout) : sum.payout,
    commission: sum.commission.plus(row.commission),
    net: sum.net.plus(row.net),
  }), {
    drawCount: allDraws.length,
    settledCount: 0,
    // นับทั้งใบ บิลที่มีหวยรัฐบาลและหวยลาวเป็นหนึ่งใบ ไม่ใช่ผลบวกของรายงวด
    billCount: agents.billCount,
    agentCount: agents.total,
    gross: zero,
    settledGross: zero,
    payout: zero,
    commission: zero,
    net: zero,
    firstDraw: allDraws[0] ?? null,
    lastDraw: allDraws.at(-1) ?? null,
  });

  return {
    draws: pickerDraws,
    selected: null,
    all,
    previous: null,
    // กราฟแสดง 12 งวดล่าสุดของขอบเขตนี้
    trend: rows.slice(-TREND_DRAWS),
    agents: agents.rows,
    agentTotal: agents.total,
    prizes,
    lotteries,
    breakdown,
    breakdownRange: range,
    winners,
  };
}
