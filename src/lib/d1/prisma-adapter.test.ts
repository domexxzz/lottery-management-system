import { describe, expect, test } from "vitest";
import { collapseLongInLists } from "./prisma-adapter";

type Query = Parameters<typeof collapseLongInLists>[0];
const text = { scalarType: "string", arity: "scalar" } as const;
const ids = (count: number, prefix = "id") => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
const marks = (count: number) => Array.from({ length: count }, () => "?").join(",");
const query = (sql: string, args: unknown[], argTypes: Query["argTypes"] = args.map(() => text)): Query => ({ sql, args, argTypes });

describe("collapseLongInLists", () => {
  test("ไม่เกินเพดานส่งต่อตัวเดิม", () => {
    const input = query(`SELECT * FROM t WHERE id IN (${marks(98)})`, ids(98));
    expect(collapseLongInLists(input)).toBe(input);
  });

  test("IN ยาวเหลือพารามิเตอร์เดียว ตัวอื่นยังเรียงถูกตำแหน่ง", () => {
    const list = ids(500);
    const result = collapseLongInLists(query(`SELECT * FROM t WHERE org = ? AND id IN (${marks(500)}) AND s <> ? LIMIT ?`, ["org", ...list, "DRAFT", 5]));
    expect(result.sql).toBe('SELECT * FROM t WHERE org = ? AND id IN (SELECT "value" FROM json_each(?)) AND s <> ? LIMIT ?');
    expect(result.args).toEqual(["org", JSON.stringify(list), "DRAFT", 5]);
    expect(result.argTypes).toHaveLength(4);
  });

  test("สองรายการในคำสั่งเดียว NOT IN และ ? แบบมีเลขลำดับ", () => {
    const a = ids(60, "a");
    const b = ids(60, "b");
    const numbered = (start: number) => a.map((_, index) => `?${start + index}`).join(", ");
    const result = collapseLongInLists(query(`x IN (${numbered(1)}) OR y NOT IN (${numbered(61)}) AND z = ?121`, [...a, ...b, "z"]));
    expect(result.sql).toBe('x IN (SELECT "value" FROM json_each(?)) OR y NOT IN (SELECT "value" FROM json_each(?)) AND z = ?');
    expect(result.args).toEqual([JSON.stringify(a), JSON.stringify(b), "z"]);
  });

  test("ไม่แตะ ? ในข้อความ ชื่อ และคอมเมนต์ และค่าที่มีเครื่องหมายคำพูดไม่หลุดเข้า SQL", () => {
    const list = [...ids(120), `'); DROP TABLE t; --"`];
    const result = collapseLongInLists(query(`SELECT '?', "a?" -- IN (?, ?)\n/* ? */ FROM t WHERE id IN (${marks(121)}) AND n = ?`, [...list, "n"]));
    expect(result.sql).toBe(`SELECT '?', "a?" -- IN (?, ?)\n/* ? */ FROM t WHERE id IN (SELECT "value" FROM json_each(?)) AND n = ?`);
    expect(JSON.parse(String(result.args[0]))).toEqual(list);
    expect(result.args[1]).toBe("n");
  });

  test("ชนิดที่ JSON เก็บไม่ตรง (วันที่ null) ไม่ยุบ", () => {
    const dates = ids(100).map(() => "2026-12-17T00:00:00.000Z");
    const asDates = collapseLongInLists(query(`d IN (${marks(100)})`, dates, dates.map(() => ({ scalarType: "datetime", arity: "scalar" } as const))));
    expect(asDates.args).toEqual(dates);
    const withNull = [...ids(100), null];
    expect(collapseLongInLists(query(`d IN (${marks(101)})`, withNull)).args).toEqual(withNull);
  });
});
