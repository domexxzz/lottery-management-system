import { Prisma } from "@prisma/client";
import { containsText } from "@/lib/text-search";
import { rawRows } from "@/lib/raw-rows";
import { inListSql } from "@/lib/batch";
import type { BillStatus } from "@prisma/client";
import { drawDisplayName } from "@/lib/bills/betting";
import { withItemCounts } from "@/lib/bills/item-counts";
import { drawFamilyKey, drawFamilySql, slipKeySql } from "@/lib/bills/slip-sql";
import { databaseSchema, prisma } from "@/lib/db";
import { billScope, orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { NotFoundError } from "@/lib/errors";
import { ZERO, moneyDecimal } from "@/lib/money";
import { VISIBLE_DRAW_SELECT, visibleDraws } from "@/lib/draws/family";

/**
 * รายงานและ Dashboard (P4)
 *
 * ตัวเลขทุกตัวอ่านจากแหล่งเดียวกับที่ Settlement ใช้คำนวณ คือ bills
 * และ bill_items ที่ผ่านการ settle แล้ว จึงตรงกันโดยโครงสร้าง
 * ไม่ใช่เพราะบังเอิญคำนวณเหมือนกัน
 *
 * สถานะบิลที่นับ: CONFIRMED, LOCKED, SETTLED
 * ไม่นับบิลร่างและบิลที่ยกเลิก เพราะไม่มีผลผูกพันทางการเงิน
 */

const COUNTED_STATUSES: BillStatus[] = ["CONFIRMED", "LOCKED", "SETTLED"];

type ReportTable = "agents" | "bills" | "bill_items" | "draws" | "prize_types" | "settlements";

function reportTable(name: ReportTable) {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

/** เงื่อนไขส่วนกลางของ SQL รายงาน ต้องคงขอบเขตองค์กรและ Agent เหมือน billScope เสมอ */
function reportBillSql(actor: Actor, drawIds?: readonly string[]) {
  return Prisma.sql`
    b."organizationId" = ${actor.organizationId}
    AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
    ${drawIds ? Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}` : Prisma.empty}
    ${actor.role === "AGENT" ? Prisma.sql`AND b."agentId" = ${actor.agentId ?? "__no_agent__"}` : Prisma.empty}
  `;
}

function reportSettlementSql(actor: Actor, drawIds?: readonly string[]) {
  return Prisma.sql`
    s."organizationId" = ${actor.organizationId}
    ${drawIds ? Prisma.sql`AND ${inListSql(Prisma.sql`s."drawId"`, drawIds)}` : Prisma.empty}
    ${actor.role === "AGENT" ? Prisma.sql`AND s."agentId" = ${actor.agentId ?? "__no_agent__"}` : Prisma.empty}
  `;
}

/*
 * แปลงเป็น Decimal หน่วยบาท รับได้ทั้งสตางค์ (bigint จาก raw SQL) และบาท
 *
 * raw SQL ไม่หารกลับเป็นบาทให้ เพราะ SQLite ไม่มีทศนิยมแบบ exact จุดแปลง
 * หน่วยจึงอยู่ที่นี่ที่เดียว และ bigint แปลว่าสตางค์เสมอ
 */
function decimal(value: bigint | Prisma.Decimal | string | number | null): Prisma.Decimal {
  if (typeof value === "bigint") return moneyDecimal(value);
  return value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value ?? 0);
}

/** Agent เห็นเฉพาะข้อมูลของตนเอง บทบาทอื่นต้องมีสิทธิ์ดูยอดรวมทุก Agent */
function reportScope(actor: Actor) {
  return billScope(actor);
}

/** งวดที่ผู้ใช้เห็นจาก id ใดก็ได้ในคู่หวยลาว รวมเลข 2-3 ตัวและแบบชุดเป็นงวดเดียว */
async function reportDraw(actor: Actor, drawId: string) {
  const selected = await prisma.draw.findFirst({ where: { id: drawId, ...orgScope(actor) }, select: VISIBLE_DRAW_SELECT });
  return selected ? (await visibleDraws(actor.organizationId, [selected]))[0]! : null;
}

/** id ของงวดที่ใช้กรองรายงาน งวดที่หาไม่พบยังกรองด้วย id เดิม จึงได้ผลว่างแทนที่จะได้ทุกงวด */
async function reportDrawIds(actor: Actor, drawId?: string): Promise<string[] | undefined> {
  if (!drawId) return undefined;
  return (await reportDraw(actor, drawId))?.memberIds ?? [drawId];
}

export type DrawSummary = {
  drawId: string;
  drawName: string;
  drawStatus: string;
  billCount: number;
  itemCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
  /** true เมื่อรอบยังไม่ถูกคำนวณ ตัวเลขจ่ายและสุทธิจึงยังไม่สมบูรณ์ */
  pendingSettlement: boolean;
};

export async function drawSummary(actor: Actor, drawId?: string): Promise<DrawSummary> {
  requirePermission(actor, "bill.viewOwn");

  const draw = drawId ? await reportDraw(actor, drawId) : null;
  if (drawId && !draw) throw new NotFoundError("ไม่พบรอบ");

  const where: Prisma.BillWhereInput = {
    ...reportScope(actor),
    ...(draw ? { drawId: { in: draw.memberIds } } : {}),
    status: { in: COUNTED_STATUSES },
  };

  const settlementWhere: Prisma.SettlementWhereInput = {
    ...orgScope(actor),
    ...(draw ? { drawId: { in: draw.memberIds } } : {}),
    ...(actor.role === "AGENT" && { agentId: actor.agentId ?? "__no_agent__" }),
  };

  type PendingRow = { pending: boolean };
  const [billAgg, itemAgg, settlementAgg, settlementCount, pendingRows, slipRows] = await Promise.all([
    prisma.bill.aggregate({
      where,
      _sum: { totalStake: true, totalPayout: true },
    }),
    prisma.billItem.aggregate({ where: { bill: where }, _count: { _all: true } }),
    prisma.settlement.aggregate({
      where: settlementWhere,
      _sum: { commission: true, net: true },
    }),
    draw ? prisma.settlement.count({ where: settlementWhere }) : Promise.resolve(0),
    rawRows<PendingRow>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1
        FROM ${reportTable("bills")} b
        WHERE ${reportBillSql(actor, draw?.memberIds)}
          AND NOT EXISTS (
            SELECT 1
            FROM ${reportTable("settlements")} s
            WHERE s."organizationId" = ${actor.organizationId}
              AND s."drawId" = b."drawId"
              ${actor.role === "AGENT" ? Prisma.sql`AND s."agentId" = ${actor.agentId ?? "__no_agent__"}` : Prisma.empty}
          )
      ) AS pending
    `, { pending: "boolean" }),
    // บิลที่มีหลายประเภทหวยนับเป็นใบเดียว ส่วนยอดเงินบวกจากทุกส่วนตามเดิม
    prisma.$queryRaw<{ bills: number }[]>(Prisma.sql`
      SELECT CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills
      FROM ${reportTable("bills")} b
      WHERE ${reportBillSql(actor, draw?.memberIds)}
    `),
  ]);

  const gross = moneyDecimal(billAgg._sum.totalStake);
  const payout = moneyDecimal(billAgg._sum.totalPayout);
  const commission = moneyDecimal(settlementAgg._sum.commission);
  const net = moneyDecimal(settlementAgg._sum.net);
  // ฝั่งใดฝั่งหนึ่งของหวยลาวมีบิลแต่ยังไม่คำนวณ ถือว่าทั้งงวดยังไม่ครบ
  const pendingSettlement = (draw !== null && settlementCount === 0) || (pendingRows[0]?.pending ?? false);

  return {
    drawId: draw?.id ?? "all",
    drawName: draw?.name ?? "ทุกรอบ",
    drawStatus: draw?.status ?? "ALL",
    billCount: slipRows[0]?.bills ?? 0,
    itemCount: itemAgg._count._all,
    gross: moneyDecimal(gross),
    payout: moneyDecimal(payout),
    commission: moneyDecimal(commission),
    net: moneyDecimal(net),
    pendingSettlement,
  };
}

export type AgentRow = {
  agentId: string;
  agentCode: string;
  agentName: string;
  billCount: number;
  itemCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
};

/** รายงานแยกตาม Agent (LOT-27) */
export async function byAgent(actor: Actor, drawId?: string): Promise<AgentRow[]> {
  requirePermission(actor, "bill.viewOwn");

  type Row = {
    agentId: string;
    agentCode: string;
    agentName: string;
    billCount: number;
    itemCount: number;
    winnerCount: number;
    gross: bigint | null;
    payout: bigint | null;
    commission: bigint | null;
    net: bigint | null;
  };

  const drawIds = await reportDrawIds(actor, drawId);
  const rows = await rawRows<Row>(Prisma.sql`
    WITH bill_agg AS (
      SELECT b."agentId",
             CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS "billCount",
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${reportTable("bills")} b
      WHERE ${reportBillSql(actor, drawIds)}
      GROUP BY b."agentId"
    ), item_agg AS (
      SELECT b."agentId",
             CAST(COUNT(i.id) AS INTEGER) AS "itemCount",
             CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS "winnerCount"
      FROM ${reportTable("bills")} b
      JOIN ${reportTable("bill_items")} i ON i."billId" = b.id
      WHERE ${reportBillSql(actor, drawIds)}
      GROUP BY b."agentId"
    ), settlement_agg AS (
      SELECT s."agentId",
             COALESCE(CAST(SUM(s.commission) AS BIGINT), 0) AS commission,
             COALESCE(CAST(SUM(s.net) AS BIGINT), 0) AS net
      FROM ${reportTable("settlements")} s
      WHERE ${reportSettlementSql(actor, drawIds)}
      GROUP BY s."agentId"
    )
    SELECT ba."agentId",
           a.code AS "agentCode",
           a.name AS "agentName",
           ba."billCount",
           CAST(COALESCE(ia."itemCount", 0) AS INTEGER) AS "itemCount",
           CAST(COALESCE(ia."winnerCount", 0) AS INTEGER) AS "winnerCount",
           ba.gross,
           ba.payout,
           COALESCE(sa.commission, 0) AS commission,
           COALESCE(sa.net, 0) AS net
    FROM bill_agg ba
    JOIN ${reportTable("agents")} a ON a.id = ba."agentId"
    LEFT JOIN item_agg ia ON ia."agentId" = ba."agentId"
    LEFT JOIN settlement_agg sa ON sa."agentId" = ba."agentId"
    ORDER BY a.code
  `, { gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" });

  return rows.map((row) => ({
    ...row,
    gross: decimal(row.gross),
    payout: decimal(row.payout),
    commission: decimal(row.commission),
    net: decimal(row.net),
  }));
}

export type DrawReportRow = {
  drawId: string;
  drawName: string;
  cutoffAt: Date;
  billCount: number;
  itemCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
  net: Prisma.Decimal;
};

export type ChartMatrixFilters = {
  drawIds?: string[];
  agentIds?: string[];
  from?: Date;
  to?: Date;
  drawLimit?: number;
  rowLimit?: number;
};

export type ChartMatrixCell = {
  drawId: string; drawName: string; drawStatus: string; cutoffAt: string; cutoffDate: string;
  agentId: string; agentCode: string; agentName: string; agentStatus: string;
  gross: number; payout: number; commission: number; net: number;
  bills: number; items: number; winners: number;
};

export type ChartMatrixResult = {
  rows: ChartMatrixCell[];
  meta: {
    drawCount: number; rowCount: number; drawLimit: number; rowLimit: number;
    hasMoreDraws: boolean; truncated: boolean; queryMs: number; cacheHit: boolean;
  };
};

const CHART_MATRIX_DEFAULT_DRAWS = 24;
const CHART_MATRIX_MAX_DRAWS = 60;
const CHART_MATRIX_DEFAULT_ROWS = 5_000;
const CHART_MATRIX_MAX_ROWS = 10_000;
const CHART_MATRIX_CACHE_TTL_MS = 15_000;
const CHART_MATRIX_CACHE_MAX_ENTRIES = 100;
const chartMatrixCache = new Map<string, { expiresAt: number; result: ChartMatrixResult }>();

function boundedInteger(value: number | undefined, fallback: number, maximum: number) {
  return Math.min(maximum, Math.max(1, Math.trunc(value ?? fallback)));
}

function chartMatrixCacheKey(actor: Actor, filters: ChartMatrixFilters & { drawLimit: number; rowLimit: number }) {
  return JSON.stringify({
    organizationId: actor.organizationId,
    role: actor.role,
    agentId: actor.agentId,
    drawIds: [...(filters.drawIds ?? [])].sort(),
    agentIds: [...(filters.agentIds ?? [])].sort(),
    from: filters.from?.toISOString() ?? "",
    to: filters.to?.toISOString() ?? "",
    drawLimit: filters.drawLimit,
    rowLimit: filters.rowLimit,
  });
}

function getCachedChartMatrix(key: string): ChartMatrixResult | null {
  const cached = chartMatrixCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    chartMatrixCache.delete(key);
    return null;
  }
  // ย้ายรายการที่ใช้งานล่าสุดไปท้าย Map เพื่อให้การจำกัดขนาดทำงานแบบ LRU
  chartMatrixCache.delete(key);
  chartMatrixCache.set(key, cached);
  return { ...cached.result, meta: { ...cached.result.meta, queryMs: 0, cacheHit: true } };
}

function setCachedChartMatrix(key: string, result: ChartMatrixResult) {
  chartMatrixCache.set(key, { expiresAt: Date.now() + CHART_MATRIX_CACHE_TTL_MS, result });
  while (chartMatrixCache.size > CHART_MATRIX_CACHE_MAX_ENTRIES) {
    const oldest = chartMatrixCache.keys().next().value as string | undefined;
    if (!oldest) break;
    chartMatrixCache.delete(oldest);
  }
}

/** ข้อมูลระดับงวด × Agent สำหรับสร้างกราฟ โดยกรองที่ฐานข้อมูลก่อนรวมผล */
export async function chartMatrix(actor: Actor, input: ChartMatrixFilters = {}): Promise<ChartMatrixResult> {
  requirePermission(actor, "bill.viewOwn");
  const drawLimit = boundedInteger(input.drawLimit, CHART_MATRIX_DEFAULT_DRAWS, CHART_MATRIX_MAX_DRAWS);
  const rowLimit = boundedInteger(input.rowLimit, CHART_MATRIX_DEFAULT_ROWS, CHART_MATRIX_MAX_ROWS);
  const drawIds = [...new Set(input.drawIds ?? [])].slice(0, CHART_MATRIX_MAX_DRAWS);
  const agentIds = [...new Set(input.agentIds ?? [])].slice(0, 250);
  const filters = { ...input, drawIds, agentIds, drawLimit, rowLimit };
  const cacheKey = chartMatrixCacheKey(actor, filters);
  const cached = getCachedChartMatrix(cacheKey);
  if (cached) return cached;

  const startedAt = performance.now();
  const selectedIds = drawIds.length
    ? (await visibleDraws(actor.organizationId, await prisma.draw.findMany({ where: { ...orgScope(actor), id: { in: drawIds } }, select: VISIBLE_DRAW_SELECT }))).flatMap((draw) => draw.memberIds)
    : null;
  const foundDraws = await prisma.draw.findMany({
    where: {
      ...orgScope(actor),
      ...(selectedIds ? { id: { in: selectedIds } } : {}),
      ...(input.from || input.to ? { cutoffAt: { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } } : {}),
      bills: { some: { ...reportScope(actor), status: { in: COUNTED_STATUSES }, ...(agentIds.length ? { agentId: { in: agentIds } } : {}) } },
    },
    orderBy: { cutoffAt: "desc" },
    // หวยลาวหนึ่งงวดมีได้สองแถว ดึงเผื่อไว้ให้ครบจำนวนงวดที่ผู้ใช้เห็น
    take: (drawLimit + 1) * 2,
    select: VISIBLE_DRAW_SELECT,
  });
  const drawCandidates = await visibleDraws(actor.organizationId, foundDraws);
  const hasMoreDraws = drawCandidates.length > drawLimit;
  const draws = drawCandidates.slice(0, drawLimit);
  if (!draws.length) {
    const empty: ChartMatrixResult = { rows: [], meta: { drawCount: 0, rowCount: 0, drawLimit, rowLimit, hasMoreDraws, truncated: false, queryMs: Number((performance.now() - startedAt).toFixed(2)), cacheHit: false } };
    setCachedChartMatrix(cacheKey, empty);
    return empty;
  }
  type MatrixRow = {
    family: string; agentId: string; agentCode: string; agentName: string; agentStatus: string;
    bills: number; items: number; winners: number;
    gross: bigint | null; payout: bigint | null;
    commission: bigint | null; net: bigint | null;
  };
  const memberIds = draws.flatMap((draw) => draw.memberIds);
  const rows = await rawRows<MatrixRow>(Prisma.sql`
    WITH bill_agg AS (
      SELECT ${drawFamilySql} AS family, b."agentId", CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${reportTable("bills")} b
      JOIN ${reportTable("draws")} d ON d.id = b."drawId"
      WHERE ${reportBillSql(actor, memberIds)}
        ${agentIds.length ? Prisma.sql`AND ${inListSql(Prisma.sql`b."agentId"`, agentIds)}` : Prisma.empty}
      GROUP BY 1, 2
    ), item_agg AS (
      SELECT ${drawFamilySql} AS family, b."agentId", CAST(COUNT(i.id) AS INTEGER) AS items,
             CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS winners
      FROM ${reportTable("bills")} b
      JOIN ${reportTable("draws")} d ON d.id = b."drawId"
      JOIN ${reportTable("bill_items")} i ON i."billId" = b.id
      WHERE ${reportBillSql(actor, memberIds)}
        ${agentIds.length ? Prisma.sql`AND ${inListSql(Prisma.sql`b."agentId"`, agentIds)}` : Prisma.empty}
      GROUP BY 1, 2
    ), settlement_agg AS (
      SELECT ${drawFamilySql} AS family, s."agentId",
             CAST(SUM(s.commission) AS BIGINT) AS commission, CAST(SUM(s.net) AS BIGINT) AS net
      FROM ${reportTable("settlements")} s
      JOIN ${reportTable("draws")} d ON d.id = s."drawId"
      WHERE ${reportSettlementSql(actor, memberIds)}
      GROUP BY 1, 2
    )
    SELECT ba.family, ba."agentId", a.code AS "agentCode", a.name AS "agentName", a.status AS "agentStatus",
           ba.bills, CAST(COALESCE(ia.items, 0) AS INTEGER) AS items,
           CAST(COALESCE(ia.winners, 0) AS INTEGER) AS winners, ba.gross, ba.payout,
           COALESCE(s.commission, 0) AS commission,
           COALESCE(s.net, 0) AS net
    FROM bill_agg ba
    JOIN ${reportTable("agents")} a ON a.id = ba."agentId"
    LEFT JOIN item_agg ia ON ia.family = ba.family AND ia."agentId" = ba."agentId"
    LEFT JOIN settlement_agg s ON s.family = ba.family AND s."agentId" = ba."agentId"
    ORDER BY ba.family, a.code
    LIMIT ${rowLimit + 1}
  `, { gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" });
  const truncated = rows.length > rowLimit;
  const limitedRows = rows.slice(0, rowLimit);
  const drawByFamily = new Map(draws.map((draw) => [drawFamilyKey(draw), draw]));
  const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" });
  const resultRows = limitedRows.map((row) => ({ row, draw: drawByFamily.get(row.family) })).map(({ row, draw }) => ({
    drawId: draw?.id ?? row.family,
    drawName: draw?.name ?? row.family,
    drawStatus: draw?.status ?? "UNKNOWN",
    cutoffAt: draw?.cutoffAt.toISOString() ?? "",
    cutoffDate: draw ? localDate.format(draw.cutoffAt) : "",
    agentId: row.agentId, agentCode: row.agentCode, agentName: row.agentName, agentStatus: row.agentStatus,
    gross: decimal(row.gross).toNumber(), payout: decimal(row.payout).toNumber(),
    commission: decimal(row.commission).toNumber(), net: decimal(row.net).toNumber(),
    bills: row.bills, items: row.items, winners: row.winners,
  }));
  const result: ChartMatrixResult = {
    rows: resultRows,
    meta: { drawCount: draws.length, rowCount: resultRows.length, drawLimit, rowLimit, hasMoreDraws, truncated, queryMs: Number((performance.now() - startedAt).toFixed(2)), cacheHit: false },
  };
  setCachedChartMatrix(cacheKey, result);
  return result;
}

/** ตัวเลือกขนาดเล็กสำหรับ Dropdown โดยไม่ต้องโหลด Matrix ทั้งหมด */
export async function chartMatrixOptions(actor: Actor) {
  requirePermission(actor, "bill.viewOwn");
  const countedBills = { ...reportScope(actor), status: { in: COUNTED_STATUSES } } satisfies Prisma.BillWhereInput;
  const [draws, agents] = await Promise.all([
    prisma.draw.findMany({
      where: { ...orgScope(actor), bills: { some: countedBills } },
      orderBy: { cutoffAt: "desc" },
      take: 120,
      select: VISIBLE_DRAW_SELECT,
    }),
    prisma.agent.findMany({
      where: { ...orgScope(actor), ...(actor.role === "AGENT" ? { id: actor.agentId ?? "__no_agent__" } : {}), bills: { some: countedBills } },
      orderBy: [{ code: "asc" }, { name: "asc" }],
      take: 250,
      select: { id: true, code: true, name: true },
    }),
  ]);
  return {
    draws: (await visibleDraws(actor.organizationId, draws)).map((draw) => ({ id: draw.id, label: draw.name, cutoffAt: draw.cutoffAt.toISOString() })),
    agents: agents.map((agent) => ({ id: agent.id, label: `${agent.code} · ${agent.name}` })),
  };
}

/** แนวโน้มรายงวดสำหรับกราฟเจาะลึก เรียงเก่าไปใหม่เพื่อแสดงเส้นเวลา */
export async function byDraw(actor: Actor, drawId?: string): Promise<DrawReportRow[]> {
  requirePermission(actor, "bill.viewOwn");
  const draws = await prisma.draw.findMany({
    where: {
      ...orgScope(actor),
      ...(drawId ? { id: drawId } : {}),
      bills: { some: { ...reportScope(actor), status: { in: COUNTED_STATUSES } } },
    },
    orderBy: { cutoffAt: "desc" },
    take: drawId ? 1 : 24,
    select: { id: true, name: true, cutoffAt: true },
  });
  const drawIds = draws.map((draw) => draw.id);
  if (drawIds.length === 0) return [];

  type AggregateRow = {
    drawId: string;
    billCount: number;
    itemCount: number;
    winnerCount: number;
    gross: bigint | null;
    payout: bigint | null;
    commission: bigint | null;
    net: bigint | null;
  };
  const aggregates = await rawRows<AggregateRow>(Prisma.sql`
    WITH bill_agg AS (
      SELECT b."drawId",
             CAST(COUNT(*) AS INTEGER) AS "billCount",
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${reportTable("bills")} b
      WHERE ${reportBillSql(actor)} AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}
      GROUP BY b."drawId"
    ), item_agg AS (
      SELECT b."drawId",
             CAST(COUNT(i.id) AS INTEGER) AS "itemCount",
             CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS "winnerCount"
      FROM ${reportTable("bills")} b
      JOIN ${reportTable("bill_items")} i ON i."billId" = b.id
      WHERE ${reportBillSql(actor)} AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}
      GROUP BY b."drawId"
    ), settlement_agg AS (
      SELECT s."drawId",
             COALESCE(CAST(SUM(s.commission) AS BIGINT), 0) AS commission,
             COALESCE(CAST(SUM(s.net) AS BIGINT), 0) AS net
      FROM ${reportTable("settlements")} s
      WHERE ${reportSettlementSql(actor)} AND ${inListSql(Prisma.sql`s."drawId"`, drawIds)}
      GROUP BY s."drawId"
    )
    SELECT ba."drawId", ba."billCount",
           CAST(COALESCE(ia."itemCount", 0) AS INTEGER) AS "itemCount",
           CAST(COALESCE(ia."winnerCount", 0) AS INTEGER) AS "winnerCount",
           ba.gross, ba.payout,
           COALESCE(sa.commission, 0) AS commission,
           COALESCE(sa.net, 0) AS net
    FROM bill_agg ba
    LEFT JOIN item_agg ia ON ia."drawId" = ba."drawId"
    LEFT JOIN settlement_agg sa ON sa."drawId" = ba."drawId"
  `, { gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" });
  const aggregateByDraw = new Map(aggregates.map((row) => [row.drawId, row]));

  return draws.reverse().map((draw) => {
    const aggregate = aggregateByDraw.get(draw.id);
    return {
      drawId: draw.id,
      drawName: drawDisplayName(draw.name),
      cutoffAt: draw.cutoffAt,
      billCount: aggregate?.billCount ?? 0,
      itemCount: aggregate?.itemCount ?? 0,
      winnerCount: aggregate?.winnerCount ?? 0,
      gross: decimal(aggregate?.gross ?? null),
      payout: decimal(aggregate?.payout ?? null),
      commission: decimal(aggregate?.commission ?? null),
      net: decimal(aggregate?.net ?? null),
    };
  });
}

export type PrizeTypeRow = {
  code: number;
  name: string;
  itemCount: number;
  winnerCount: number;
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
};

/** รายงานแยกตามประเภทรางวัล 1 ถึง 16 (LOT-30) */
export async function byPrizeType(actor: Actor, drawId?: string): Promise<PrizeTypeRow[]> {
  requirePermission(actor, "bill.viewOwn");

  type Row = {
    code: number;
    name: string;
    itemCount: number;
    winnerCount: number;
    gross: bigint | null;
    payout: bigint | null;
  };
  const drawIds = await reportDrawIds(actor, drawId);
  const rows = await rawRows<Row>(Prisma.sql`
    SELECT pt.code,
           pt.name,
           CAST(COUNT(i.id) AS INTEGER) AS "itemCount",
           CAST(COUNT(i.id) FILTER (WHERE i."isWinner") AS INTEGER) AS "winnerCount",
           COALESCE(CAST(SUM(i.stake) AS BIGINT), 0) AS gross,
           COALESCE(CAST(SUM(i.payout) AS BIGINT), 0) AS payout
    FROM ${reportTable("bill_items")} i
    JOIN ${reportTable("bills")} b ON b.id = i."billId"
    JOIN ${reportTable("prize_types")} pt ON pt.id = i."prizeTypeId"
    WHERE ${reportBillSql(actor, drawIds)}
    GROUP BY pt.id, pt.code, pt.name
    ORDER BY pt.code
  `, { gross: "bigint", payout: "bigint" });

  return rows.map((row) => ({
    ...row,
    gross: decimal(row.gross),
    payout: decimal(row.payout),
  }));
}

export type BillSearchFilter = {
  query?: string | undefined;
  drawId?: string | undefined;
  agentId?: string | undefined;
  status?: BillStatus | undefined;
  winnerOnly?: boolean | undefined;
};

/**
 * ค้นหาบิล (LOT-37)
 *
 * ค้นได้ตามเลขบิลและชื่อบิล กรองตามรอบ Agent และสถานะ
 * ผลลัพธ์ถูกจำกัดด้วย billScope เสมอ Agent จึงค้นเจอเฉพาะบิลของตนเอง
 */
export async function searchBills(actor: Actor, filter: BillSearchFilter) {
  requirePermission(actor, "bill.viewOwn");

  const query = filter.query?.trim();

  // Agent ระบุ agentId ของคนอื่นไม่ได้ billScope ทับค่านี้อยู่แล้ว
  const agentFilter =
    filter.agentId !== undefined && can(actor.role, "report.viewAllAgents")
      ? { agentId: filter.agentId }
      : {};

  return withItemCounts(prisma.bill.findMany({
    where: {
      ...reportScope(actor),
      ...agentFilter,
      ...(filter.drawId !== undefined && { drawId: filter.drawId }),
      ...(filter.status !== undefined && { status: filter.status }),
      ...(filter.winnerOnly && { totalPayout: { gt: 0 } }),
      ...(query !== undefined &&
        query !== "" && {
          OR: [
            { billNumber: containsText(query) },
            { title: containsText(query) },
          ],
        }),
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      billNumber: true,
      title: true,
      status: true,
      totalStake: true,
      totalPayout: true,
      createdAt: true,
      agent: { select: { code: true, name: true } },
      draw: { select: { name: true } },
    },
  }));
}
