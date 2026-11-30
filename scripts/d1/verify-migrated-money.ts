/**
 * เทียบเงินทุกแถวทุกคอลัมน์ระหว่างฐานต้นทาง (schema เดิมของ production: numeric หน่วยบาท/เปอร์เซ็นต์)
 * กับสำเนาที่ migrate แล้ว (จำนวนเต็มสตางค์/หนึ่งในหมื่น) — อ่านอย่างเดียวทั้งสองฝั่ง
 *
 * ทำไม: migration 20261129170000_money_columns_satang แปลงเงินด้วย ROUND(x * 100) ถ้าข้อมูลจริงมีค่าที่ไม่ลงตัว
 * (ทศนิยมเกินสองตำแหน่ง) ROUND จะเปลี่ยนเงินเงียบ ๆ ตัวเทียบ parity เทียบได้เฉพาะ schema เดียวกัน จึงต้องมีตัวนี้
 * ตรงกัน = ทุกแถวมีครบทั้งสองฝั่ง และ ค่าใหม่ = ค่าเดิม × ตัวคูณ พอดี (ไม่มีเศษที่ถูกปัด)
 *
 * ใช้ใน scripts/d1/cutover.ts หรือรันเอง:
 *   $env:MONEY_SOURCE_URL = "<ฐานเดิม>"; $env:MONEY_MIGRATED_URL = "<สำเนาที่ migrate แล้ว>"; npx tsx scripts/d1/verify-migrated-money.ts
 */
import "dotenv/config";
import { Prisma } from "@prisma/client";
import { openReadOnly } from "../../src/lib/parity";

/** คอลัมน์ทั้งหมดที่ migration แปลง (ตรงกับ 20261129160000_number_usage_satang และ 20261129170000_money_columns_satang) */
export const MONEY_COLUMNS: { table: string; columns: Record<string, 100 | 10_000> }[] = [
  { table: "agents", columns: { commissionRate: 10_000, laoCommissionRate: 10_000, commissionPromotionThaiMinGross: 100, commissionPromotionLaoMinGross: 100, commissionPromotionThaiRate: 10_000, commissionPromotionLaoRate: 10_000, creditLimit: 100, perNumberLimit: 100 } },
  { table: "prize_types", columns: { payoutRate: 10_000, maxStakePerItem: 100 } },
  { table: "draws", columns: { numberCap: 100 } },
  { table: "number_cap_overrides", columns: { cap: 100 } },
  { table: "restricted_numbers", columns: { payoutRate: 10_000 } },
  { table: "bills", columns: { totalStake: 100, totalPayout: 100 } },
  { table: "bill_items", columns: { stake: 100, packagePrice: 100, payoutRateSnapshot: 10_000, payout: 100 } },
  { table: "bill_item_winning_prizes", columns: { payoutRateSnapshot: 10_000, payout: 100 } },
  { table: "bill_payments", columns: { amount: 100 } },
  { table: "settlements", columns: { gross: 100, payout: 100, commission: 100, net: 100, commissionRateSnapshot: 10_000, commissionBaseRateSnapshot: 10_000 } },
  { table: "agent_commission_payments", columns: { thaiCommissionSnapshot: 100, laoCommissionSnapshot: 100, totalCommissionSnapshot: 100 } },
];

export type MoneyReport = { tables: { table: string; rows: number; values: number }[]; problems: string[] };

export async function verifyMigratedMoney(sourceUrl: string, migratedUrl: string): Promise<MoneyReport> {
  const [source, migrated] = await Promise.all([openReadOnly("ต้นทาง", sourceUrl), openReadOnly("สำเนาที่ migrate แล้ว", migratedUrl)]);
  const report: MoneyReport = { tables: [], problems: [] };
  try {
    for (const { table, columns } of MONEY_COLUMNS) {
      const names = Object.keys(columns);
      const select = (schema: string) => `SELECT "id", ${names.map((name) => `"${name}"::text AS "${name}"`).join(", ")} FROM "${schema}"."${table}" ORDER BY "id"`;
      const [old, next] = await Promise.all([source.client.query<Record<string, string | null>>(select(source.schema)), migrated.client.query<Record<string, string | null>>(select(migrated.schema))]);
      const nextById = new Map(next.rows.map((row) => [row.id, row]));
      let values = 0;
      for (const row of old.rows) {
        const after = nextById.get(row.id);
        if (!after) { report.problems.push(`${table} ${row.id}: ไม่มีในสำเนา`); continue; }
        for (const name of names) {
          values += 1;
          const before = row[name] ?? null;
          if (before === null || after[name] === null) {
            if (before !== (after[name] ?? null)) report.problems.push(`${table} ${row.id} ${name}: เดิม ${before} ใหม่ ${after[name]}`);
            continue;
          }
          const scaled = new Prisma.Decimal(before as string).mul(columns[name]!);
          if (!scaled.isInteger()) report.problems.push(`${table} ${row.id} ${name}: ${before} × ${columns[name]} ไม่ลงตัว (${scaled.toString()}) ROUND เปลี่ยนค่า`);
          else if (scaled.toFixed(0) !== after[name]) report.problems.push(`${table} ${row.id} ${name}: เดิม ${before} → คาด ${scaled.toFixed(0)} ได้ ${after[name]}`);
        }
      }
      if (next.rows.length !== old.rows.length) report.problems.push(`${table}: ต้นทาง ${old.rows.length} แถว สำเนา ${next.rows.length} แถว`);
      report.tables.push({ table, rows: old.rows.length, values });
    }
  } finally {
    await Promise.all([source.client.end(), migrated.client.end()]);
  }
  return report;
}

if (require.main === module) {
  (async () => {
    const sourceUrl = process.env.MONEY_SOURCE_URL;
    const migratedUrl = process.env.MONEY_MIGRATED_URL;
    if (!sourceUrl || !migratedUrl) throw new Error("ต้องตั้ง MONEY_SOURCE_URL และ MONEY_MIGRATED_URL");
    const report = await verifyMigratedMoney(sourceUrl, migratedUrl);
    for (const table of report.tables) console.log(`  ${table.table.padEnd(28)} ${String(table.rows).padStart(8)} แถว ${String(table.values).padStart(9)} ค่า`);
    for (const problem of report.problems.slice(0, 50)) console.log(`  ✗ ${problem}`);
    console.log(report.problems.length === 0 ? "เงินทุกค่าตรงกันพอดี ✓" : `ไม่ตรง ${report.problems.length} ค่า ✗`);
    process.exitCode = report.problems.length === 0 ? 0 : 1;
  })().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
