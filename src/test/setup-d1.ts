import "./setup";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyD1Migration, type D1Writable } from "@/lib/d1/copy";

/**
 * ชุด integration test บน D1 จริง (workerd ของ Miniflare ฐานในหน่วยความจำ ไม่แตะ Cloudflare)
 *
 * ใช้กับ vitest.d1.config.mts ซึ่งตั้ง SQL_DIALECT=sqlite ก่อนโหลดโมดูลของแอป
 * แต่ละไฟล์เทสได้ D1 ว่างใหม่ที่สร้างจาก prisma/d1/migrations แล้วใส่ binding ชื่อ DB
 * ไว้ใน Cloudflare context แบบเดียวกับที่ OpenNext ใส่ให้ตอนรันบน Workers
 * db.ts จึงสร้าง client ของ D1 และ runBatch ไป D1 batch() เหมือน production
 *
 * ต้องรัน npm run d1:schema ก่อน (client ของ D1 อยู่ที่ node_modules/.prisma-d1)
 */
if (process.env.SQL_DIALECT !== "sqlite") throw new Error("setup-d1 ใช้กับ SQL_DIALECT=sqlite เท่านั้น (vitest.d1.config.mts)");

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default { fetch() { return new Response('ok'); } }",
  d1Databases: { DB: `d1-test-${process.pid}-${Date.now()}` },
}));
const db = (await mf.getD1Database("DB")) as unknown as D1Writable;
await applyD1Migration(db, readFileSync(join(process.cwd(), "prisma", "d1", "migrations", "0001_init.sql"), "utf8"));

(globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")] = { env: { DB: db }, ctx: {} };
/** resetDatabase ล้างได้เฉพาะ D1 ที่ชุดเทสนี้สร้าง (ดู src/test/fixtures.ts) */
(globalThis as Record<string, unknown>).__D1_TEST_DATABASE__ = db;

afterAll(async () => {
  await mf.dispose();
});
