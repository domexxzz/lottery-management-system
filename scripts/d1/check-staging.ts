/**
 * ตรวจสำเนาที่ migrate แล้ว (lottery_cutover) ด้วยโค้ดของแอปเอง ก่อนคัดลอกไป D1 — เรียกจาก scripts/d1/cutover.ts
 *
 *   1. ทุกตารางของต้นทางมีจำนวนแถวเท่าเดิมในสำเนา (migration ต้องไม่ทำแถวหาย)
 *   2. ยอดต่อเลข (number_usage ตารางใหม่ที่ migration สร้างจากบิลเดิม) ตรงกับรายการบิลจริงทุกงวด
 *      ใช้ reconcileNumberUsage ตัวเดียวกับที่ชุดเทสใช้ ไม่ใช่นิยามที่เขียนใหม่
 *
 * รันด้วย DATABASE_URL = สำเนา (Prisma ของแอปต่อฐานนั้น) และ CHECK_SOURCE_URL = ต้นทาง (อ่านอย่างเดียว)
 */
import "dotenv/config";
import { openReadOnly } from "../../src/lib/parity";

/** ตารางที่ migration ของสาขานี้สร้างใหม่ ต้นทางจึงไม่มี */
const NEW_TABLES = new Set(["number_usage", "batch_guards"]);

async function main() {
  const sourceUrl = process.env.CHECK_SOURCE_URL;
  if (!sourceUrl || !process.env.DATABASE_URL?.includes("/lottery_cutover")) throw new Error("ต้องตั้ง CHECK_SOURCE_URL และ DATABASE_URL = lottery_cutover");
  const problems: string[] = [];

  const [source, staging] = await Promise.all([openReadOnly("ต้นทาง", sourceUrl), openReadOnly("สำเนา", process.env.DATABASE_URL)]);
  try {
    const tablesSql = `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> '_prisma_migrations' ORDER BY 1`;
    const [sourceTables, stagingTables] = await Promise.all([source.client.query<{ name: string }>(tablesSql, [source.schema]), staging.client.query<{ name: string }>(tablesSql, [staging.schema])]);
    const stagingNames = new Set(stagingTables.rows.map((row) => row.name));
    for (const { name } of sourceTables.rows) {
      if (!stagingNames.has(name)) { problems.push(`ตาราง ${name} หายไปในสำเนา`); continue; }
      const [a, b] = await Promise.all([
        source.client.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${source.schema}"."${name}"`),
        staging.client.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${staging.schema}"."${name}"`),
      ]);
      if (a.rows[0]!.n !== b.rows[0]!.n) problems.push(`${name}: ต้นทาง ${a.rows[0]!.n} แถว สำเนา ${b.rows[0]!.n} แถว`);
    }
    for (const name of stagingNames) if (!NEW_TABLES.has(name) && !sourceTables.rows.some((row) => row.name === name)) problems.push(`ตาราง ${name} มีในสำเนาแต่ไม่มีต้นทาง (ไม่ได้อยู่ในรายการตารางใหม่)`);
    console.log(`  จำนวนแถวทุกตาราง (${sourceTables.rows.length}) เทียบต้นทางแล้ว`);
  } finally {
    await Promise.all([source.client.end(), staging.client.end()]);
  }

  const { prisma } = await import("../../src/lib/db");
  const { reconcileNumberUsage } = await import("../../src/lib/draws/number-usage");
  const draws = await prisma.draw.findMany({ select: { id: true, name: true } });
  for (const draw of draws) {
    const drift = await reconcileNumberUsage(prisma, { drawId: draw.id });
    if (drift.length > 0) problems.push(`ยอดต่อเลขของงวด ${draw.name} ไม่ตรงกับรายการบิล ${drift.length} เลข`);
  }
  console.log(`  ยอดต่อเลขเทียบรายการบิลจริงครบ ${draws.length} งวด`);
  await prisma.$disconnect();

  for (const problem of problems) console.log(`  ✗ ${problem}`);
  if (problems.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log("  สำเนาครบทุกแถว ยอดต่อเลขตรงทุกงวด");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
