import { moneyDecimal, moneyDecimalOrNull, toSatang } from "@/lib/money";
import { rawRows, type RawKinds } from "@/lib/raw-rows";
import { Prisma } from "@prisma/client";
import { databaseSchema } from "@/lib/db";

/**
 * ยอดรับต่อเลข (Number exposure) คำนวณด้วย SQL aggregation ในฐานข้อมูล
 *
 * แหล่งความจริงเดียวของ "เลขนี้รับไปแล้วเท่าไร" ใช้ทั้งตอนตรวจบิลก่อนบันทึก
 * หน้าประกาศ แดชบอร์ด และหน้ารายการเลขเต็ม จึงไม่มีทางที่สองที่นับไม่ตรงกัน
 *
 * - นับเฉพาะบิลที่มีผลผูกพัน (CONFIRMED, LOCKED, SETTLED) บิลร่างและบิลยกเลิกไม่นับ
 *   ยกเลิกบิลเมื่อไร ยอดของเลขลดลงทันทีในการอ่านครั้งถัดไป
 * - หนึ่งแถวต่อ "ประเภทรางวัล + เลข" รายการแต่ละรายการถูกรวมครั้งเดียวผ่าน GROUP BY
 * - รางวัลโต๊ด (PERMUTATION) เรียงหลักก่อนรวม 123 กับ 321 จึงเป็นเลขเดียวกัน
 *   ตรงกับ dedupeKey ฝั่งตรวจบิล
 */

/** เริ่มเตือนเมื่อใช้วงเงินแล้ว 80% (เหลือรับได้ไม่เกิน 20%) */
export const NEAR_FULL_RATIO = 0.8;
/*
 * เกณฑ์เดียวกันในรูปเศษส่วนจำนวนเต็ม สำหรับเทียบใน SQL
 *
 * ยอดและเพดานเป็น bigint หน่วยสตางค์ การคูณด้วย 0.8 ทำให้ Postgres เดา
 * ชนิดพารามิเตอร์เป็น bigint แล้วล้มด้วย invalid input syntax for type
 * bigint: "0.8" และบน SQLite การคูณจำนวนเต็มด้วย float ก็พาเข้า float
 * เทียบด้วยการคูณไขว้จึงเป็นจำนวนเต็มล้วนและได้ผลเท่ากันทั้งสองฐาน
 */
const NEAR_FULL_NUMERATOR = 8;
const NEAR_FULL_DENOMINATOR = 10;
export const COMMITTED_BILL_STATUSES = ["CONFIRMED", "LOCKED", "SETTLED"] as const;

export type ExposureStatus = "normal" | "near" | "full";
export type ExposureSort = "used" | "remaining" | "percent" | "number";

export type ExposureRow = {
  prizeTypeId: string;
  prizeTypeName: string;
  prizeTypeCode: number;
  /** เลขที่รวมยอดแล้ว รางวัลโต๊ดเป็นเลขที่เรียงหลักแล้ว */
  number: string;
  isPermutation: boolean;
  used: Prisma.Decimal;
  itemCount: number;
  /** เพดานของเลขนี้ (เพดานเฉพาะเลข หรือเพดานทั้งงวด) null = ไม่จำกัด */
  cap: Prisma.Decimal | null;
  /** null เมื่องวดไม่จำกัดเพดาน */
  remaining: Prisma.Decimal | null;
  percent: number | null;
  status: ExposureStatus;
};

export type ExposureSummary = {
  total: number;
  normal: number;
  near: number;
  full: number;
  totalStake: Prisma.Decimal;
};

type SqlClient = Pick<Prisma.TransactionClient, "$queryRaw">;

function table(name: "draws" | "bills" | "bill_items" | "prize_types" | "number_cap_overrides") {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

export type ExposureScope = {
  drawId: string;
  /** รับทั้งค่าจากฐานข้อมูล (สตางค์) และค่าในหน่วยบาท แปลงเป็นบาทก่อนใช้ใน SQL */
  cap: bigint | Prisma.Decimal | null;
  organizationId?: string;
  /** ไม่นับบิลใบนี้ ใช้ตอนตรวจบิลที่กำลังยืนยันหรือแก้ไข */
  excludeBillId?: string;
  /** นับเฉพาะประเภทรางวัลเหล่านี้ */
  prizeTypeIds?: readonly string[];
};

/** CTE "exposure" หนึ่งแถวต่อประเภทรางวัล + เลข พร้อมสถานะเทียบเพดาน */
function exposureCte(scope: ExposureScope): Prisma.Sql {
  /* เพดานส่งเข้า SQL เป็นสตางค์ ให้หน่วยเดียวกับ bill_items.stake และ
     number_cap_overrides.cap ทั้งคิวรีจึงเป็นจำนวนเต็มล้วน ไม่มีการหารใน SQL
     เลย ซึ่งจำเป็นเพราะ SQLite ไม่มีทศนิยมแบบ exact: CAST(x AS NUMERIC)/100
     จะเป็นการหารจำนวนเต็มที่ตัดสตางค์ทิ้งเงียบ ๆ */
  const cap = scope.cap === null ? null : typeof scope.cap === "bigint" ? scope.cap : toSatang(scope.cap);
  return Prisma.sql`
    WITH agg AS (
      -- numberKey คือเลขที่ normalize แล้วตอนเขียน (รางวัลโต๊ดเรียงหลัก) ตรงกับ dedupeKey
      SELECT bi."prizeTypeId" AS prize_type_id,
             bi."numberKey" AS num,
             -- ทุกยอดในคิวรีนี้เป็นจำนวนเต็มสตางค์ แปลงเป็นบาทที่ toRow
             CAST(SUM(bi.stake) AS BIGINT) AS used,
             CAST(COUNT(*) AS INTEGER) AS item_count
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b.id = bi."billId"
      WHERE b."drawId" = ${scope.drawId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        -- ต้องมีองค์กรเสมอ index ของ bills ขึ้นต้นด้วย organizationId ไม่มีแล้วฐานจะไล่ bill_items ทั้งตาราง
        AND b."organizationId" = ${scope.organizationId ?? Prisma.sql`(SELECT d."organizationId" FROM ${table("draws")} d WHERE d.id = ${scope.drawId})`}
        ${scope.excludeBillId ? Prisma.sql`AND b.id <> ${scope.excludeBillId}` : Prisma.empty}
        ${scope.prizeTypeIds ? (scope.prizeTypeIds.length === 0 ? Prisma.sql`AND FALSE` : Prisma.sql`AND bi."prizeTypeId" IN (${Prisma.join(scope.prizeTypeIds)})`) : Prisma.empty}
      GROUP BY 1, 2
    ),
    capped AS (
      -- เพดานเฉพาะเลข (number_cap_overrides) ทับเพดานทั้งงวด ทั้งสองเป็นสตางค์
      -- ห้ามเขียนชื่อตัวแปรแบบแทนค่าในคอมเมนต์ SQL เพราะ template literal
      -- ยังแทนค่าให้ กลายเป็นพารามิเตอร์ที่ซ่อนอยู่ในคอมเมนต์และ Postgres
      -- หาชนิดไม่ได้ (could not determine data type of parameter)
      SELECT a.*, COALESCE(o.cap, ${cap}) AS eff_cap
      FROM agg a
      LEFT JOIN ${table("number_cap_overrides")} o
        ON o."drawId" = ${scope.drawId} AND o."prizeTypeId" = a.prize_type_id AND o.number = a.num
    ),
    exposure AS (
      SELECT c.prize_type_id, c.num, c.used, c.item_count, c.eff_cap AS cap,
             pt.name AS prize_type_name, pt.code AS prize_type_code,
             (pt."matchRule" = 'PERMUTATION') AS is_perm,
             -- กลุ่มสำหรับจัดอันดับ: จำนวนหลักของเลข เลขวิ่งเป็น 1
             CASE WHEN pt."matchRule" = 'CONTAINS_DIGIT' THEN 1 ELSE pt.digits END AS digit_group,
             (c.eff_cap - c.used) AS remaining,
             -- คีย์สำหรับเรียงลำดับเท่านั้น เป็นสัดส่วนในหน่วยหนึ่งในหมื่น
             -- เปอร์เซ็นต์ที่แสดงคำนวณด้วย Decimal ที่ toRow เพื่อไม่ให้
             -- การหารจำนวนเต็มใน SQL ตัดทศนิยมทิ้ง
             (c.used * 10000 / NULLIF(c.eff_cap, 0)) AS percent,
             CASE
               WHEN c.eff_cap IS NULL THEN 'normal'
               WHEN c.used >= c.eff_cap THEN 'full'
               WHEN c.used * ${NEAR_FULL_DENOMINATOR} >= c.eff_cap * ${NEAR_FULL_NUMERATOR} THEN 'near'
               ELSE 'normal'
             END AS status
      FROM capped c
      JOIN ${table("prize_types")} pt ON pt.id = c.prize_type_id
    )
  `;
}

type RawRow = {
  prize_type_id: string;
  num: string;
  /** จำนวนเต็มสตางค์ */
  used: bigint;
  item_count: number;
  prize_type_name: string;
  prize_type_code: number;
  is_perm: boolean;
  /** จำนวนเต็มสตางค์ null = ไม่จำกัด */
  cap: bigint | null;
  remaining: bigint | null;
  /** สัดส่วนในหน่วยหนึ่งในหมื่น ใช้เรียงลำดับ ไม่ใช่ค่าที่แสดง */
  percent: bigint | null;
  status: ExposureStatus;
  digit_group: number;
  total_count?: bigint;
};

/** คอลัมน์ที่ต่างกันระหว่าง Postgres กับ D1 (ดู src/lib/raw-rows.ts) */
const ROW_KINDS: RawKinds<RawRow> = { used: "bigint", cap: "bigint", remaining: "bigint", percent: "bigint", is_perm: "boolean" };
const PAGED_ROW_KINDS: RawKinds<RawRow> = { ...ROW_KINDS, total_count: "bigint" };

/** เปอร์เซ็นต์ที่ใช้ไปของเพดาน คิดด้วย Decimal จึงไม่มีเศษหาย */
function percentOf(used: bigint, cap: bigint | null): number | null {
  if (cap === null || cap === 0n) return null;
  return moneyDecimal(used).div(moneyDecimal(cap)).mul(100).toDecimalPlaces(2).toNumber();
}

function toRow(row: RawRow): ExposureRow {
  return {
    prizeTypeId: row.prize_type_id,
    prizeTypeName: row.prize_type_name,
    prizeTypeCode: row.prize_type_code,
    number: row.num,
    isPermutation: row.is_perm,
    used: moneyDecimal(row.used),
    itemCount: row.item_count,
    cap: moneyDecimalOrNull(row.cap),
    remaining: moneyDecimalOrNull(row.remaining),
    percent: percentOf(row.used, row.cap),
    status: row.status,
  };
}

/** สรุปจำนวนเลขแยกสถานะ */
export async function exposureSummary(client: SqlClient, scope: ExposureScope): Promise<ExposureSummary> {
  const [row] = await rawRows<{ total: number; normal: number; near: number; full: number; total_stake: bigint | null }>(Prisma.sql`
    ${exposureCte(scope)}
    SELECT CAST(COUNT(*) AS INTEGER) AS total,
           CAST(COUNT(*) FILTER (WHERE status = 'normal') AS INTEGER) AS normal,
           CAST(COUNT(*) FILTER (WHERE status = 'near') AS INTEGER) AS near,
           CAST(COUNT(*) FILTER (WHERE status = 'full') AS INTEGER) AS full,
           CAST(SUM(used) AS BIGINT) AS total_stake
    FROM exposure
  `, { total_stake: "bigint" }, client);
  return {
    total: row?.total ?? 0,
    normal: row?.normal ?? 0,
    near: row?.near ?? 0,
    full: row?.full ?? 0,
    totalStake: moneyDecimal(row?.total_stake),
  };
}

export type ExposureQuery = {
  status?: ExposureStatus | "all";
  prizeTypeId?: string;
  /** ค้นหาเลข พิมพ์บางส่วนได้ รางวัลโต๊ดค้นด้วยเลขสลับหลักก็เจอ */
  search?: string;
  sort?: ExposureSort;
  direction?: "asc" | "desc";
  page?: number;
  pageSize?: number;
};

const SORT_SQL: Record<ExposureSort, string> = {
  used: "used",
  remaining: "remaining",
  percent: "percent",
  number: "num",
};

/** รายการเลขแบบแบ่งหน้า กรอง ค้นหา และเรียงในฐานข้อมูล */
export async function listExposure(
  client: SqlClient,
  scope: ExposureScope,
  query: ExposureQuery = {},
): Promise<{ rows: ExposureRow[]; total: number; page: number; pageSize: number; pageCount: number }> {
  const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 200);
  const requestedPage = Math.max(Math.floor(query.page ?? 1), 1);
  const search = (query.search ?? "").replace(/\D/g, "").slice(0, 6);
  const sortedSearch = [...search].sort().join("");
  const sort = SORT_SQL[query.sort ?? "percent"];
  const direction = query.direction === "asc" ? "ASC" : "DESC";

  const where = Prisma.sql`
    WHERE TRUE
      ${query.status && query.status !== "all" ? Prisma.sql`AND status = ${query.status}` : Prisma.empty}
      ${query.prizeTypeId ? Prisma.sql`AND prize_type_id = ${query.prizeTypeId}` : Prisma.empty}
      ${search ? Prisma.sql`AND (num LIKE ${`%${search}%`} OR (is_perm AND num = ${sortedSearch}))` : Prisma.empty}
  `;
  const order = Prisma.raw(`${sort} ${direction} NULLS LAST, used DESC, prize_type_code ASC, num ASC`);

  const run = (page: number) => rawRows<RawRow>(Prisma.sql`
    ${exposureCte(scope)}
    SELECT *, COUNT(*) OVER () AS total_count
    FROM exposure
    ${where}
    ORDER BY ${order}
    LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
  `, PAGED_ROW_KINDS, client);

  let page = requestedPage;
  let raw = await run(page);
  let total = Number(raw[0]?.total_count ?? 0);
  // เปิดหน้าที่เกินจำนวนจริง (เช่น ข้อมูลลดลงหลังยกเลิกบิล) ให้ไปหน้าสุดท้ายแทนหน้าว่าง
  if (raw.length === 0 && page > 1) {
    const [countRow] = await client.$queryRaw<{ total: number }[]>(Prisma.sql`
      ${exposureCte(scope)}
      SELECT CAST(COUNT(*) AS INTEGER) AS total FROM exposure ${where}
    `);
    total = countRow?.total ?? 0;
    if (total > 0) {
      page = Math.ceil(total / pageSize);
      raw = await run(page);
    }
  }
  return {
    rows: raw.map(toRow),
    total,
    page,
    pageSize,
    pageCount: Math.max(Math.ceil(total / pageSize), 1),
  };
}

/**
 * เลขที่ยอดซื้อสูงสุดของงวด แยกตามจำนวนหลัก (1 = เลขวิ่ง, 2 ตัว, 3 ตัว ...) กลุ่มละไม่เกิน limit อันดับ
 *
 * จัดอันดับทุกกลุ่มในคิวรีเดียว จึงอ่านรายการของงวดรอบเดียวไม่ว่าจะมีกี่กลุ่ม
 */
export async function topNumbersByDigits(
  client: SqlClient,
  scope: ExposureScope,
  limit: number,
): Promise<Map<number, ExposureRow[]>> {
  const raw = await rawRows<RawRow>(Prisma.sql`
    ${exposureCte(scope)}
    SELECT * FROM (
      SELECT *, CAST(ROW_NUMBER() OVER (
        PARTITION BY digit_group ORDER BY used DESC, prize_type_code ASC, num ASC
      ) AS INTEGER) AS pos
      FROM exposure
    ) ranked
    WHERE pos <= ${limit}
    ORDER BY digit_group ASC, pos ASC
  `, ROW_KINDS, client);
  const groups = new Map<number, ExposureRow[]>();
  for (const row of raw) groups.set(row.digit_group, [...(groups.get(row.digit_group) ?? []), toRow(row)]);
  return groups;
}

/** ยอดรวมทุกเลขแบบ map คีย์ตาม dedupeKey ("prizeTypeId:เลข") ใช้ตอนตรวจบิล */
export async function exposureMap(client: SqlClient, scope: ExposureScope): Promise<Map<string, Prisma.Decimal>> {
  const raw = await rawRows<{ prize_type_id: string; num: string; used: bigint }>(Prisma.sql`
    ${exposureCte(scope)}
    SELECT prize_type_id, num, used FROM exposure
  `, { used: "bigint" }, client);
  // used เป็นสตางค์ ผู้เรียกทุกคนคาด Decimal หน่วยบาท จึงแปลงที่นี่
  return new Map(raw.map((row) => [`${row.prize_type_id}:${row.num}`, moneyDecimal(row.used)]));
}

/** เลขทุกตัวในสถานะที่ระบุ ใช้กับรายการที่ต้องครบ เช่น เลขเต็มที่หน้าแทงต้องบล็อก */
export async function exposureByStatus(
  client: SqlClient,
  scope: ExposureScope,
  status: ExposureStatus,
  limit?: number,
): Promise<ExposureRow[]> {
  const raw = await rawRows<RawRow>(Prisma.sql`
    ${exposureCte(scope)}
    SELECT * FROM exposure
    WHERE status = ${status}
    ORDER BY remaining ASC NULLS LAST, prize_type_code ASC, num ASC
    ${limit ? Prisma.sql`LIMIT ${limit}` : Prisma.empty}
  `, ROW_KINDS, client);
  return raw.map(toRow);
}
