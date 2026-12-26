import { Prisma, type BillStatus } from "@prisma/client";
import { databaseSchema, prisma } from "@/lib/db";
import { rawRows } from "@/lib/raw-rows";
import { inListSql } from "@/lib/batch";

/*
 * นับ "บิล" และ "งวด" แบบที่ผู้ใช้เห็นใน raw SQL
 *
 * บิลใบเดียวที่มีหลายประเภทหวยเก็บเป็นหลายแถว (ดู slipId ใน schema.prisma) และงวดหวยลาวหนึ่งงวดเก็บเป็น
 * สองแถวใน draws ถ้านับแถวตรง ๆ บิลที่มีทั้งเลข 2-3 ตัวและแบบชุดของหวยลาวจะกลายเป็นสองใบ
 * ใช้กับ alias b ของ bills และ d ของ draws ยอดเงินยังบวกจากทุกแถวตามเดิม
 */

/** id ของบิลทั้งใบ ใช้ใน COUNT(DISTINCT ...) */
export const slipKeySql = Prisma.sql`COALESCE(b."slipId", b."id")`;

/** id ของบิลทั้งใบจากแถวที่ดึงมาแล้ว ใช้แทน slipKeySql เมื่อนับใน Node.js */
export const slipKeyOf = (bill: { id: string; slipId: string | null }) => bill.slipId ?? bill.id;
export const countSlips = (bills: readonly { id: string; slipId: string | null }[]) => new Set(bills.map(slipKeyOf)).size;

/** งวดที่ผู้ใช้เห็น: สองฝั่งของหวยลาวได้ค่าเดียวกัน ตรงกับ drawFamilyKey */
export const drawFamilySql = Prisma.sql`COALESCE(d."laoFamilyId", d."id")`;
export const drawFamilyKey = (draw: { id: string; laoFamilyId: string | null }) => draw.laoFamilyId ?? draw.id;

/** ลำดับเดียวกับ slipStatus: สถานะของทั้งใบคือส่วนที่คืบหน้าน้อยที่สุด */
const STATUS_BY_RANK: readonly BillStatus[] = ["DRAFT", "CONFIRMED", "LOCKED", "SETTLED", "CANCELLED"];

export type SlipTally = { agentId: string; status: BillStatus; won: boolean; count: number };

/** จำนวนบิลแบบหนึ่งใบนับหนึ่ง แยกตาม Agent สถานะของทั้งใบ และมีส่วนที่ถูกรางวัลหรือไม่ */
export async function slipTallies(filter: {
  organizationId: string;
  agentId?: string;
  drawIds?: readonly string[];
  statuses?: readonly BillStatus[];
  dateFrom?: Date;
  dateTo?: Date;
}): Promise<SlipTally[]> {
  if (filter.statuses?.length === 0) return [];
  const bills = Prisma.raw(`"${databaseSchema().replaceAll('"', '""')}"."bills"`);
  const rows = await rawRows<{ agentId: string; rank: number; won: number; count: number }>(Prisma.sql`
    WITH slips AS (
      SELECT b."agentId", ${slipKeySql} AS slip,
             MIN(CASE CAST(b."status" AS TEXT) WHEN 'DRAFT' THEN 0 WHEN 'CONFIRMED' THEN 1 WHEN 'LOCKED' THEN 2 WHEN 'SETTLED' THEN 3 ELSE 4 END) AS rank,
             MAX(CASE WHEN CAST(b."status" AS TEXT) = 'SETTLED' AND b."totalPayout" > 0 THEN 1 ELSE 0 END) AS won
      FROM ${bills} b
      WHERE b."organizationId" = ${filter.organizationId}
        ${filter.agentId ? Prisma.sql`AND b."agentId" = ${filter.agentId}` : Prisma.empty}
        ${filter.drawIds ? Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, filter.drawIds)}` : Prisma.empty}
        ${filter.statuses ? Prisma.sql`AND CAST(b."status" AS TEXT) IN (${Prisma.join(filter.statuses)})` : Prisma.empty}
        ${filter.dateFrom ? Prisma.sql`AND b."createdAt" >= ${filter.dateFrom}` : Prisma.empty}
        ${filter.dateTo ? Prisma.sql`AND b."createdAt" <= ${filter.dateTo}` : Prisma.empty}
      GROUP BY 1, 2
    )
    SELECT "agentId", CAST(rank AS INTEGER) AS rank, CAST(won AS INTEGER) AS won, CAST(COUNT(*) AS INTEGER) AS count
    FROM slips
    GROUP BY 1, 2, 3
  `, {});
  return rows.map((row) => ({ agentId: row.agentId, status: STATUS_BY_RANK[row.rank] ?? "CANCELLED", won: row.won === 1, count: row.count }));
}

/** จำนวนบิลต่องวดที่ผู้ใช้เห็น (คีย์คือ drawFamilyKey) บิลที่มีทั้งสองฝั่งของหวยลาวงวดเดียวกันนับใบเดียว */
export async function slipCountsByDraw(filter: { organizationId: string; agentId?: string; drawIds?: readonly string[] }): Promise<Map<string, number>> {
  const schema = databaseSchema().replaceAll('"', '""');
  const rows = await prisma.$queryRaw<{ family: string; bills: number }[]>(Prisma.sql`
    SELECT ${drawFamilySql} AS family, CAST(COUNT(DISTINCT ${slipKeySql}) AS INTEGER) AS bills
    FROM ${Prisma.raw(`"${schema}"."bills"`)} b
    JOIN ${Prisma.raw(`"${schema}"."draws"`)} d ON d.id = b."drawId"
    WHERE b."organizationId" = ${filter.organizationId}
      AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      ${filter.agentId ? Prisma.sql`AND b."agentId" = ${filter.agentId}` : Prisma.empty}
      ${filter.drawIds ? Prisma.sql`AND ${inListSql(Prisma.sql`b."drawId"`, filter.drawIds)}` : Prisma.empty}
    GROUP BY 1
  `);
  return new Map(rows.map((row) => [row.family, row.bills]));
}
