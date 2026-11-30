import { describe, expect, test } from "vitest";
import { containsText, D1_LIKE_PATTERN_BYTES, equalsText, likeContainsPattern, truncateUtf8 } from "./text-search";

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("containsText", () => {
  test("Postgres: ไม่สนตัวพิมพ์ คำค้นเต็มคำ", () => {
    const long = "ก".repeat(40);
    expect(containsText(long, "postgres")).toEqual({ contains: long, mode: "insensitive" });
  });

  test("D1: ไม่ส่ง mode และรูปแบบ LIKE (คำค้น + % หัวท้าย) ไม่เกิน 50 ไบต์", () => {
    const thai = "สมชายใจดีมีเงินเยอะมากที่สุดในหมู่บ้าน"; // ภาษาไทย 3 ไบต์ต่อตัว
    const filter = containsText(thai, "sqlite");
    expect(filter).not.toHaveProperty("mode");
    expect(bytes(`%${filter.contains}%`)).toBeLessThanOrEqual(D1_LIKE_PATTERN_BYTES);
    expect(thai.startsWith(filter.contains)).toBe(true);
    expect(containsText("A001", "sqlite")).toEqual({ contains: "A001" });
  });

  test("ตัดทีละตัวอักษร ไม่ผ่ากลางตัวอักษรหลายไบต์", () => {
    expect(truncateUtf8("กขค", 7)).toBe("กข");
    expect(truncateUtf8("abc", 2)).toBe("ab");
  });
});

describe("equalsText", () => {
  test("Postgres ไม่สนตัวพิมพ์ D1 เทียบตรงตัว", () => {
    expect(equalsText("Somchai", "postgres")).toEqual({ equals: "Somchai", mode: "insensitive" });
    expect(equalsText("Somchai", "sqlite")).toEqual({ equals: "Somchai" });
  });
});

describe("likeContainsPattern", () => {
  test("escape อักขระพิเศษเหมือนเดิม", () => {
    expect(likeContainsPattern(String.raw`50%_a\b`, "postgres")).toBe(String.raw`%50\%\_a\\b%`);
  });

  test("D1: รูปแบบทั้งก้อนไม่เกิน 50 ไบต์ ตัดทีละตัวอักษรจากท้าย", () => {
    const thai = "สมชายใจดีมีเงินเยอะมาก";
    const pattern = likeContainsPattern(thai, "sqlite");
    expect(bytes(pattern)).toBeLessThanOrEqual(D1_LIKE_PATTERN_BYTES);
    expect(thai.startsWith(pattern.slice(1, -1))).toBe(true);
    expect(likeContainsPattern(thai, "postgres")).toBe(`%${thai}%`);
    expect(bytes(likeContainsPattern("%".repeat(40), "sqlite"))).toBeLessThanOrEqual(D1_LIKE_PATTERN_BYTES);
  });
});
