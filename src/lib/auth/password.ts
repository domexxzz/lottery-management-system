import { argon2Verify, argon2id } from "hash-wasm";

/**
 * แฮชรหัสผ่านด้วย Argon2id แบบ WebAssembly
 *
 * เดิมใช้ @node-rs/argon2 ซึ่งเป็น native binary (.node) รันได้เฉพาะบน Node
 * Cloudflare Workers โหลด native addon ไม่ได้ จึงเปลี่ยนมาใช้ตัวที่เป็น WASM ล้วน
 *
 * สิ่งที่พิสูจน์แล้วก่อนเปลี่ยน และห้ามทำพัง
 *   1. แฮชเดิมที่ native สร้างไว้ ตัวนี้ตรวจผ่าน — ไม่มีใครต้องตั้งรหัสใหม่
 *   2. แฮชที่ตัวนี้สร้าง native ตรวจผ่านเช่นกัน — ย้อนกลับได้ถ้าจำเป็น
 * ทั้งสองข้อเป็นไปได้เพราะ Argon2 เป็นมาตรฐาน และสตริงที่เก็บเป็นรูปแบบ PHC
 * ($argon2id$v=19$m=...,t=...,p=...$salt$hash) ซึ่งพกพารามิเตอร์ไว้ในตัวเอง
 * การตรวจจึงอ่านพารามิเตอร์จากสตริง ไม่ได้ใช้ค่าที่ตั้งไว้ด้านล่าง
 *
 * ค่าใช้จ่าย: verify ใช้เวลาราว 32 ms บนเครื่องพัฒนา ซึ่งเกินโควตา CPU 10 ms
 * ของ Workers แผนฟรี การขึ้น Workers จึงต้องใช้แผนเสียเงินเท่านั้น
 */

/** พารามิเตอร์ตามคำแนะนำ OWASP สำหรับ Argon2id */
const MEMORY_COST = 19456;
const TIME_COST = 2;
const PARALLELISM = 1;
const HASH_LENGTH = 32;
const SALT_BYTES = 16;

const MIN_PASSWORD_LENGTH = 10;

export async function hashPassword(plain: string): Promise<string> {
  /*
   * สุ่ม salt เองเพราะ hash-wasm ไม่สุ่มให้เหมือน @node-rs/argon2
   *
   * ใช้ crypto.getRandomValues ซึ่งเป็น Web Crypto มีทั้งบน Node และ Workers
   * ไม่ใช่ node:crypto เพื่อให้โมดูลนี้ไม่ผูกกับ runtime ใดรันไทม์หนึ่ง
   */
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);

  return argon2id({
    password: plain,
    salt,
    parallelism: PARALLELISM,
    iterations: TIME_COST,
    memorySize: MEMORY_COST,
    hashLength: HASH_LENGTH,
    outputType: "encoded",
  });
}

export async function verifyPassword(storedHash: string, plain: string): Promise<boolean> {
  try {
    return await argon2Verify({ password: plain, hash: storedHash });
  } catch {
    // hash เสียรูปหรือ algorithm ไม่ตรง — ถือว่าไม่ผ่าน ไม่โยน error ออกไป
    return false;
  }
}

export function validatePasswordStrength(plain: string): string | null {
  if (plain.length < MIN_PASSWORD_LENGTH) {
    return `รหัสผ่านต้องยาวอย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร`;
  }
  if (!/[a-zA-Z]/.test(plain) || !/[0-9]/.test(plain)) {
    return "รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลข";
  }
  return null;
}
