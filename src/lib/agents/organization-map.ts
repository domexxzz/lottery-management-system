import { moneyDecimal, rateDecimal } from "@/lib/money";
import { rawRows } from "@/lib/raw-rows";
import { Prisma } from "@prisma/client";
import { drawFamilySql, slipKeySql } from "@/lib/bills/slip-sql";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { databaseSchema, prisma } from "@/lib/db";
import { drawFilterSql, type DrawFilter } from "@/lib/draws/range";

const CUSTOMER_PREVIEW_LIMIT = 6;

/**
 * ยอดเงินที่ raw SQL คืนมา — จำนวนเต็มสตางค์
 *
 * SQL ไม่หารกลับเป็นบาทให้ เพราะ SQLite ไม่มีทศนิยมแบบ exact การหารใน SQL
 * จึงไม่พอร์ตได้ การแปลงหน่วยอยู่ที่ชั้น TS ทั้งหมด
 */
type MoneyValue = bigint | null;

function table(name: "agents" | "bills" | "draws" | "settlements" | "users") {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

function billWhere(actor: Actor, draws: DrawFilter) {
  return Prisma.sql`
    b."organizationId" = ${actor.organizationId}
    AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
    ${drawFilterSql(Prisma.sql`b."drawId"`, draws)}
  `;
}

function settlementWhere(actor: Actor, draws: DrawFilter) {
  return Prisma.sql`
    s."organizationId" = ${actor.organizationId}
    ${drawFilterSql(Prisma.sql`s."drawId"`, draws)}
  `;
}

function number(value: MoneyValue): number {
  return moneyDecimal(value).toNumber();
}

/** อัตราที่ไม่ซ้ำกัน เรียงจากน้อยไปมาก เพื่อให้ข้อความที่แสดงคงที่ */
function rates(values: MoneyValue[] | null): number[] {
  // อัตราเป็นหน่วยหนึ่งในหมื่น ไม่ใช่สตางค์ จึงใช้ rateDecimal
  return [...new Set((values ?? []).map((value) => rateDecimal(value).toNumber()))].sort((a, b) => a - b);
}

type StatRow = {
  agentId: string;
  sales: MoneyValue;
  billCount: number;
  payout: MoneyValue;
  thaiCommission: MoneyValue;
  laoCommission: MoneyValue;
  commission: MoneyValue;
  net: MoneyValue;
  /** ยอดขายเฉพาะงวดที่คำนวณ Settlement แล้ว */
  thaiSettledGross: MoneyValue;
  laoSettledGross: MoneyValue;
  /** จำนวนงวดที่ยอดถึงเกณฑ์โปรโมชั่นและได้เรตพิเศษจริง */
  thaiPromotionDraws: number;
  laoPromotionDraws: number;
  settledDraws: number;
};

/**
 * อัตราที่ใช้จริง แยกเป็นเรตปกติกับเรตโปรโมชั่น
 *
 * เก็บเป็นรายการของอัตราที่ไม่ซ้ำกัน ไม่ใช่ค่าเฉลี่ย เพราะค่าเฉลี่ยถ่วงน้ำหนัก
 * เป็นตัวเลขที่ไม่ปรากฏในข้อตกลงกับใครเลยและกระทบยอดด้วยมือไม่ได้
 * ตั้ง 32 ไว้ก็ต้องเห็น 32 ไม่ใช่ 31.97
 */
type RateList = "thaiBaseRates" | "thaiPromotionRates" | "laoBaseRates" | "laoPromotionRates";

type RateRow = {
  agentId: string;
  group: "THAI" | "LAO";
  /** 0/1 ไม่ใช่ boolean เพื่อให้ได้ชนิดเดียวกันทั้ง Postgres และ SQLite */
  promo: number | bigint;
  /** ค่าดิบจากคอลัมน์ หน่วยหนึ่งในหมื่น ไม่ใช่เปอร์เซ็นต์ */
  rate: MoneyValue;
};

type CustomerRow = {
  agentId: string;
  key: string;
  name: string;
  billCount: number;
  gross: MoneyValue;
  customerCount: number;
};

/** โหลดเฉพาะผลรวมและลูกค้าที่ต้องวาดบนผัง ไม่โหลดบิลทุกใบเข้าหน่วยความจำ */
/** draws: id งวดเดียว, รายการ id (ช่วงวันที่) หรือ undefined = ทุกงวด */
export async function getOrganizationMapData(actor: Actor, draws?: DrawFilter) {
  requirePermission(actor, "report.viewAllAgents");
  const [agents, stats, topCustomers, rateRows] = await Promise.all([
    prisma.agent.findMany({
      where: {
        ...orgScope(actor),
        // Agent ที่ผูกกับบัญชีซึ่ง Owner ลบแล้วต้องหายจากภาพรวม
        // ส่วน Agent เก่าที่ไม่ได้ผูกบัญชียังแสดงตามเดิม
        OR: [{ userId: null }, { user: { deletedAt: null } }],
      },
      orderBy: { code: "asc" },
      select: {
        id: true, code: true, name: true, status: true, commissionRate: true, laoCommissionRate: true, commissionRateUpdatedAt: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    }),
    rawRows<StatRow>(Prisma.sql`
      WITH bill_agg AS (
        SELECT b."agentId", CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS "billCount",
               COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS sales
        FROM ${table("bills")} b
        WHERE ${billWhere(actor, draws)}
        GROUP BY b."agentId"
      ), settlement_agg AS (
        /*
         * ยอดขายและจำนวนงวดที่เข้าโปรโมชั่นต้องนับจากฝั่ง Settlement ไม่ใช่ฝั่งบิล
         *
         * เกณฑ์โปรโมชั่นคิดทีละงวด ส่วนยอดขายในตารางเป็นผลรวมหลายงวด
         * เอายอดรวมไปเทียบเกณฑ์ตรง ๆ จะบอกว่าเข้าโปรฯ ทั้งที่ไม่มีงวดไหนถึงเลย
         * ธงที่ Settlement เก็บไว้ตอนคำนวณจึงเป็นคำตอบเดียวที่เชื่อได้
         */
        SELECT s."agentId",
               COALESCE(CAST(SUM(s.payout) AS BIGINT), 0) AS payout,
               COALESCE(CAST(SUM(CASE WHEN d."lotteryType" = 'THAI_GOVERNMENT' THEN s.commission ELSE 0 END) AS BIGINT), 0) AS "thaiCommission",
               COALESCE(CAST(SUM(CASE WHEN d."lotteryType" IN ('LAO', 'LAO_SET') THEN s.commission ELSE 0 END) AS BIGINT), 0) AS "laoCommission",
               COALESCE(CAST(SUM(CASE WHEN d."lotteryType" = 'THAI_GOVERNMENT' THEN s.gross ELSE 0 END) AS BIGINT), 0) AS "thaiSettledGross",
               COALESCE(CAST(SUM(CASE WHEN d."lotteryType" IN ('LAO', 'LAO_SET') THEN s.gross ELSE 0 END) AS BIGINT), 0) AS "laoSettledGross",
               CAST(COUNT(*) FILTER (WHERE s."commissionPromotionApplied" AND d."lotteryType" = 'THAI_GOVERNMENT') AS INTEGER) AS "thaiPromotionDraws",
               CAST(COUNT(DISTINCT ${drawFamilySql}) FILTER (WHERE s."commissionPromotionApplied" AND d."lotteryType" IN ('LAO', 'LAO_SET')) AS INTEGER) AS "laoPromotionDraws",
               CAST(COUNT(DISTINCT ${drawFamilySql}) AS INTEGER) AS "settledDraws",
               COALESCE(CAST(SUM(s.commission) AS BIGINT), 0) AS commission,
               COALESCE(CAST(SUM(s.net) AS BIGINT), 0) AS net
        FROM ${table("settlements")} s
        INNER JOIN ${table("draws")} d
          ON d.id = s."drawId" AND d."organizationId" = s."organizationId"
        WHERE ${settlementWhere(actor, draws)}
        GROUP BY s."agentId"
      )
      SELECT a.id AS "agentId",
             COALESCE(ba.sales, 0) AS sales,
             CAST(COALESCE(ba."billCount", 0) AS INTEGER) AS "billCount",
             COALESCE(sa.payout, 0) AS payout,
             COALESCE(sa."thaiCommission", 0) AS "thaiCommission",
             COALESCE(sa."laoCommission", 0) AS "laoCommission",
             COALESCE(sa."thaiSettledGross", 0) AS "thaiSettledGross",
             COALESCE(sa."laoSettledGross", 0) AS "laoSettledGross",
             CAST(COALESCE(sa."thaiPromotionDraws", 0) AS INTEGER) AS "thaiPromotionDraws",
             CAST(COALESCE(sa."laoPromotionDraws", 0) AS INTEGER) AS "laoPromotionDraws",
             CAST(COALESCE(sa."settledDraws", 0) AS INTEGER) AS "settledDraws",
             COALESCE(sa.commission, 0) AS commission,
             COALESCE(sa.net, 0) AS net
      FROM ${table("agents")} a
      LEFT JOIN ${table("users")} u ON u.id = a."userId"
      LEFT JOIN bill_agg ba ON ba."agentId" = a.id
      LEFT JOIN settlement_agg sa ON sa."agentId" = a.id
      WHERE a."organizationId" = ${actor.organizationId}
        AND (a."userId" IS NULL OR u."deletedAt" IS NULL)
    `, { sales: "bigint", payout: "bigint", thaiCommission: "bigint", laoCommission: "bigint", commission: "bigint", net: "bigint", thaiSettledGross: "bigint", laoSettledGross: "bigint" }),
    rawRows<CustomerRow>(Prisma.sql`
      WITH normalized_bills AS (
        SELECT b."agentId",
               CASE WHEN TRIM(b.title) = '' THEN 'ไม่ระบุชื่อ' ELSE LOWER(TRIM(b.title)) END AS key,
               CASE WHEN TRIM(b.title) = '' THEN 'ไม่ระบุชื่อ' ELSE TRIM(b.title) END AS name,
               ${slipKeySql} AS slip,
               b."totalStake" AS "totalStake"
        FROM ${table("bills")} b
        INNER JOIN ${table("agents")} a
          ON a.id = b."agentId" AND a."organizationId" = b."organizationId"
        LEFT JOIN ${table("users")} u ON u.id = a."userId"
        WHERE ${billWhere(actor, draws)}
          AND (a."userId" IS NULL OR u."deletedAt" IS NULL)
      ), customers AS (
        SELECT nb."agentId", nb.key, MIN(nb.name) AS name,
               CAST(COUNT(DISTINCT nb.slip) AS INTEGER) AS "billCount",
               COALESCE(CAST(SUM(nb."totalStake") AS BIGINT), 0) AS gross
        FROM normalized_bills nb
        GROUP BY nb."agentId", nb.key
      ), ranked AS (
        SELECT *,
               CAST(COUNT(*) OVER (PARTITION BY "agentId") AS INTEGER) AS "customerCount",
               ROW_NUMBER() OVER (PARTITION BY "agentId" ORDER BY gross DESC, "billCount" DESC, name) AS rank
        FROM customers
      )
      SELECT "agentId", key, name, "billCount", gross, "customerCount"
      FROM ranked
      WHERE rank <= ${CUSTOMER_PREVIEW_LIMIT}
      ORDER BY "agentId", rank
    `, { gross: "bigint" }),
    /*
     * อัตราค่าคอมที่ใช้จริง หนึ่งแถวต่อ (agent, กลุ่มหวย, เข้าโปรฯ, อัตรา) ที่ไม่ซ้ำกัน
     *
     * เดิมรวมเป็นอาเรย์ด้วย ARRAY_AGG(DISTINCT ...) FILTER (...) ซึ่ง SQLite ไม่มี
     * SELECT DISTINCT ให้ชุดค่าเดียวกันแล้วจัดเป็นรายการที่ statsWithRates
     * เงื่อนไขกลุ่มหวยและขอบเขตงวดเหมือนคอลัมน์เดิมทุกตัว
     * promo แปลงเป็น 0/1 ใน SQL เพราะ SQLite คืน boolean เป็นตัวเลขอยู่แล้ว
     * จะได้ชนิดเดียวกันทั้งสองฐาน
     */
    rawRows<RateRow>(Prisma.sql`
      SELECT DISTINCT s."agentId",
             CASE WHEN d."lotteryType" = 'THAI_GOVERNMENT' THEN 'THAI' ELSE 'LAO' END AS "group",
             CASE WHEN s."commissionPromotionApplied" THEN 1 ELSE 0 END AS promo,
             s."commissionRateSnapshot" AS rate
      FROM ${table("settlements")} s
      INNER JOIN ${table("draws")} d
        ON d.id = s."drawId" AND d."organizationId" = s."organizationId"
      WHERE ${settlementWhere(actor, draws)}
        AND d."lotteryType" IN ('THAI_GOVERNMENT', 'LAO', 'LAO_SET')
    `, { rate: "bigint" }),
  ]);

  const ratesByAgent = new Map<string, Record<RateList, MoneyValue[]>>();
  for (const row of rateRows) {
    const lists = ratesByAgent.get(row.agentId) ?? { thaiBaseRates: [], thaiPromotionRates: [], laoBaseRates: [], laoPromotionRates: [] };
    const promoted = Number(row.promo) === 1;
    const list: RateList = row.group === "THAI"
      ? (promoted ? "thaiPromotionRates" : "thaiBaseRates")
      : (promoted ? "laoPromotionRates" : "laoBaseRates");
    lists[list].push(row.rate);
    ratesByAgent.set(row.agentId, lists);
  }
  const ratesOf = (agentId: string, list: RateList) => rates(ratesByAgent.get(agentId)?.[list] ?? []);

  return {
    agents,
    stats: stats.map((row) => ({
      agentId: row.agentId,
      sales: number(row.sales),
      billCount: row.billCount,
      payout: number(row.payout),
      thaiCommission: number(row.thaiCommission),
      laoCommission: number(row.laoCommission),
      thaiSettledGross: number(row.thaiSettledGross),
      laoSettledGross: number(row.laoSettledGross),
      thaiPromotionDraws: row.thaiPromotionDraws,
      laoPromotionDraws: row.laoPromotionDraws,
      settledDraws: row.settledDraws,
      thaiBaseRates: ratesOf(row.agentId, "thaiBaseRates"),
      thaiPromotionRates: ratesOf(row.agentId, "thaiPromotionRates"),
      laoBaseRates: ratesOf(row.agentId, "laoBaseRates"),
      laoPromotionRates: ratesOf(row.agentId, "laoPromotionRates"),
      commission: number(row.commission),
      net: number(row.net),
    })),
    topCustomers: topCustomers.map((row) => ({
      agentId: row.agentId,
      key: row.key,
      name: row.name,
      billCount: row.billCount,
      gross: number(row.gross),
      customerCount: row.customerCount,
    })),
  };
}
