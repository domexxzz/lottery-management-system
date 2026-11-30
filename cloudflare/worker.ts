/**
 * จุดเข้าของ worker บน D1 (env d1-production): แอป Next ของ OpenNext + งานตามเวลา (Cron Trigger)
 *
 * แทนงานที่เคยรันบน Render (render.yaml): cron lottery-cutoff (ทุกนาที) และ worker lottery-notify (Telegram)
 * ทุกนาที:
 *   - /api/jobs/cutoff          ปิดงวดที่ถึงเวลาปิดรับ (ล็อกบิลที่ยืนยันแล้ว ยกเลิกบิลร่าง)
 *   - /api/jobs/telegram-inbox  รับการกดปุ่ม/ข้อความจาก Telegram หนึ่งรอบ
 *   - /api/jobs/notify          แจ้งหลักฐานใหม่ สรุปรายวัน โปรโมชั่นใกล้หมด (กันส่งซ้ำด้วย audit)
 *
 * เรียกผ่าน fetch ของแอปเอง ไม่เรียกโค้ดตรง เพราะ OpenNext ใส่ binding (DB) ให้โค้ดของแอปผ่าน context ของ request
 * งานจึงได้ D1 ตัวเดียวกับหน้าเว็บ และใช้ route ที่มีเทสอยู่แล้ว ป้องกันด้วย token ใน secret ของ worker
 * (CUTOFF_JOB_TOKEN, NOTIFY_JOB_TOKEN) ไม่ตั้ง = route ปิดตัวเอง (503) งานไม่ทำ แต่หน้าเว็บไม่กระทบ
 *
 * การยืนยันบิลตรวจเวลาปิดรับใน SQL เองอยู่แล้ว (bills/service.ts) cron ช้าหรือหยุดก็ไม่มีบิลเข้าหลังปิดรับ
 * cron มีไว้เปลี่ยนสถานะงวดให้ลงผลต่อได้ และส่ง Telegram
 */
// @ts-expect-error — สร้างโดย opennextjs-cloudflare build (npm run cf:build:d1) ไม่มี type
import openNextWorker from "../.open-next/worker.js";

// durable object ที่ OpenNext ประกาศไว้ ต้อง export ต่อจากจุดเข้านี้ด้วย
// @ts-expect-error — ไฟล์ที่ build สร้าง
export { BucketCachePurge, DOQueueHandler, DOShardedTagCache } from "../.open-next/worker.js";

type Env = Record<string, unknown> & { CUTOFF_JOB_TOKEN?: string; NOTIFY_JOB_TOKEN?: string };
type Context = { waitUntil(promise: Promise<unknown>): void; passThroughOnException?(): void };
type Handler = { fetch(request: Request, env: Env, ctx: Context): Promise<Response> };

const app = openNextWorker as Handler;

/** งานที่ cron เรียก ตามลำดับ ปิดงวดก่อนเพื่อให้แจ้งเตือนเห็นสถานะล่าสุด */
export const SCHEDULED_JOBS: { path: string; token: "CUTOFF_JOB_TOKEN" | "NOTIFY_JOB_TOKEN" }[] = [
  { path: "/api/jobs/cutoff", token: "CUTOFF_JOB_TOKEN" },
  { path: "/api/jobs/telegram-inbox", token: "NOTIFY_JOB_TOKEN" },
  { path: "/api/jobs/notify", token: "NOTIFY_JOB_TOKEN" },
];

async function runJob(path: string, token: string | undefined, env: Env, ctx: Context): Promise<string> {
  if (!token) return `${path}: ข้าม (ไม่ได้ตั้ง token)`;
  const response = await app.fetch(new Request(`https://scheduled.internal${path}`, { method: "POST", headers: { "x-job-token": token } }), env, ctx);
  const body = await response.text();
  return `${path}: ${response.status} ${body.slice(0, 300)}`;
}

export default {
  fetch: (request: Request, env: Env, ctx: Context) => app.fetch(request, env, ctx),

  async scheduled(_controller: unknown, env: Env, ctx: Context): Promise<void> {
    // ทีละงาน งานหนึ่งล้มไม่หยุดงานถัดไป ผลลง log ของ worker (observability เปิดอยู่)
    for (const job of SCHEDULED_JOBS) {
      try {
        console.log(await runJob(job.path, env[job.token] as string | undefined, env, ctx));
      } catch (error) {
        console.error(`${job.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  },
};
