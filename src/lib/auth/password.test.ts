import { describe, expect, test } from "vitest";
import { hashPassword, validatePasswordStrength, verifyPassword } from "./password";

/**
 * แฮชรหัสผ่าน
 *
 * ข้อที่สำคัญที่สุดคือแฮชเดิมที่ @node-rs/argon2 สร้างไว้ก่อนย้ายมาใช้ WASM
 * ต้องยังตรวจผ่าน ถ้าข้อนี้พังแปลว่าทุกคนในระบบ login ไม่ได้พร้อมกัน
 */

/** แฮชจริงของ "TestPassword123" ที่ @node-rs/argon2 สร้างด้วยพารามิเตอร์ของระบบ */
const NATIVE_HASH = "$argon2id$v=19$m=19456,t=2,p=1$pUPrWS8kdWUBrvm5ENDQxw$CJ/Jt5N5lPMu9zoRpWCrTIDLpwox8CpfgQ6yKTShIKU";

describe("ความเข้ากันได้กับแฮชเดิม", () => {
  test("แฮชที่ native library เดิมสร้างไว้ ยังตรวจผ่าน", async () => {
    expect(await verifyPassword(NATIVE_HASH, "TestPassword123")).toBe(true);
  });

  test("รหัสผิดกับแฮชเดิมยังไม่ผ่าน", async () => {
    expect(await verifyPassword(NATIVE_HASH, "WrongPassword")).toBe(false);
  });
});

describe("แฮชและตรวจรหัสผ่าน", () => {
  test("แฮชแล้วตรวจกลับได้ และได้รูปแบบ PHC ของ argon2id", async () => {
    const hash = await hashPassword("SomePassword99");
    expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    expect(await verifyPassword(hash, "SomePassword99")).toBe(true);
    expect(await verifyPassword(hash, "SomePassword98")).toBe(false);
  });

  test("รหัสเดียวกันได้แฮชคนละค่า เพราะ salt สุ่มใหม่ทุกครั้ง", async () => {
    const [a, b] = await Promise.all([hashPassword("SamePassword1"), hashPassword("SamePassword1")]);
    expect(a).not.toBe(b);
    expect(await verifyPassword(a, "SamePassword1")).toBe(true);
    expect(await verifyPassword(b, "SamePassword1")).toBe(true);
  });

  test("แฮชเสียรูปคืน false ไม่โยน error", async () => {
    expect(await verifyPassword("ไม่ใช่แฮช", "อะไรก็ได้")).toBe(false);
    expect(await verifyPassword("", "อะไรก็ได้")).toBe(false);
  });

  test("รองรับอักขระไทยและอักขระพิเศษ", async () => {
    const hash = await hashPassword("รหัสผ่าน123!@#");
    expect(await verifyPassword(hash, "รหัสผ่าน123!@#")).toBe(true);
  });
});

describe("ความแข็งแรงของรหัสผ่าน", () => {
  test("สั้นเกินไปหรือขาดตัวเลข/ตัวอักษรถูกปฏิเสธ", () => {
    expect(validatePasswordStrength("ab1")).toContain("อย่างน้อย");
    expect(validatePasswordStrength("abcdefghijk")).toContain("ตัวอักษรและตัวเลข");
    expect(validatePasswordStrength("12345678901")).toContain("ตัวอักษรและตัวเลข");
    expect(validatePasswordStrength("abcdefgh123")).toBeNull();
  });
});
