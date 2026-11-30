/**
 * ใส่ข้อมูลทดสอบลง D1 ในเครื่องของ env "d1" (.wrangler/state) สำหรับ npm run cf:preview:d1
 *
 * เขียนด้วยโค้ดแอปจริง (SQL_DIALECT=sqlite) จึงทดสอบเส้นทางเขียนบน D1 ไปด้วย:
 * ข้อมูลตั้งต้นของชุดเทส บิลยืนยันหลายใบ บิลร่าง ปิดงวด ลงผล คำนวณและปิดบัญชี Settlement
 *
 * ล้างทุกตารางของ D1 ในเครื่องก่อน ใช้ได้เฉพาะ D1 ในเครื่องเท่านั้น (openD1Target("local")) ไม่มีโหมด remote
 * รหัสผ่านของบัญชี owner สุ่มใหม่ทุกครั้งและเขียนไว้ที่ .wrangler/preview-login.txt (ไม่อยู่ใน git)
 * ไม่ใช่รหัสผ่านจริงของใคร ใช้เข้า preview ในเครื่องเท่านั้น
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

async function main() {
  if (process.env.SQL_DIALECT !== "sqlite") {
    const run = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SQL_DIALECT: "sqlite" } });
    process.exitCode = run.status ?? 1;
    return;
  }
  const { openD1Target } = await import("./target");
  const target = await openD1Target("local");
  try {
    const db = target.db;
    const { results } = await db.prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" NOT LIKE '_cf_%' AND "name" <> 'd1_migrations'`).all();
    await db.batch([db.prepare("PRAGMA defer_foreign_keys = on"), ...results.map((row) => db.prepare(`DELETE FROM "${String(row.name).replaceAll('"', '""')}"`))]);
    (globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")] = { env: { DB: db }, ctx: {} };

    const { prisma } = await import("../../src/lib/db");
    const { createFixtures } = await import("../../src/test/fixtures");
    const { hashPassword } = await import("../../src/lib/auth/password");
    const { createDraftBill, placeBill } = await import("../../src/lib/bills/service");
    const { lockDrawManually } = await import("../../src/lib/draws/service");
    const { enterResult } = await import("../../src/lib/results/service");
    const { calculateSettlement, approveSettlement } = await import("../../src/lib/settlement/service");

    const f = await createFixtures();
    const password = randomBytes(12).toString("base64url");
    await prisma.user.update({ where: { id: f.users.owner.id }, data: { passwordHash: await hashPassword(password), mustChangePassword: false } });

    const top = f.prizeTypes.threeTop.id;
    const tod = f.prizeTypes.threeTod.id;
    const run = f.prizeTypes.runTop.id;
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "สมชาย", items: [{ prizeTypeId: top, number: "123", stake: "100" }, { prizeTypeId: tod, number: "321", stake: "50.50" }] });
    await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "สมหญิง", items: [{ prizeTypeId: top, number: "456", stake: "20" }, { prizeTypeId: run, number: "1", stake: "10" }] });
    await placeBill(f.actors.AGENT2, { drawId: f.draw.id, title: "Somchai", items: [{ prizeTypeId: top, number: "123", stake: "15.25" }] });
    await createDraftBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ร่างค้าง" });
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    for (const [prizeTypeId, value] of [[top, "123"], [tod, "999"], [run, "123"]] as const) await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId, value });
    await calculateSettlement(f.actors.ADMIN, f.draw.id);
    await approveSettlement(f.actors.OWNER, f.draw.id);

    const file = join(__dirname, "..", "..", ".wrangler", "preview-login.txt");
    writeFileSync(file, `login: ${f.users.owner.login}\npassword: ${password}\n`);
    const [bills, settlements] = await Promise.all([prisma.bill.count(), prisma.settlement.count()]);
    console.log(`ใส่ข้อมูลลง ${target.label}: บิล ${bills} ใบ · Settlement ${settlements} รายการ · บัญชี owner อยู่ใน ${file}`);
    await prisma.$disconnect();
  } finally {
    await target.dispose();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
