/**
 * สร้าง schema และ migration ของ D1 (SQLite) จาก prisma/schema.prisma (Postgres)
 *
 * ทำไมสร้างจาก schema หลัก ไม่เขียนแยก
 *   schema ของสองฐานต้องตรงกันทุกตารางและคอลัมน์ ถ้าเขียนมือแยกกันวันหนึ่งจะหลุดกันเงียบ ๆ
 *   สคริปต์นี้แปลงเฉพาะส่วนที่ SQLite ไม่มี แล้วบอกทุกจุดที่แปลง
 *
 * สิ่งที่แปลง
 *   - datasource เป็น sqlite · generator สองตัว: client (ลง @prisma/client ใช้ตอน build ของ D1 เท่านั้น)
 *     และ d1local (node_modules/.prisma-d1 ใช้ในเทสบนเครื่อง ไม่ทับ client ของ Postgres)
 *   - ตัด @db.Date / @db.VarChar(n) (SQLite ไม่มีชนิดเหล่านี้ ค่าเก็บแบบเดียวกับ DateTime/String)
 *   - SQLite ไม่มี scalar list (String[] ฯลฯ) ถ้า schema หลักมี สคริปต์หยุด ให้เปลี่ยนเป็น Json ใน schema หลัก
 *     ทั้งสองฐานแทน (แบบที่ทำกับ Result.values ใน 20261130120000_result_values_json) ไม่แปลงเฉพาะฝั่ง D1
 *     เพราะ client ของสองฐานจะได้ชนิดต่างกัน
 *   - CHECK constraint ที่ Postgres เพิ่มด้วย migration มือ (Prisma schema แสดงไม่ได้) SQLite เพิ่ม
 *     constraint ทีหลังไม่ได้ จึงใส่ใน CREATE TABLE โดยตรง ชื่อ constraint ต้องเหมือน Postgres
 *     เพราะ batch.ts แยกชนิด error ด้วยชื่อ (number_usage_within_cap, batch_guards_never)
 *
 * วิธีรัน
 *   npx tsx scripts/d1/build-schema.ts
 *   ได้ prisma/d1/schema.prisma และ prisma/d1/migrations/0001_init.sql (รูปแบบของ wrangler d1 migrations)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    // client: ลง @prisma/client ใช้ใน build ของ Workers สำหรับ D1 เท่านั้น (npm run cf:build:d1)
    // d1local: client แยกสำหรับเทสและ probe บนเครื่องที่ @prisma/client เป็นของ Postgres (npm run d1:schema)
    .replace(/generator client \{[^}]*\}/, `generator client {\n  provider = "prisma-client-js"\n}\n\ngenerator d1local {\n  provider = "prisma-client-js"\n  output   = "../../node_modules/.prisma-d1/client"\n}`);

  schema = schema.replace(/[ \t]+@db\.[A-Za-z]+(\([^)]*\))?/g, (match) => {
    notes.push(`ตัด ${match.trim()}`);
    return "";
  });
  // scalar list (ชนิดตามด้วย [] ที่ไม่ใช่ relation) SQLite ไม่มี
  const lists = [...schema.matchAll(/^\s+(\w+)\s+(String|Int|BigInt|Boolean|DateTime|Float|Decimal)\[\]/gm)].map((match) => match[1]);
  if (lists.length > 0) throw new Error(`SQLite ไม่มี scalar list: ${lists.join(", ")} — เปลี่ยนเป็น Json ใน prisma/schema.prisma ทั้งสองฐาน`);
  return { schema, notes };
}

/**
 * ค่าเริ่มต้นของคอลัมน์ Json ที่ Prisma สร้างสำหรับ SQLite ไม่มีเครื่องหมายคำพูด (DEFAULT [])
 * SQLite อ่าน [] เป็นชื่อแบบมีวงเล็บ ได้ข้อความว่าง ไม่ใช่ JSON แถวที่ใส่โดยไม่ระบุค่าจะอ่านเป็น JSON ไม่ได้
 * (พบกับ results.values) ใส่เครื่องหมายคำพูดให้เป็นข้อความ JSON
 */
export function withQuotedJsonDefaults(migration: string): string {
  return migration.replace(/(\sJSONB(?: NOT NULL)? DEFAULT )(\[[^\]\n]*\]|\{[^}\n]*\})/g, (_match, head: string, json: string) => `${head}'${json.replaceAll("'", "''")}'`);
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

/** schema และ migration ของ D1 ที่ควรเป็นตาม prisma/schema.prisma ตอนนี้ */
function expected(): { schema: string; migration: string; notes: string[] } {
  const { schema, notes } = toSqliteSchema(readFileSync(SOURCE, "utf8"));
  const schemaText = `// สร้างโดย scripts/d1/build-schema.ts จาก prisma/schema.prisma ห้ามแก้ด้วยมือ\n${schema}`;
  // migrate diff อ่าน schema จากไฟล์ จึงเขียนไฟล์ชั่วคราวข้าง ๆ (ชื่อต่างจากของจริง ไม่ทับ)
  mkdirSync(join(OUT_DIR, "migrations"), { recursive: true });
  const temp = join(OUT_DIR, ".schema.check.prisma");
  writeFileSync(temp, schemaText);
  try {
    const prismaBin = join(ROOT, "node_modules", "prisma", "build", "index.js");
    const migration = execFileSync(process.execPath, [prismaBin, "migrate", "diff", "--from-empty", "--to-schema", temp, "--script"], {
      cwd: ROOT,
      encoding: "utf8",
      // migrate diff ไม่ต่อฐาน แต่ prisma.config.ts โหลด DATABASE_URL ให้ค่าว่างพอ
      env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://unused" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const header = "-- สร้างโดย scripts/d1/build-schema.ts ห้ามแก้ด้วยมือ\n-- CHECK constraint ชื่อเดียวกับ Postgres (batch.ts แยกชนิด error ด้วยชื่อ)\n";
    return { schema: schemaText, migration: header + withChecks(withQuotedJsonDefaults(migration)), notes };
  } finally {
    rmSync(temp, { force: true });
  }
}

function main() {
  const { schema, migration, notes } = expected();
  if (process.argv.includes("--check")) {
    // ใช้ก่อน build ของ D1: schema หลักเปลี่ยนแล้วลืม npm run d1:schema = D1 ได้ตารางไม่ตรงกับโค้ด
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : "");
    const stale = [[OUT_SCHEMA, schema], [OUT_MIGRATION, migration]].filter(([path, text]) => read(path!) !== text!.replace(/\r\n/g, "\n"));
    if (stale.length > 0) {
      console.error(`prisma/d1 ไม่ตรงกับ prisma/schema.prisma (${stale.map(([path]) => path).join(", ")}) — รัน npm run d1:schema แล้ว commit`);
      process.exit(1);
    }
    console.log("prisma/d1 ตรงกับ prisma/schema.prisma");
    return;
  }
  writeFileSync(OUT_SCHEMA, schema);
  writeFileSync(OUT_MIGRATION, migration);
  for (const note of notes) console.log(`  ${note}`);
  console.log(`เขียน ${OUT_SCHEMA}`);
  console.log(`เขียน ${OUT_MIGRATION}`);
}

if (require.main === module) main();
