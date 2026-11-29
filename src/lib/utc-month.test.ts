import { describe, expect, test } from "vitest";
import { groupByUtcMonth, toInstant, utcMonthOf } from "./utc-month";

describe("utcMonthOf", () => {
  test("ใช้เดือนแบบ UTC เหมือน TO_CHAR บนคอลัมน์ timestamp ที่เก็บ UTC", () => {
    // 1 ธ.ค. 06:30 เวลาไทย ยังเป็น 30 พ.ย. ตาม UTC
    expect(utcMonthOf(new Date("2026-11-30T23:30:00.000Z"))).toBe("2026-11");
    expect(utcMonthOf(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
  });

  test("รับตัวเลขมิลลิวินาที และข้อความที่ระบุเขตเวลา", () => {
    expect(utcMonthOf(Date.UTC(2026, 0, 31, 23, 59))).toBe("2026-01");
    expect(utcMonthOf("2026-02-01T06:00:00+07:00")).toBe("2026-01");
    expect(utcMonthOf("2026-02-01T00:00:00Z")).toBe("2026-02");
  });

  test("ข้อความไม่มีเขตเวลาต้องพัง ไม่เดาว่าเป็นเวลาท้องถิ่น", () => {
    expect(() => toInstant("2026-02-01 00:00:00")).toThrow();
    expect(() => toInstant("not a date Z")).toThrow();
  });
});

describe("groupByUtcMonth", () => {
  test("รวมแถวตามเดือนและเรียงเดือนล่าสุดก่อน", () => {
    const rows = [
      { id: "a", at: new Date("2026-10-15T00:00:00Z") },
      { id: "b", at: new Date("2026-11-01T00:00:00Z") },
      { id: "c", at: new Date("2026-10-31T23:59:59Z") },
      { id: "d", at: new Date("2025-12-31T00:00:00Z") },
    ];
    const grouped = groupByUtcMonth(rows, (row) => row.at);
    expect(grouped.map((g) => [g.period, g.rows.map((r) => r.id)])).toEqual([
      ["2026-11", ["b"]],
      ["2026-10", ["a", "c"]],
      ["2025-12", ["d"]],
    ]);
  });
});
