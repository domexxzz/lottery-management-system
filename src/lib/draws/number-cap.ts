import { Prisma } from "@prisma/client";
import { moneyDecimal } from "@/lib/money";
import {
  exposureByStatus,
  exposureMap,
  exposureSummary,
  type ExposureRow,
  type ExposureSummary,
} from "./number-exposure";

/**
 * เพดานรับต่อเลข ("เลขเต็ม" อัตโนมัติ)
 *
 * ยอดแทงของเลขเดียวกันในประเภทรางวัลเดียวกัน รวมทุก Agent ทั้งงวด ต้องไม่เกินเพดานของงวด
 * ยอดครบเพดานแล้วเลขนั้นคือ "เลขเต็ม" ระบบปิดรับเองโดยไม่ต้องมีคนตั้ง
 *
 * ยอดทั้งหมดมาจาก SQL aggregation ใน number-exposure.ts ที่เดียว
 */

/** ค่าเริ่มต้นของงวดใหม่ ตรงกับ @default ในคอลัมน์ draws.numberCap */
export const DEFAULT_NUMBER_CAP = 2000;

/** แสดงในประกาศได้ไม่เกินนี้ ที่เหลือดูต่อในหน้ารายการเลขเต็ม */
export const ANNOUNCEMENT_NEAR_LIMIT = 10;
export const ANNOUNCEMENT_FULL_LIMIT = 300;

type SqlClient = Pick<Prisma.TransactionClient, "$queryRaw">;

/*
 * เคยมี lockDrawNumberCap ที่ใช้ pg_advisory_xact_lock ล็อกงวดไว้ก่อนอ่านยอด
 * ที่ใช้ไปแล้ว แล้วจึงตัดสินใจ ซึ่งถูกต้องบน Postgres แต่ย้ายไป Cloudflare D1
 * ไม่ได้ เพราะ SQLite ไม่มี advisory lock และ D1 ไม่มี transaction ที่ถือล็อก
 * ข้ามคำสั่งได้ รูปแบบ "อ่าน-ตรวจ-เขียน" จึงต้องหายไปทั้งรูปแบบ
 *
 * แทนด้วยการจองยอดในตาราง number_usage ด้วยคำสั่งเดียวที่มีเงื่อนไขเพดาน
 * อยู่ใน WHERE (ดู reserveNumbers ใน number-usage.ts) ซึ่งอะตอมทั้งบน Postgres
 * และบน D1 โดยไม่ต้องล็อกอะไร
 *
 * loadNumberUsage ด้านล่างยังอยู่และยังมีประโยชน์ แต่เปลี่ยนบทบาทเป็นการตรวจ
 * ล่วงหน้าเพื่อบอกผู้ใช้ว่าเลขไหนเต็มก่อนเขียนอะไรลงฐานข้อมูล ไม่ใช่ตัวตัดสิน
 * ความถูกต้องอีกแล้ว การอ่านมาเทียบเชื่อถือไม่ได้เมื่อมีคนยืนยันพร้อมกัน
 */

/** ยอดที่บิลใบอื่นแทงไปแล้ว เฉพาะประเภทรางวัลที่บิลนี้ใช้ คีย์ตาม dedupeKey */
export function loadNumberUsage(
  client: SqlClient,
  drawId: string,
  options: { excludeBillId?: string; prizeTypeIds?: readonly string[] } = {},
): Promise<Map<string, Prisma.Decimal>> {
  return exposureMap(client, { drawId, cap: null, ...options });
}

/** เพดานแบบตัวเลขสำหรับแสดงผล เช่น "2,000" */
export function capLabel(cap: bigint | Prisma.Decimal | null): string {
  return cap === null ? "ไม่จำกัด" : Number(moneyDecimal(cap)).toLocaleString("th-TH", { maximumFractionDigits: 2 });
}

// รับทั้งค่าจากฐานข้อมูล (สตางค์) และค่าในหน่วยบาท แปลงข้างในจุดเดียว
type DrawCapInput = readonly { id: string; numberCap: bigint | Prisma.Decimal | null }[];

/** เลขเต็มทุกตัวของหลายงวด สำหรับหน้าแทงบิลที่ต้องเตือนทุกเลข */
export async function fullNumbersByDraw(
  client: SqlClient,
  organizationId: string,
  draws: DrawCapInput,
): Promise<Map<string, ExposureRow[]>> {
  // งวดที่ไม่จำกัดเพดานก็อาจมีเพดานเฉพาะเลข จึงต้องตรวจทุกงวด
  const entries = await Promise.all(draws.map(async (draw) => [
    draw.id,
    await exposureByStatus(client, { drawId: draw.id, cap: draw.numberCap, organizationId }, "full"),
  ] as const));
  return new Map(entries);
}

export type CapStatus = { summary: ExposureSummary; full: ExposureRow[]; near: ExposureRow[] };

/** สรุป + เลขเต็ม + เลขใกล้เต็มที่สุด ของหลายงวด สำหรับประกาศและแดชบอร์ด */
export async function capStatusByDraw(
  client: SqlClient,
  organizationId: string,
  draws: DrawCapInput,
  limits: { near?: number; full?: number } = {},
): Promise<Map<string, CapStatus>> {
  const entries = await Promise.all(draws.map(async (draw) => {
    const scope = { drawId: draw.id, cap: draw.numberCap, organizationId };
    const [summary, full, near] = await Promise.all([
      exposureSummary(client, scope),
      exposureByStatus(client, scope, "full", limits.full ?? ANNOUNCEMENT_FULL_LIMIT),
      exposureByStatus(client, scope, "near", limits.near ?? ANNOUNCEMENT_NEAR_LIMIT),
    ]);
    return [draw.id, { summary, full, near }] as const;
  }));
  return new Map(entries);
}

/** เพดานเฉพาะเลขของงวด คีย์ตาม dedupeKey ("prizeTypeId:เลข") */
export async function loadCapOverrides(
  client: Pick<Prisma.TransactionClient, "numberCapOverride">,
  drawId: string,
  prizeTypeIds?: readonly string[],
): Promise<Map<string, Prisma.Decimal>> {
  const rows = await client.numberCapOverride.findMany({
    where: { drawId, ...(prizeTypeIds ? { prizeTypeId: { in: [...prizeTypeIds] } } : {}) },
    select: { prizeTypeId: true, number: true, cap: true },
  });
  /*
   * คอลัมน์ cap เก็บเป็นจำนวนเต็มสตางค์ ส่วนตรรกะโดเมน (validateBill) คิดบน
   * Decimal หน่วยบาท การแปลงจึงอยู่ที่ตัวโหลดจุดเดียว ไม่กระจายไปทุกที่ที่ใช้
   *
   * นี่คือรูปแบบของการย้ายทั้งหมด: ขอบของ Prisma แปลงหน่วย โดเมนไม่ต้องรู้
   */
  return new Map(rows.map((row) => [`${row.prizeTypeId}:${row.number}`, moneyDecimal(row.cap)]));
}
