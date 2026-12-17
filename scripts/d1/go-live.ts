/**
 * ขึ้นระบบบน D1 แทน Render ในคำสั่งเดียว — npm run d1:go-live (ดู scripts/d1/CUTOVER.md ก่อนรัน)
 *
 *   $env:CUTOVER_SOURCE_URL = "<External Database URL ของ Render>"
 *   $env:GO_LIVE_CONFIRM = "lottery789"           พิมพ์ชื่อ worker ยืนยันว่าตั้งใจสลับระบบจริง
 *   $env:RENDER_JOBS_STOPPED = "1"                ยืนยันว่าหยุด worker lottery-notify และ cron lottery-cutoff บน Render แล้ว
 *                                                 (ถ้ายังรัน: ตัวเฝ้า Telegram บน Render แย่งอ่านการกดปุ่ม แล้วบันทึกลงฐานเก่า การกดหาย)
 *   npm run d1:go-live
 *
 * ลำดับ (ปิดระบบสั้นที่สุด ทุกอย่างที่ทำล่วงหน้าได้ทำก่อนปิด)
 *   0. ตรวจ: tsc · build worker ของ D1 · จด version ที่ใช้งานอยู่ของ lottery789 (ใช้ย้อนกลับ)
 *   1. ปิดปรับปรุง: deploy หน้าปิดปรับปรุงทับ lottery789 → ไม่มีบิลใหม่เข้าฐานเดิมระหว่างคัดลอก
 *   2. ย้ายข้อมูล: npm run d1:cutover ไป D1 จริง (verify:satang · migrate บนสำเนา · เงินทุกค่า · ยอดต่อเลข · parity)
 *   3. deploy แอปที่ใช้ D1 เป็น lottery789 (env d1-production) · ตั้ง CUTOFF_JOB_TOKEN/NOTIFY_JOB_TOKEN ถ้ายังไม่มี (cron ใช้)
 *      ตรวจ /api/health หน้า login การ redirect และไฟล์ static
 * ขั้นไหนล้ม: ย้อน lottery789 กลับ version ที่จดไว้ (ระบบเดิมบน Render กลับมาทำงาน ข้อมูลบน Render ไม่ถูกแก้ตลอดทาง)
 *
 * ซ้อม: GO_LIVE_DRY_RUN=1 ไม่ deploy อะไรขึ้น Cloudflare (wrangler deploy --dry-run แค่ bundle และตรวจ config)
 * ย้ายข้อมูลลง D1 ในเครื่อง ข้ามการตรวจ health ของจริง และย้อนกลับแค่พิมพ์คำสั่ง ใช้ CUTOVER_SOURCE_URL ของฐานจำลองได้
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { d1DatabaseId } from "./target";

const WORKER = "lottery789";
const DRY_RUN = process.env.GO_LIVE_DRY_RUN === "1";
const URL_TO_CHECK = process.env.GO_LIVE_URL ?? "https://lottery789.aundev169.workers.dev";

function run(label: string, command: string, args: string[], env: Record<string, string> = {}, capture = false): string {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, { stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit", shell: process.platform === "win32", env: { ...process.env, CI: "1", ...env }, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${label} ล้ม (exit ${result.status})`);
  return capture ? String(result.stdout) : "";
}

function currentVersion(): string {
  const out = run("จด version ที่ใช้งานอยู่ของ lottery789 (ใช้ย้อนกลับ)", "npx", ["wrangler", "deployments", "status", "--name", WORKER, "--json"], {}, true);
  const json = JSON.parse(out.slice(out.indexOf("{"))) as { versions?: { version_id: string; percentage: number }[] };
  const live = json.versions?.find((version) => version.percentage === 100)?.version_id;
  if (!live) throw new Error("อ่าน version ที่ใช้งานอยู่ไม่ได้ (มีหลาย version แบ่ง traffic?) หยุดก่อนเริ่ม");
  return live;
}

function rollback(version: string) {
  console.log(`\n↩ ย้อน ${WORKER} กลับ version ${version} (ระบบเดิมบน Render)`);
  if (DRY_RUN) {
    console.log(`  (ซ้อม) จะรัน: npx wrangler rollback ${version} --name ${WORKER}`);
    return;
  }
  const result = spawnSync("npx", ["wrangler", "rollback", version, "--name", WORKER, "--message", "go-live ล้ม ย้อนกลับระบบเดิม"],
    { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, CI: "1" } });
  if (result.status !== 0) console.error(`✗ ย้อนกลับเองไม่สำเร็จ รันเอง: npx wrangler rollback ${version} --name ${WORKER}`);
}

/** ตั้ง token ของงานตามเวลาบน worker ถ้ายังไม่มี (ค่าสุ่ม ไม่พิมพ์ออกจอ) ไม่มี token = cron ไม่ทำงาน */
/**
 * ชื่อตัวแปรทั้งหมดของ version ที่ใช้งานอยู่ (secret และตัวแปรข้อความที่ตั้งใน Dashboard) ไม่อ่านค่า
 * secret list เห็นแค่ secret ถ้าค่าถูกตั้งเป็นตัวแปรข้อความ แล้ว secret put ชื่อเดียวกันจะชนกับ binding เดิมและล้ม
 */
function bindingNames(): { all: Set<string>; plainText: Set<string> } {
  const status = run("อ่าน binding ของ lottery789 (ชื่อเท่านั้น)", "npx", ["wrangler", "deployments", "status", "--name", WORKER, "--json"], {}, true);
  const live = (JSON.parse(status.slice(status.indexOf("{"))) as { versions?: { version_id: string; percentage: number }[] })
    .versions?.find((version) => version.percentage === 100)?.version_id;
  if (!live) throw new Error("อ่าน version ที่ใช้งานอยู่ไม่ได้");
  const view = spawnSync("npx", ["wrangler", "versions", "view", live, "--name", WORKER, "--json"], { stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32", env: { ...process.env, CI: "1" }, encoding: "utf8" });
  if (view.status !== 0) throw new Error("อ่าน binding ไม่ได้");
  const json = JSON.parse(view.stdout.slice(view.stdout.indexOf("{"))) as { resources?: { bindings?: { type: string; name: string }[] } };
  const bindings = json.resources?.bindings ?? [];
  return {
    all: new Set(bindings.filter((binding) => binding.type === "secret_text" || binding.type === "plain_text").map((binding) => binding.name)),
    plainText: new Set(bindings.filter((binding) => binding.type === "plain_text").map((binding) => binding.name)),
  };
}

function ensureJobTokens() {
  const { all: names, plainText } = bindingNames();
  for (const name of ["CUTOFF_JOB_TOKEN", "NOTIFY_JOB_TOKEN"]) {
    if (names.has(name)) { console.log(`  ${name}: มีแล้ว`); continue; }
    const result = spawnSync("npx", ["wrangler", "secret", "put", name, "--name", WORKER], {
      input: randomBytes(32).toString("hex"), stdio: ["pipe", "inherit", "inherit"], shell: process.platform === "win32", env: { ...process.env, CI: "1" }, encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`ตั้ง ${name} ไม่สำเร็จ`);
    console.log(`  ${name}: ตั้งค่าแล้ว (ค่าสุ่ม)`);
  }
  // ค่าที่เจ้าของต้องตั้งเอง (มีความลับ) รายงานชื่อที่ขาด ไม่ล้ม: ระบบเดิมบน Cloudflare ก็ยังไม่มีค่าเหล่านี้
  const owner = {
    "แจ้งเตือน Telegram": ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"],
    "ที่เก็บหลักฐาน (R2 ผ่าน S3 API)": ["STORAGE_PROVIDER", "STORAGE_REGION", "STORAGE_BUCKET", "STORAGE_ENDPOINT", "STORAGE_ACCESS_KEY", "STORAGE_SECRET_KEY"],
    "ผู้ช่วย AI (Typhoon)": ["TYPHOON_API_KEY"],
  };
  for (const [feature, keys] of Object.entries(owner)) {
    const missing = keys.filter((key) => !names.has(key));
    console.log(missing.length === 0 ? `  ${feature}: ครบ` : `  ⚠ ${feature}: ยังไม่ได้ตั้ง ${missing.join(", ")} (เจ้าของตั้งด้วย npx wrangler secret put <ชื่อ> --name ${WORKER})`);
  }
  const exposed = ["STORAGE_ACCESS_KEY", "STORAGE_SECRET_KEY", "TYPHOON_API_KEY", "TELEGRAM_BOT_TOKEN", "CUTOFF_JOB_TOKEN", "NOTIFY_JOB_TOKEN"].filter((key) => plainText.has(key));
  if (exposed.length > 0) console.log(`  ⚠ ตั้งเป็นตัวแปรข้อความ (เห็นค่าใน Dashboard/API) ควรเปลี่ยนเป็น Secret: ${exposed.join(", ")}`);
}

/** หน้าเว็บที่ไม่ต้อง login ตอบถูก: login 200 · หน้าแรก redirect ไป login · ไฟล์ static ของ Next 200 */
async function smokePages(): Promise<string[]> {
  const problems: string[] = [];
  const login = await fetch(`${URL_TO_CHECK}/login`, { redirect: "manual" });
  const html = await login.text();
  if (login.status !== 200 || !html.includes("เข้าสู่ระบบ")) problems.push(`/login ตอบ ${login.status}`);
  const home = await fetch(`${URL_TO_CHECK}/`, { redirect: "manual" });
  if (![302, 303, 307, 308].includes(home.status) || !(home.headers.get("location") ?? "").includes("/login")) problems.push(`/ ตอบ ${home.status} ไม่ redirect ไป login`);
  const asset = html.match(/\/_next\/static\/[^"']+\.css/)?.[0];
  if (!asset) problems.push("หา CSS ของ Next ในหน้า login ไม่เจอ");
  else if ((await fetch(`${URL_TO_CHECK}${asset}`)).status !== 200) problems.push(`${asset} ไม่ตอบ 200`);
  return problems;
}

async function healthy(): Promise<boolean> {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const response = await fetch(`${URL_TO_CHECK}/api/health`, { cache: "no-store" });
      const body = await response.json().catch(() => null) as { status?: string } | null;
      if (response.ok && body?.status === "ok") return true;
      console.log(`  ครั้งที่ ${attempt}: ${response.status} ${JSON.stringify(body)}`);
    } catch (error) {
      console.log(`  ครั้งที่ ${attempt}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return false;
}

async function main() {
  if (!process.env.CUTOVER_SOURCE_URL) throw new Error("ต้องตั้ง CUTOVER_SOURCE_URL (External Database URL ของ Render)");
  if (!DRY_RUN && process.env.RENDER_JOBS_STOPPED !== "1") throw new Error("ต้องหยุด lottery-notify และ lottery-cutoff บน Render ก่อน แล้วตั้ง RENDER_JOBS_STOPPED=1 (ดู scripts/d1/CUTOVER.md)");
  if (!DRY_RUN && process.env.GO_LIVE_CONFIRM !== WORKER) throw new Error(`ต้องตั้ง GO_LIVE_CONFIRM=${WORKER} เพื่อยืนยันว่าจะสลับระบบที่ใช้งานจริง`);
  if (DRY_RUN) console.log("ซ้อม (GO_LIVE_DRY_RUN=1): ไม่มีอะไรขึ้น Cloudflare ย้ายข้อมูลลง D1 ในเครื่อง");

  run("ตรวจชนิด (tsc)", "npx", ["tsc", "--noEmit"]);
  run("build worker ของ D1", "npm", ["run", "cf:build:d1"]);
  const previous = currentVersion();
  console.log(`  version เดิม: ${previous}`);

  let switched = false;
  try {
    const dry = DRY_RUN ? ["--dry-run"] : [];
    run("ปิดปรับปรุง (หน้าปิดปรับปรุงแทน lottery789)", "npx", ["wrangler", "deploy", "--config", "scripts/d1/maintenance/wrangler.jsonc", ...dry]);
    switched = true;
    run("ย้ายข้อมูลไป D1 พร้อมตรวจทุกขั้น", "npm", ["run", "d1:cutover"],
      DRY_RUN ? { CUTOVER_TARGET: "local" } : { CUTOVER_TARGET: "remote", COPY_REMOTE_CONFIRM: d1DatabaseId() });
    if (DRY_RUN) {
      run("(ซ้อม) bundle แอปที่ใช้ D1 ด้วย config ของ lottery789", "npx", ["wrangler", "deploy", "--env", "d1-production", "--dry-run", "--outdir", ".wrangler/go-live-dry-run"], { DEPLOY_TESTS_PASSED: "1" });
    } else {
      run("deploy แอปที่ใช้ D1 เป็น lottery789", "npx", ["opennextjs-cloudflare", "deploy", "--env", "d1-production"], { DEPLOY_TESTS_PASSED: "1" });
      ensureJobTokens();
      console.log(`\n▶ ตรวจ ${URL_TO_CHECK}/api/health`);
      if (!(await healthy())) throw new Error("แอปบน D1 ตอบ health ไม่ผ่าน");
      const problems = await smokePages();
      if (problems.length > 0) throw new Error(`หน้าเว็บไม่ผ่าน: ${problems.join(" · ")}`);
      console.log("  health ok · /login 200 · / redirect ไป login · ไฟล์ static 200");
    }
  } catch (error) {
    console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
    if (switched) rollback(previous);
    process.exitCode = 1;
    return;
  }
  if (DRY_RUN) {
    console.log(`\n✓ ซ้อม go-live ผ่านทุกขั้น (version ที่ใช้งานอยู่ ${previous} ไม่ถูกแตะ) ของจริง: ตั้ง CUTOVER_SOURCE_URL เป็น Render และ GO_LIVE_CONFIRM=${WORKER}`);
    return;
  }
  console.log(`\n✓ lottery789 ใช้ D1 แล้ว ไม่ต่อ Render อีก · version เดิม ${previous} (ย้อนได้ด้วย npx wrangler rollback ${previous} --name ${WORKER})`);
  console.log("  ฐานบน Render ยังอยู่ครบ ห้ามลบ จนกว่าจะใช้ D1 ไปสักระยะและสำรองข้อมูลแล้ว");
}

main().catch((error) => {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
