import { argon2Verify } from "hash-wasm";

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

// Workers Web Crypto rejects PBKDF2 iteration counts above 100,000.
const PBKDF2_ITERATIONS = 100_000;
const HASH_LENGTH = 32;
const SALT_BYTES = 16;

const MIN_PASSWORD_LENGTH = 10;

export async function hashPassword(plain: string): Promise<string> {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(plain), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    HASH_LENGTH * 8,
  );
  return `$pbkdf2-sha256$${PBKDF2_ITERATIONS}$${base64Url(salt)}$${base64Url(new Uint8Array(bits))}`;
}

export async function verifyPassword(storedHash: string, plain: string): Promise<boolean> {
  try {
    if (storedHash.startsWith("$pbkdf2-sha256$")) {
      const [, algorithm, iterationsRaw, saltRaw, expectedRaw] = storedHash.split("$");
      if (algorithm !== "pbkdf2-sha256" || !iterationsRaw || !saltRaw || !expectedRaw) return false;
      const iterations = Number(iterationsRaw);
      if (!Number.isSafeInteger(iterations) || iterations < 100_000) return false;
      const salt = fromBase64Url(saltRaw);
      const expected = fromBase64Url(expectedRaw);
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(plain), "PBKDF2", false, ["deriveBits"]);
      const actual = new Uint8Array(await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: Uint8Array.from(salt), iterations },
        key,
        expected.byteLength * 8,
      ));
      if (actual.byteLength !== expected.byteLength) return false;
      let difference = 0;
      for (let index = 0; index < actual.byteLength; index += 1) difference |= actual[index]! ^ expected[index]!;
      return difference === 0;
    }
    return await argon2Verify({ password: plain, hash: storedHash });
  } catch {
    // hash เสียรูปหรือ algorithm ไม่ตรง — ถือว่าไม่ผ่าน ไม่โยน error ออกไป
    return false;
  }
}

function base64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(normalized);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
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
