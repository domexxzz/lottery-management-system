/**
 * ย้ายข้อมูลจาก Postgres (production บน Render) ไป D1 ในคำสั่งเดียว — npm run d1:cutover
 *
 *   $env:CUTOVER_SOURCE_URL = "<External Database URL ของ Render>"   ต้นทาง เปิดแบบอ่านอย่างเดียวที่ Postgres บังคับ
 *   $env:CUTOVER_TARGET = "local" | "remote"                         D1 ในเครื่อง (ซ้อม) หรือ D1 จริงของ env d1
 *   $env:COPY_REMOTE_CONFIRM = "<database_id ของ env d1>"           ต้องมีเมื่อ remote (กันพลาด)
 *   npm run d1:cutover
 *
 * ไม่แก้ฐานต้นทางเลย (กฎ HANDOFF ข้อ 0: ห้ามแก้ข้อมูล production ระหว่างย้าย) การแปลงเงินเป็นสตางค์และ migration ใหม่
 * ทั้งหมดทำบนสำเนาในเครื่อง (ฐาน lottery_cutover ใน Postgres ในเครื่อง) แล้วค่อยคัดลอกสำเนานั้นไป D1
 *
 * ขั้นตอน (หยุดที่ขั้นแรกที่ไม่ผ่าน)
 *   1. ต้นทางเปิดแบบอ่านอย่างเดียวได้ · verify:satang (สูตรเงินสองชุดตรงกันบนข้อมูลจริง)
 *   2. pg_dump ต้นทาง → โฟลเดอร์สำรอง (นอก repo ค่าเริ่มต้น ~/lottery-backups/<เวลา>) พร้อม SHA-256
 *      เป็น backup ของ production ก่อนย้าย เก็บไว้ ไม่ลบ (มีข้อมูลลูกค้าจริง ห้ามใส่ git ห้ามส่งออกนอกเครื่อง)
 *   3. pg_restore ลง lottery_cutover แล้ว prisma migrate deploy (migration ของสาขานี้ รวมแปลงเงินเป็นสตางค์)
 *   4. เงินทุกแถวทุกคอลัมน์ ต้นทาง × ตัวคูณ = สำเนา พอดี · number_usage ไม่มีแถวเกินเพดาน (D1 ตรวจ CHECK ทุกแถว)
 *   5. D1 ปลายทางลง migration แล้วและว่าง · remote: จด bookmark ของ Time Travel ก่อนคัดลอก (จุดกู้ D1 กลับ)
 *   6. คัดลอกสำเนา → D1 · parity สำเนา ↔ D1 ต้องตรงทุกแถวทุกยอดรวม · remote: export D1 หลังคัดลอกลงโฟลเดอร์สำรอง
 *   ท้ายสุดเขียน manifest.json (จำนวนแถวทุกตารางทั้งสองฝั่ง เวลา checksum bookmark) ไว้ในโฟลเดอร์สำรอง
 *
 * ก่อนรันกับ production: ปิดรับการเขียนบนระบบเดิมก่อน (scripts/d1/maintenance) ไม่งั้นบิลที่เข้ามาระหว่างคัดลอกจะหาย
 * หลังสำเร็จ: npm run cf:build:d1 แล้ว deploy env d1-production (ดู HANDOFF Phase 5 ลำดับขึ้นจริง)
 */
import "dotenv/config";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { compareSources, d1Source, openReadOnly, postgresSource } from "../../src/lib/parity";
import { copyToD1 } from "../../src/lib/d1/copy";
import { d1DatabaseId, openD1Target, targetMode } from "./target";
import { verifyMigratedMoney } from "./verify-migrated-money";

const ROOT = join(__dirname, "..", "..");
/** โฟลเดอร์สำรองนอก repo (มีข้อมูลลูกค้าจริง) ตั้งเองได้ด้วย CUTOVER_BACKUP_DIR */
const BACKUP = process.env.CUTOVER_BACKUP_DIR ?? join(homedir(), "lottery-backups", new Date().toISOString().replace(/[:.]/g, "-"));
/** ชื่อไฟล์บอกฐานต้นทาง (ซ้อมกับฐานจำลองจะไม่ได้ชื่อว่าเป็น production) */
const SOURCE_DB = process.env.CUTOVER_SOURCE_URL ? new URL(process.env.CUTOVER_SOURCE_URL).pathname.replace(/^\//, "") || "source" : "source";
const DUMP = join(BACKUP, `${SOURCE_DB}.dump`);
const MANIFEST: Record<string, unknown> = { startedAt: new Date().toISOString() };

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function capture(command: string, args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync(command, args, { stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32", env: { ...process.env, ...env }, encoding: "utf8" });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 4).join(" ")} ล้ม (exit ${result.status})`);
  return String(result.stdout);
}
const STAGING_DB = "lottery_cutover";
const CONTAINER = process.env.CUTOVER_PG_CONTAINER ?? "lottery-postgres";

function step(title: string) {
  console.log(`\n▶ ${title}`);
}

function fail(message: string): never {
  throw new Error(message);
}

function run(command: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env } });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(" ")} ล้ม (exit ${result.status})`);
}

/** pg_dump/pg_restore รันใน container ของ Postgres ในเครื่อง localhost ของเครื่องเรา = host.docker.internal ใน container */
function forContainer(url: string): string {
  const parsed = new URL(url);
  if (["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)) parsed.hostname = "host.docker.internal";
  const schema = parsed.searchParams.get("schema");
  parsed.searchParams.delete("schema");
  if (schema && schema !== "public") fail("ต้นทางต้องเป็น schema public (production ใช้ public)");
  return parsed.toString();
}

function pipeToFile(command: string, args: string[], file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
    const out = createWriteStream(file);
    child.stdout.pipe(out);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? out.close(() => resolve()) : reject(new Error(`${command} ${args[0]} ล้ม (exit ${code})`))));
  });
}

function pipeFromFile(command: string, args: string[], file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
    createReadStream(file).pipe(child.stdin);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} pg_restore ล้ม (exit ${code})`))));
  });
}

function stagingUrl(): string {
  const local = process.env.DATABASE_URL ?? fail("ต้องมี DATABASE_URL ของ Postgres ในเครื่อง (ใช้สร้างฐาน lottery_cutover)");
  const parsed = new URL(local);
  if (!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)) fail("DATABASE_URL ต้องเป็น Postgres ในเครื่อง ฐานสำเนาสร้างที่นั่น");
  parsed.pathname = `/${STAGING_DB}`;
  parsed.searchParams.delete("schema");
  return parsed.toString();
}

async function recreateStaging() {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL!.replace(/\?.*$/, "") });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${STAGING_DB}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${STAGING_DB}"`);
  } finally {
    await admin.end();
  }
}

async function main() {
  const sourceUrl = process.env.CUTOVER_SOURCE_URL ?? fail("ต้องตั้ง CUTOVER_SOURCE_URL");
  const mode = targetMode(process.env.CUTOVER_TARGET) ?? fail("ต้องตั้ง CUTOVER_TARGET เป็น local หรือ remote");
  if (mode === "remote" && process.env.COPY_REMOTE_CONFIRM !== d1DatabaseId()) fail("เขียนลง D1 จริงต้องตั้ง COPY_REMOTE_CONFIRM เป็น database_id ของ env d1");
  if (sourceUrl === process.env.DATABASE_URL) fail("ต้นทางต้องไม่ใช่ DATABASE_URL ของเครื่องนี้");
  const staging = stagingUrl();
  const started = Date.now();

  step("1. ต้นทาง: อ่านอย่างเดียว และ verify:satang");
  const probe = await openReadOnly("ต้นทาง", sourceUrl);
  const { rows: [counts] } = await probe.client.query<{ bills: string; items: string; settlements: string }>(
    `SELECT (SELECT COUNT(*) FROM "${probe.schema}"."bills") AS bills, (SELECT COUNT(*) FROM "${probe.schema}"."bill_items") AS items, (SELECT COUNT(*) FROM "${probe.schema}"."settlements") AS settlements`);
  await probe.client.end();
  console.log(`  บิล ${counts!.bills} · รายการ ${counts!.items} · Settlement ${counts!.settlements}`);
  run("npx", ["tsx", "scripts/verify-satang-equivalence.ts"], { DATABASE_URL: sourceUrl });

  MANIFEST.source = { host: new URL(sourceUrl).hostname, database: SOURCE_DB, bills: Number(counts!.bills), billItems: Number(counts!.items), settlements: Number(counts!.settlements) };

  step("2. pg_dump ต้นทาง (backup ของ production ก่อนย้าย เก็บถาวร)");
  if (BACKUP.startsWith(ROOT)) fail("โฟลเดอร์สำรองต้องอยู่นอก repo (มีข้อมูลลูกค้าจริง)");
  mkdirSync(BACKUP, { recursive: true });
  await pipeToFile("docker", ["exec", CONTAINER, "pg_dump", "--format=custom", "--no-owner", "--no-privileges", "--dbname", forContainer(sourceUrl)], DUMP);
  MANIFEST.backup = { file: DUMP, bytes: statSync(DUMP).size, sha256: sha256(DUMP) };
  console.log(`  ${(statSync(DUMP).size / 1024 / 1024).toFixed(2)} MB → ${DUMP}`);

  step(`3. สำเนาในเครื่อง ${STAGING_DB}: restore แล้ว migrate (restore ได้ = backup ใช้กู้คืนได้จริง)`);
  await recreateStaging();
  await pipeFromFile("docker", ["exec", "-i", CONTAINER, "pg_restore", "--no-owner", "--no-privileges", "--exit-on-error", "--dbname", forContainer(staging)], DUMP);
  run("npx", ["prisma", "migrate", "deploy"], { DATABASE_URL: staging });

  step("4. เงินทุกค่า ต้นทาง × ตัวคูณ = สำเนา · number_usage ไม่เกินเพดาน");
  const money = await verifyMigratedMoney(sourceUrl, staging);
  for (const table of money.tables) console.log(`  ${table.table.padEnd(28)} ${String(table.rows).padStart(8)} แถว ${String(table.values).padStart(9)} ค่า`);
  if (money.problems.length > 0) {
    for (const problem of money.problems.slice(0, 30)) console.log(`  ✗ ${problem}`);
    fail(`เงินไม่ตรง ${money.problems.length} ค่า หยุด (ห้ามย้ายเงินที่ไม่ตรง)`);
  }
  const check = await openReadOnly("สำเนา", staging);
  const { rows: [over] } = await check.client.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${check.schema}"."number_usage" WHERE "capStake" IS NOT NULL AND "usedStake" > "capStake"`);
  await check.client.end();
  if (Number(over!.n) > 0) fail(`number_usage เกินเพดาน ${over!.n} แถว D1 จะปฏิเสธ (CHECK number_usage_within_cap) ต้องตรวจด้วยคนก่อน`);
  console.log("  เงินตรงทุกค่า · ไม่มีแถวเกินเพดาน");
  // จำนวนแถวทุกตารางเท่าต้นทาง และยอดต่อเลข (ตารางใหม่ที่ migration สร้าง) ตรงกับรายการบิลจริงทุกงวด
  run("npx", ["tsx", "scripts/d1/check-staging.ts"], { DATABASE_URL: staging, CHECK_SOURCE_URL: sourceUrl });

  step(`5. D1 ปลายทาง (${mode}): migration และต้องว่าง`);
  run("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--env", "d1", mode === "remote" ? "--remote" : "--local"], { CI: "1" });
  if (mode === "remote") {
    // จุดกู้ D1 กลับไปก่อนคัดลอก: npx wrangler d1 time-travel restore DB --env d1 --bookmark <bookmark>
    const info = capture("npx", ["wrangler", "d1", "time-travel", "info", "DB", "--env", "d1", "--json"], { CI: "1" });
    MANIFEST.d1BookmarkBeforeCopy = (JSON.parse(info.slice(info.indexOf("{"))) as { bookmark?: string }).bookmark ?? null;
    console.log(`  bookmark ก่อนคัดลอก: ${String(MANIFEST.d1BookmarkBeforeCopy)}`);
  }
  if (mode === "local") {
    // ซ้อมในเครื่อง: ล้าง D1 ในเครื่องก่อน (D1 จริงไม่ล้างเด็ดขาด copyToD1 ปฏิเสธ D1 ที่มีข้อมูล)
    const local = await openD1Target("local");
    try {
      const { results } = await local.db.prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" NOT LIKE '_cf_%' AND "name" <> 'd1_migrations'`).all();
      await local.db.batch([local.db.prepare("PRAGMA defer_foreign_keys = on"), ...results.map((row) => local.db.prepare(`DELETE FROM "${String(row.name)}"`))]);
    } finally {
      await local.dispose();
    }
  }

  step("6. คัดลอกสำเนา → D1 แล้วเทียบทุกแถว");
  const source = await postgresSource("สำเนา", staging);
  const target = await openD1Target(mode);
  try {
    const copied = await copyToD1(source, target.db, { exclude: ["sessions"] });
    MANIFEST.copiedRows = Object.fromEntries(copied.tables.map((table) => [table.table, table.rows]));
    const rows = copied.tables.reduce((sum, table) => sum + table.rows, 0);
    console.log(`  คัดลอก ${copied.tables.length} ตาราง ${rows.toLocaleString("en-US")} แถว ลง ${target.label}`);
    const report = await compareSources(source, d1Source(target.label, target.db as never), { exclude: ["sessions"] });
    for (const diff of report.diffs) console.log(`  ✗ ${diff.table}: ต้นทาง ${diff.sourceCount} ปลายทาง ${diff.targetCount}`);
    for (const diff of report.aggregateDiffs.slice(0, 20)) console.log(`  ✗ ${diff.key}: ${diff.source} ≠ ${diff.target}`);
    for (const missing of report.missingTables) console.log(`  ✗ ตาราง ${missing.table} ไม่มีฝั่ง${missing.side === "target" ? "D1" : "สำเนา"}`);
    if (!report.ok) fail("parity ไม่ผ่าน ห้ามสลับไปใช้ D1");
    console.log(`  parity ตรงกันทุกตาราง (${report.tables.length}) ทุกแถว และทุกยอดรวม`);
    MANIFEST.parity = { ok: report.ok, tables: report.tables.map((table) => ({ table: table.table, rows: table.rows, hash: table.hash })) };
  } finally {
    await source.close();
    await target.dispose();
  }

  if (mode === "remote") {
    const d1Export = join(BACKUP, "d1-after-copy.sql");
    run("npx", ["wrangler", "d1", "export", "DB", "--env", "d1", "--remote", "--output", d1Export], { CI: "1" });
    MANIFEST.d1Export = { file: d1Export, bytes: statSync(d1Export).size, sha256: sha256(d1Export) };
  }
  MANIFEST.finishedAt = new Date().toISOString();
  MANIFEST.target = mode;
  writeFileSync(join(BACKUP, "manifest.json"), JSON.stringify(MANIFEST, null, 2));
  console.log(`\n  backup และ manifest: ${BACKUP}`);
  console.log(`\n✓ ย้ายข้อมูลไป D1 (${mode}) สำเร็จใน ${Math.round((Date.now() - started) / 1000)} วินาที · ฐานต้นทางไม่ถูกแก้`);
}

main().catch((error) => {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
