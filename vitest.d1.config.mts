import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Integration test บน D1 จริง (Miniflare ในเครื่อง) — Phase 5
 *
 * รันเทส integration ชุดเดียวกับ Postgres แต่ตั้ง SQL_DIALECT=sqlite ทุกการอ่านผ่าน client ของ D1
 * และทุก batch ไป D1 batch() (ดู src/test/setup-d1.ts) พิสูจน์ว่าโค้ดแอปทำงานบน D1 ไม่ใช่แค่ prepare ผ่าน
 *
 * ไฟล์ที่ตัดออก: เทสที่ตัวเทสเองใช้ SQL ของ Postgres โดยเจตนา (trigger, TRUNCATE, schema สำเนา, pg client
 * ตรง) ซึ่งไม่ใช่โค้ดแอป รายการและเหตุผลอยู่ใน D1_EXCLUDED ด้านล่าง ห้ามตัดไฟล์เพียงเพราะมันล้มบน D1
 *
 * วิธีรัน: npm run d1:schema (ครั้งแรก) แล้ว npm run test:d1
 */
const D1_EXCLUDED = [
  // ตัวเทสสร้าง trigger/ฟังก์ชันของ Postgres ทำให้ audit ล้ม และเทียบ fingerprint ด้วย SQL ของ Postgres
  "src/lib/integrity/rollback-audit.integration.test.ts",
  // ลอก schema ของ Postgres ด้วย CREATE TABLE ... LIKE และเปิด pg client ตรง
  "src/lib/integrity/parity.integration.test.ts",
  // ทดสอบ migration ของ Postgres (text[] -> jsonb) กับ pg client ตรง
  "src/lib/integrity/result-values-migration.integration.test.ts",
  // เทียบ Postgres กับ D1 อยู่แล้ว (ต้นทางต้องเป็น Postgres)
  "src/lib/integrity/d1-parity.integration.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    include: ["src/**/*.integration.test.ts"],
    exclude: ["**/node_modules/**", ...D1_EXCLUDED],
    setupFiles: ["src/test/setup-d1.ts"],
    env: { SQL_DIALECT: "sqlite" },
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
