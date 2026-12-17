import { describe, expect, it } from "vitest";
import {
  currentMonthOfficialDrawDates,
  drawDateFromInput,
  drawNameForDate,
  drawWindowDefaults,
  nextOfficialDrawDate,
  defaultOfficialDrawWindow,
  officialDrawCutoffAt,
  officialDrawDateKey,
  officialDrawName,
  parseBangkokDateTimeLocal,
  recentOfficialDrawDates,
  recommendedOfficialDrawDate,
  toBangkokDateTimeLocal,
  upcomingOfficialDrawDates,
} from "./schedule";

describe("official draw schedule", () => {
  it("keeps the first and sixteenth as official draw dates", () => {
    expect(nextOfficialDrawDate("2026-11-01T09:00")?.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(nextOfficialDrawDate("2026-11-16T09:00")?.toISOString()).toBe("2026-11-16T00:00:00.000Z");
  });

  it("moves dates after the first through the sixteenth to the sixteenth", () => {
    expect(nextOfficialDrawDate("2026-11-02T09:00")?.toISOString()).toBe("2026-11-16T00:00:00.000Z");
    expect(nextOfficialDrawDate("2026-11-15T23:59")?.toISOString()).toBe("2026-11-16T00:00:00.000Z");
  });

  it("moves dates after the sixteenth to the first of the next month", () => {
    expect(nextOfficialDrawDate("2026-11-17T00:00")?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(nextOfficialDrawDate("2026-12-31T23:59")?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("formats the locked draw name in Thai", () => {
    expect(officialDrawName("2026-11-07T12:00")).toBe("16 พฤศจิกายน 2569");
    expect(officialDrawName("invalid")).toBeNull();
  });

  it("sets the official cutoff to 15:00 Bangkok only for the first and sixteenth", () => {
    expect(officialDrawCutoffAt("2026-11-01")?.toISOString()).toBe("2026-11-01T08:00:00.000Z");
    expect(officialDrawCutoffAt("2026-11-16")?.toISOString()).toBe("2026-11-16T08:00:00.000Z");
    expect(officialDrawCutoffAt("2026-11-15")).toBeNull();
  });

  it("offers only future official draw dates", () => {
    expect(upcomingOfficialDrawDates(new Date("2026-11-08T00:00:00.000Z"), 4)).toEqual([
      "2026-11-16",
      "2026-12-01",
      "2026-12-16",
      "2027-01-01",
    ]);
  });

  it("lists past official dates from newest to oldest", () => {
    expect(recentOfficialDrawDates(new Date("2026-11-08T00:00:00.000Z"), 4)).toEqual([
      "2026-11-01",
      "2026-10-16",
      "2026-10-01",
      "2026-09-16",
    ]);
    expect(recentOfficialDrawDates(new Date("2026-11-16T00:00:00.000Z"), 3)).toEqual([
      "2026-11-16",
      "2026-11-01",
      "2026-10-16",
    ]);
  });

  it("recommends the sixteenth before it and the first after it", () => {
    expect(recommendedOfficialDrawDate(new Date("2026-11-08T00:00:00.000Z"))).toBe("2026-11-16");
    expect(recommendedOfficialDrawDate(new Date("2026-11-16T00:00:00.000Z"))).toBe("2026-12-01");
    expect(recommendedOfficialDrawDate(new Date("2026-11-25T00:00:00.000Z"))).toBe("2026-12-01");
  });

  it("includes both official dates from the current Bangkok month", () => {
    expect(currentMonthOfficialDrawDates(new Date("2026-11-08T00:00:00.000Z"))).toEqual([
      "2026-11-01",
      "2026-11-16",
    ]);
    expect(currentMonthOfficialDrawDates(new Date("2026-11-30T18:00:00.000Z"))).toEqual([
      "2026-12-01",
      "2026-12-16",
    ]);
  });

  it("converts editable local times using the Bangkok timezone", () => {
    expect(parseBangkokDateTimeLocal("2026-11-16T15:00")?.toISOString()).toBe("2026-11-16T08:00:00.000Z");
    expect(toBangkokDateTimeLocal(new Date("2026-11-16T08:00:00.000Z"))).toBe("2026-11-16T15:00");
    expect(parseBangkokDateTimeLocal("2026-02-30T15:00")).toBeNull();
  });

  it("defaults to opening five days before and closing one day before at 20:00 Bangkok", () => {
    const window = defaultOfficialDrawWindow("2026-11-16");
    expect(window && toBangkokDateTimeLocal(window.opensAt)).toBe("2026-11-11T00:00");
    expect(window && toBangkokDateTimeLocal(window.cutoffAt)).toBe("2026-11-15T20:00");

    // งวดวันที่ 1 ปิดรับวันสุดท้ายของเดือนก่อน (ข้ามเดือนและข้ามปีได้)
    const first = defaultOfficialDrawWindow("2026-12-01");
    expect(first && toBangkokDateTimeLocal(first.opensAt)).toBe("2026-11-26T00:00");
    expect(first && toBangkokDateTimeLocal(first.cutoffAt)).toBe("2026-11-30T20:00");
    const newYear = defaultOfficialDrawWindow("2027-01-01");
    expect(newYear && toBangkokDateTimeLocal(newYear.cutoffAt)).toBe("2026-12-31T20:00");
  });

  it("officialDrawDateKey returns the stored draw date as YYYY-MM-DD", () => {
    expect(officialDrawDateKey(new Date("2026-12-16T00:00:00.000Z"))).toBe("2026-12-16");
  });
});

describe("งวดวันไหนก็ได้", () => {
  it("drawNameForDate ใช้วันที่ที่เลือกตรง ๆ ไม่ดัดไปวันที่ 1 หรือ 16", () => {
    expect(drawNameForDate("2026-12-17")).toBe("17 ธันวาคม 2569");
    expect(drawNameForDate("2026-12-17T09:30")).toBe("17 ธันวาคม 2569");
    // ต่างจาก officialDrawName ที่ดัดวันให้ตรงปฏิทินสลากทางการ
    expect(officialDrawName("2026-12-17")).toBe("1 มกราคม 2570");
  });

  it("drawNameForDate ปฏิเสธวันที่ที่ไม่มีอยู่จริง", () => {
    expect(drawNameForDate("2026-02-31")).toBeNull();
    expect(drawNameForDate("ไม่ใช่วันที่")).toBeNull();
  });

  it("drawDateFromInput คืนเที่ยงคืน UTC ของวันที่ที่เลือก", () => {
    expect(drawDateFromInput("2026-12-17")?.toISOString()).toBe("2026-12-17T00:00:00.000Z");
    expect(drawDateFromInput("2026-13-01")).toBeNull();
  });

  it("ค่าเริ่มต้นของงวดวันที่ 1 และ 16 ไม่เปลี่ยนจากเดิม", () => {
    expect(drawWindowDefaults("2026-12-16")).toEqual(defaultOfficialDrawWindow("2026-12-16"));
    expect(drawWindowDefaults("2027-01-01")).toEqual(defaultOfficialDrawWindow("2027-01-01"));
  });

  it("งวดวันอื่นเปิดรับ 00:00 และปิดรับ 15:00 ของวันเดียวกัน ตามเวลาไทย", () => {
    const window = drawWindowDefaults("2026-12-17");
    // 00:00 และ 15:00 ที่กรุงเทพ = 17:00 ของวันก่อนหน้า และ 08:00 ตาม UTC
    expect(window?.opensAt.toISOString()).toBe("2026-12-16T17:00:00.000Z");
    expect(window?.cutoffAt.toISOString()).toBe("2026-12-17T08:00:00.000Z");
  });

  it("drawWindowDefaults ปฏิเสธวันที่ที่ไม่มีอยู่จริง", () => {
    expect(drawWindowDefaults("2026-02-31")).toBeNull();
  });
});
