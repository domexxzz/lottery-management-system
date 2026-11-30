import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { POST as cutoff } from "./cutoff/route";
import { POST as notify } from "./notify/route";
import { POST as telegramInbox } from "./telegram-inbox/route";

/**
 * route ของงานตามเวลา — Cron Trigger ของ worker บน D1 (cloudflare/worker.ts) เรียกทุกนาที แทน cron/worker บน Render
 * ป้องกันด้วย token · ไม่ตั้ง token = ปิด (503) · ปิดปรับปรุง = ไม่ทำงาน (503) · ไฟล์นี้รันทั้ง Postgres และ D1
 */

let f: Fixtures;
const request = (path: string, token?: string) => new NextRequest(`https://scheduled.internal${path}`, { method: "POST", headers: token ? { "x-job-token": token } : {} });

beforeEach(async () => {
  f = await freshFixtures();
  process.env.CUTOFF_JOB_TOKEN = "cutoff-test-token";
  process.env.NOTIFY_JOB_TOKEN = "notify-test-token";
});

afterEach(() => {
  delete process.env.CUTOFF_JOB_TOKEN;
  delete process.env.NOTIFY_JOB_TOKEN;
  delete process.env.MAINTENANCE_READ_ONLY;
  vi.unstubAllGlobals();
});

describe("token", () => {
  test("ไม่ตั้ง token = ปิด 503 · token ผิด = 401 ทั้งสามงาน", async () => {
    expect((await telegramInbox(request("/api/jobs/telegram-inbox", "wrong-token"))).status).toBe(401);
    expect((await notify(request("/api/jobs/notify", "wrong-token"))).status).toBe(401);
    expect((await cutoff(request("/api/jobs/cutoff", "wrong-token"))).status).toBe(401);
    delete process.env.NOTIFY_JOB_TOKEN;
    delete process.env.CUTOFF_JOB_TOKEN;
    expect((await telegramInbox(request("/api/jobs/telegram-inbox", "notify-test-token"))).status).toBe(503);
    expect((await notify(request("/api/jobs/notify", "notify-test-token"))).status).toBe(503);
    expect((await cutoff(request("/api/jobs/cutoff", "cutoff-test-token"))).status).toBe(503);
  });
});

describe("งาน", () => {
  test("cutoff ปิดงวดที่ถึงเวลาปิดรับ และเรียกซ้ำไม่ทำซ้ำ", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { cutoffAt: new Date(Date.now() - 60_000) } });
    const first = await (await cutoff(request("/api/jobs/cutoff", "cutoff-test-token"))).json() as { lockedCount: number };
    expect(first.lockedCount).toBe(1);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("LOCKED");
    const again = await (await cutoff(request("/api/jobs/cutoff", "cutoff-test-token"))).json() as { lockedCount: number };
    expect(again.lockedCount).toBe(0);
  });

  test("telegram-inbox อ่านคิวรอบเดียวแบบไม่ค้างสาย (Telegram ไม่ได้ตั้งค่า = ไม่มีอะไรทำ ไม่เรียกเครือข่าย)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const response = await telegramInbox(request("/api/jobs/telegram-inbox", "notify-test-token"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ processed: 0, verified: 0, rejected: 0, ignored: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("telegram-inbox เรียก getUpdates แบบ timeout=0 เมื่อตั้งค่า Telegram (ไม่ค้างสายเกินเวลาของ cron)", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "123:fake";
    process.env.TELEGRAM_BASE_URL = "https://telegram.invalid";
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ ok: true, result: [] }), { headers: { "content-type": "application/json" } });
    }));
    try {
      expect((await telegramInbox(request("/api/jobs/telegram-inbox", "notify-test-token"))).status).toBe(200);
      expect(urls).toHaveLength(1);
      expect(new URL(urls[0]!).searchParams.get("timeout")).toBe("0");
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_BASE_URL;
    }
  });

  test("ปิดปรับปรุง: ทั้งสามงานตอบ 503 และไม่แตะข้อมูล", async () => {
    await prisma.draw.update({ where: { id: f.draw.id }, data: { cutoffAt: new Date(Date.now() - 60_000) } });
    process.env.MAINTENANCE_READ_ONLY = "1";
    expect((await cutoff(request("/api/jobs/cutoff", "cutoff-test-token"))).status).toBe(503);
    expect((await notify(request("/api/jobs/notify", "notify-test-token"))).status).toBe(503);
    expect((await telegramInbox(request("/api/jobs/telegram-inbox", "notify-test-token"))).status).toBe(503);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("OPEN");
  });
});
