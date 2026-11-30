/**
 * ตรวจกับ D1 จริง (workerd ของ Miniflare ในเครื่อง ฐานในหน่วยความจำ ไม่แตะ Cloudflare) ว่า
 *   1. Prisma (@prisma/adapter-d1) เก็บ DateTime, @db.Date, BigInt, Json, Boolean, enum เป็นอะไร
 *   2. runD1Batch (src/lib/d1/batch.ts) อะตอมจริงบน D1: guard ล้มแล้วคำสั่งก่อนหน้าย้อน
 *   3. ข้อความ error ของ CHECK/UNIQUE บน D1 แปลงเป็นชื่อ constraint ได้
 *   4. ค่าที่ runD1Batch เขียน (encodeD1Date) ตรงกับที่ Prisma เขียนทุกตัวอักษร เทียบเท่ากันได้
 *   5. ขีดจำกัดพารามิเตอร์ต่อคำสั่ง
 *   6. ตัวช่วยสาขา SQLite (bangkokHourSql, idListJsonSql) บน D1 และ CAST(... AS JSONB) ทำข้อมูลพังจริงไหม
 *   7. Prisma $transaction บน D1 ไม่อะตอม (ยืนยันกฎข้อ 2 ของ HANDOFF)
 *
 *   8. โค้ดแอปจริง (runBatch, auditStatement, guardClaimed, table) บน D1 เมื่อ SQL_DIALECT=sqlite
 *
 * วิธีรัน (ต้องรัน build-schema และ generate client ของ D1 ก่อน)
 *   npm run d1:schema  (build-schema แล้ว generate client ของ D1)
 *   npm run d1:probe   (รันตัวเองใหม่ด้วย SQL_DIALECT=sqlite)
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { PrismaD1 } from "@prisma/adapter-d1";
import { Prisma } from "@prisma/client";
import { constraintOfSqliteError, D1BatchError, encodeD1Date, runD1Batch, type D1DatabaseLike } from "../../src/lib/d1/batch";
import { auditStatement, bangkokHourSql, BatchGuardError, execute, guardClaimed, idListJsonSql, jsonTextSql, newToken, runBatch, table } from "../../src/lib/batch";
import { SQL_DIALECT } from "../../src/lib/sql-dialect";

const ROOT = join(__dirname, "..", "..");

type Check = { name: string; ok: boolean; detail: unknown };
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: unknown) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ผ่าน" : "ไม่ผ่าน"}  ${name}`);
  console.log(`      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};

/** แยก migration เป็นคำสั่ง (D1 exec ต้องการคำสั่งละบรรทัด batch จึงง่ายกว่า) */
function migrationStatements(): string[] {
  const text = readFileSync(join(ROOT, "prisma", "d1", "migrations", "0001_init.sql"), "utf8")
    .split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  return text.split(/;\s*\n/).map((statement) => statement.trim()).filter(Boolean);
}

async function main() {
  // ข้อ 8 ต้องการ SQL_DIALECT=sqlite ตั้งแต่ก่อน import โมดูลของแอป รันตัวเองใหม่พร้อมค่านี้ (ใช้ได้ทั้ง Windows และ Unix)
  if (process.env.SQL_DIALECT !== "sqlite") {
    const run = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SQL_DIALECT: "sqlite" } });
    process.exitCode = run.status ?? 1;
    return;
  }
  // Miniflare 5 รับตัวเลือกรูปแบบใหม่ ใช้ตัวแปลงจากรูปแบบ v4 แบบเดียวกับที่ wrangler ใช้
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "probe-storage" },
  }));
  try {
    type Rows = { results: Record<string, unknown>[] };
    type FullD1 = {
      prepare(sql: string): { bind(...v: unknown[]): { all(): Promise<Rows>; run(): Promise<unknown> }; all(): Promise<Rows> };
      batch(statements: unknown[]): Promise<unknown[]>;
    };
    const full = (await mf.getD1Database("DB")) as unknown as FullD1;
    const raw = full as unknown as D1DatabaseLike;
    const one = async (sql: string, ...values: unknown[]) => (await full.prepare(sql).bind(...values).all()).results[0] ?? null;

    await full.batch(migrationStatements().map((statement) => full.prepare(statement)));
    const tableCount = await one(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'`);
    record("migration ของ D1 ลงได้ทั้งไฟล์", Number(tableCount?.n) >= 22, tableCount);
    // D1 ไม่อนุญาต sqlite_version() (not authorized) จึงตรวจรุ่นไม่ได้ ตรวจความสามารถที่ใช้จริงแทน

    // ------------------------------------------------------------ 1. Prisma เก็บอะไร
    const clientPath = join(ROOT, "node_modules", ".prisma-d1", "client");
    const { PrismaClient } = require(clientPath) as { PrismaClient: new (options: { adapter: unknown }) => Record<string, any> };
    const prisma = new PrismaClient({ adapter: new PrismaD1(raw as never) });

    const org = await prisma.organization.create({ data: { name: "ร้านทดสอบ" } });
    const orgRow = await one(`SELECT typeof("createdAt") AS t, "createdAt" AS v, typeof("updatedAt") AS ut, "updatedAt" AS uv FROM "organizations" WHERE "id" = ?`, org.id);
    record("DateTime ที่ Prisma เขียน (@default(now()) และ @updatedAt)", orgRow?.t === "text" && String(orgRow?.v).endsWith("+00:00"), orgRow);

    const prize = await prisma.prizeType.create({
      data: { organizationId: org.id, code: 1, name: "3 ตัวบน", digits: 3, resultDigits: 3, matchRule: "EXACT", payoutRate: 9000000n, isActive: true },
    });
    const prizeRow = await one(`SELECT typeof("payoutRate") AS rt, "payoutRate" AS rv, typeof("isActive") AS bt, "isActive" AS bv, typeof("matchRule") AS et, "matchRule" AS ev FROM "prize_types" WHERE "id" = ?`, prize.id);
    record("BigInt / Boolean / enum ที่ Prisma เขียน", prizeRow?.rt === "integer" && prizeRow?.bt === "integer", prizeRow);
    record("Prisma อ่าน BigInt กลับเป็น bigint และ Boolean เป็น boolean", typeof prize.payoutRate === "bigint" && prize.isActive === true,
      { payoutRate: `${typeof prize.payoutRate} ${String(prize.payoutRate)}`, isActive: prize.isActive });

    const drawDate = new Date("2026-11-16T00:00:00.000Z");
    const cutoffAt = new Date("2026-11-16T07:30:00.000Z");
    const draw = await prisma.draw.create({
      data: { organizationId: org.id, name: "งวด 16", drawDate, opensAt: new Date("2026-11-01T00:00:00.000Z"), cutoffAt },
    });
    const drawRow = await one(`SELECT typeof("drawDate") AS t, "drawDate" AS v, "numberCap" AS cap, typeof("numberCap") AS capt FROM "draws" WHERE "id" = ?`, draw.id);
    record("@db.Date (drawDate) เก็บรูปเดียวกับ DateTime", String(drawRow?.v) === "2026-11-16T00:00:00.000+00:00", drawRow);
    record("ค่าเริ่มต้น numberCap = 200000 เป็น integer", drawRow?.cap === 200000 && drawRow?.capt === "integer", drawRow);
    record("Prisma อ่าน DateTime กลับเป็น Date ค่าเดิม", draw.cutoffAt instanceof Date && draw.cutoffAt.getTime() === cutoffAt.getTime(), draw.cutoffAt);

    const user = await prisma.user.create({ data: { organizationId: org.id, login: "owner", displayName: "เจ้าของ", passwordHash: "x", role: "OWNER" } });
    const audit = await prisma.auditEvent.create({
      data: { organizationId: org.id, actorId: user.id, action: "CREATE", entityType: "Draw", entityId: draw.id, after: { name: "งวด 16", amount: "1.50", nested: { ok: true } } },
    });
    const auditRow = await one(`SELECT typeof("after") AS t, "after" AS v FROM "audit_events" WHERE "id" = ?`, audit.id);
    record("Json ที่ Prisma เขียนเป็นข้อความ JSON", auditRow?.t === "text" && JSON.parse(String(auditRow?.v)).nested.ok === true, auditRow);

    // Result.values เป็น Json ทั้งสองฐาน (20261130120000_result_values_json) ค่าเริ่มต้นต้องเป็น JSON ที่อ่านได้
    // Prisma สร้าง DEFAULT [] ไม่มีเครื่องหมายคำพูดให้ SQLite ซึ่งได้ข้อความว่าง build-schema.ts แก้เป็น '[]'
    const defaulted = await prisma.result.create({ data: { organizationId: org.id, drawId: draw.id, prizeTypeId: prize.id, value: "123", version: 99, makerId: user.id } });
    const written = await prisma.result.create({ data: { organizationId: org.id, drawId: draw.id, prizeTypeId: prize.id, value: "975", values: ["975", "900"], version: 98, makerId: user.id } });
    const valuesRow = await one(`SELECT "values" AS v, typeof("values") AS t FROM "results" WHERE "id" = ?`, defaulted.id);
    record("Result.values (Json) บน D1: ค่าเริ่มต้นเป็น [] และอาร์เรย์อ่านกลับครบลำดับเดิม",
      JSON.stringify(defaulted.values) === "[]" && JSON.stringify(written.values) === `["975","900"]` && valuesRow?.v === "[]",
      { defaulted: defaulted.values, written: written.values, stored: valuesRow });
    await prisma.result.deleteMany({ where: { id: { in: [defaulted.id, written.id] } } });

    // ------------------------------------------------------------ 4. ค่าที่ runD1Batch เขียนเทียบกับของ Prisma ได้
    const updatedAt = (await prisma.draw.findUniqueOrThrow({ where: { id: draw.id } })).updatedAt as Date;
    const claimed = await runD1Batch(raw, [
      { kind: "execute", sql: Prisma.sql`UPDATE "draws" SET "writeToken" = ${"t1"} WHERE "id" = ${draw.id} AND "updatedAt" = ${updatedAt}` },
    ]);
    record("จองด้วย \"updatedAt\" = ค่าที่ Prisma อ่านมา ตรงกันบน D1 (encodeD1Date ตรงกับ adapter)", claimed[0] === 1,
      { claimedRows: claimed[0], encoded: encodeD1Date(updatedAt) });

    // ------------------------------------------------------------ 2/3. อะตอมและข้อความ error
    const before = await one(`SELECT "name" FROM "draws" WHERE "id" = ?`, draw.id);
    const guardError = await runD1Batch(raw, [
      { kind: "execute", sql: Prisma.sql`UPDATE "draws" SET "name" = ${"ควรถูกย้อน"} WHERE "id" = ${draw.id}` },
      { kind: "execute", sql: Prisma.sql`INSERT INTO "batch_guards" ("name") SELECT ${"probe"} WHERE NOT (1 = 0)` },
    ]).catch((error: unknown) => error);
    const after = await one(`SELECT "name" FROM "draws" WHERE "id" = ?`, draw.id);
    record("guard ล้ม: ทั้ง batch ย้อนบน D1 จริง", guardError instanceof D1BatchError && after?.name === before?.name,
      { constraint: (guardError as D1BatchError).constraint, nameBefore: before?.name, nameAfter: after?.name, message: (guardError as Error).message });

    const capError = await runD1Batch(raw, [
      { kind: "execute", sql: Prisma.sql`INSERT INTO "number_usage" ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "capStake", "updatedAt") VALUES (${org.id}, ${draw.id}, ${prize.id}, ${"123"}, ${300000n}, ${1}, ${200000n}, ${new Date()})` },
    ]).catch((error: unknown) => error);
    record("CHECK number_usage_within_cap บน D1 ได้ชื่อ constraint", (capError as D1BatchError).constraint === "number_usage_within_cap", (capError as Error).message);

    const resultInsert = (version: number) => Prisma.sql`
      INSERT INTO "results" ("id", "organizationId", "drawId", "prizeTypeId", "value", "values", "version", "status", "makerId", "enteredAt")
      VALUES (${`r${version}-${Math.random()}`}, ${org.id}, ${draw.id}, ${prize.id}, ${"123"}, ${"[]"}, ${version}, ${"DRAFT"}, ${user.id}, ${new Date()})`;
    await runD1Batch(raw, [{ kind: "execute", sql: resultInsert(1) }]);
    const uniqueError = await runD1Batch(raw, [{ kind: "execute", sql: resultInsert(1) }]).catch((error: unknown) => error);
    record("UNIQUE ของ results บน D1 แปลงเป็นชื่อ constraint ของ Postgres", (uniqueError as D1BatchError).constraint === "results_drawId_prizeTypeId_version_key",
      { message: (uniqueError as Error).message, mapped: constraintOfSqliteError((uniqueError as Error).message) });

    const fkError = await runD1Batch(raw, [
      { kind: "execute", sql: Prisma.sql`INSERT INTO "number_usage" ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "updatedAt") VALUES (${org.id}, ${"ไม่มีงวดนี้"}, ${prize.id}, ${"999"}, ${0}, ${0}, ${new Date()})` },
    ]).catch((error: unknown) => error);
    record("D1 บังคับ foreign key (ข้อความที่ isForeignKeyViolation ต้องรู้จัก)", /FOREIGN KEY constraint failed/.test(String((fkError as Error)?.message)), (fkError as Error)?.message ?? "ไม่ล้ม");

    // ------------------------------------------------------------ 5. พารามิเตอร์ต่อคำสั่ง
    const paramsProbe = async (count: number) => {
      // IN (...) ไม่ซ้อนนิพจน์ลึก (บวกต่อกันชน "Expression tree is too large" ที่ความลึก 100 ก่อนชนขีดพารามิเตอร์)
      const sql = `SELECT 1 AS ok WHERE 1 IN (${Array.from({ length: count }, () => "?").join(", ")})`;
      try {
        await full.prepare(sql).bind(...Array.from({ length: count }, () => 1)).all();
        return "รับได้";
      } catch (error) {
        return `ล้ม: ${(error as Error).message}`;
      }
    };
    const p100 = await paramsProbe(100);
    const p101 = await paramsProbe(101);
    const p1000 = await paramsProbe(1000);
    record("พารามิเตอร์ต่อคำสั่ง: 100 รับได้ 101 ถูกปฏิเสธ (batch.ts ใช้สูงสุด 90)", p100 === "รับได้" && p101.startsWith("ล้ม") && p101.includes("too many SQL variables"), { 100: p100, 101: p101, 1000: p1000 });

    // compound SELECT: D1 ตั้งเพดานต่ำกว่าค่าเริ่มต้นของ SQLite (500) มาก ไม่อยู่ในหน้า limits ของ D1
    // VALUES หลายแถวไม่นับเป็น term ของ compound
    const compound = async (terms: number) => {
      try {
        await full.prepare(Array.from({ length: terms }, (_, index) => `SELECT ${index} AS x`).join(" UNION ALL ")).all();
        return "รับได้";
      } catch (error) {
        return `ล้ม: ${(error as Error).message}`;
      }
    };
    const [c5, c6] = [await compound(5), await compound(6)];
    const values200 = await one(`SELECT COUNT(*) AS n FROM (VALUES ${Array.from({ length: 200 }, (_, index) => `(${index})`).join(", ")})`);
    record("compound SELECT: 5 term รับได้ 6 term ถูกปฏิเสธ · VALUES 200 แถวรับได้ (ใช้ใน check-sqlite-dialect)",
      c5 === "รับได้" && c6.includes("too many terms in compound SELECT") && Number(values200?.n) === 200, { 5: c5, 6: c6, values200 });

    // ------------------------------------------------------------ 6. ตัวช่วยสาขา SQLite
    const hour = bangkokHourSql(Prisma.sql`"cutoffAt"`, "sqlite");
    const hourRow = await one(`SELECT ${hour.sql} AS h FROM "draws" WHERE "id" = ?`, ...hour.values, draw.id);
    record("bangkokHourSql บนค่าที่ Prisma เก็บ (07:30 UTC = 14 น. เวลาไทย)", hourRow?.h === 14, hourRow);
    const ids = idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM "draws" WHERE "organizationId" = ${org.id}`, "sqlite");
    const idsRow = await one(`SELECT ${ids.sql} AS v`, ...ids.values);
    record("idListJsonSql (group_concat) ได้อาร์เรย์ JSON", JSON.stringify(JSON.parse(String(idsRow?.v))) === JSON.stringify([draw.id]), idsRow);
    const jsonb = await one(`SELECT CAST(? AS JSONB) AS v, typeof(CAST(? AS JSONB)) AS t`, `{"a":1}`, `{"a":1}`);
    record("CAST(... AS JSONB) บน D1 ทำ JSON พัง (jsonValue ใน batch.ts ต้องสลับก่อนขึ้น D1)", jsonb?.v !== `{"a":1}`, jsonb);

    // ------------------------------------------------------------ 7. Prisma $transaction ไม่อะตอม
    const marker = `tx-${Date.now()}`;
    try {
      await prisma.$transaction([
        prisma.organization.create({ data: { name: marker } }),
        prisma.organization.create({ data: { id: org.id, name: "ชน primary key" } }),
      ]);
    } catch {
      // คาดว่าคำสั่งที่สองล้ม
    }
    const leaked = await one(`SELECT COUNT(*) AS n FROM "organizations" WHERE "name" = ?`, marker);
    record("Prisma $transaction บน D1 ไม่ย้อนคำสั่งแรก (กฎข้อ 2 ของ HANDOFF จริง)", Number(leaked?.n) === 1, { แถวที่ค้างจากคำสั่งแรก: leaked?.n });

    // ------------------------------------------------------------ 8. โค้ดแอปจริงผ่าน runBatch (ต้องรันด้วย SQL_DIALECT=sqlite)
    if (SQL_DIALECT === "sqlite") {
      const contextSymbol = Symbol.for("__cloudflare-context__");
      (globalThis as Record<symbol, unknown>)[contextSymbol] = { env: { DB: raw } };
      const mainPrefixed = await one(`SELECT COUNT(*) AS n FROM "main"."draws"`);
      record("D1 รับชื่อตารางแบบ \"main\".\"ตาราง\" (databaseSchema() = main)", Number(mainPrefixed?.n) >= 1, mainPrefixed);

      const token = newToken();
      const now = new Date();
      const results = await runBatch([
        execute(Prisma.sql`UPDATE ${table("draws")} SET "writeToken" = ${token}, "updatedAt" = ${now} WHERE "id" = ${draw.id}`),
        guardClaimed("draws", draw.id, token),
        auditStatement({
          organizationId: org.id, actorId: user.id, action: "UPDATE", entityType: "Draw", entityId: draw.id,
          before: { name: "งวด 16", amount: "1.50" },
          after: jsonTextSql(['{"count":', Prisma.sql`CAST((SELECT COUNT(*) FROM ${table("draws")}) AS TEXT)`, ',"ids":', idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM ${table("draws")} WHERE "id" = ${draw.id}`), "}"]),
          reason: "ทดสอบบน D1",
        }, now),
      ]);
      const appAudit = await one(`SELECT typeof("before") AS bt, "before" AS b, "after" AS a, "createdAt" AS c FROM "audit_events" WHERE "reason" = ?`, "ทดสอบบน D1");
      const parsedAfter = JSON.parse(String(appAudit?.a)) as { count: number; ids: string[] };
      record("runBatch ของแอปบน D1: จองงวด guard และ audit (JSON เป็นข้อความ อ่านกลับได้ครบ)",
        results[0] === 1 && appAudit?.bt === "text" && JSON.parse(String(appAudit?.b)).amount === "1.50" && parsedAfter.ids[0] === draw.id,
        { results, audit: appAudit });
      const prismaAudit = await prisma.auditEvent.findFirstOrThrow({ where: { reason: "ทดสอบบน D1" } });
      record("Prisma อ่าน audit ที่ runBatch เขียนได้เป็น object และเวลาเดียวกัน",
        (prismaAudit.before as { amount?: string }).amount === "1.50" && (prismaAudit.createdAt as Date).getTime() === now.getTime(),
        { before: prismaAudit.before, createdAt: prismaAudit.createdAt });

      const lost = await runBatch([
        execute(Prisma.sql`UPDATE ${table("draws")} SET "writeToken" = ${newToken()} WHERE "id" = ${draw.id} AND "writeToken" = ${"ไม่ใช่โทเคนนี้"}`),
        guardClaimed("draws", draw.id, "ไม่ใช่โทเคนนี้"),
      ]).catch((error: unknown) => error);
      record("runBatch ของแอปบน D1: จองไม่สำเร็จได้ BatchGuardError", lost instanceof BatchGuardError, (lost as Error)?.name);
    } else {
      record("ข้ามข้อ 8 (โค้ดแอปผ่าน runBatch) เพราะไม่ได้ตั้ง SQL_DIALECT=sqlite", true, "รัน SQL_DIALECT=sqlite npx tsx scripts/d1/probe-storage.ts เพื่อตรวจข้อนี้");
    }

    await prisma.$disconnect();
  } finally {
    await mf.dispose();
  }
  const failed = checks.filter((check) => !check.ok);
  console.log(`\nสรุป ผ่าน ${checks.length - failed.length}/${checks.length}`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
