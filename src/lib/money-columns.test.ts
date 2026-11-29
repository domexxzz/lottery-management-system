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

describe("ห้ามมีคอลัมน์เงินเป็น Decimal อีก", () => {
  /*
   * คอลัมน์เงินและอัตราทั้ง 33 ตัวถูกแปลงเป็นจำนวนเต็มแล้ว ข้อบังคับจึงเปลี่ยน
   * จาก "รายการต้องตรงกับ schema" เป็น "ต้องไม่มี Decimal เหลืออยู่"
   *
   * ถ้าวันหนึ่งมีคนเพิ่มคอลัมน์เงินใหม่เป็น Decimal เพราะคุ้นมือ คอลัมน์นั้นจะ
   * กลายเป็น float บน Cloudflare D1 โดยไม่มีอะไรฟ้อง และความคลาดเคลื่อนจะ
   * สะสมใน SUM เทสนี้อ่าน schema ใหม่ทุกครั้ง จึงจับได้ก่อนขึ้น production
   */
  test("schema ไม่มีคอลัมน์ Decimal เหลืออยู่เลย", () => {
    const remaining = decimalColumnsFromSchema().map(key);
    expect(remaining, "คอลัมน์เหล่านี้ต้องเป็น BigInt หน่วยสตางค์หรือหน่วยหนึ่งในหมื่น").toEqual([]);
  });

  test("บัญชีคอลัมน์ที่รอแปลงว่าง ซึ่งตรงกับ schema", () => {
    expect(MONEY_COLUMNS.map(key)).toEqual(decimalColumnsFromSchema().map(key));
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
