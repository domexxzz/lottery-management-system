import { describe, expect, test } from "vitest";
import {
  addEntries,
  duplicateEntryIndexes,
  betStatusOf,
  buildEntries,
  compactRate,
  drawDateLabel,
  groupPrizeTypes,
  itemBetStatus,
  permutations,
  readBetTab,
  type BetPrizeType,
  drawDisplayName,
  drawNameWithoutLottery,
  entryLotteryLabel,
  groupLotteryParts,
  lotteryGroupCount,
  lotteryLabel,
} from "./betting";

const top3: BetPrizeType = { id: "p1", code: 1, name: "3 ตัวบน", digits: 3, matchRule: "EXACT", payoutRate: "900" };
const tod3: BetPrizeType = { id: "p2", code: 2, name: "3 ตัวโต๊ด", digits: 3, matchRule: "PERMUTATION", payoutRate: "150" };
const top2: BetPrizeType = { id: "p5", code: 5, name: "2 ตัวบน", digits: 2, matchRule: "EXACT", payoutRate: "90" };
const bottom2: BetPrizeType = { id: "p6", code: 6, name: "2 ตัวล่าง", digits: 2, matchRule: "EXACT", payoutRate: "75" };
const swap3: BetPrizeType = { id: "p10", code: 10, name: "3 ตัวสลับ", digits: 3, matchRule: "EXACT", payoutRate: "100" };
const swap2: BetPrizeType = { id: "p11", code: 11, name: "2 ตัวสลับ", digits: 2, matchRule: "EXACT", payoutRate: "75" };
const runTop: BetPrizeType = { id: "p8", code: 8, name: "วิ่งบน", digits: 1, matchRule: "CONTAINS_DIGIT", payoutRate: "2.5" };
const top4: BetPrizeType = { id: "p12", code: 12, name: "4 ตัวบน", digits: 4, matchRule: "EXACT", payoutRate: "6000" };
const rules = new Map([top3, tod3, top2, bottom2, swap3, swap2, runTop, top4].map((rule) => [rule.id, rule]));

describe("permutations", () => {
  test("เลข 3 หลักไม่ซ้ำได้ 6 แบบ ตามลำดับในโพยตัวอย่าง", () => {
    expect(permutations("483")).toEqual(["483", "438", "843", "834", "348", "384"]);
  });

  test("เลขที่มีหลักซ้ำได้ 3 แบบ และเลขซ้ำทั้งหมดได้แบบเดียว", () => {
    expect(permutations("112")).toEqual(["112", "121", "211"]);
    expect(permutations("777")).toEqual(["777"]);
    expect(permutations("12")).toEqual(["12", "21"]);
  });
});

describe("buildEntries", () => {
  test("สร้างรายการตามทุกตัวเลือกที่เลือก", () => {
    const entries = buildEntries({ numberValue: "483", stake: 50, selected: [top3, tod3], reverse: false });
    expect(entries).toEqual([
      { prizeTypeId: "p1", number: "483", stake: 50 },
      { prizeTypeId: "p2", number: "483", stake: 50 },
    ]);
  });

  test("โหมดสลับแตกเลขเฉพาะรางวัลตรงตัว ไม่แตกรางวัลโต๊ด", () => {
    const entries = buildEntries({ numberValue: "483", stake: 50, selected: [top3, tod3], reverse: true });
    expect(entries.filter((entry) => entry.prizeTypeId === "p1")).toHaveLength(6);
    expect(entries.filter((entry) => entry.prizeTypeId === "p2")).toHaveLength(1);
  });

  test("ปุ่มสลับแตกเลขให้ทุกประเภทที่เลือก โดยยังเก็บเป็นประเภทบนและล่าง", () => {
    expect(buildEntries({ numberValue: "25", stake: 10, selected: [top2, bottom2], reverse: true })).toEqual([
      { prizeTypeId: "p5", number: "25", stake: 10 },
      { prizeTypeId: "p5", number: "52", stake: 10 },
      { prizeTypeId: "p6", number: "25", stake: 10 },
      { prizeTypeId: "p6", number: "52", stake: 10 },
    ]);
  });

  test("ข้ามตัวเลือกที่จำนวนหลักไม่ตรงกับเลขที่กด", () => {
    expect(buildEntries({ numberValue: "48", stake: 10, selected: [top3, top2], reverse: false })).toEqual([
      { prizeTypeId: "p5", number: "48", stake: 10 },
    ]);
  });

  test("ประเภท 3 ตัวสลับแตกเลขไม่ซ้ำทุกแบบเป็นคนละรายการ", () => {
    const entries = buildEntries({ numberValue: "086", stake: 20, selected: [swap3], reverse: false });
    expect(entries).toEqual([
      { prizeTypeId: "p10", number: "086", stake: 20 },
      { prizeTypeId: "p10", number: "068", stake: 20 },
      { prizeTypeId: "p10", number: "806", stake: 20 },
      { prizeTypeId: "p10", number: "860", stake: 20 },
      { prizeTypeId: "p10", number: "608", stake: 20 },
      { prizeTypeId: "p10", number: "680", stake: 20 },
    ]);
  });

  test("ประเภทสลับรองรับเลขซ้ำและ 2 ตัวโดยไม่สร้างรายการซ้ำ", () => {
    expect(buildEntries({ numberValue: "112", stake: 10, selected: [swap3], reverse: false })).toHaveLength(3);
    expect(buildEntries({ numberValue: "12", stake: 10, selected: [swap2], reverse: false })).toEqual([
      { prizeTypeId: "p11", number: "12", stake: 10 },
      { prizeTypeId: "p11", number: "21", stake: 10 },
    ]);
  });

  test("เลขต้นฉบับที่ซ้ำกับตัวบนแสดงตัวบนเพียงรายการเดียว", () => {
    expect(buildEntries({ numberValue: "086", stake: 20, selected: [top3, swap3], reverse: false })).toEqual([
      { prizeTypeId: "p1", number: "086", stake: 20 },
      { prizeTypeId: "p10", number: "068", stake: 20 },
      { prizeTypeId: "p10", number: "806", stake: 20 },
      { prizeTypeId: "p10", number: "860", stake: 20 },
      { prizeTypeId: "p10", number: "608", stake: 20 },
      { prizeTypeId: "p10", number: "680", stake: 20 },
    ]);
  });
});

describe("addEntries", () => {
  test("กดเลขเดิมซ้ำเก็บเป็นรายการใหม่ ไม่รวมยอด และจำจำนวนชุดของแต่ละรายการ", () => {
    const first = addEntries([], [{ prizeTypeId: "p1", number: "483", stake: 30, quantity: 5 }], rules);
    expect(addEntries(first, [{ prizeTypeId: "p1", number: "483", stake: 30, quantity: 1 }], rules)).toEqual([
      { prizeTypeId: "p1", number: "483", stake: 30, quantity: 5 },
      { prizeTypeId: "p1", number: "483", stake: 30, quantity: 1 },
    ]);
  });

  test("ป้ายรายการซ้ำ: ติดตั้งแต่รายการที่สอง ไม่ดูยอดเงิน แยกตามงวดและประเภท", () => {
    const entry = (drawId: string, prizeTypeId: string, number: string, stake = 10) => ({ drawId, prizeTypeId, number, stake });
    expect([...duplicateEntryIndexes([
      entry("d1", "p1", "483"),
      entry("d1", "p1", "483", 50), // ซ้ำแม้ยอดต่างกัน
      entry("d1", "p1", "348"), // ตัวตรงสลับหลักเป็นคนละเลข
      entry("d1", "p2", "483"), // คนละประเภท
      entry("d1", "p2", "348"), // โต๊ดสลับหลักเป็นเลขเดียวกัน
      entry("d2", "p1", "483"), // คนละงวด
      entry("d1", "p1", "483"),
    ], rules)]).toEqual([1, 4, 6]);
  });

  test("รายการตรงตัวแทนเลขสลับเดิม และเลขสลับใหม่ไม่ซ้ำรายการตรงตัว", () => {
    const swappedFirst = addEntries([], [{ prizeTypeId: "p10", number: "086", stake: 20 }], rules);
    const preferredTop = addEntries(swappedFirst, [{ prizeTypeId: "p1", number: "086", stake: 20 }], rules);
    expect(preferredTop).toEqual([{ prizeTypeId: "p1", number: "086", stake: 20 }]);

    const ignoredSwapDuplicate = addEntries(preferredTop, [{ prizeTypeId: "p10", number: "086", stake: 20 }], rules);
    expect(ignoredSwapDuplicate).toEqual([{ prizeTypeId: "p1", number: "086", stake: 20 }]);
  });

  test("ไม่แก้ไขอาร์เรย์เดิม", () => {
    const current = [{ prizeTypeId: "p1", number: "111", stake: 10 }];
    addEntries(current, [{ prizeTypeId: "p1", number: "111", stake: 10 }], rules);
    expect(current[0]?.stake).toBe(10);
  });
});

describe("groupPrizeTypes", () => {
  test("เรียงแท็บเป็น 2 ตัว, 3 ตัว, เลขวิ่ง, 4 ตัว", () => {
    const groups = groupPrizeTypes([top4, runTop, swap3, swap2, tod3, top3, top2]);
    expect(groups.map((group) => group.label)).toEqual(["2 ตัว", "3 ตัว", "เลขวิ่ง", "4 ตัว"]);
    expect(groups[1]?.prizeTypes.map((prizeType) => prizeType.id)).toEqual(["p1", "p2"]);
    expect(groups[2]?.digits).toBe(1);
    expect(groups.flatMap((group) => group.prizeTypes).some((prizeType) => prizeType.code === 10 || prizeType.code === 11)).toBe(false);
  });
});

describe("สถานะโพย", () => {
  test("แปลงสถานะบิลเป็นสถานะที่ Agent เห็น", () => {
    expect(betStatusOf({ status: "CONFIRMED", totalPayout: 0 })).toBe("PENDING");
    expect(betStatusOf({ status: "LOCKED", totalPayout: 0 })).toBe("PENDING");
    expect(betStatusOf({ status: "SETTLED", totalPayout: "900.00" })).toBe("WON");
    expect(betStatusOf({ status: "SETTLED", totalPayout: "0.00" })).toBe("LOST");
    expect(betStatusOf({ status: "CANCELLED", totalPayout: 0 })).toBe("CANCELLED");
  });

  test("สถานะรายเลข", () => {
    expect(itemBetStatus("SETTLED", true)).toBe("WON");
    expect(itemBetStatus("SETTLED", false)).toBe("LOST");
    expect(itemBetStatus("CONFIRMED", false)).toBe("PENDING");
    expect(itemBetStatus("CANCELLED", true)).toBe("CANCELLED");
  });

  test("แท็บที่ไม่รู้จักกลับเป็นทั้งหมด", () => {
    expect(readBetTab("WON")).toBe("WON");
    expect(readBetTab("nope")).toBe("ALL");
    expect(readBetTab(undefined)).toBe("ALL");
  });
});

describe("การแสดงผล", () => {
  test("วันที่งวดและชื่องวดสำรอง", () => {
    expect(drawDateLabel({ drawDate: new Date(Date.UTC(2026, 10, 1)), name: "x" })).toBe("01/11/2026");
    expect(drawDateLabel({ drawDate: null, name: "งวดตัวอย่าง 1" })).toBe("ตัวอย่าง 1");
    expect(drawDateLabel({ drawDate: null, name: "30 พฤศจิกายน 2569" })).toBe("30 พฤศจิกายน 2569");
  });

  test("อัตราจ่ายแบบกระชับ", () => {
    expect(compactRate("900.0000")).toBe("900");
    expect(compactRate("3.2000")).toBe("3.2");
  });
});

describe("หวยลาวกับหวยลาวชุดแสดงเป็นหวยเดียวกัน", () => {
  const part = (lotteryType: string, name: string, day: string | null) => ({ draw: { lotteryType, name, drawDate: day ? new Date(`${day}T00:00:00Z`) : null } });

  test("หน้าแสดงข้อมูลใช้ชื่อหวยลาว หน้ากรอกยังแยกหวยลาวชุด", () => {
    expect(lotteryLabel("LAO_SET")).toBe("หวยลาว");
    expect(entryLotteryLabel("LAO_SET")).toBe("หวยลาวชุด");
    expect(entryLotteryLabel("LAO")).toBe("หวยลาว");
    expect(entryLotteryLabel("THAI_GOVERNMENT")).toBe("หวยรัฐบาล");
  });

  test("ชื่องวดที่เก็บเป็นหวยลาวชุดแสดงเป็นหวยลาว", () => {
    expect(drawDisplayName("หวยลาวชุด 28 ธันวาคม 2569")).toBe("หวยลาว 28 ธันวาคม 2569");
    expect(drawDisplayName("งวดวันที่ 1 มกราคม 2570")).toBe("งวดวันที่ 1 มกราคม 2570");
    expect(drawNameWithoutLottery({ name: "หวยลาวชุด 28 ธันวาคม 2569", lotteryType: "LAO_SET" })).toBe("28 ธันวาคม 2569");
  });

  test("ส่วนของบิลวันเดียวกันเป็นกลุ่มเดียว คนละวันแยกเป็นคนละงวด", () => {
    const groups = groupLotteryParts([
      part("THAI_GOVERNMENT", "งวดวันที่ 1 มกราคม 2570", "2027-01-01"),
      part("LAO", "หวยลาว 28 ธันวาคม 2569", "2026-12-28"),
      part("LAO_SET", "หวยลาวชุด 28 ธันวาคม 2569", "2026-12-28"),
    ]);
    expect(groups.map((group) => [group.label, group.parts.length])).toEqual([["หวยรัฐบาล", 1], ["หวยลาว", 2]]);
    expect(lotteryGroupCount(groups)).toBe("2 ประเภทหวย");

    const twoDays = groupLotteryParts([part("LAO", "หวยลาว 28", "2026-12-28"), part("LAO_SET", "หวยลาวชุด 29", "2026-12-29")]);
    expect(lotteryGroupCount(twoDays)).toBe("2 งวด");
    // งวดเก่าที่ไม่มีวันที่จับคู่ด้วยชื่อที่ผู้ใช้เห็น
    expect(groupLotteryParts([part("LAO", "หวยลาว ก", null), part("LAO_SET", "หวยลาวชุด ก", null)])).toHaveLength(1);
  });
});
