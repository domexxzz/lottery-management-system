import { moneyDecimal } from "@/lib/money";
import { rawRows } from "@/lib/raw-rows";
import { inListSql, bangkokHourSql } from "@/lib/batch";
import { Prisma } from "@prisma/client";
import { drawDisplayName, lotteryLabel } from "@/lib/bills/betting";
import { drawFamilySql, slipKeySql } from "@/lib/bills/slip-sql";
import type { BillStatus } from "@prisma/client";
import { databaseSchema, prisma } from "@/lib/db";

type AnalyticsFilter = {
  organizationId: string;
  drawId?: string;
  drawIds?: string[];
  agentId?: string;
  status?: BillStatus;
  dateFrom?: Date;
  dateTo?: Date;
};

/**
 * ยอดเงินที่ raw SQL คืนมา — จำนวนเต็มสตางค์
 *
 * SQL ไม่หารกลับเป็นบาทให้ เพราะ SQLite ไม่มีทศนิยมแบบ exact การหารใน SQL
 * จึงไม่พอร์ตได้ การแปลงหน่วยอยู่ที่ชั้น TS ทั้งหมด
 */
type MoneyValue = bigint | null;

function table(name: "bills" | "bill_items" | "prize_types" | "draws" | "agents") {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

function billWhere(filter: AnalyticsFilter) {
  const drawIds = filter.drawIds ?? (filter.drawId ? [filter.drawId] : undefined);
  return Prisma.sql`
    b."organizationId" = ${filter.organizationId}
    ${filter.status
      ? Prisma.sql`AND CAST(b."status" AS TEXT) = ${filter.status}`
      : Prisma.sql`AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')`}
    ${drawIds === undefined
      ? Prisma.empty
      : drawIds.length > 0
        ? Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, drawIds)}`
        : Prisma.sql`AND FALSE`}
    ${filter.agentId ? Prisma.sql`AND b."agentId" = ${filter.agentId}` : Prisma.empty}
    ${filter.dateFrom ? Prisma.sql`AND b."createdAt" >= ${filter.dateFrom}` : Prisma.empty}
    ${filter.dateTo ? Prisma.sql`AND b."createdAt" <= ${filter.dateTo}` : Prisma.empty}
  `;
}

function number(value: MoneyValue): number {
  return moneyDecimal(value).toNumber();
}

type SummaryRow = { billCount: number; totalSales: MoneyValue };
/** หนึ่งแถวต่อ (Agent, ชื่อบิลที่ตัดช่องว่างหัวท้ายแล้ว) ยังไม่รวมชื่อที่สะกดต่างกัน */
type TitleGroupRow = {
  agentId: string;
  agentCode: string;
  label: string;
  bills: number;
  spend: MoneyValue;
  items: number;
};
type PrizeRow = { id: string; name: string; lotteryType: string; count: number; stake: MoneyValue };
type PrizeNumberRow = { prizeTypeId: string; prizeName: string; lotteryType: string; number: string; count: number; stake: MoneyValue };

/** ชื่อประเภทรางวัลซ้ำกันข้ามประเภทหวย (เช่น 2 ตัวบน) ต้องบอกประเภทหวยกำกับเสมอ */
export function prizeLabel(lotteryType: string, name: string): string {
  return `${lotteryLabel(lotteryType)} · ${name}`;
}

/**
 * ตัวระบุลูกค้า: Agent + ชื่อที่ทำความสะอาดแล้ว
 * - Agent สองคนที่มีลูกค้าชื่อ "สมชาย" นับเป็นคนละคน
 * - "สมชาย", " สมชาย ", "คุณสมชาย", "สมชาย  ใจดี" (เว้นวรรคซ้ำ) นับเป็นคนเดียวกัน
 * - บิลที่ไม่มีชื่อไม่นับเป็นลูกค้า และไม่อยู่ในตัวหารอัตราซื้อซ้ำ
 * ยังไม่ใช่รหัสลูกค้าจริง ถ้าต้องแม่นยำ 100% ต้องเพิ่มตารางลูกค้า (customerId) ในอนาคต
 */
/*
 * ทำความสะอาดชื่อฝั่ง TS แทน REGEXP_REPLACE ที่ SQLite ไม่มี
 *
 * รับชื่อที่ TRIM ใน SQL แล้ว (TRIM ของทั้ง Postgres และ SQLite ตัดเฉพาะช่องว่าง)
 *
 * ชุดช่องว่างคือสิ่งที่ \s ของ Postgres จับจริง (iswspace ของ libc) ไม่ใช่ \s ของ JS
 * ซึ่งรวม NBSP (U+00A0, U+2007, U+202F) และ U+FEFF ที่ Postgres ไม่นับ เทียบกับ
 * Postgres 17 ทุกจุดรหัสที่เป็น White_Space ของ Unicode แล้วตรงกันหมด
 * ข้อควรรู้: U+0085 และ U+1680 ขึ้นกับ libc ที่ build Postgres (musl กับ glibc ต่างกัน)
 * ชื่อลูกค้าจริงแทบไม่มีทางมีสองตัวนี้ จึงยึดตามเครื่องที่ใช้รันเทส
 */
const SPACE = "[ \\t\\n\\r\\f\\v\\u0085\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]";
// ตัดคำว่า "คุณ" นำหน้าเฉพาะเมื่อตัวถัดไปขึ้นต้นคำได้ ชื่ออย่าง "คุณากร" (ตามด้วยสระ) จึงไม่ถูกตัด
const HONORIFIC = new RegExp(`^คุณ(?![ะาำิีึืุูั็่้๊๋์ๅ])${SPACE}*`);
const SPACE_RUN = new RegExp(`${SPACE}+`, "g");

export function customerNameKey(trimmedTitle: string): string {
  return trimmedTitle.replace(HONORIFIC, "").replace(SPACE_RUN, " ").toLowerCase();
}

/** เทียบข้อความตามรหัสอักขระ แบบเดียวกับ collation BINARY ของ SQLite/D1 */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * รวมกลุ่มชื่อที่สะกดต่างกันแต่ทำความสะอาดแล้วเป็นชื่อเดียวกัน แล้วสรุปตัวชี้วัดลูกค้า
 *
 * ยอดเงินรวมด้วย bigint สตางค์ แปลงเป็นบาทที่ผู้เรียก
 */
function summarizeCustomers(rows: readonly TitleGroupRow[], limit: number) {
  const customers = new Map<string, { label: string; agentCode: string; bills: number; spend: bigint; items: number }>();
  let unknownBills = 0;
  for (const row of rows) {
    const key = customerNameKey(row.label);
    if (key === "") {
      unknownBills += row.bills;
      continue;
    }
    const id = `${row.agentId}\u0000${key}`;
    const existing = customers.get(id);
    const spend = row.spend ?? 0n;
    if (!existing) {
      customers.set(id, { label: row.label, agentCode: row.agentCode, bills: row.bills, spend, items: row.items });
      continue;
    }
    existing.bills += row.bills;
    existing.spend += spend;
    existing.items += row.items;
    if (byCodeUnit(row.label, existing.label) < 0) existing.label = row.label;
  }
  const all = [...customers.values()];
  const count = (predicate: (bills: number) => boolean) => all.filter((customer) => predicate(customer.bills)).length;
  return {
    customerCount: all.length,
    repeatCustomers: count((bills) => bills > 1),
    loyalCustomers: count((bills) => bills >= 3),
    occasionalCustomers: count((bills) => bills === 2),
    newCustomers: count((bills) => bills === 1),
    unknownBills,
    namedSales: all.reduce((sum, customer) => sum + customer.spend, 0n),
    top: all
      .sort((a, b) => (a.spend === b.spend ? (b.bills - a.bills || byCodeUnit(a.label, b.label)) : a.spend > b.spend ? -1 : 1))
      .slice(0, limit),
  };
}
type TimeRow = { label: string; bills: number; sales: MoneyValue };
type DrawRow = { id: string; name: string; cutoffAt: Date; bills: number; sales: MoneyValue };

/**
 * คืนเฉพาะผลสรุปที่หน้าวิเคราะห์ต้องใช้จริง
 *
 * เดิมหน้าจอนี้โหลด Bill และ BillItem ทุกแถวเข้ามาใน Node.js แล้วค่อยวนรวมค่า
 * ทำให้เวลาและหน่วยความจำโตตามจำนวนรายการโดยตรง คิวรีชุดนี้ให้ PostgreSQL รวมค่า
 * และส่งกลับมาเพียงหลักสิบแถว แม้ข้อมูลต้นทางจะมีหลายแสนรายการก็ตาม
 */
export async function getAnalyticsData(filter: AnalyticsFilter) {
  const where = billWhere(filter);
  const [summaryRows, customerRows, prizeRows, prizeNumberRows, timeRows, drawRows] = await Promise.all([
    rawRows<SummaryRow>(Prisma.sql`
      SELECT CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS "billCount",
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS "totalSales"
      FROM ${table("bills")} b
      WHERE ${where}
    `, { totalSales: "bigint" }),
    /*
     * รวมตาม (Agent, ชื่อที่ TRIM แล้ว) ใน SQL ก่อน แล้วทำความสะอาดชื่อและรวมชื่อที่สะกด
     * ต่างกันที่ summarizeCustomers ชื่อที่ทำความสะอาดแล้วขึ้นกับ TRIM(title) อย่างเดียว
     * การรวมสองชั้นจึงได้ผลเท่ากับการรวมตามชื่อที่ทำความสะอาดในครั้งเดียว และส่งกลับ
     * แค่หนึ่งแถวต่อชื่อที่สะกดต่างกัน ไม่ใช่หนึ่งแถวต่อบิล
     */
    rawRows<TitleGroupRow>(Prisma.sql`
      WITH item_counts AS (
        SELECT i."billId", COUNT(i.id) AS items
        FROM ${table("bills")} b
        JOIN ${table("bill_items")} i ON i."billId" = b.id
        WHERE ${where}
        GROUP BY i."billId"
      )
      SELECT b."agentId", a.code AS "agentCode", TRIM(b.title) AS label,
             CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS spend,
             CAST(COALESCE(SUM(ic.items), 0) AS INTEGER) AS items
      FROM ${table("bills")} b
      JOIN ${table("agents")} a ON a.id = b."agentId"
      LEFT JOIN item_counts ic ON ic."billId" = b.id
      WHERE ${where}
      GROUP BY b."agentId", a.code, TRIM(b.title)
    `, { spend: "bigint" }),
    rawRows<PrizeRow>(Prisma.sql`
      SELECT pt.id, pt.name, CAST(pt."lotteryType" AS TEXT) AS "lotteryType",
             CAST(COUNT(i.id) AS INTEGER) AS count,
             COALESCE(CAST(SUM(i.stake) AS BIGINT), 0) AS stake
      FROM ${table("bills")} b
      JOIN ${table("bill_items")} i ON i."billId" = b.id
      JOIN ${table("prize_types")} pt ON pt.id = i."prizeTypeId"
      WHERE ${where}
      GROUP BY pt.id, pt.name, pt."lotteryType"
      ORDER BY stake DESC, count DESC
    `, { stake: "bigint" }),
    rawRows<PrizeNumberRow>(Prisma.sql`
      WITH number_totals AS (
        SELECT i."prizeTypeId", i.number,
               CAST(COUNT(i.id) AS INTEGER) AS count,
               COALESCE(CAST(SUM(i.stake) AS BIGINT), 0) AS stake
        FROM ${table("bills")} b
        JOIN ${table("bill_items")} i ON i."billId" = b.id
        WHERE ${where}
        GROUP BY i."prizeTypeId", i.number
      ), ranked AS (
        SELECT nt."prizeTypeId", pt.name AS "prizeName", CAST(pt."lotteryType" AS TEXT) AS "lotteryType",
               nt.number, nt.count, nt.stake,
               ROW_NUMBER() OVER (PARTITION BY nt."prizeTypeId" ORDER BY nt.stake DESC, nt.count DESC, nt.number) AS rank
        FROM number_totals nt
        JOIN ${table("prize_types")} pt ON pt.id = nt."prizeTypeId"
      )
      SELECT "prizeTypeId", "prizeName", "lotteryType", number, count, stake
      FROM ranked
      WHERE rank <= 5
      ORDER BY stake DESC, count DESC, number
    `, { stake: "bigint" }),
    rawRows<TimeRow>(Prisma.sql`
      SELECT CASE
               WHEN ${bangkokHourSql(Prisma.sql`b."createdAt"`)} < 12 THEN 'เช้า'
               WHEN ${bangkokHourSql(Prisma.sql`b."createdAt"`)} < 17 THEN 'บ่าย'
               ELSE 'เย็น/ค่ำ'
             END AS label,
             CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS sales
      FROM ${table("bills")} b
      WHERE ${where}
      GROUP BY label
    `, { sales: "bigint" }),
    rawRows<DrawRow>(Prisma.sql`
      SELECT MIN(d.id) AS id, MIN(d.name) AS name, MAX(d."cutoffAt") AS "cutoffAt",
             CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills,
             COALESCE(CAST(SUM(b."totalStake") AS BIGINT), 0) AS sales
      FROM ${table("bills")} b
      JOIN ${table("draws")} d ON d.id = b."drawId"
      WHERE ${where}
      GROUP BY ${drawFamilySql}
      ORDER BY MAX(d."cutoffAt") ASC
    `, { cutoffAt: "date", sales: "bigint" }),
  ]);

  const summary = summaryRows[0] ?? { billCount: 0, totalSales: null };
  const customerSummary = summarizeCustomers(customerRows, 50);

  return {
    billCount: summary.billCount,
    totalSales: number(summary.totalSales),
    customerCount: customerSummary.customerCount,
    repeatCustomers: customerSummary.repeatCustomers,
    segments: {
      loyal: customerSummary.loyalCustomers,
      occasional: customerSummary.occasionalCustomers,
      new: customerSummary.newCustomers,
    },
    /** บิลที่ไม่ระบุชื่อลูกค้า ไม่นับเป็นลูกค้าและไม่อยู่ในตัวหารอัตราซื้อซ้ำ */
    unknownBills: customerSummary.unknownBills,
    /** ยอดขายของบิลที่ระบุลูกค้า ใช้คิดส่วนแบ่งยอดขายของลูกค้ารายใหญ่ */
    namedSales: number(customerSummary.namedSales),
    customers: customerSummary.top.map((row) => ({ label: `${row.label} · ${row.agentCode}`, name: row.label, agentCode: row.agentCode, bills: row.bills, spend: number(row.spend), items: row.items })),
    prizes: prizeRows.map((row) => ({ id: row.id, label: prizeLabel(row.lotteryType, row.name), count: row.count, stake: number(row.stake) })),
    /** เลขยอดนิยม ≤ 5 อันดับต่อประเภทรางวัล เรียงจากยอดรับมากสุดของทั้งหมด แถวแรก ๆ จึงเป็นเลขที่รับยอดสูงสุด */
    prizeNumbers: prizeNumberRows.map((row) => ({ prizeTypeId: row.prizeTypeId, prizeLabel: prizeLabel(row.lotteryType, row.prizeName), number: row.number, count: row.count, stake: number(row.stake) })),
    times: timeRows.map((row) => ({ label: row.label, bills: row.bills, sales: number(row.sales) })),
    draws: drawRows.map((row) => ({ id: row.id, name: drawDisplayName(row.name), cutoffAt: row.cutoffAt.toISOString(), bills: row.bills, sales: number(row.sales) })),
  };
}
