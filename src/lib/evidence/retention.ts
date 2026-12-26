import { Prisma } from "@prisma/client";
import { assertWritable, isReadOnlyMaintenance } from "@/lib/maintenance";
import { rawRows } from "@/lib/raw-rows";
import { drawDisplayName } from "@/lib/bills/betting";
import { drawFamilySql } from "@/lib/bills/slip-sql";
import { prisma } from "@/lib/db";
import { auditStatement, BatchGuardError, chunked, execute, guard, runBatch, table } from "@/lib/batch";
import { requirePermission, type Actor } from "@/lib/auth/context";
import { ConflictError } from "@/lib/errors";
import { getStorageProvider } from "@/lib/storage/provider";
import type { PrivateObjectStorage } from "@/lib/storage/types";
import { evidenceCutoff } from "./retention-time";

export { daysUntilExpiry, evidenceCutoff, evidenceExpiresAt, EVIDENCE_RETENTION_YEARS, remainingLabel } from "./retention-time";

/**
 * อายุการเก็บรูปหลักฐาน และการลบหลักฐานทีละมาก ๆ
 *
 * - เก็บรูปไว้ 1 ปีนับจากวันที่แนบ ครบแล้วระบบลบเอง (purgeExpiredEvidence)
 * - Owner/Admin ลบหลักฐานทั้งหมดได้ในครั้งเดียว (deleteAllEvidence)
 *
 * ทั้งสองทางไม่สนสถานะการตรวจ (รอตรวจ / ผ่าน / ตีกลับ) และไม่เปลี่ยนสถานะบิลหรือการตรวจอื่นใด
 * ลบแถวในฐานข้อมูลก่อนใน batch เดียวพร้อม Audit แล้วค่อยลบไฟล์ใน Storage (หลัง commit เท่านั้น)
 * ถ้าลบไฟล์ไม่สำเร็จ แถวก็หายไปแล้ว ไม่มีทางเปิดดูรูปนั้นได้อีก (เหมือนการลบทีละรูปเดิม)
 */

const DELETE_BATCH = 500;
const STORAGE_CONCURRENCY = 8;

type Row = { id: string; organizationId: string; storageKey: string; drawId: string; drawName: string };

/** ลบแถวชุดหนึ่ง (องค์กรเดียว) พร้อม Audit สรุป แล้วลบไฟล์ คืนจำนวนที่ลบ */
async function deleteRows(
  rows: readonly Row[],
  audit: { organizationId: string; actorId: string | null; requestId?: string; ipAddress?: string; reason: string },
  storage: PrivateObjectStorage,
): Promise<number> {
  if (rows.length === 0) return 0;
  const ids = rows.map((row) => row.id);
  const byDraw = new Map<string, { drawName: string; count: number }>();
  for (const row of rows) {
    const entry = byDraw.get(row.drawId) ?? { drawName: drawDisplayName(row.drawName), count: 0 };
    entry.count += 1;
    byDraw.set(row.drawId, entry);
  }

  /*
   * batch เดียว (Phase 3)
   *
   *   1. ล็อกแถวทั้งชุด แล้ว guard ว่ายังอยู่ครบทุกแถว: จำนวนใน Audit คือจำนวนที่อ่านมา (batch อ่าน
   *      จำนวนที่ลบได้จริงกลางทางไม่ได้) ถ้ามีแถวถูกลบไปพร้อมกัน จำนวนจะไม่ตรง ทั้ง batch ย้อน
   *      แล้วผู้เรียกเลือกชุดใหม่ ซึ่งไม่มีแถวที่หายไปแล้ว การล็อกก่อนทำให้ไม่มีใครลบแทรกหลัง guard
   *   2. ไฟล์ใหม่ที่อ้างถึงไฟล์เก่าในชุดนี้ ตัดการอ้างอิงก่อน ไม่งั้นติด unique FK
   *   3. ลบแถว พร้อม Audit สรุป
   * ทุกคำสั่งที่มีรายการ id แบ่งตามเพดานพารามิเตอร์ ชุดหนึ่งมีได้ถึง DELETE_BATCH แถว
   * ล็อกแถวหลักฐานก่อนแถวที่อ้างถึงมัน ลำดับเดียวกับ deleteDraftAttachment ไม่ให้รอกันเป็นวง
   */
  const attachments = table("bill_attachments");
  const now = new Date();
  const inChunk = (part: readonly string[]) => Prisma.sql`"id" IN (${Prisma.join(part)}) AND "organizationId" = ${audit.organizationId}`;
  const deletes = chunked(ids, 1, (part) => execute(Prisma.sql`DELETE FROM ${attachments} WHERE ${inChunk(part)}`), 1);
  const statements = [
    ...chunked(ids, 1, (part) => execute(Prisma.sql`UPDATE ${attachments} SET "updatedAt" = "updatedAt" WHERE ${inChunk(part)}`), 1),
    ...chunked(ids, 1, (part) => guard("evidence-bulk-rows-present", Prisma.sql`
      (SELECT COUNT(*) FROM ${attachments} WHERE ${inChunk(part)}) = CAST(${part.length} AS INTEGER)`), 3),
    ...chunked(ids, 1, (part) => execute(Prisma.sql`
      UPDATE ${attachments} SET "replacesId" = NULL, "updatedAt" = ${now} WHERE "replacesId" IN (${Prisma.join(part)})`), 1),
    ...deletes,
    auditStatement({
      organizationId: audit.organizationId,
      actorId: audit.actorId,
      requestId: audit.requestId,
      ipAddress: audit.ipAddress,
      action: "FILE_DELETED",
      entityType: "BillAttachment",
      entityId: "bulk",
      before: {
        count: rows.length,
        draws: [...byDraw].map(([drawId, entry]) => ({ drawId, drawName: entry.drawName, count: entry.count })),
      },
      reason: audit.reason,
    }, now),
  ];
  let deleted: number;
  try {
    const results = await runBatch(statements);
    const firstDelete = statements.indexOf(deletes[0]!);
    deleted = results.slice(firstDelete, firstDelete + deletes.length).reduce<number>((sum, count) => sum + Number(count), 0);
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    // แถวบางแถวถูกลบไปพร้อมกัน (ลบทีละรูป หรือ job อีกตัว) ผู้ลบคนนั้นลบไฟล์ของมันเอง
    // คืน 0 ให้ผู้เรียกเลือกชุดใหม่จากแถวที่ยังเหลือ
    return 0;
  }

  // ลบไฟล์ทีละไม่กี่ไฟล์พร้อมกัน ไม่ให้ยิง Storage ทีเดียวเป็นพัน
  const keys = rows.map((row) => row.storageKey);
  for (let index = 0; index < keys.length; index += STORAGE_CONCURRENCY) {
    await Promise.all(keys.slice(index, index + STORAGE_CONCURRENCY).map(async (key) => {
      try {
        await storage.delete(key);
      } catch (error) {
        console.error("Evidence row deleted but object cleanup failed", { storageKey: key, error });
      }
    }));
  }
  return deleted;
}

async function selectRows(where: Prisma.Sql, limit: number): Promise<Row[]> {
  return prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT a.id, a."organizationId", a."storageKey", d.id AS "drawId", d.name AS "drawName"
    FROM ${table("bill_attachments")} a
    JOIN ${table("bills")} b ON b.id = a."billId"
    JOIN ${table("draws")} d ON d.id = b."drawId"
    WHERE ${where}
    ORDER BY a."createdAt" ASC
    LIMIT ${limit}
  `);
}

export type EvidenceDrawSummary = { drawId: string; drawName: string; drawDate: Date | null; count: number };

/** หลักฐานที่มีอยู่ตอนนี้ แยกตามงวด ใช้แสดงในหน้าต่างยืนยันก่อนลบทั้งหมด */
export async function evidenceSummaryByDraw(actor: Actor): Promise<{ total: number; draws: EvidenceDrawSummary[] }> {
  requirePermission(actor, "evidence.deleteAll");
  const rows = await rawRows<{ drawId: string; drawName: string; drawDate: Date | null; count: number }>(Prisma.sql`
    SELECT MIN(d.id) AS "drawId", MIN(d.name) AS "drawName", MIN(d."drawDate") AS "drawDate", CAST(COUNT(a.id) AS INTEGER) AS count
    FROM ${table("bill_attachments")} a
    JOIN ${table("bills")} b ON b.id = a."billId"
    JOIN ${table("draws")} d ON d.id = b."drawId"
    WHERE a."organizationId" = ${actor.organizationId}
    GROUP BY ${drawFamilySql}
    ORDER BY MAX(d."cutoffAt") DESC
  `, { drawDate: "date" });
  return { total: rows.reduce((sum, row) => sum + row.count, 0), draws: rows.map((row) => ({ ...row, drawName: drawDisplayName(row.drawName) })) };
}

/**
 * Owner/Admin ลบหลักฐานทุกรูปขององค์กร
 *
 * expectedTotal คือจำนวนที่เห็นในหน้าต่างยืนยัน ถ้าระหว่างนั้นมีคนแนบหรือลบรูปเพิ่ม
 * จำนวนจะไม่ตรง ระบบไม่ลบและให้เปิดหน้าต่างยืนยันใหม่ จะได้ไม่ลบสิ่งที่ผู้ใช้ไม่ได้เห็น
 */
export async function deleteAllEvidence(
  actor: Actor,
  expectedTotal: number,
  storage: PrivateObjectStorage = getStorageProvider(),
): Promise<{ deleted: number }> {
  requirePermission(actor, "evidence.deleteAll");
  const current = await prisma.billAttachment.count({ where: { organizationId: actor.organizationId } });
  if (current !== expectedTotal) {
    throw new ConflictError(`จำนวนหลักฐานเปลี่ยนไปแล้ว (ตอนนี้มี ${current} รูป) กรุณาเปิดหน้าต่างยืนยันใหม่`);
  }
  let deleted = 0;
  for (;;) {
    const rows = await selectRows(Prisma.sql`a."organizationId" = ${actor.organizationId}`, DELETE_BATCH);
    if (rows.length === 0) break;
    deleted += await deleteRows(rows, {
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      reason: `${actor.role === "OWNER" ? "Owner" : "Admin"} ลบหลักฐานทั้งหมด`,
    }, storage);
    if (deleted >= expectedTotal) break;
  }
  return { deleted };
}

/**
 * ลบรูปหลักฐานที่แนบมาครบ 1 ปีแล้ว ทุกองค์กร
 *
 * เรียกจาก job ตามเวลา (npm run job:evidence-retention) และเรียกแบบเบา ๆ ตอนเปิดหน้าตรวจหลักฐาน
 * ทำทีละชุด จนหมดหรือครบ maxRows
 */
export async function purgeExpiredEvidence(
  now: Date = new Date(),
  options: { maxRows?: number; storage?: PrivateObjectStorage } = {},
): Promise<{ deleted: number }> {
  // ตรวจก่อนแตะ storage: ปิดปรับปรุงแล้วลบไฟล์ได้แต่ลบแถวไม่ได้ จะเหลือแถวที่ชี้ไฟล์ที่หายไป (ดู maintenance.ts)
  assertWritable();
  const storage = options.storage ?? getStorageProvider();
  const maxRows = options.maxRows ?? Number.POSITIVE_INFINITY;
  const cutoff = evidenceCutoff(now);
  let deleted = 0;
  while (deleted < maxRows) {
    const rows = await selectRows(Prisma.sql`a."createdAt" < ${cutoff}`, Math.min(DELETE_BATCH, maxRows - deleted));
    if (rows.length === 0) break;
    const byOrg = new Map<string, Row[]>();
    for (const row of rows) byOrg.set(row.organizationId, [...(byOrg.get(row.organizationId) ?? []), row]);
    for (const [organizationId, orgRows] of byOrg) {
      deleted += await deleteRows(orgRows, { organizationId, actorId: null, reason: "ลบอัตโนมัติ: เก็บครบ 1 ปีแล้ว" }, storage);
    }
  }
  return { deleted };
}

let lastOpportunisticRun = 0;

/**
 * ลบรูปที่หมดอายุแบบไม่ให้หน้าเว็บช้า: อย่างมากชั่วโมงละครั้งต่อเซิร์ฟเวอร์ ครั้งละไม่เกิน 200 รูป
 * กันไว้กรณียังไม่ได้ตั้ง job ตามเวลา ถ้าพังก็แค่บันทึก log ไม่ทำให้หน้าเปิดไม่ได้
 */
export async function purgeExpiredEvidenceSoon(): Promise<void> {
  // ปิดปรับปรุง: ไม่ลบอะไร (ไม่นับเป็นรอบที่ทำแล้ว เปิดระบบแล้วรอบถัดไปลบตามปกติ)
  if (isReadOnlyMaintenance()) return;
  if (Date.now() - lastOpportunisticRun < 60 * 60_000) return;
  lastOpportunisticRun = Date.now();
  try {
    await purgeExpiredEvidence(new Date(), { maxRows: 200 });
  } catch (error) {
    console.error("Evidence retention cleanup failed", error);
  }
}
