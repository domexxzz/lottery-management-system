import { moneyDecimal } from "@/lib/money";
import { rawRows } from "@/lib/raw-rows";
import { agentPromotionOf } from "@/lib/agents/commission";
import { Prisma, type DrawStatus, type LotteryType } from "@prisma/client";
import { databaseSchema, prisma } from "@/lib/db";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { resolveRange, type AccountingQuery, type ResolvedRange } from "./accounting-period";
import { groupReportDraws, type ReportCategory } from "./draw-groups";
import { drawCommission, settlementFactsOf, thresholdGrossOf } from "@/lib/agents/commission-basis";
import { drawDay, inRange } from "@/lib/draws/range";
import { inListSql, MAX_PARAMS_PER_STATEMENT } from "@/lib/batch";
import { drawFamilyKey, drawFamilySql, slipKeySql } from "@/lib/bills/slip-sql";

/**
 * สรุปบัญชีรายงวด สำหรับ Owner/Admin ทำบัญชี
 *
 * แต่ละงวดบอก: ยอดขาย · ลูกค้าถูกรางวัล · จ่ายรางวัล · ค่าคอม (แยกราย Agent)
 * · หลังหักคอม = ยอดขาย − ค่าคอม (ยอดที่ Agent ต้องส่ง)
 * · กำไร/ขาดทุน = ยอดขาย − จ่ายรางวัล − ค่าคอม นับเฉพาะงวดที่คำนวณแล้ว
 *   ยอดรวมจึงมี settledGross/settledCommission แยกไว้ ให้สมการกำไรลบกันลงตัวเสมอ
 *
 * - รวมยอดในฐานข้อมูลครั้งเดียว (งวด × Agent) ไม่ดึงบิลทั้งหมดมานับ
 * - ค่าคอมงวดที่คำนวณแล้วใช้ยอดจริงจาก Settlement งวดที่ยังไม่คำนวณประมาณจาก % ของ Agent
 *   (ระบบคิดค่าคอมจากยอดขาย จึงรู้ได้ก่อนออกผล)
 * - จ่ายรางวัลและกำไร/ขาดทุนนับเฉพาะงวดที่คำนวณผลแล้ว งวดที่ยังไม่ออกผลขึ้นว่ารอผล
 */

const SETTLED: readonly DrawStatus[] = ["SETTLED", "CLOSED"];

function table(name: "bills" | "draws") {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

export type AccountingAgentLine = {
  agentId: string;
  code: string;
  name: string;
  commissionRate: number;
  /** อัตราปกติก่อนคิดโปรโมชั่น ใช้อธิบายส่วนต่างเมื่อเข้าโปรฯ */
  baseCommissionRate: number;
  /** true = งวดนี้ยอดถึงเกณฑ์โปรโมชั่นและได้เรตพิเศษ */
  promotionApplied: boolean;
  bills: number;
  winners: number;
  gross: number;
  commission: number;
  /** ค่าคอมประมาณจาก % (งวดยังไม่คำนวณ) */
  estimated: boolean;
  net: number;
  payout: number;
  /** null = งวดยังไม่คำนวณผล */
  profit: number | null;
};

export type AccountingDrawRow = {
  drawId: string;
  drawIds: string[];
  name: string;
  lotteryType: LotteryType;
  category: ReportCategory;
  drawDate: Date | null;
  cutoffAt: Date;
  status: DrawStatus;
  settled: boolean;
  bills: number;
  winners: number;
  gross: number;
  commission: number;
  estimated: boolean;
  net: number;
  payout: number;
  profit: number | null;
  agents: AccountingAgentLine[];
};

export type AccountingAgentSummary = {
  agentId: string;
  code: string;
  name: string;
  commissionRate: number;
  /**
   * อัตราที่ถูกใช้จริงในช่วงนี้ แยกเรตปกติกับเรตโปรโมชั่น
   *
   * เก็บเป็นรายการไม่ซ้ำกัน ไม่ใช่ค่าเฉลี่ย ตั้งโปรโมชั่น 32% ก็ต้องเห็น 32%
   */
  baseRates: number[];
  promotionRates: number[];
  promotionDraws: number;
  draws: number;
  bills: number;
  winners: number;
  gross: number;
  commission: number;
  net: number;
  /** นับเฉพาะงวดที่คำนวณแล้ว */
  payout: number;
  profit: number;
  pendingDraws: number;
  /** ยอดขาย/ค่าคอมของงวดที่คำนวณแล้ว: settledGross − payout − settledCommission = profit */
  settledGross: number;
  settledCommission: number;
};

export type AccountingTotals = {
  draws: number;
  settledDraws: number;
  bills: number;
  winners: number;
  /** ยอดขายทุกงวดในช่วง รวมงวดที่ยังรอผล */
  gross: number;
  /** ค่าคอมทุกงวด งวดที่ยังไม่คำนวณประมาณจาก % */
  commission: number;
  /** ยอดขาย − ค่าคอม ของทุกงวด (ยอดที่ Agent ต้องส่ง) */
  net: number;
  payout: number;
  /** กำไร/ขาดทุนของงวดที่คำนวณแล้ว */
  profit: number;
  /** ฐานเดียวกับกำไร: settledGross − payout − settledCommission = profit */
  settledGross: number;
  settledCommission: number;
  /** ยอดขายของงวดที่ยังรอผล ยังไม่นับเป็นกำไร */
  pendingGross: number;
};

export type AccountingReport = {
  range: ResolvedRange;
  draws: AccountingDrawRow[];
  agents: AccountingAgentSummary[];
  totals: AccountingTotals;
};

/* รับเฉพาะค่าหน่วยบาทจากชั้นโดเมน ไม่รับ bigint เพื่อให้คอมไพเลอร์ฟ้องถ้ามี
   ใครส่งสตางค์ดิบจากฐานข้อมูลเข้ามา ค่าจากฐานข้อมูลต้องผ่าน moneyDecimal */
const money = (value: Prisma.Decimal | number | null) => Number(value ?? 0);
/** ปัดเป็นสตางค์ กันทศนิยมลอยจากการบวกเลขทศนิยม */
const round2 = (value: number) => Math.round(value * 100) / 100;

export async function loadAccountingReport(actor: Actor, query: AccountingQuery, now = new Date()): Promise<AccountingReport> {
  requirePermission(actor, "report.viewAllAgents");
  let range = resolveRange(query, now);

  /** id ของงวดที่อยู่ในรายงาน null = ไม่กรอง (ทุกงวด) */
  let reportDrawIds: string[] | null;
  if (query.drawIds) {
    // เปรียบเทียบรายงวด: ดูเฉพาะงวดที่ระบุ (งวดของ org นี้เท่านั้น ด้วยเงื่อนไข organizationId ด้านล่าง)
    const selected = query.drawIds.length > 0 ? await prisma.draw.findMany({
      where: { ...orgScope(actor), id: { in: query.drawIds } },
      select: { id: true, lotteryType: true, laoFamilyId: true },
    }) : [];
    const families = selected.map((draw) => draw.laoFamilyId).filter((id): id is string => Boolean(id));
    const paired = families.length > 0 ? await prisma.draw.findMany({
      where: { ...orgScope(actor), laoFamilyId: { in: families }, lotteryType: { in: ["LAO", "LAO_SET"] } },
      select: { id: true },
    }) : [];
    const selectedIds = [...new Set([...selected.map((draw) => draw.id), ...paired.map((draw) => draw.id)])];
    reportDrawIds = selectedIds;
    range = { from: "", to: "", label: "งวดที่เลือก" };
  } else if (query.period === "all") {
    reportDrawIds = null;
  } else if (query.period === "current_draw" || query.period === "previous_draw") {
    const drawIndex = query.period === "current_draw" ? 0 : 1;
    // หาแยกตามหมวดรายงาน: รัฐบาล และลาวรวมลาวชุด (หนึ่ง family = หนึ่งงวด)
    const categories = [
      ...(query.lotteries.includes("THAI_GOVERNMENT") ? [["THAI_GOVERNMENT"] as LotteryType[]] : []),
      ...(query.lotteries.includes("LAO") || query.lotteries.includes("LAO_SET") ? [["LAO", "LAO_SET"] as LotteryType[]] : []),
    ];
    const candidatesByCategory = await Promise.all(categories.map((lotteryTypes) => prisma.draw.findMany({
      where: { ...orgScope(actor), lotteryType: { in: lotteryTypes }, opensAt: { lte: now } },
      orderBy: { cutoffAt: "desc" },
      take: (drawIndex + 1) * lotteryTypes.length,
      select: { id: true, name: true, lotteryType: true, drawDate: true, cutoffAt: true, status: true, laoFamilyId: true },
    })));
    const drawIds = candidatesByCategory.flatMap((draws) => groupReportDraws(draws)[drawIndex]?.memberIds ?? []);
    reportDrawIds = drawIds;
    range = { ...range, label: query.period === "current_draw" ? "งวดนี้ (ล่าสุดของแต่ละประเภทหวย)" : "งวดที่แล้ว (ก่อนหน้าของแต่ละประเภทหวย)" };
  } else {
    /*
     * วันของงวด = drawDate ถ้ามี ไม่งั้นวันปิดรับตามเวลาไทย (drawDay) คิดใน TS แทน INTERVAL/::date ของ Postgres
     * ซึ่ง SQLite/D1 ไม่มี ดึงงวดที่อาจอยู่ในช่วงด้วยขอบเวลา UTC ที่กว้างพอ แล้วตัดด้วย drawDay ตัวเดียวกับที่หน้ารายงานแสดง
     */
    const from = range.from ? new Date(`${range.from}T00:00:00Z`) : undefined;
    const to = range.to ? new Date(`${range.to}T00:00:00Z`) : undefined;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const candidates = await prisma.draw.findMany({
      where: {
        ...orgScope(actor),
        OR: [
          { drawDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } },
          { drawDate: null, cutoffAt: { ...(from ? { gte: new Date(from.getTime() - DAY_MS) } : {}), ...(to ? { lt: new Date(to.getTime() + DAY_MS) } : {}) } },
        ],
      },
      select: { id: true, drawDate: true, cutoffAt: true },
    });
    reportDrawIds = candidates.filter((draw) => inRange(drawDay(draw), range.from || undefined, range.to || undefined)).map((draw) => draw.id);
  }
  const lotteryFilter = query.lotteries.length === 0
    ? Prisma.sql`AND FALSE`
    // เทียบเป็น text เพื่อให้ raw query ทำงานได้ทั้ง public schema และ schema แยกของ integration test
    : Prisma.sql`AND CAST(d."lotteryType" AS TEXT) IN (${Prisma.join(query.lotteries)})`;

  type SalesRow = {
    drawId: string; agentId: string; bills: number; winners: number;
    /** จำนวนเต็มสตางค์ */
    gross: bigint | null; payout: bigint | null;
  };
  const salesRows = (drawFilter: Prisma.Sql) => rawRows<SalesRow>(Prisma.sql`
    SELECT b."drawId", b."agentId",
           CAST(COUNT(*) AS INTEGER) AS bills,
           CAST(COUNT(DISTINCT LOWER(TRIM(b.title))) FILTER (WHERE b."totalPayout" > 0) AS INTEGER) AS winners,
           COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS gross,
           COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
    FROM ${table("bills")} b
    JOIN ${table("draws")} d ON d.id = b."drawId"
    WHERE b."organizationId" = ${actor.organizationId}
      AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      ${drawFilter}
      ${lotteryFilter}
      ${query.agentId ? Prisma.sql`AND b."agentId" = ${query.agentId}` : Prisma.empty}
    GROUP BY b."drawId", b."agentId"
  `, { gross: "bigint", payout: "bigint" });
  /*
   * แบ่ง id งวดเป็นก้อนให้ไม่เกินจำนวนพารามิเตอร์ต่อคำสั่งของ D1 (ช่วงวันยาวมีงวดได้หลายร้อย)
   * GROUP BY มี drawId แถวของแต่ละก้อนจึงไม่ทับกัน ต่อกันแล้วได้ผลเท่าคิวรีเดียว
   */
  const DRAW_IDS_PER_QUERY = MAX_PARAMS_PER_STATEMENT - 10;
  const drawIdChunks: string[][] = [];
  for (let start = 0; reportDrawIds && start < reportDrawIds.length; start += DRAW_IDS_PER_QUERY) {
    drawIdChunks.push(reportDrawIds.slice(start, start + DRAW_IDS_PER_QUERY));
  }
  const rows = reportDrawIds === null
    ? await salesRows(Prisma.empty)
    : (await Promise.all(drawIdChunks.map((ids) => salesRows(Prisma.sql`AND b."drawId" IN (${Prisma.join(ids)})`)))).flat();

  /*
   * จำนวนบิลและลูกค้าที่ถูกรางวัล นับต่องวดที่ผู้ใช้เห็น
   * บิลหรือลูกค้าที่อยู่ทั้งเลข 2-3 ตัวและแบบชุดของหวยลาวงวดเดียวกันนับครั้งเดียว บวกจากสองแถวจะได้เกินจริง
   */
  const drawIds = [...new Set(rows.map((row) => row.drawId))];
  const familyRows = drawIds.length === 0 ? [] : await prisma.$queryRaw<{ family: string; agentId: string; bills: number; winners: number }[]>(Prisma.sql`
    SELECT ${drawFamilySql} AS family, b."agentId",
           CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills,
           CAST(COUNT(DISTINCT LOWER(TRIM(b.title))) FILTER (WHERE b."totalPayout" > 0) AS INTEGER) AS winners
    FROM ${table("bills")} b
    JOIN ${table("draws")} d ON d.id = b."drawId"
    WHERE b."organizationId" = ${actor.organizationId}
      AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}
      ${query.agentId ? Prisma.sql`AND b."agentId" = ${query.agentId}` : Prisma.empty}
    GROUP BY 1, 2
  `);
  const familyCounts = new Map(familyRows.map((row) => [`${row.family}:${row.agentId}`, row]));
  const agentIds = [...new Set(rows.map((row) => row.agentId))];
  const [draws, agents, settlements] = drawIds.length === 0 ? [[], [], []] : await Promise.all([
    prisma.draw.findMany({
      where: { ...orgScope(actor), id: { in: drawIds } },
      select: { id: true, name: true, lotteryType: true, drawDate: true, cutoffAt: true, status: true, laoFamilyId: true },
    }),
    prisma.agent.findMany({
      where: { ...orgScope(actor), id: { in: agentIds } },
      select: {
        id: true, code: true, name: true, commissionRate: true, laoCommissionRate: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    }),
    prisma.settlement.findMany({
      where: { ...orgScope(actor), drawId: { in: drawIds }, agentId: { in: agentIds } },
      select: {
        drawId: true, agentId: true, commission: true,
        commissionRateSnapshot: true,
        commissionBaseRateSnapshot: true,
        commissionPromotionApplied: true,
      },
    }),
  ]);
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const settlementByKey = new Map(settlements.map((row) => [`${row.drawId}:${row.agentId}`, row]));
  // จัดกลุ่มครั้งเดียว ป้องกัน O(จำนวนงวด × จำนวนแถว) เมื่อเลือก "ทั้งหมด"
  const rowsByDraw = new Map<string, typeof rows>();
  for (const row of rows) {
    const grouped = rowsByDraw.get(row.drawId) ?? [];
    grouped.push(row);
    rowsByDraw.set(row.drawId, grouped);
  }

  const thresholdGross = thresholdGrossOf(draws, rows.map((row) => ({ agentId: row.agentId, drawId: row.drawId, gross: moneyDecimal(row.gross) })));
  const physicalDrawRows = draws.map((draw) => {
    const settled = SETTLED.includes(draw.status);
    const lines: AccountingAgentLine[] = (rowsByDraw.get(draw.id) ?? [])
      .map((row) => {
        const agent = agentById.get(row.agentId)!;
        const gross = moneyDecimal(row.gross).toNumber();
        /*
         * ของเดิมประมาณค่าคอมของงวดที่ยังไม่คำนวณด้วยเรตปกติเสมอ
         * งวดที่ยอดถึงเกณฑ์โปรโมชั่นแล้วจึงแสดงต่ำกว่าที่ต้องจ่ายจริง
         * และสมุดบัญชีก็ไม่มีอะไรบอกว่างวดไหนใช้เรตพิเศษ
         */
        const basis = drawCommission({
          agent: agentPromotionOf(agent),
          lotteryType: draw.lotteryType,
          drawDay: drawDay(draw),
          gross: new Prisma.Decimal(gross),
          promotionGross: thresholdGross(row.agentId, draw.id),
          payout: moneyDecimal(row.payout),
          settlement: settlementFactsOf(settlementByKey.get(`${draw.id}:${row.agentId}`)),
        });
        const rate = money(basis.rate);
        const commission = round2(money(basis.commission));
        const net = round2(gross - commission);
        const payout = settled ? moneyDecimal(row.payout).toNumber() : 0;
        return {
          agentId: agent.id,
          code: agent.code,
          name: agent.name,
          commissionRate: rate,
          baseCommissionRate: money(basis.baseRate),
          promotionApplied: basis.promotionApplied,
          bills: row.bills,
          winners: settled ? row.winners : 0,
          gross,
          commission,
          estimated: basis.estimated,
          net,
          payout,
          profit: settled ? round2(net - payout) : null,
        };
      })
      .sort((a, b) => b.gross - a.gross || a.code.localeCompare(b.code));
    const sum = (pick: (line: AccountingAgentLine) => number) => round2(lines.reduce((total, line) => total + pick(line), 0));
    return {
      drawId: draw.id,
      drawIds: [draw.id],
      name: draw.name,
      lotteryType: draw.lotteryType,
      category: draw.lotteryType === "THAI_GOVERNMENT" ? "THAI_GOVERNMENT" as const : "LAO_COMBINED" as const,
      drawDate: draw.drawDate,
      cutoffAt: draw.cutoffAt,
      status: draw.status,
      settled,
      bills: sum((line) => line.bills),
      winners: sum((line) => line.winners),
      gross: sum((line) => line.gross),
      commission: sum((line) => line.commission),
      estimated: lines.some((line) => line.estimated),
      net: sum((line) => line.net),
      payout: sum((line) => line.payout),
      profit: settled ? sum((line) => line.profit ?? 0) : null,
      agents: lines,
    };
  });

  const physicalById = new Map(physicalDrawRows.map((draw) => [draw.drawId, draw]));
  const drawRows: AccountingDrawRow[] = groupReportDraws(draws).map((logical) => {
    const members = logical.memberIds.map((id) => physicalById.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row));
    const linesByAgent = new Map<string, AccountingAgentLine>();
    for (const member of members) {
      for (const line of member.agents) {
        const current = linesByAgent.get(line.agentId);
        if (!current) linesByAgent.set(line.agentId, { ...line });
        else linesByAgent.set(line.agentId, {
          ...current,
          bills: current.bills + line.bills,
          winners: current.winners + line.winners,
          // สองฝั่งได้เรตไม่เท่ากัน (คำนวณแล้วฝั่งเดียว อีกฝั่งยังเป็นประมาณการ) แสดงเรตเฉลี่ยจริงของยอดรวม ค่าคอมหารยอดขายจะได้ตรงกับตัวเลขที่เห็น
          commissionRate: current.commissionRate === line.commissionRate || current.gross + line.gross === 0
            ? current.commissionRate
            : round2((current.commission + line.commission) / (current.gross + line.gross) * 100),
          promotionApplied: current.promotionApplied || line.promotionApplied,
          gross: round2(current.gross + line.gross),
          commission: round2(current.commission + line.commission),
          estimated: current.estimated || line.estimated,
          net: round2(current.net + line.net),
          payout: round2(current.payout + line.payout),
          profit: current.profit === null || line.profit === null ? null : round2(current.profit + line.profit),
        });
      }
    }
    const lines = [...linesByAgent.values()].map((line) => {
      const counts = familyCounts.get(`${drawFamilyKey(logical)}:${line.agentId}`);
      return { ...line, bills: counts?.bills ?? line.bills, winners: Math.min(line.winners, counts?.winners ?? line.winners) };
    }).sort((a, b) => b.gross - a.gross || a.code.localeCompare(b.code));
    const settled = members.length > 0 && members.every((row) => row.settled);
    const sum = (pick: (line: AccountingAgentLine) => number) => round2(lines.reduce((total, line) => total + pick(line), 0));
    return {
      drawId: logical.id,
      drawIds: logical.memberIds,
      name: logical.name,
      lotteryType: logical.lotteryType,
      category: logical.category,
      drawDate: logical.drawDate,
      cutoffAt: logical.cutoffAt,
      status: logical.status,
      settled,
      bills: sum((line) => line.bills),
      winners: sum((line) => line.winners),
      gross: sum((line) => line.gross),
      commission: sum((line) => line.commission),
      estimated: lines.some((line) => line.estimated),
      net: sum((line) => line.net),
      payout: sum((line) => line.payout),
      profit: settled ? sum((line) => line.profit ?? 0) : null,
      agents: lines,
    };
  }).sort((a, b) => a.cutoffAt.getTime() - b.cutoffAt.getTime());

  const byAgent = new Map<string, AccountingAgentSummary>();
  for (const draw of drawRows) {
    for (const line of draw.agents) {
      const current = byAgent.get(line.agentId) ?? {
        agentId: line.agentId, code: line.code, name: line.name, commissionRate: line.commissionRate,
        baseRates: [], promotionRates: [], promotionDraws: 0,
        draws: 0, bills: 0, winners: 0, gross: 0, commission: 0, net: 0, payout: 0, profit: 0, pendingDraws: 0,
        settledGross: 0, settledCommission: 0,
      };
      if (line.promotionApplied) current.promotionDraws += 1;
      current.draws += 1;
      current.bills += line.bills;
      current.winners += line.winners;
      current.gross = round2(current.gross + line.gross);
      current.commission = round2(current.commission + line.commission);
      current.net = round2(current.net + line.net);
      current.payout = round2(current.payout + line.payout);
      if (line.profit === null) current.pendingDraws += 1;
      else {
        current.profit = round2(current.profit + line.profit);
        current.settledGross = round2(current.settledGross + line.gross);
        current.settledCommission = round2(current.settledCommission + line.commission);
      }
      byAgent.set(line.agentId, current);
    }
  }

  // เรตที่ใช้จริงเก็บจากแต่ละฝั่งก่อนรวม ไม่ใช่เรตเฉลี่ยของงวดหวยลาว
  for (const line of physicalDrawRows.flatMap((draw) => draw.agents)) {
    const summary = byAgent.get(line.agentId);
    if (!summary) continue;
    const rates = line.promotionApplied ? summary.promotionRates : summary.baseRates;
    if (!rates.includes(line.commissionRate)) rates.push(line.commissionRate);
    rates.sort((a, b) => a - b);
  }

  const sumDraws = (pick: (row: AccountingDrawRow) => number) => round2(drawRows.reduce((total, row) => total + pick(row), 0));
  return {
    range,
    draws: drawRows,
    agents: [...byAgent.values()].sort((a, b) => b.gross - a.gross || a.code.localeCompare(b.code)),
    totals: {
      draws: drawRows.length,
      settledDraws: drawRows.filter((row) => row.settled).length,
      bills: sumDraws((row) => row.bills),
      winners: sumDraws((row) => row.winners),
      gross: sumDraws((row) => row.gross),
      commission: sumDraws((row) => row.commission),
      net: sumDraws((row) => row.net),
      payout: sumDraws((row) => row.payout),
      profit: sumDraws((row) => row.profit ?? 0),
      settledGross: sumDraws((row) => (row.settled ? row.gross : 0)),
      settledCommission: sumDraws((row) => (row.settled ? row.commission : 0)),
      pendingGross: sumDraws((row) => (row.settled ? 0 : row.gross)),
    },
  };
}
