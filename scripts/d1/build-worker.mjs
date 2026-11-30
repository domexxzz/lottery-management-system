/**
 * build ของ Workers สำหรับ D1 (Phase 5) — npm run cf:build:d1
 *
 * ต่างจาก cf:build ตรงที่ Prisma client ใน bundle ต้องเป็นของ sqlite (generate จาก prisma/d1/schema.prisma)
 * ใช้ client ของ Postgres กับ D1 ไม่ได้ (Prisma ปฏิเสธ adapter ตั้งแต่ตอนสร้าง client)
 *
 * ขั้นตอน
 *   1. ตรวจว่า prisma/d1 ตรงกับ prisma/schema.prisma (ลืม npm run d1:schema = ตารางบน D1 ไม่ตรงกับโค้ด)
 *   2. generate client ของ sqlite ลง @prisma/client (generator "client" ใน prisma/d1/schema.prisma)
 *   3. opennextjs-cloudflare build (bundle เอา client ของ sqlite ไปด้วย)
 *   4. generate client ของ Postgres กลับเสมอ แม้ build ล้ม ไม่งั้น dev/เทสบนเครื่องต่อ Postgres ไม่ได้
 *      (db.ts ตรวจ provider และบอกให้รัน prisma generate ถ้าค้าง)
 *
 * SQL_DIALECT=sqlite ตั้งที่ vars ของ env "d1" ใน wrangler.jsonc ตอนรัน ไม่ใช่ตอน build
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * ผูก query compiler (WASM) ของ sqlite ไว้กับผลของ build
 *
 * handler.mjs ที่ OpenNext สร้าง import ไฟล์ .wasm ของ Prisma ด้วย path เต็มไปที่ node_modules/.prisma/client
 * ไฟล์นั้นถูกอ่านตอน wrangler bundle อีกรอบ (preview/deploy) ไม่ใช่ตอน build ถ้า generate client ของ Postgres
 * กลับก่อน (ขั้นที่ 4) worker จะได้ compiler ของ Postgres กับ client ของ sqlite แล้วล้มทุกคิวรี
 * "unknown variant `sqlite`, expected `postgres`" (เจอจริงตอนทดสอบ preview)
 * จึงคัดลอก .wasm ตอนที่ยังเป็นของ sqlite ไปไว้ใน .open-next แล้วชี้ import ไปที่สำเนา
 */
function pinQueryCompiler() {
  console.log("\n▶ ผูก query compiler ของ sqlite ไว้ใน .open-next");
  const handlerPath = resolve(".open-next/server-functions/default/handler.mjs");
  const source = resolve("node_modules/.prisma/client/query_compiler_fast_bg.wasm");
  if (!existsSync(source)) throw new Error(`ไม่พบ ${source}`);
  const provider = readFileSync(resolve("node_modules/.prisma/client/index.js"), "utf8").match(/"activeProvider": "(\w+)"/)?.[1];
  if (provider !== "sqlite") throw new Error(`client ตอนผูก compiler ต้องเป็น sqlite ได้ ${provider}`);
  const pinnedDir = resolve(".open-next/prisma-d1");
  mkdirSync(pinnedDir, { recursive: true });
  const pinned = join(pinnedDir, "query_compiler_fast_bg.wasm");
  copyFileSync(source, pinned);
  const posix = (path) => path.replaceAll("\\", "/");
  let handler = readFileSync(handlerPath, "utf8");
  const from = `"${posix(source)}"`;
  const count = handler.split(from).length - 1;
  if (count === 0) throw new Error(`handler.mjs ไม่ได้ import ${posix(source)} (OpenNext เปลี่ยนวิธีโหลด compiler? ตรวจใหม่)`);
  handler = handler.split(from).join(`"${posix(pinned)}"`);
  if (/node_modules\/\.prisma\/client\/[^"']*\.wasm/.test(handler)) throw new Error("handler.mjs ยังอ้าง .wasm ใน node_modules/.prisma อยู่");
  writeFileSync(handlerPath, handler);
  console.log(`  ชี้ ${count} import ไปที่ ${posix(pinned)}`);
}

function run(label, command, args) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error(`${label} ล้ม (exit ${result.status})`);
}

let failed = false;
try {
  run("ตรวจ prisma/d1", "npx", ["tsx", "scripts/d1/build-schema.ts", "--check"]);
  run("generate client ของ D1 ลง @prisma/client", "npx", ["prisma", "generate", "--schema", "prisma/d1/schema.prisma", "--generator", "client"]);
  run("opennextjs-cloudflare build", "npx", ["opennextjs-cloudflare", "build"]);
  pinQueryCompiler();
} catch (error) {
  failed = true;
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
} finally {
  run("generate client ของ Postgres กลับ (dev และเทสบนเครื่อง)", "npx", ["prisma", "generate"]);
}
if (failed) process.exit(1);
console.log("\n✓ build ของ D1 เสร็จ — ทดสอบด้วย npm run cf:preview:d1 · deploy ด้วย npx opennextjs-cloudflare deploy --env d1 (ต้องได้รับอนุมัติ)");
