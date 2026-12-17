import { z } from "zod";
import { AppError, ValidationError } from "@/lib/errors";
import type { GovernmentResult } from "@/lib/results/government";

const OFFICIAL_RESULT_URL = "https://www.glo.or.th/api/checking/getLotteryResult";
const DEFAULT_TIMEOUT_MS = 15_000;

const numberEntrySchema = z.object({
  value: z.string().regex(/^\d+$/),
});

const prizeSchema = z.object({
  number: z.array(numberEntrySchema).min(1),
});

const responseSchema = z.object({
  status: z.literal(true),
  response: z.object({
    result: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      data: z.object({
        first: prizeSchema,
        last2: prizeSchema,
        last3f: prizeSchema,
        last3b: prizeSchema,
      }),
    }),
  }),
});

export type GloDrawResult = GovernmentResult & { drawDate: string };

export function bangkokDate(date: Date): string {
  const shifted = new Date(date.getTime() + 7 * 60 * 60 * 1_000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

export function parseGloDrawResult(payload: unknown, expectedDate: string): GloDrawResult {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("รูปแบบข้อมูลผลรางวัลจาก GLO ไม่ถูกต้อง", 502, "GLO_INVALID_RESPONSE");

  const result = parsed.data.response.result;
  if (result.date !== expectedDate) {
    throw new AppError(`GLO ส่งผลงวด ${result.date} ซึ่งไม่ตรงกับวันที่งวด ${expectedDate}`, 502, "GLO_DATE_MISMATCH");
  }

  const firstPrize = result.data.first.number[0]!.value;
  const last2 = result.data.last2.number[0]!.value;
  const front3 = result.data.last3f.number.map((item) => item.value);
  const back3 = result.data.last3b.number.map((item) => item.value);
  if (firstPrize.length !== 6 || last2.length !== 2) {
    throw new AppError("ผลรางวัลหลักจาก GLO มีจำนวนหลักไม่ถูกต้อง", 502, "GLO_INVALID_RESULT_LENGTH");
  }
  if (
    front3.length !== 2
    || back3.length !== 2
    || front3.some((value) => value.length !== 3)
    || back3.some((value) => value.length !== 3)
  ) {
    throw new AppError("ผลรางวัล 3 ตัวจาก GLO ต้องมีประเภทละ 2 เลข และแต่ละเลขต้องมี 3 หลัก", 502, "GLO_INVALID_RESULT_LENGTH");
  }

  return {
    drawDate: result.date,
    firstPrize,
    last2,
    front3,
    back3,
  };
}

function timeoutMs(): number {
  const value = Number(process.env.GLO_API_TIMEOUT_MS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

export async function fetchGloDrawResult(drawDate: string): Promise<GloDrawResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(drawDate)) throw new ValidationError("วันที่งวดไม่ถูกต้อง");
  const [year, month, date] = drawDate.split("-");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs());

  try {
    const response = await fetch(OFFICIAL_RESULT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, month, year }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new AppError("ไม่สามารถดึงผลรางวัลจาก GLO ได้", 502, "GLO_UNAVAILABLE");
    return parseGloDrawResult(await response.json(), drawDate);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new AppError("GLO ใช้เวลาตอบนานเกินไป กรุณาลองใหม่", 504, "GLO_TIMEOUT");
    }
    throw new AppError("ไม่สามารถเชื่อมต่อ GLO ได้ กรุณาลองใหม่", 502, "GLO_UNAVAILABLE");
  } finally {
    clearTimeout(timeout);
  }
}
