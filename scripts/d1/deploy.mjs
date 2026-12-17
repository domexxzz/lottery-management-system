/**
 * ขึ้นเว็บจริง (lottery789) คำสั่งเดียว — npm run cf:deploy
 *
 * ทดสอบก่อนเสมอ ขั้นไหนล้มหยุดทันที เว็บจริงไม่ถูกแตะ
 *   1. ตรวจชนิด · lint · unit test
 *   2. integration test บน D1 (ฐานแบบเดียวกับเว็บจริง)
 *   3. build worker ของ D1
 *   4. deploy แล้วตรวจ /api/health กับ /login และพิมพ์คำสั่งย้อนกลับ
 *
 * ที่มา: บิล 99 รายการขึ้นไปเปิดไม่ได้บนเว็บจริง (17 ธ.ค. 2569) เพราะเทสที่จับได้ไม่ถูกรันก่อน deploy
 * เรียก opennextjs-cloudflare deploy หรือ wrangler deploy ตรง ๆ จะถูก deploy-guard.mjs ปฏิเสธ
 */
import { spawnSync } from "node:child_process";

const WORKER = "lottery789";
const SITE = "https://lottery789.aundev169.workers.dev";

/** เทสที่ต้องมี MinIO จริงบนเครื่อง ข้ามได้เฉพาะเมื่อ MinIO ไม่ได้เปิด และต้องบอกทุกครั้งที่ข้าม */
const MINIO_TESTS = [
  "src/lib/evidence/evidence.integration.test.ts",
  "src/lib/integrity/batch-port-evidence.integration.test.ts",
];

// deploy ด้วยบัญชีที่ login ไว้ (npx wrangler login) CLOUDFLARE_API_TOKEN ในเครื่องอาจเป็นของบัญชีอื่น
const env = { ...process.env };
delete env.CLOUDFLARE_API_TOKEN;

function run(label, command, args, { extraEnv = {}, capture = false } = {}) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    shell: process.platform === "win32",
    env: { ...env, ...extraEnv },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`${label} ไม่ผ่าน (exit ${result.status})`);
  return result.stdout ?? "";
}

async function minioRunning() {
  const endpoint = process.env.TEST_STORAGE_ENDPOINT ?? "http://127.0.0.1:9000";
  try {
    return (await fetch(`${endpoint}/minio/health/live`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

function liveVersion() {
  const out = run("จดเวอร์ชันที่ใช้งานอยู่ (ใช้ย้อนกลับ)", "npx", ["wrangler", "deployments", "status", "--name", WORKER, "--json"], { capture: true });
  return JSON.parse(out.slice(out.indexOf("{"))).versions?.find((version) => version.percentage === 100)?.version_id ?? null;
}

async function siteProblem() {
  let problem = "";
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const health = await fetch(`${SITE}/api/health`, { cache: "no-store" });
      const body = await health.json();
      const login = await fetch(`${SITE}/login`, { redirect: "manual" });
      if (health.ok && body.status === "ok" && login.status === 200) return null;
      problem = `health ${health.status} ${body.status} · login ${login.status}`;
    } catch (error) {
      problem = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return problem;
}

let deployed = false;
let previous = null;
try {
  run("ตรวจชนิด (tsc)", "npx", ["tsc", "--noEmit"]);
  run("lint", "npx", ["eslint", "src", "scripts"]);
  run("unit test", "npm", ["test"]);
  run("ตรวจ prisma/d1 ตรงกับ schema หลัก", "npx", ["tsx", "scripts/d1/build-schema.ts", "--check"]);
  run("generate client ของ D1 สำหรับเทส", "npx", ["prisma", "generate", "--schema", "prisma/d1/schema.prisma", "--generator", "d1local"]);
  const minio = await minioRunning();
  run("integration test บน D1", "npm", ["run", "test:d1", ...(minio ? [] : ["--", ...MINIO_TESTS.flatMap((file) => ["--exclude", file])])]);
  run("build worker ของ D1", "npm", ["run", "cf:build:d1"]);

  previous = liveVersion();
  deployed = true;
  run("deploy ขึ้นเว็บจริง", "npx", ["opennextjs-cloudflare", "deploy", "--env", "d1-production"], { extraEnv: { DEPLOY_TESTS_PASSED: "1" } });
  console.log(`\n▶ ตรวจ ${SITE}`);
  const problem = await siteProblem();
  if (problem) throw new Error(`เว็บจริงตอบไม่ปกติ: ${problem}`);

  console.log("\n✓ ขึ้นเว็บจริงแล้ว เทสผ่าน และ health/login ปกติ");
  if (!minio) console.log(`⚠ ข้ามเทสรูปหลักฐาน ${MINIO_TESTS.length} ไฟล์ เพราะ MinIO ไม่ได้เปิด (เปิดด้วย docker compose up -d minio)`);
} catch (error) {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  console.error(deployed ? "  ตรวจเว็บจริงทันที อาจต้องย้อนกลับ" : "  หยุดก่อน deploy เว็บจริงยังเป็นเวอร์ชันเดิม");
  process.exitCode = 1;
}
if (deployed && previous) console.log(`  ย้อนกลับเวอร์ชันก่อนหน้า: npx wrangler rollback ${previous} --name ${WORKER}`);
