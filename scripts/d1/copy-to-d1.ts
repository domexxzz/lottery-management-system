import "dotenv/config";
import { postgresSource } from "../../src/lib/parity";
import { copyToD1 } from "../../src/lib/d1/copy";
import { d1DatabaseId, openD1Target, targetMode } from "./target";

/**
 * คัดลอกข้อมูลจาก Postgres ไป D1 (Phase 5 ขั้นย้ายข้อมูล)
 *
 *   $env:COPY_SOURCE_URL = "<Postgres ต้นทาง ?schema=...>"   (เปิดแบบอ่านอย่างเดียวที่ Postgres บังคับ)
 *   $env:COPY_TARGET_D1 = "local"                              (D1 ในเครื่องของ env "d1")
 *   npx tsx scripts/d1/copy-to-d1.ts
 *
 * D1 ปลายทางต้องว่างและลง migration แล้ว (npx wrangler d1 migrations apply DB --env d1 --local|--remote)
 * หลังคัดลอกต้องรัน scripts/verify-parity.ts ให้ผ่านทุกแถวทุกยอดรวมก่อนสลับไปใช้ D1
 *
 * เขียนลง D1 จริง (remote) ได้เฉพาะเมื่อ COPY_REMOTE_CONFIRM เท่ากับ database_id ใน wrangler.jsonc
 * (ต้องได้รับอนุมัติจากเจ้าของระบบ และปิดรับการเขียนบนต้นทางก่อน ไม่งั้นข้อมูลที่เข้ามาระหว่างคัดลอกจะหาย)
 * ตัด sessions เสมอ (เปลี่ยนทุกครั้งที่มีคนเข้าระบบ ผู้ใช้ login ใหม่หลังสลับ)
 */
async function main() {
  const sourceUrl = process.env.COPY_SOURCE_URL;
  const mode = targetMode(process.env.COPY_TARGET_D1);
  if (!sourceUrl || !mode) throw new Error("ต้องตั้ง COPY_SOURCE_URL และ COPY_TARGET_D1 (local หรือ remote)");
  if (mode === "remote" && process.env.COPY_REMOTE_CONFIRM !== d1DatabaseId()) {
    throw new Error("เขียนลง D1 จริงต้องตั้ง COPY_REMOTE_CONFIRM เป็น database_id ของ env d1 (ต้องได้รับอนุมัติก่อน)");
  }
  const source = await postgresSource("ต้นทาง", sourceUrl);
  const target = await openD1Target(mode);
  try {
    const started = Date.now();
    const report = await copyToD1(source, target.db, { exclude: ["sessions"] });
    for (const table of report.tables) console.log(`  ${table.table.padEnd(32)} ${table.rows.toLocaleString("en-US").padStart(10)} แถว`);
    console.log(`\nคัดลอกลง ${target.label} เสร็จใน ${Math.round((Date.now() - started) / 1000)} วินาที — รัน scripts/verify-parity.ts ต่อ`);
  } finally {
    await source.close();
    await target.dispose();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
