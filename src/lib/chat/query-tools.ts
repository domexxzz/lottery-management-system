import { moneyText } from "@/lib/money";
import { rawRows } from "@/lib/raw-rows";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Actor } from "@/lib/auth/context";
import { databaseSchema, prisma } from "@/lib/db";
import { inListSql } from "@/lib/batch";
import { drawDisplayName } from "@/lib/bills/betting";
import { drawFamilySql, slipKeySql } from "@/lib/bills/slip-sql";
import { recentVisibleDraws } from "@/lib/draws/family";
import { sanitizeLabel } from "./sanitize";
import { groupByUtcMonth, toInstant, type RawInstant } from "@/lib/utc-month";

/**
 * ชุดคำถามที่ผู้ช่วยเรียกใช้เองได้ เพื่อดึงข้อมูลจริงมาตอบ
 *
 * ทำไมไม่ให้โมเดลเขียน SQL เอง
 *
 * ความปลอดภัยทั้งระบบตั้งอยู่บนการจำกัดขอบเขตด้วย organizationId
 * ถ้าโมเดลเขียน SQL ได้อิสระ มันข้ามขอบเขตนั้นได้ในบรรทัดเดียว
 * และไม่มีทางทดสอบล่วงหน้าได้ว่าคิวรีที่มันจะเขียนครั้งหน้าปลอดภัยหรือไม่
 *
 * ที่นี่จึงกลับด้าน: คิวรีเขียนไว้ล่วงหน้าและผูกขอบเขตไว้แน่น
 * โมเดลมีหน้าที่เลือกว่าจะใช้อันไหนและใส่พารามิเตอร์อะไร
 * ผลที่ได้เหมือนกันสำหรับผู้ใช้ — ถามเป็นภาษาไทยแล้วได้ข้อมูลจริง
 * แต่ขอบเขตองค์กรรั่วไม่ได้เลย เพราะไม่มีเส้นทางให้รั่ว
 *
 * ทุกการคำนวณเกิดใน PostgreSQL ไม่ใช่ในโมเดล และไม่มีข้อความจากผู้ใช้
 * ถูกต่อเข้าไปใน SQL แม้แต่ตัวอักษรเดียว — พารามิเตอร์ผ่าน zod แล้วผูกด้วย Prisma
 */

const COUNTED = Prisma.sql`'CONFIRMED', 'LOCKED', 'SETTLED'`;

function table(name: string): Prisma.Sql {
  const schema = databaseSchema().replace(/[^A-Za-z0-9_]/g, "");
  return Prisma.raw(`"${schema}"."${name}"`);
}

/** ยอดเงินจาก raw SQL เป็นจำนวนเต็มสตางค์ แปลงเป็นบาทที่นี่ */
function money(value: bigint | Prisma.Decimal | null | undefined): string {
  return moneyText(value);
}

/** สัดส่วนเป็นเปอร์เซ็นต์อยู่แล้ว ไม่ใช่เงิน จึงไม่แปลงหน่วย */
function percent(value: Prisma.Decimal | number | null | undefined): string {
  return Number(value ?? 0).toFixed(2);
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

/** เพดานแถวที่ส่งกลับ กันไม่ให้ผลลัพธ์ล้น prompt และกันคิวรีหนักเกินไป */
const MAX_LIMIT = 25;
const limitSchema = z.coerce.number().int().min(1).max(MAX_LIMIT).default(10);

export type QueryResult = {
  tool: string;
  params: Record<string, unknown>;
  /** จำนวนแถวที่ได้จริง 0 = ไม่มีข้อมูล ต้องบอกผู้ใช้ตรง ๆ ห้ามเดาแทน */
  rowCount: number;
  /** ช่วงข้อมูลที่คิวรีนี้ครอบคลุม ใช้ตรวจว่าตอบตรงกับที่ถามหรือไม่ */
  coverage: string;
  rows: Record<string, unknown>[];
};

type ToolDefinition = {
  name: string;
  /** คำอธิบายที่ส่งให้โมเดลใช้เลือก เขียนด้วยคำที่ผู้ใช้จริงพูด */
  description: string;
  schema: z.ZodType;
  run: (actor: Actor, params: never) => Promise<{ coverage: string; rows: Record<string, unknown>[] }>;
};

function define<S extends z.ZodType>(definition: {
  name: string;
  description: string;
  schema: S;
  run: (
    actor: Actor,
    params: z.infer<S>,
  ) => Promise<{ coverage: string; rows: Record<string, unknown>[] }>;
}): ToolDefinition {
  return definition as unknown as ToolDefinition;
}

// ---------------------------------------------------------------- คิวรี

const drawProfitRanking = define({
  name: "draw_profit_ranking",
  description:
    "จัดอันดับรอบตามกำไรขาดทุนสุทธิ (net) ใช้ตอบ รอบไหนกำไรสุด รอบไหนขาดทุนสุด เทียบกำไรรายงวด อันดับกำไร",
  schema: z.object({
    order: z.enum(["best", "worst"]).default("best"),
    limit: limitSchema,
  }),
  async run(actor, params) {
    const rows = await rawRows<{ draw_name: string; cutoff_at: Date; gross: bigint | null; payout: bigint | null; commission: bigint | null; net: bigint | null }>(Prisma.sql`
      SELECT MIN(d."name") AS draw_name,
             MAX(d."cutoffAt") AS cutoff_at,
             CAST(SUM(s."gross") AS BIGINT) AS gross,
             CAST(SUM(s."payout") AS BIGINT) AS payout,
             CAST(SUM(s."commission") AS BIGINT) AS commission,
             CAST(SUM(s."net") AS BIGINT) AS net
      FROM ${table("settlements")} s
      JOIN ${table("draws")} d ON d."id" = s."drawId"
      WHERE s."organizationId" = ${actor.organizationId}
      GROUP BY ${drawFamilySql}
      ORDER BY CAST(SUM(s."net") AS BIGINT) ${params.order === "best" ? Prisma.raw("DESC") : Prisma.raw("ASC")}
      LIMIT ${params.limit}
    `, { cutoff_at: "date", gross: "bigint", payout: "bigint", commission: "bigint", net: "bigint" });
    return {
      coverage: "ทุกรอบที่คำนวณ Settlement แล้ว รอบที่ยังไม่คำนวณไม่อยู่ในผลนี้",
      rows: rows.map((row, index) => ({
        rank: index + 1,
        drawName: sanitizeLabel(drawDisplayName(row.draw_name)),
        cutoffAt: row.cutoff_at.toISOString(),
        sales: money(row.gross),
        prizeExpense: money(row.payout),
        commission: money(row.commission),
        net: money(row.net),
      })),
    };
  },
});

const customerRanking = define({
  name: "customer_ranking",
  description:
    "จัดอันดับลูกค้า ใช้ตอบ ลูกค้าคนไหนซื้อเยอะสุด ลูกค้ารายใหญ่ ใครซื้อบ่อยสุด ใครถูกรางวัลมากสุด",
  schema: z.object({
    metric: z.enum(["spend", "bills", "winnings"]).default("spend"),
    limit: limitSchema,
  }),
  async run(actor, params) {
    const orderBy =
      params.metric === "bills"
        ? Prisma.sql`COUNT(DISTINCT ${slipKeySql})`
        : params.metric === "winnings"
          ? Prisma.raw('SUM(b."totalPayout")')
          : Prisma.raw('SUM(b."totalStake")');
    const rows = await rawRows<{
        customer_reference: string;
        bills: unknown;
        draws_played: unknown;
        spend: bigint | null;
        avg_bill: bigint | null;
        winnings: bigint | null;
      }>(Prisma.sql`
      SELECT b."title" AS customer_reference,
             COUNT(DISTINCT ${slipKeySql}) AS bills,
             COUNT(DISTINCT ${drawFamilySql}) AS draws_played,
             CAST(SUM(b."totalStake") AS BIGINT) AS spend,
             -- AVG ของสตางค์ได้ทศนิยม ปัดเป็นจำนวนเต็มใน SQL เพื่อให้ Postgres
             -- กับ SQLite ได้ค่าเท่ากัน และฝั่ง TS รับเป็นสตางค์เหมือนคอลัมน์อื่น
             CAST(ROUND(1.0 * SUM(b."totalStake") / COUNT(DISTINCT ${slipKeySql})) AS BIGINT) AS avg_bill,
             CAST(SUM(b."totalPayout") AS BIGINT) AS winnings
      FROM ${table("bills")} b
      JOIN ${table("draws")} d ON d."id" = b."drawId"
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
      GROUP BY b."title"
      ORDER BY ${orderBy} DESC, b."title" ASC
      LIMIT ${params.limit}
    `, { spend: "bigint", avg_bill: "bigint", winnings: "bigint" });
    return {
      coverage: "ลูกค้าทุกรายจากบิลที่ยืนยันแล้วทุกรอบ ระบุด้วยรหัสอ้างอิงลูกค้าในบิล",
      rows: rows.map((row, index) => ({
        rank: index + 1,
        customerReference: sanitizeLabel(row.customer_reference),
        bills: num(row.bills),
        drawsPlayed: num(row.draws_played),
        totalSpend: money(row.spend),
        averageBill: money(row.avg_bill),
        totalWinnings: money(row.winnings),
      })),
    };
  },
});

const customerDetail = define({
  name: "customer_detail",
  description:
    "ดูประวัติของลูกค้าหนึ่งราย ใช้เมื่อผู้ใช้ระบุชื่อหรือรหัสลูกค้า เช่น ลูกค้าคนนี้ซื้ออะไรบ้าง เคยถูกรางวัลไหม",
  schema: z.object({
    customerReference: z.string().trim().min(1).max(120),
    limit: limitSchema,
  }),
  async run(actor, params) {
    const rows = await rawRows<{
        draw_name: string;
        cutoff_at: Date;
        draw_sequence: number | null;
        stake: bigint | null;
        payout: bigint | null;
        items: unknown;
      }>(Prisma.sql`
      SELECT MIN(d."name") AS draw_name,
             MAX(d."cutoffAt") AS cutoff_at,
             MIN(b."drawSequence") AS draw_sequence,
             CAST(SUM(b."totalStake") AS BIGINT) AS stake,
             CAST(SUM(b."totalPayout") AS BIGINT) AS payout,
             SUM((SELECT COUNT(*) FROM ${table("bill_items")} bi WHERE bi."billId" = b."id")) AS items
      FROM ${table("bills")} b
      JOIN ${table("draws")} d ON d."id" = b."drawId"
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
        AND b."title" = ${params.customerReference}
      GROUP BY ${slipKeySql}, ${drawFamilySql}
      ORDER BY MAX(d."cutoffAt") DESC
      LIMIT ${params.limit}
    `, { cutoff_at: "date", stake: "bigint", payout: "bigint" });
    return {
      coverage: `บิลที่ยืนยันแล้วของลูกค้า ${sanitizeLabel(params.customerReference)} เรียงจากรอบล่าสุด`,
      rows: rows.map((row) => ({
        drawName: sanitizeLabel(drawDisplayName(row.draw_name)),
        cutoffAt: row.cutoff_at.toISOString(),
        billNumber: row.draw_sequence === null ? "บิลร่าง" : `บิล ${row.draw_sequence}`,
        items: num(row.items),
        spend: money(row.stake),
        winnings: money(row.payout),
      })),
    };
  },
});

const numberDemand = define({
  name: "number_demand",
  description:
    "เลขที่ลูกค้าซื้อมากที่สุด ใช้ตอบ เลขไหนขายดี เลขฮิต เลขมาแรง เป็นข้อมูลความต้องการซื้อ ไม่ใช่การทำนายผล",
  schema: z.object({
    scope: z.enum(["current_draw", "all_draws"]).default("all_draws"),
    limit: limitSchema,
  }),
  async run(actor, params) {
    const currentDraw =
      params.scope === "current_draw"
        ? (await recentVisibleDraws(actor.organizationId, 1))[0] ?? null
        : null;

    if (params.scope === "current_draw" && !currentDraw) {
      return { coverage: "ยังไม่มีรอบในระบบ", rows: [] };
    }

    const drawFilter = currentDraw
      ? Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, currentDraw.memberIds)}`
      : Prisma.empty;

    const rows = await rawRows<{ number: string; prize_type: string; item_count: unknown; stake: bigint | null }>(Prisma.sql`
      SELECT bi."number" AS number,
             pt."name" AS prize_type,
             COUNT(*) AS item_count,
             CAST(SUM(bi."stake") AS BIGINT) AS stake
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b."id" = bi."billId"
      JOIN ${table("prize_types")} pt ON pt."id" = bi."prizeTypeId"
      WHERE bi."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
        ${drawFilter}
      GROUP BY bi."number", pt."name"
      ORDER BY COUNT(*) DESC, CAST(SUM(bi."stake") AS BIGINT) DESC, bi."number" ASC
      LIMIT ${params.limit}
    `, { stake: "bigint" });
    return {
      coverage: currentDraw
        ? `เฉพาะรอบ ${sanitizeLabel(currentDraw.name)}`
        : "ทุกรอบจากบิลที่ยืนยันแล้ว",
      rows: rows.map((row, index) => ({
        rank: index + 1,
        number: row.number,
        prizeType: sanitizeLabel(row.prize_type),
        itemCount: num(row.item_count),
        stake: money(row.stake),
      })),
    };
  },
});

const prizeTypeMix = define({
  name: "prize_type_mix",
  description:
    "สัดส่วนยอดขายแยกตามประเภทรางวัล ใช้ตอบ ลูกค้าชอบเล่นอะไร ประเภทไหนขายดี product mix",
  schema: z.object({ limit: limitSchema }),
  async run(actor, params) {
    const rows = await rawRows<{ prize_type: string; item_count: unknown; stake: bigint | null; share: Prisma.Decimal | null }>(Prisma.sql`
      SELECT pt."name" AS prize_type,
             COUNT(*) AS item_count,
             CAST(SUM(bi."stake") AS BIGINT) AS stake,
             ROUND(
               100.0 * CAST(SUM(bi."stake") AS BIGINT) / NULLIF(SUM(CAST(SUM(bi."stake") AS BIGINT)) OVER (), 0),
               2
             ) AS share
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b."id" = bi."billId"
      JOIN ${table("prize_types")} pt ON pt."id" = bi."prizeTypeId"
      WHERE bi."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
      GROUP BY pt."name"
      ORDER BY CAST(SUM(bi."stake") AS BIGINT) DESC
      LIMIT ${params.limit}
    `, { stake: "bigint" });
    return {
      coverage: "ทุกรอบจากบิลที่ยืนยันแล้ว sharePercent คือสัดส่วนยอดเดิมพันของทั้งระบบ",
      rows: rows.map((row, index) => ({
        rank: index + 1,
        prizeType: sanitizeLabel(row.prize_type),
        itemCount: num(row.item_count),
        stake: money(row.stake),
        sharePercent: percent(row.share),
      })),
    };
  },
});

const agentPerformance = define({
  name: "agent_performance",
  description: "ผลงานตัวแทน ใช้ตอบ Agent คนไหนขายดี ยอดตัวแทน ช่องทางไหนทำเงิน",
  schema: z.object({ limit: limitSchema }),
  async run(actor, params) {
    const rows = await rawRows<{
        code: string;
        name: string;
        bills: unknown;
        customers: unknown;
        sales: bigint | null;
        payout: bigint | null;
      }>(Prisma.sql`
      SELECT a."code" AS code,
             a."name" AS name,
             COUNT(DISTINCT ${slipKeySql}) AS bills,
             COUNT(DISTINCT b."title") AS customers,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS sales,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${table("agents")} a
      LEFT JOIN ${table("bills")} b
        ON b."agentId" = a."id"
       AND b."status" IN (${COUNTED})
      WHERE a."organizationId" = ${actor.organizationId}
      GROUP BY a."id", a."code", a."name"
      ORDER BY COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) DESC, a."code" ASC
      LIMIT ${params.limit}
    `, { sales: "bigint", payout: "bigint" });
    return {
      coverage: "ตัวแทนทุกรายในองค์กร รวมรายที่ยังไม่มียอดขาย",
      rows: rows.map((row, index) => ({
        rank: index + 1,
        agentCode: row.code,
        agentName: sanitizeLabel(row.name),
        bills: num(row.bills),
        customers: num(row.customers),
        sales: money(row.sales),
        prizeExpense: money(row.payout),
      })),
    };
  },
});

const salesByMonth = define({
  name: "sales_by_month",
  description:
    "ยอดขายรายเดือน ใช้ตอบคำถามที่อ้างถึงเดือน เช่น เดือนนี้ขายได้เท่าไร แล้วเดือนก่อนล่ะ เทียบรายเดือน",
  schema: z.object({ limit: limitSchema }),
  async run(actor, params) {
    /* หนึ่งแถวต่องวด แล้วรวมเป็นเดือนฝั่ง TS แทน TO_CHAR ที่ SQLite ไม่มี
       จำนวนงวดต่อองค์กรน้อย การดึงทุกงวดจึงไม่ใช่ภาระ ยอดเงินรวมด้วย bigint
       จึงไม่มีเศษหาย ดู utc-month.ts ว่าทำไมเป็นเดือนแบบ UTC */
    const perDraw = await rawRows<{ cutoff_at: RawInstant; bills: unknown; sales: bigint | null; payout: bigint | null }>(Prisma.sql`
      SELECT MAX(d."cutoffAt") AS cutoff_at,
             COUNT(DISTINCT ${slipKeySql}) AS bills,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS sales,
             COALESCE(CAST(SUM(b."totalPayout") AS BIGINT), 0) AS payout
      FROM ${table("draws")} d
      LEFT JOIN ${table("bills")} b
        ON b."drawId" = d."id"
       AND b."status" IN (${COUNTED})
      WHERE d."organizationId" = ${actor.organizationId}
      GROUP BY ${drawFamilySql}
    `, { sales: "bigint", payout: "bigint" });
    const months = groupByUtcMonth(perDraw, (row) => row.cutoff_at).slice(0, params.limit);
    return {
      coverage: "จัดกลุ่มตามเดือนของเวลาปิดรับ เรียงจากเดือนล่าสุด",
      rows: months.map(({ period, rows: draws }) => ({
        month: period,
        draws: draws.length,
        bills: draws.reduce((sum, row) => sum + num(row.bills), 0),
        sales: money(draws.reduce((sum, row) => sum + (row.sales ?? 0n), 0n)),
        prizeExpense: money(draws.reduce((sum, row) => sum + (row.payout ?? 0n), 0n)),
      })),
    };
  },
});

const churnedCustomers = define({
  name: "churned_customers",
  description:
    "ลูกค้าที่เคยซื้อแต่หายไป ใช้ตอบ ลูกค้าคนไหนไม่กลับมาซื้อ ใครหายไป ลูกค้าเลิกเล่น",
  schema: z.object({
    windowDraws: z.coerce.number().int().min(1).max(12).default(3),
    limit: limitSchema,
  }),
  async run(actor, params) {
    const recent = await recentVisibleDraws(actor.organizationId, params.windowDraws);
    if (recent.length === 0) return { coverage: "ยังไม่มีรอบในระบบ", rows: [] };

    const recentIds = recent.flatMap((draw) => draw.memberIds);
    const rows = await rawRows<{ customer_reference: string; bills: unknown; spend: bigint | null; last_draw: string; last_cutoff: RawInstant }>(Prisma.sql`
      SELECT b."title" AS customer_reference,
             COUNT(DISTINCT ${slipKeySql}) AS bills,
             CAST(SUM(b."totalStake") AS BIGINT) AS spend,
             -- ชื่องวดล่าสุดของลูกค้า เดิมใช้ (ARRAY_AGG(... ORDER BY ...))[1] ซึ่ง SQLite ไม่มี
             -- subquery แบบ ORDER BY ... LIMIT 1 ได้ค่าเดียวกันและพอร์ตได้
             -- id เป็นตัวตัดสินเมื่อเวลาปิดรับเท่ากัน ผลจึงคงที่ทุกครั้ง
             (SELECT d2."name"
                FROM ${table("bills")} b2
                JOIN ${table("draws")} d2 ON d2."id" = b2."drawId"
               WHERE b2."organizationId" = ${actor.organizationId}
                 AND b2."status" IN (${COUNTED})
                 AND b2."title" = b."title"
               ORDER BY d2."cutoffAt" DESC, d2."id" DESC
               LIMIT 1) AS last_draw,
             MAX(d."cutoffAt") AS last_cutoff
      FROM ${table("bills")} b
      JOIN ${table("draws")} d ON d."id" = b."drawId"
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
      GROUP BY b."title"
      HAVING COUNT(*) FILTER (WHERE b."drawId" IN (${Prisma.join(recentIds)})) = 0
      ORDER BY CAST(SUM(b."totalStake") AS BIGINT) DESC, b."title" ASC
      LIMIT ${params.limit}
    `, { spend: "bigint" });
    return {
      coverage: `ลูกค้าที่ไม่มีบิลเลยใน ${recent.length} รอบล่าสุด เรียงจากยอดซื้อเดิมมากที่สุด`,
      rows: rows.map((row, index) => ({
        rank: index + 1,
        customerReference: sanitizeLabel(row.customer_reference),
        billsBefore: num(row.bills),
        spendBefore: money(row.spend),
        lastDraw: sanitizeLabel(drawDisplayName(row.last_draw)),
        lastSeenAt: toInstant(row.last_cutoff).toISOString(),
      })),
    };
  },
});

const riskByNumber = define({
  name: "risk_by_number",
  description:
    "ภาระผูกพันของรอบที่ยังไม่ปิดบัญชี ใช้ตอบ ถ้าเลขนี้ออกต้องจ่ายเท่าไร เลขไหนเสี่ยงสุด เจ็บหนักสุด",
  schema: z.object({ limit: limitSchema }),
  async run(actor, params) {
    const [draw] = await recentVisibleDraws(actor.organizationId, 1, {
      status: { notIn: ["CLOSED"] },
      bills: { some: { status: { in: ["CONFIRMED", "LOCKED", "SETTLED"] } } },
    });
    if (!draw) {
      return {
        coverage: "ไม่มีรอบที่ยังไม่ปิดบัญชีและมีบิลที่ยืนยันแล้ว จึงไม่มีภาระผูกพันค้างอยู่",
        rows: [],
      };
    }
    const rows = await rawRows<{ number: string; prize_type: string; item_count: unknown; stake: bigint | null; payout: bigint | null }>(Prisma.sql`
      SELECT bi."number" AS number,
             pt."name" AS prize_type,
             COUNT(*) AS item_count,
             CAST(SUM(bi."stake") AS BIGINT) AS stake,
             -- เงินรางวัลต่อรายการ = stake(สตางค์) * rate(หน่วยหนึ่งในหมื่น) / 10000
           -- หารด้วยจำนวนเต็มแบบปัดครึ่งขึ้นทีละแถวก่อนรวม ให้ตรงกับ
           -- itemPayoutSatang ใน src/lib/money.ts เป๊ะ ๆ และเป็นจำนวนเต็ม
           -- ล้วนจึงได้ผลเท่ากันทั้งบน Postgres และ SQLite
             CAST(SUM((2 * bi."stake" * bi."payoutRateSnapshot" + 10000) / 20000) AS BIGINT) AS payout
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b."id" = bi."billId"
      JOIN ${table("prize_types")} pt ON pt."id" = bi."prizeTypeId"
      WHERE bi."organizationId" = ${actor.organizationId}
        AND ${inListSql(Prisma.sql`b."drawId"`, draw.memberIds)}
        AND b."status" IN (${COUNTED})
      GROUP BY bi."number", pt."name"
      ORDER BY CAST(SUM((2 * bi."stake" * bi."payoutRateSnapshot" + 10000) / 20000) AS BIGINT) DESC
      LIMIT ${params.limit}
    `, { stake: "bigint", payout: "bigint" });
    return {
      coverage: `ภาระผูกพันของรอบ ${sanitizeLabel(draw.name)} คำนวณจากอัตราจ่ายที่ล็อกไว้ตอนยืนยันบิล`,
      rows: rows.map((row, index) => ({
        rank: index + 1,
        number: row.number,
        prizeType: sanitizeLabel(row.prize_type),
        itemCount: num(row.item_count),
        stake: money(row.stake),
        payoutIfWins: money(row.payout),
      })),
    };
  },
});

const customerNumberRepeat = define({
  name: "customer_number_repeat",
  description:
    "ลูกค้าที่ซื้อเลขเดียวกันซ้ำหลายรายการ ใช้ตอบ ใครซื้อเลขเดิมซ้ำ ลูกค้าคนไหนตอกเลขเดียวกันหลายไม้ ซื้อเลขซ้ำกี่รายการ ยอดรวมของเลขนั้นเท่าไร",
  schema: z.object({
    /** นับว่าซ้ำเมื่อมีตั้งแต่กี่รายการขึ้นไปของเลขเดียวกัน */
    minItems: z.coerce.number().int().min(2).max(50).default(2),
    limit: limitSchema,
  }),
  async run(actor, params) {
    /*
     * จัดกลุ่มด้วยลูกค้ากับเลข ไม่รวมประเภทรางวัลเข้าไปในคีย์
     *
     * การซื้อเลขเดิมซ้ำเกิดได้สามทาง: กดซ้ำในบิลเดียวกัน คนละบิล หรือคนละประเภทรางวัล
     * ถ้าแยกตามประเภทรางวัลด้วย จะมองไม่เห็นกรณีสุดท้ายซึ่งเป็นพฤติกรรมที่ผู้ถามสนใจ
     */
    const rows = await rawRows<{
        customer_reference: string;
        number: string;
        item_count: unknown;
        stake: bigint | null;
        bills: unknown;
        draws: unknown;
        prize_types: unknown;
      }>(Prisma.sql`
      SELECT b."title" AS customer_reference,
             bi."number" AS number,
             COUNT(*) AS item_count,
             CAST(SUM(bi."stake") AS BIGINT) AS stake,
             COUNT(DISTINCT ${slipKeySql}) AS bills,
             COUNT(DISTINCT ${drawFamilySql}) AS draws,
             COUNT(DISTINCT bi."prizeTypeId") AS prize_types
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b."id" = bi."billId"
      JOIN ${table("draws")} d ON d."id" = b."drawId"
      WHERE bi."organizationId" = ${actor.organizationId}
        AND b."status" IN (${COUNTED})
      GROUP BY b."title", bi."number"
      HAVING COUNT(*) >= ${params.minItems}
      ORDER BY COUNT(*) DESC, CAST(SUM(bi."stake") AS BIGINT) DESC, b."title" ASC
      LIMIT ${params.limit}
    `, { stake: "bigint" });
    return {
      coverage: `ลูกค้าที่ซื้อเลขเดียวกันตั้งแต่ ${params.minItems} รายการขึ้นไป นับข้ามทุกบิลและทุกรอบจากบิลที่ยืนยันแล้ว`,
      rows: rows.map((row, index) => ({
        rank: index + 1,
        customerReference: sanitizeLabel(row.customer_reference),
        number: row.number,
        repeatedItems: num(row.item_count),
        totalStakeOnNumber: money(row.stake),
        billsInvolved: num(row.bills),
        drawsInvolved: num(row.draws),
        prizeTypesInvolved: num(row.prize_types),
      })),
    };
  },
});

export const QUERY_TOOLS: ToolDefinition[] = [
  drawProfitRanking,
  customerRanking,
  customerDetail,
  numberDemand,
  prizeTypeMix,
  agentPerformance,
  salesByMonth,
  churnedCustomers,
  riskByNumber,
  customerNumberRepeat,
];

const TOOLS_BY_NAME = new Map(QUERY_TOOLS.map((tool) => [tool.name, tool]));

/** รายการเครื่องมือที่ส่งให้โมเดลใช้ตัดสินใจ */
export function toolCatalog(): { name: string; description: string }[] {
  return QUERY_TOOLS.map((tool) => ({ name: tool.name, description: tool.description }));
}

export type QueryToolError = { tool: string; error: string };

/**
 * เรียกคิวรีตามที่โมเดลเลือก
 *
 * ชื่อเครื่องมือที่ไม่รู้จักและพารามิเตอร์ที่ผิดรูปแบบถูกปฏิเสธที่นี่
 * ไม่มีทางที่ค่าจากโมเดลจะไปถึง SQL โดยไม่ผ่าน zod ก่อน
 */
export async function runQueryTool(
  actor: Actor,
  name: string,
  rawParams: unknown,
): Promise<QueryResult | QueryToolError> {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) return { tool: name, error: "ไม่รู้จักเครื่องมือนี้" };

  const parsed = tool.schema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    return { tool: name, error: `พารามิเตอร์ไม่ถูกต้อง: ${parsed.error.issues[0]?.message ?? ""}` };
  }

  const outcome = await tool.run(actor, parsed.data as never);
  return {
    tool: name,
    params: parsed.data as Record<string, unknown>,
    rowCount: outcome.rows.length,
    coverage: outcome.coverage,
    rows: outcome.rows,
  };
}
