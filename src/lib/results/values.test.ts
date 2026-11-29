import { describe, expect, it } from "vitest";
import { displayResultValues, resultValueCount, storedResultValues } from "./values";

describe("multiple result values", () => {
  it("requires two official numbers for front-three and back-three", () => {
    expect(resultValueCount(3)).toBe(2);
    expect(resultValueCount(4)).toBe(2);
    expect(resultValueCount(1)).toBe(1);
  });

  it("falls back to the legacy value for existing rows", () => {
    expect(storedResultValues({ value: "123", values: [] })).toEqual(["123"]);
    expect(displayResultValues({ value: "123", values: ["300", "950"] })).toBe("300 · 950");
  });
});

describe("values เป็น Json (20261130120000_result_values_json)", () => {
  it("อาร์เรย์ของข้อความใช้ตามลำดับเดิม ค่าว่างหรือไม่มีใช้ value เดิม", () => {
    expect(storedResultValues({ value: "975", values: ["975", "900"] })).toEqual(["975", "900"]);
    expect(storedResultValues({ value: "123", values: null })).toEqual(["123"]);
    expect(storedResultValues({ value: "123", values: undefined })).toEqual(["123"]);
    expect(storedResultValues({ value: "123", values: [" ", ""] })).toEqual(["123"]);
  });

  it("ค่าผิดรูปโยน ไม่ถอยไปใช้ value (รางวัลสองเลขจะเหลือเลขเดียวแล้ว Settlement จ่ายไม่ครบ)", () => {
    for (const values of ["975,900", { 0: "975" }, [975, 900], ["975", null], 123]) {
      expect(() => storedResultValues({ value: "975", values }), JSON.stringify(values)).toThrow("ผิดรูป");
    }
  });
});
