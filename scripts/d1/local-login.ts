/**
 * ตั้งรหัสผ่านสุ่มให้บัญชี OWNER คนแรกใน D1 ในเครื่อง (env d1) เพื่อเข้า npm run cf:preview:d1 ดูข้อมูลที่ย้ายมา
 *
 * ใช้ได้กับ D1 ในเครื่องเท่านั้น (openD1Target("local")) ไม่มีโหมด remote · รหัสเขียนไว้ที่ .wrangler/preview-login.txt
 * (อยู่ใน .gitignore) ข้อมูลที่ย้ายมาอาจเป็นสำเนาข้อมูลจริง ไฟล์นี้และ .wrangler/state ห้ามส่งออกนอกเครื่อง
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashPassword } from "../../src/lib/auth/password";
import { encodeD1Date } from "../../src/lib/d1/batch";
import { openD1Target } from "./target";

async function main() {
  const target = await openD1Target("local");
  try {
    const owner = (await target.db.prepare(`SELECT "id", "login" FROM "users" WHERE "role" = 'OWNER' AND "deletedAt" IS NULL ORDER BY "createdAt" LIMIT 1`).all()).results[0];
    if (!owner) throw new Error("D1 ในเครื่องไม่มีบัญชี OWNER");
    const password = randomBytes(12).toString("base64url");
    await target.db.prepare(`UPDATE "users" SET "passwordHash" = ?, "mustChangePassword" = 0, "status" = 'ACTIVE', "updatedAt" = ? WHERE "id" = ?`)
      .bind(await hashPassword(password), encodeD1Date(new Date()), owner.id).run();
    const file = join(__dirname, "..", "..", ".wrangler", "preview-login.txt");
    writeFileSync(file, `login: ${String(owner.login)}\npassword: ${password}\n`);
    console.log(`ตั้งรหัสผ่านใหม่ให้ ${String(owner.login)} ใน ${target.label} · อยู่ใน ${file}`);
  } finally {
    await target.dispose();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
