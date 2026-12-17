/**
 * แปลงผลสลากกินแบ่งรัฐบาลเป็นผลของทุกรางวัลในระบบ
 *
 * ใช้ร่วมกันทั้งการกรอกเองและการดึงจาก GLO เพื่อให้สองทางได้ผลเดียวกันเสมอ
 * ไฟล์นี้ถูกส่งไปเบราว์เซอร์ด้วย ห้าม import ของฝั่งเซิร์ฟเวอร์
 *
 * ⚠️ เลข 6 หลักของรางวัลที่ 1 บอกได้เฉพาะเลข "บน"
 *    เลขท้าย 2 ตัว (2 ตัวล่าง วิ่งล่าง) เลขหน้า 3 ตัว และเลขท้าย 3 ตัว กองสลากจับแยก
 *    ต้องรับค่ามาต่างหาก ห้ามเดาจากรางวัลที่ 1 เพราะจะจ่ายรางวัลผิด
 */
export type GovernmentResult = {
  firstPrize: string;
  last2: string;
  front3: string[];
  back3: string[];
};

export type PrizeSuggestion = { values: string[]; source: string };

export type DrawnPart = keyof GovernmentResult;

/** รางวัลที่ต้องใช้เลขที่จับแยกจากรางวัลที่ 1 */
const SEPARATELY_DRAWN: Record<Exclude<DrawnPart, "firstPrize">, readonly number[]> = {
  last2: [6, 9, 16],
  front3: [3],
  back3: [4],
};

/** เลขที่ต้องกรอกเพื่อให้ได้ผลครบทุกรางวัลที่ส่งมา */
export function requiredDrawnParts(prizeCodes: readonly number[]): DrawnPart[] {
  const separate = (Object.keys(SEPARATELY_DRAWN) as (keyof typeof SEPARATELY_DRAWN)[])
    .filter((part) => SEPARATELY_DRAWN[part].some((code) => prizeCodes.includes(code)));
  const separateCodes = Object.values(SEPARATELY_DRAWN).flat();
  const needsFirst = prizeCodes.some((code) => !separateCodes.includes(code));
  return [...(needsFirst ? ["firstPrize" as const] : []), ...separate];
}

/**
 * ผลของแต่ละรหัสรางวัล เฉพาะรางวัลที่เลขต้นทางกรอกครบหลักแล้ว
 *
 * เลขที่ยังกรอกไม่ครบจะไม่มีรางวัลนั้นในผลลัพธ์ ไม่คืนค่าครึ่ง ๆ กลาง ๆ
 */
export function governmentPrizeSuggestions(result: GovernmentResult): Record<number, PrizeSuggestion> {
  const suggestions: Record<number, PrizeSuggestion> = {};
  const first = result.firstPrize;

  if (/^\d{6}$/.test(first)) {
    const top3 = first.slice(-3);
    const top2 = first.slice(-2);
    const top4 = first.slice(-4);
    Object.assign(suggestions, {
      1: { values: [top3], source: "3 หลักท้ายของรางวัลที่ 1" },
      2: { values: [top3], source: "3 หลักท้ายของรางวัลที่ 1 (โต๊ด)" },
      5: { values: [top2], source: "2 หลักท้ายของรางวัลที่ 1" },
      7: { values: [top2], source: "2 หลักท้ายของรางวัลที่ 1 (โต๊ด)" },
      8: { values: [top3], source: "วิ่งจาก 3 หลักท้ายของรางวัลที่ 1" },
      10: { values: [top3], source: "3 หลักท้ายของรางวัลที่ 1 (กลับ)" },
      11: { values: [top2], source: "2 หลักท้ายของรางวัลที่ 1 (กลับ)" },
      12: { values: [top4], source: "4 หลักท้ายของรางวัลที่ 1" },
      13: { values: [top4], source: "4 หลักท้ายของรางวัลที่ 1 (โต๊ด)" },
      14: { values: [first.slice(-5)], source: "5 หลักท้ายของรางวัลที่ 1" },
      15: { values: [first], source: "รางวัลที่ 1" },
    });
  }
  if (/^\d{2}$/.test(result.last2)) {
    suggestions[6] = { values: [result.last2], source: "เลขท้าย 2 ตัวทางการ" };
    suggestions[9] = { values: [result.last2], source: "วิ่งจากเลขท้าย 2 ตัวทางการ" };
    suggestions[16] = { values: [result.last2], source: "เลขท้าย 2 ตัวทางการ" };
  }
  if (isPairOfThree(result.front3)) {
    suggestions[3] = { values: result.front3, source: "เลขหน้า 3 ตัวทางการทั้ง 2 เลข" };
  }
  if (isPairOfThree(result.back3)) {
    suggestions[4] = { values: result.back3, source: "เลขท้าย 3 ตัวทางการทั้ง 2 เลข" };
  }
  return suggestions;
}

function isPairOfThree(values: string[]): boolean {
  return values.length === 2 && values.every((value) => /^\d{3}$/.test(value));
}
