import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { isReadOnlyMaintenance } from "@/lib/maintenance";
import { processTelegramInbox } from "@/lib/notify/telegram-inbox";

export const dynamic = "force-dynamic";

/** เทียบแบบเวลาคงที่ เพื่อไม่ให้เดา token ทีละตัวอักษรจากเวลาตอบกลับได้ */
function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * อ่านการกดปุ่ม/ข้อความตอบกลับจาก Telegram หนึ่งรอบ (ไม่ค้างสาย) — Cron Trigger ของ Cloudflare เรียกทุกนาที
 *
 * บน Render ตัวเฝ้า (npm run job:notify:watch) ค้างสายรอฟังตลอด Workers ค้างกระบวนการไว้ไม่ได้
 * จึงอ่านทีละรอบแทน ปุ่มตอบสนองภายในหนึ่งนาที processTelegramInbox ยืนยัน offset กับ Telegram ท้ายรอบเอง
 * จึงไม่ประมวลผลการกดซ้ำแม้หน่วยความจำของ worker ถูกล้างระหว่างรอบ
 *
 * ห้ามมีตัวอ่านอื่นพร้อมกัน (ตัวเฝ้าบน Render หรือ Task Scheduler) ทั้งคู่ดึงคิวเดียวกัน การกดบางครั้งจะหาย
 * ใช้ NOTIFY_JOB_TOKEN ตัวเดียวกับ /api/jobs/notify ไม่ตั้ง = ปิด (503)
 */
export async function POST(request: NextRequest) {
  const expected = process.env.NOTIFY_JOB_TOKEN;
  if (!expected) return NextResponse.json({ error: "job ไม่ได้เปิดใช้งาน" }, { status: 503 });

  const provided = request.headers.get("x-job-token") ?? "";
  if (!tokenMatches(provided, expected)) return NextResponse.json({ error: "ไม่ได้รับอนุญาต" }, { status: 401 });

  // ปิดปรับปรุง: ไม่อ่านคิว (ถ้าอ่านแล้วบันทึกไม่ได้ การกดจะหายเพราะ offset เลื่อนไปแล้ว)
  if (isReadOnlyMaintenance()) return NextResponse.json({ error: "ระบบปิดปรับปรุง" }, { status: 503 });

  return NextResponse.json(await processTelegramInbox({ longPollSeconds: 0 }));
}
