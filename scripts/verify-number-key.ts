import "dotenv/config";
import { normalizedNumber } from "@/lib/bills/betting";

/**
 * ตรวจว่า bill_items."numberKey" ตรงกับ normalizedNumber() ฝั่ง TS ทุกแถว
 *
 * ทำไมต้องมี
 *   ยอดรับต่อเลขและเพดานเลขรวมยอดด้วย GROUP BY "numberKey" ถ้าคีย์ของแถวไหน
 *   ไม่ตรงกับ dedupeKey ฝั่งตรวจบิล ยอดของเลขนั้นจะแยกเป็นสองกอง และเพดานจะ
 *   คุมหลวมโดยไม่มีอะไรฟ้อง
 *
 * ตรวจสองอย่าง
 *   1. นิพจน์ Postgres ที่ migration 20261129180000 ใช้เติมข้อมูลเก่า เทียบกับ TS
 *      รันได้ทั้งก่อนและหลัง migrate จึงใช้ยืนยันกับข้อมูลจริงก่อนลงมือได้
 *   2. ค่าที่เก็บในคอลัมน์ (เมื่อมีคอลัมน์แล้ว) เทียบกับ TS
 *
 * อ่านอย่างเดียว ไม่เขียนอะไรลงฐานข้อมูล
 *
 * วิธีรัน
 *   npx tsx scripts/verify-number-key.ts              (ใช้ DATABASE_URL)
 *   npx tsx scripts/verify-number-key.ts --test       (ใช้ TEST_DATABASE_URL)
 */

type Row = { id: string; number: string; matchRule: "EXACT" | "PERMUTATION" | "CONTAINS_DIGIT"; backfill: string; stored: string | null };

async function main() {
  const url = process.argv.includes("--test") ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL;
  if (!url) throw new Error("ไม่พบ DATABASE_URL / TEST_DATABASE_URL");
  process.env.DATABASE_URL = url;
  const schema = (new URL(url).searchParams.get("schema") ?? "public").replace(/[^A-Za-z0-9_]/g, "");

  const { prisma } = await import("@/lib/db");
  try {
    const [column] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'bill_items' AND column_name = 'numberKey'`,
      schema,
    );
    const hasColumn = Number(column?.n ?? 0) > 0;

    const rows = await prisma.$queryRawUnsafe<Row[]>(`
      SELECT bi."id", bi."number", pt."matchRule"::text AS "matchRule",
             CASE WHEN pt."matchRule" = 'PERMUTATION'
                  THEN array_to_string(ARRAY(SELECT ch FROM unnest(string_to_array(bi."number", NULL)) AS ch ORDER BY ch COLLATE "C"), '')
                  ELSE bi."number" END AS backfill,
             ${hasColumn ? `bi."numberKey"` : "NULL"} AS stored
        FROM "${schema}"."bill_items" bi
        JOIN "${schema}"."prize_types" pt ON pt."id" = bi."prizeTypeId"`);

    let backfillMismatch = 0;
    let storedMismatch = 0;
    const byRule = new Map<string, number>();
    for (const row of rows) {
      byRule.set(row.matchRule, (byRule.get(row.matchRule) ?? 0) + 1);
      const expected = normalizedNumber(row.number, row.matchRule);
      if (row.backfill !== expected) {
        backfillMismatch += 1;
        if (backfillMismatch <= 10) console.log(`backfill ไม่ตรง ${row.id}: ${row.number} → SQL ${row.backfill} · TS ${expected}`);
      }
      if (hasColumn && row.stored !== expected) {
        storedMismatch += 1;
        if (storedMismatch <= 10) console.log(`คอลัมน์ไม่ตรง ${row.id}: ${row.number} → เก็บ ${row.stored} · TS ${expected}`);
      }
    }

    console.log(`schema ${schema} · bill_items ${rows.length} แถว (${[...byRule].map(([k, v]) => `${k} ${v}`).join(", ")})`);
    console.log(`นิพจน์ backfill ไม่ตรง TS: ${backfillMismatch}`);
    console.log(hasColumn ? `ค่าในคอลัมน์ numberKey ไม่ตรง TS: ${storedMismatch}` : "ยังไม่มีคอลัมน์ numberKey (ยังไม่ migrate) ตรวจเฉพาะนิพจน์ backfill");
    process.exitCode = backfillMismatch + storedMismatch === 0 ? 0 : 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();
