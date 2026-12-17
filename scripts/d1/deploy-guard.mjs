/**
 * ด่านกัน deploy ที่ข้ามการทดสอบ — wrangler รันไฟล์นี้ก่อนอัปโหลดทุกครั้ง (build.command ใน wrangler.jsonc)
 *
 * ผ่านเฉพาะเมื่อมาจาก npm run cf:deploy (scripts/d1/deploy.mjs) หรือ d1:go-live ซึ่งตั้ง DEPLOY_TESTS_PASSED
 * wrangler dev/preview ไม่ได้ขึ้นเว็บจริงจึงปล่อยผ่าน · wrangler rollback ไม่ผ่านด่านนี้ ย้อนกลับได้เสมอ
 */
if (process.env.WRANGLER_COMMAND !== "dev" && process.env.DEPLOY_TESTS_PASSED !== "1") {
  console.error("✗ ไม่ให้ deploy โดยไม่ทดสอบ ใช้ npm run cf:deploy แทน");
  process.exit(1);
}
