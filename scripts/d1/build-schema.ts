/**
 * สร้าง schema และ migration ของ D1 (SQLite) จาก prisma/schema.prisma (Postgres)
 *
 * ทำไมสร้างจาก schema หลัก ไม่เขียนแยก
 *   schema ของสองฐานต้องตรงกันทุกตารางและคอลัมน์ ถ้าเขียนมือแยกกันวันหนึ่งจะหลุดกันเงียบ ๆ
 *   สคริปต์นี้แปลงเฉพาะส่วนที่ SQLite ไม่มี แล้วบอกทุกจุดที่แปลง
 *
 * สิ่งที่แปลง
 *   - datasource เป็น sqlite และ generator ส่ง client ไปที่ node_modules/.prisma-d1 (ไม่ทับ client ของ Postgres)
 *   - ตัด @db.Date / @db.VarChar(n) (SQLite ไม่มีชนิดเหล่านี้ ค่าเก็บแบบเดียวกับ DateTime/String)
 *   - String[] (Result.values) SQLite ไม่มี scalar list เก็บเป็นข้อความ JSON แทน **โค้ดที่อ่าน/เขียน
 *     result.values ต้องแปลงเองตอนขึ้น D1** สคริปต์พิมพ์เตือนทุกครั้ง
 *   - CHECK constraint ที่ Postgres เพิ่มด้วย migration มือ (Prisma schema แสดงไม่ได้) SQLite เพิ่ม
 *     constraint ทีหลังไม่ได้ จึงใส่ใน CREATE TABLE โดยตรง ชื่อ constraint ต้องเหมือน Postgres
 *     เพราะ batch.ts แยกชนิด error ด้วยชื่อ (number_usage_within_cap, batch_guards_never)
 *
 * วิธีรัน
 *   npx tsx scripts/d1/build-schema.ts
 *   ได้ prisma/d1/schema.prisma และ prisma/d1/migrations/0001_init.sql (รูปแบบของ wrangler d1 migrations)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SOURCE = join(ROOT, "prisma", "schema.prisma");
const OUT_DIR = join(ROOT, "prisma", "d1");
const OUT_SCHEMA = join(OUT_DIR, "schema.prisma");
const OUT_MIGRATION = join(OUT_DIR, "migrations", "0001_init.sql");

/**
 * CHECK constraint ของ Postgres ที่อยู่ใน migration มือ ต้องตรงกับ prisma/migrations ทุกตัว (เพิ่มที่นี่ทุกครั้งที่เพิ่มใน Postgres)
 */
const CHECKS: Record<string, { name: string; sql: string }[]> = {
  batch_guards: [{ name: "batch_guards_never", sql: "0" }],
  number_usage: [{ name: "number_usage_within_cap", sql: `"capStake" IS NULL OR "usedStake" <= "capStake"` }],
  bill_items: [{ name: "bill_items_quantity_positive", sql: `"quantity" > 0` }],
  agents: [
    {
      name: "agents_commission_promotion_all_or_none",
      sql: `("commissionPromotionStartsOn" IS NULL
    AND "commissionPromotionEndsOn" IS NULL
    AND "commissionPromotionThaiMinGross" IS NULL
    AND "commissionPromotionLaoMinGross" IS NULL
    AND "commissionPromotionThaiRate" IS NULL
    AND "commissionPromotionLaoRate" IS NULL)
  OR
  ("commissionPromotionStartsOn" IS NOT NULL
    AND "commissionPromotionEndsOn" IS NOT NULL
    AND ("commissionPromotionThaiMinGross" IS NOT NULL OR "commissionPromotionLaoMinGross" IS NOT NULL)
    AND ("commissionPromotionThaiMinGross" IS NULL) = ("commissionPromotionThaiRate" IS NULL)
    AND ("commissionPromotionLaoMinGross" IS NULL) = ("commissionPromotionLaoRate" IS NULL))`,
    },
    {
      name: "agents_commission_promotion_valid",
      sql: `"commissionPromotionStartsOn" IS NULL
  OR (
    "commissionPromotionStartsOn" <= "commissionPromotionEndsOn"
    AND ("commissionPromotionThaiMinGross" IS NULL OR "commissionPromotionThaiMinGross" > 0)
    AND ("commissionPromotionLaoMinGross" IS NULL OR "commissionPromotionLaoMinGross" > 0)
    AND ("commissionPromotionThaiRate" IS NULL OR ("commissionPromotionThaiRate" >= 0 AND "commissionPromotionThaiRate" <= 1000000))
    AND ("commissionPromotionLaoRate" IS NULL OR ("commissionPromotionLaoRate" >= 0 AND "commissionPromotionLaoRate" <= 1000000))
  )`,
    },
  ],
};

export function toSqliteSchema(source: string): { schema: string; notes: string[] } {
  const notes: string[] = [];
  let schema = source
    .replace(/datasource db \{[^}]*\}/, `datasource db {\n  provider = "sqlite"\n}`)
    .replace(/generator client \{[^}]*\}/, `generator client {\n  provider = "prisma-client-js"\n  output   = "../../node_modules/.prisma-d1/client"\n}`);

  schema = schema.replace(/[ \t]+@db\.[A-Za-z]+(\([^)]*\))?/g, (match) => {
    notes.push(`ตัด ${match.trim()}`);
    return "";
  });
  schema = schema.replace(/^(\s+)(\w+)(\s+)String\[\](\s+)@default\(\[\]\)/gm, (_match, indent: string, field: string, gap: string, gap2: string) => {
    notes.push(`${field} String[] → String (ข้อความ JSON) โค้ดที่ใช้ฟิลด์นี้ต้องแปลงเองบน D1`);
    return `${indent}/// D1: เก็บเป็นข้อความ JSON ของอาร์เรย์ (SQLite ไม่มี scalar list)\n${indent}${field}${gap}String${gap2}@default("[]")`;
  });
  if (/\w+\[\](?!\s*(@relation|$))/m.test(schema.replace(/^\s+\w+\s+[A-Z]\w*\[\].*$/gm, ""))) {
    throw new Error("ยังมี scalar list ที่ไม่ได้แปลง");
  }
  return { schema, notes };
}

/** ใส่ CHECK constraint เข้าไปใน CREATE TABLE ของ migration ที่ Prisma สร้าง */
export function withChecks(migration: string): string {
  let out = migration;
  for (const [tableName, checks] of Object.entries(CHECKS)) {
    const pattern = new RegExp(`(CREATE TABLE "${tableName}" \\([\\s\\S]*?)\\n\\);`);
    const match = pattern.exec(out);
    if (!match) throw new Error(`ไม่พบ CREATE TABLE "${tableName}" ใน migration`);
    const constraints = checks.map((check) => `,\n    CONSTRAINT "${check.name}" CHECK (${check.sql})`).join("");
    out = out.replace(pattern, `${match[1]}${constraints}\n);`);
  }
  return out;
}

function main() {
  const { schema, notes } = toSqliteSchema(readFileSync(SOURCE, "utf8"));
  mkdirSync(join(OUT_DIR, "migrations"), { recursive: true });
  writeFileSync(OUT_SCHEMA, `// สร้างโดย scripts/d1/build-schema.ts จาก prisma/schema.prisma ห้ามแก้ด้วยมือ\n${schema}`);

  const prismaBin = join(ROOT, "node_modules", "prisma", "build", "index.js");
  const migration = execFileSync(process.execPath, [prismaBin, "migrate", "diff", "--from-empty", "--to-schema", OUT_SCHEMA, "--script"], {
    cwd: ROOT,
    encoding: "utf8",
    // migrate diff ไม่ต่อฐาน แต่ prisma.config.ts โหลด DATABASE_URL ให้ค่าว่างพอ
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://unused" },
  });
  const header = "-- สร้างโดย scripts/d1/build-schema.ts ห้ามแก้ด้วยมือ\n-- CHECK constraint ชื่อเดียวกับ Postgres (batch.ts แยกชนิด error ด้วยชื่อ)\n";
  writeFileSync(OUT_MIGRATION, header + withChecks(migration));

  for (const note of notes) console.log(`  ${note}`);
  console.log(`เขียน ${OUT_SCHEMA}`);
  console.log(`เขียน ${OUT_MIGRATION}`);
}

if (require.main === module) main();
