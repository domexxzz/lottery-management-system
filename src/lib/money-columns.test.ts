import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { MONEY_COLUMNS, multiplierFor, type MoneyColumn } from "./money-columns";

/**
 * กันบัญชีคอลัมน์เงินเพี้ยนจาก schema
 *
 * MONEY_COLUMNS เป็นรายการที่เขียนด้วยมือ เพราะโค้ดที่ใช้มันต้องรู้ชื่อคอลัมน์
 * ตอนคอมไพล์ ไม่ใช่ตอนรัน แต่รายการที่เขียนด้วยมือจะเก่าลงเมื่อมีคนเพิ่ม
 * คอลัมน์เงินใหม่ใน schema แล้วลืมมาเพิ่มที่นี่
 *
 * ผลของการลืมไม่ใช่แค่ไม่สะดวก: คอลัมน์ที่หายไปจากรายการจะไม่ถูกตรวจก่อนย้าย
 * ข้อมูล และไม่ถูกแปลงเป็นจำนวนเต็ม แปลว่าเงินในคอลัมน์นั้นจะกลายเป็น float
 * บน D1 โดยไม่มีใครรู้ เทสนี้จึงอ่าน schema ใหม่ทุกครั้งแล้วเทียบกันตรง ๆ
 */

function decimalColumnsFromSchema(): MoneyColumn[] {
  const schema = readFileSync(new URL("../../prisma/schema.prisma", import.meta.url), "utf8");
  const columns: MoneyColumn[] = [];

  for (const match of schema.matchAll(/model \w+ \{(.*?)\n\}/gs)) {
    const body = match[1] ?? "";
    const mapped = /@@map\("([^"]+)"\)/.exec(body);
    // ทุก model ของโปรเจกต์นี้ประกาศ @@map ไว้ ถ้าไม่มีแปลว่า schema เปลี่ยนรูปแบบ
    if (!mapped) continue;
    const table = mapped[1]!;

    for (const line of body.split("\n")) {
      const field = /^\s*(\w+)\s+Decimal(\?)?\s/.exec(line);
      if (!field) continue;
      const scale = /@db\.Decimal\(\d+,\s*(\d+)\)/.exec(line);
      if (!scale) {
        throw new Error(`${table}.${field[1]} เป็น Decimal ที่ไม่ได้ระบุ precision — ต้องระบุเสมอ`);
      }
      columns.push({
        table,
        column: field[1]!,
        scale: Number(scale[1]) as 2 | 4,
        nullable: field[2] === "?",
      });
    }
  }
  return columns;
}

const key = (column: MoneyColumn) => `${column.table}.${column.column}`;

describe("MONEY_COLUMNS ตรงกับ schema", () => {
  test("ไม่มีคอลัมน์เงินใน schema ที่หายไปจากรายการ", () => {
    const fromSchema = decimalColumnsFromSchema().map(key).sort();
    const listed = MONEY_COLUMNS.map(key).sort();

    const missing = fromSchema.filter((name) => !listed.includes(name));
    expect(missing, "เพิ่มคอลัมน์เหล่านี้ใน src/lib/money-columns.ts").toEqual([]);
  });

  test("ไม่มีคอลัมน์ในรายการที่ไม่มีอยู่จริงใน schema แล้ว", () => {
    const fromSchema = decimalColumnsFromSchema().map(key).sort();
    const listed = MONEY_COLUMNS.map(key).sort();

    const stale = listed.filter((name) => !fromSchema.includes(name));
    expect(stale, "ลบคอลัมน์เหล่านี้ออกจาก src/lib/money-columns.ts").toEqual([]);
  });

  test("จำนวนทศนิยมและการเป็นค่าว่างได้ตรงกับ schema ทุกคอลัมน์", () => {
    const fromSchema = new Map(decimalColumnsFromSchema().map((column) => [key(column), column]));

    for (const listed of MONEY_COLUMNS) {
      const actual = fromSchema.get(key(listed));
      expect(actual, key(listed)).toBeDefined();
      expect({ scale: listed.scale, nullable: listed.nullable }, key(listed))
        .toEqual({ scale: actual!.scale, nullable: actual!.nullable });
    }
  });

  test("schema ใช้ทศนิยมแค่ 2 หรือ 4 ตำแหน่ง ซึ่งเป็นสมมติฐานของตัวคูณ", () => {
    const scales = [...new Set(decimalColumnsFromSchema().map((column) => column.scale))].sort();
    expect(scales).toEqual([2, 4]);
  });
});

describe("multiplierFor", () => {
  test("เงินคูณร้อย อัตราคูณหนึ่งหมื่น", () => {
    expect(multiplierFor({ table: "bills", column: "totalStake", scale: 2, nullable: false })).toBe(100);
    expect(multiplierFor({ table: "agents", column: "commissionRate", scale: 4, nullable: false })).toBe(10_000);
  });

  test("ทุกคอลัมน์ในรายการได้ตัวคูณที่ทำให้เป็นจำนวนเต็มพอดี", () => {
    for (const column of MONEY_COLUMNS) {
      // 10^scale คือตัวคูณที่ถูกต้องตามนิยามของ scale
      expect(multiplierFor(column), key(column)).toBe(10 ** column.scale);
    }
  });
});
