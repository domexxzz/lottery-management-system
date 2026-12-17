import { describe, expect, it } from "vitest";
import { governmentPrizeSuggestions, requiredDrawnParts } from "./government";

const EMPTY = { firstPrize: "", last2: "", front3: [], back3: [] };
const codesOf = (result: object) => Object.keys(result).map(Number);

describe("ผลหวยรัฐบาลจากเลขที่กรอกเอง", () => {
  it("เลข 6 หลักเติมเฉพาะรางวัลบน ไม่เดาเลขล่างและ 3 ตัวหน้า/ท้ายที่กองสลากจับแยก", () => {
    const filled = governmentPrizeSuggestions({ ...EMPTY, firstPrize: "053603" });
    expect(filled[1]?.values).toEqual(["603"]);
    expect(filled[2]?.values).toEqual(["603"]);
    expect(filled[5]?.values).toEqual(["03"]);
    expect(filled[8]?.values).toEqual(["603"]);
    expect(filled[15]?.values).toEqual(["053603"]);
    for (const code of [3, 4, 6, 9, 16]) expect(codesOf(filled)).not.toContain(code);
  });

  it("เลขท้าย 2 ตัวเติมทั้ง 2 ตัวล่างและวิ่งล่าง และเก็บเลขศูนย์นำหน้า", () => {
    const filled = governmentPrizeSuggestions({ ...EMPTY, last2: "09" });
    expect(codesOf(filled)).toEqual([6, 9, 16]);
    expect(filled[6]?.values).toEqual(["09"]);
    expect(filled[9]?.values).toEqual(["09"]);
  });

  it("เลขที่กรอกไม่ครบหลักหรือไม่ใช่ตัวเลขไม่เติมอะไรเลย", () => {
    expect(governmentPrizeSuggestions({ firstPrize: "05360", last2: "9", front3: ["975", ""], back3: ["38", "703"] })).toEqual({});
    expect(governmentPrizeSuggestions({ ...EMPTY, firstPrize: "05360a", last2: "0a" })).toEqual({});
  });

  it("ขอเฉพาะเลขที่รางวัลที่เปิดขายต้องใช้", () => {
    expect(requiredDrawnParts([1, 2, 5, 6, 8, 9])).toEqual(["firstPrize", "last2"]);
    expect(requiredDrawnParts([1, 3, 4, 6])).toEqual(["firstPrize", "last2", "front3", "back3"]);
    expect(requiredDrawnParts([1, 5, 8])).toEqual(["firstPrize"]);
    expect(requiredDrawnParts([6])).toEqual(["last2"]);
  });

  it("กรอกครบตามที่ขอแล้วได้ผลครบทุกรหัสรางวัล ไม่มีช่องค้าง", () => {
    const all = Array.from({ length: 16 }, (_, index) => index + 1);
    const filled = governmentPrizeSuggestions({ firstPrize: "053603", last2: "09", front3: ["975", "900"], back3: ["382", "703"] });
    expect(requiredDrawnParts(all)).toEqual(["firstPrize", "last2", "front3", "back3"]);
    expect(codesOf(filled).sort((a, b) => a - b)).toEqual(all);
  });
});
