import "dotenv/config";
import { compareSources, postgresSource } from "@/lib/parity";

/**
 * เทียบข้อมูลต้นทางกับปลายทางทุกแถว ก่อนสลับไปใช้ฐานใหม่ (Phase 4: production data parity)
 *
 * วิธีรัน (URL อยู่ใน environment เท่านั้น ไม่ใส่ใน command line เพราะจะค้างใน history)
 *   $env:PARITY_SOURCE_URL = "<Postgres ต้นทาง ?schema=public>"
 *   $env:PARITY_TARGET_URL = "<ฐานปลายทาง ?schema=...>"
 *   npx tsx scripts/verify-parity.ts
 *
 * ทั้งสองฝั่งเปิดแบบอ่านอย่างเดียวที่ Postgres บังคับ (ดู src/lib/parity.ts) ชี้ production ได้
 * ปลายทาง D1 ต้องเพิ่ม RowSource ของ D1 ใน Phase 5 ส่วนการเทียบใช้ตัวเดิม
 *
 * ตัดตาราง sessions ออกโดยค่าเริ่มต้น เพราะเปลี่ยนทุกครั้งที่มีคนเข้าระบบ ไม่ใช่ข้อมูลที่ย้าย
 * เพิ่มด้วย PARITY_EXCLUDE="ตาราง,ตาราง"
 *
 * exit code 1 ถ้าไม่ตรง ใช้เป็นด่านในขั้นตอนย้ายข้อมูลได้
 */
async function main() {
  const sourceUrl = process.env.PARITY_SOURCE_URL;
  const targetUrl = process.env.PARITY_TARGET_URL;
  if (!sourceUrl || !targetUrl) throw new Error("ต้องตั้ง PARITY_SOURCE_URL และ PARITY_TARGET_URL");
  if (sourceUrl === targetUrl) throw new Error("ต้นทางกับปลายทางเป็นฐานเดียวกัน การเทียบจะผ่านเสมอและไม่พิสูจน์อะไร");
  const exclude = ["sessions", ...(process.env.PARITY_EXCLUDE ?? "").split(",").map((name) => name.trim()).filter(Boolean)];

  const source = await postgresSource("ต้นทาง", sourceUrl);
  const target = await postgresSource("ปลายทาง", targetUrl);
  try {
    const started = Date.now();
    const report = await compareSources(source, target, { exclude });

    console.log(`เทียบ ${report.tables.length} ตาราง (ตัดออก: ${exclude.join(", ")}) ใน ${Math.round((Date.now() - started) / 1000)} วินาที\n`);
    for (const table of report.tables) {
      console.log(`  ${table.equal ? "✓" : "✗"} ${table.table.padEnd(32)} ${table.rows.toLocaleString("en-US").padStart(10)} แถว`);
    }
    for (const missing of report.missingTables) console.log(`  ✗ ตาราง ${missing.table} ไม่มีฝั่ง${missing.side === "target" ? "ปลายทาง" : "ต้นทาง"}`);
    for (const diff of report.diffs) {
      console.log(`\n✗ ${diff.table}: ต้นทาง ${diff.sourceCount} แถว · ปลายทาง ${diff.targetCount} แถว`);
      if (diff.onlyInSource.length) console.log(`    มีแค่ต้นทาง: ${diff.onlyInSource.join(" ")}`);
      if (diff.onlyInTarget.length) console.log(`    มีแค่ปลายทาง: ${diff.onlyInTarget.join(" ")}`);
      for (const change of diff.changed) console.log(`    ค่าไม่ตรง ${change.key}: ${change.columns.join(", ")}`);
    }
    if (report.aggregateDiffs.length) {
      console.log(`\n✗ ยอดรวมเชิงความหมายไม่ตรง ${report.aggregateDiffs.length} รายการ`);
      for (const diff of report.aggregateDiffs.slice(0, 30)) console.log(`    ${diff.key}: ต้นทาง ${diff.source ?? "(ไม่มี)"} · ปลายทาง ${diff.target ?? "(ไม่มี)"}`);
    }
    console.log(report.ok ? "\nตรงกันทุกแถวและทุกยอดรวม ✓" : "\nไม่ตรงกัน ✗ ห้ามสลับไปใช้ฐานปลายทาง");
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}

void main();
