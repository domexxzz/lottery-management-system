import { describe, expect, test } from "vitest";
import { customerNameKey } from "./service";

/*
 * เดิมทำความสะอาดชื่อด้วย REGEXP_REPLACE ของ Postgres ย้ายมา TS เพราะ SQLite ไม่มี
 * กรณีในชุดนี้ล็อกพฤติกรรมของนิพจน์เดิม:
 *   LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(x), '^คุณ(?![สระ])\s*', ''), '\s+', ' ', 'g'))
 * ผู้เรียกส่งชื่อที่ TRIM ใน SQL แล้ว
 */
describe("customerNameKey", () => {
  test("ตัดคำว่า คุณ นำหน้า พร้อมช่องว่างที่ตามมา", () => {
    expect(customerNameKey("คุณสมชาย")).toBe("สมชาย");
    expect(customerNameKey("คุณ  สมชาย")).toBe("สมชาย");
    expect(customerNameKey("คุณ\tสมชาย")).toBe("สมชาย");
  });

  test("ไม่ตัด คุณ เมื่อตัวถัดไปเป็นสระหรือวรรณยุกต์ (เป็นส่วนหนึ่งของชื่อ)", () => {
    expect(customerNameKey("คุณากร")).toBe("คุณากร");
    expect(customerNameKey("คุณิตา")).toBe("คุณิตา");
    expect(customerNameKey("คุณ์")).toBe("คุณ์");
  });

  test("ตัดเฉพาะ คุณ ที่ขึ้นต้น ไม่ตัดกลางชื่อ", () => {
    expect(customerNameKey("สมชาย คุณดี")).toBe("สมชาย คุณดี");
  });

  test("ยุบช่องว่างที่ติดกันเป็นช่องเดียว และเป็นตัวพิมพ์เล็ก", () => {
    expect(customerNameKey("Somchai  \t Jaidee")).toBe("somchai jaidee");
    expect(customerNameKey("สมชาย\n\nใจดี")).toBe("สมชาย ใจดี");
  });

  test("มีแค่คำว่า คุณ หรือว่าง ได้ข้อความว่าง (นับเป็นบิลไม่ระบุชื่อ)", () => {
    expect(customerNameKey("คุณ")).toBe("");
    expect(customerNameKey("")).toBe("");
  });

  // ค่าที่คาดไว้ในเทสนี้ได้จากการรันนิพจน์เดิมบน Postgres 17 จริง ไม่ใช่การเดา
  test("ชุดช่องว่างตรงกับ \\s ของ Postgres ไม่ใช่ \\s ของ JS", () => {
    // NBSP ไม่ใช่ช่องว่างสำหรับ Postgres
    expect(customerNameKey("สมชาย  ใจดี")).toBe("สมชาย  ใจดี");
    expect(customerNameKey("A﻿B")).toBe("a﻿b");
    // ช่องว่างเต็มความกว้างเป็นช่องว่างสำหรับ Postgres
    expect(customerNameKey("A　　B")).toBe("a b");
    expect(customerNameKey("คุณ　สมชาย")).toBe("สมชาย");
  });
});
