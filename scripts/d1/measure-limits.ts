/**
 * วัดการใช้งาน D1 ของงวดขนาดจริงเทียบกับขีดจำกัดของ D1 (Phase 5)
 *
 * รันโค้ดแอปจริงบน D1 ของ Miniflare (ในหน่วยความจำ ไม่แตะ Cloudflare) กับงวดขนาดจริง
 * (ค่าเริ่มต้นเท่าข้อมูล benchmark: 60 Agent × 15 บิล × 15 รายการ ≈ 900 บิล 13,500 รายการต่องวด)
 * ห่อ binding ของ D1 เพื่อบันทึกทุกคำสั่งที่แอปส่งจริง แล้วสรุปค่าสูงสุดต่อการกระทำหนึ่งครั้ง
 *
 * ขีดจำกัดที่เทียบ (developers.cloudflare.com/d1/platform/limits ดึงเมื่อ 2026-11-30)
 *   ความยาว SQL ต่อคำสั่ง 100,000 ไบต์ · พารามิเตอร์ต่อคำสั่ง 100 · เวลาต่อคำสั่ง 30 วินาที
 *   ผลลัพธ์ต่อคำสั่ง 50 MB · ขนาดแถว 2 MB · คิวรีต่อการเรียก Worker หนึ่งครั้ง 50 (Free) / 1,000 (Paid)
 *   batch() หนึ่งครั้งนับเป็นหนึ่งคิวรีของเพดานต่อการเรียก Worker
 *
 * วิธีรัน: npm run d1:schema (ครั้งแรก) แล้ว npm run d1:measure
 *   ปรับขนาดด้วย MEASURE_AGENTS MEASURE_BILLS MEASURE_ITEMS
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const AGENTS = Number(process.env.MEASURE_AGENTS ?? 60);
const BILLS_PER_AGENT = Number(process.env.MEASURE_BILLS ?? 15);
const ITEMS_PER_BILL = Number(process.env.MEASURE_ITEMS ?? 15);

const LIMITS = { sqlBytes: 100_000, params: 100, durationMs: 30_000, resultBytes: 50_000_000, queriesFree: 50, queriesPaid: 1_000 };

type Stat = { queries: number; statements: number; maxBatch: number; maxSqlBytes: number; maxParams: number; maxResultBytes: number; maxDurationMs: number; totalMs: number; calls: number };
const stats = new Map<string, Stat>();
/** MEASURE_TRACE=<ส่วนของชื่อการกระทำ> นับจำนวนครั้งของแต่ละรูป SQL ใช้หาว่าคิวรีไหนซ้ำ */
const traces = new Map<string, number>();
let current = "(setup)";
const stat = () => {
  let value = stats.get(current);
  if (!value) stats.set(current, (value = { queries: 0, statements: 0, maxBatch: 0, maxSqlBytes: 0, maxParams: 0, maxResultBytes: 0, maxDurationMs: 0, totalMs: 0, calls: 0 }));
  return value;
};

/** ห่อ D1Database: นับทุก round trip (all/run/raw/first/batch) และขนาดของทุกคำสั่ง */
function instrument(db: Record<string, unknown>): unknown {
  const statementInfo = new WeakMap<object, { sql: string; params: number }>();
  const wrapStatement = (real: Record<string, unknown>, sql: string, params: number): unknown => {
    const proxy: object = new Proxy(real, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "bind") return (...args: unknown[]) => wrapStatement((value as (...a: unknown[]) => Record<string, unknown>).apply(target, args), sql, args.length);
        if (["all", "run", "raw", "first"].includes(String(property))) {
          return async (...args: unknown[]) => {
            const started = performance.now();
            const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            record([{ sql, params }], performance.now() - started, result);
            return result;
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
    statementInfo.set(proxy, { sql, params });
    return proxy;
  };
  const record = (statements: { sql: string; params: number }[], ms: number, result: unknown) => {
    const s = stat();
    if (process.env.MEASURE_TRACE && current.includes(process.env.MEASURE_TRACE)) {
      const shape = statements.length > 1 ? `batch(${statements.length})` : statements[0]!.sql.replace(/\s+/g, " ").slice(0, 110);
      traces.set(shape, (traces.get(shape) ?? 0) + 1);
    }
    s.queries += 1;
    s.statements += statements.length;
    s.maxBatch = Math.max(s.maxBatch, statements.length);
    for (const statement of statements) {
      s.maxSqlBytes = Math.max(s.maxSqlBytes, Buffer.byteLength(statement.sql));
      s.maxParams = Math.max(s.maxParams, statement.params);
    }
    s.maxResultBytes = Math.max(s.maxResultBytes, Buffer.byteLength(JSON.stringify(result ?? null)));
    s.maxDurationMs = Math.max(s.maxDurationMs, ms);
    s.totalMs += ms;
  };
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "prepare") return (sql: string) => wrapStatement((value as (q: string) => Record<string, unknown>).call(target, sql), sql, 0);
      if (property === "batch") {
        return async (statements: object[]) => {
          const infos = statements.map((statement) => statementInfo.get(statement) ?? { sql: "(ไม่รู้จัก)", params: 0 });
          const started = performance.now();
          const result = await (value as (s: object[]) => Promise<unknown>).call(target, statements);
          record(infos, performance.now() - started, result);
          return result;
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function measure<T>(label: string, run: () => Promise<T>): Promise<T> {
  const previous = current;
  current = label;
  stat().calls += 1;
  try {
    return await run();
  } finally {
    current = previous;
  }
}

async function main() {
  if (process.env.SQL_DIALECT !== "sqlite") {
    const run = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, SQL_DIALECT: "sqlite" } });
    process.exitCode = run.status ?? 1;
    return;
  }
  const { convertV4MiniflareOptions, Miniflare } = await import("miniflare");
  const { applyD1Migration } = await import("../../src/lib/d1/copy");
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response('ok'); } }", d1Databases: { DB: "measure" } }));
  try {
    const raw = (await mf.getD1Database("DB")) as unknown as Record<string, unknown>;
    await applyD1Migration(raw as never, readFileSync(join(ROOT, "prisma", "d1", "migrations", "0001_init.sql"), "utf8"));
    const db = instrument(raw);
    (globalThis as Record<symbol, unknown>)[Symbol.for("__cloudflare-context__")] = { env: { DB: db }, ctx: {} };

    const { prisma } = await import("../../src/lib/db");
    const { createFixtures } = await import("../../src/test/fixtures");
    const { placeBill } = await import("../../src/lib/bills/service");
    const { lockDrawManually } = await import("../../src/lib/draws/service");
    const { enterResult, approveResult } = await import("../../src/lib/results/service");
    const { calculateSettlement, approveSettlement } = await import("../../src/lib/settlement/service");
    const { exposureSummary, listExposure } = await import("../../src/lib/draws/number-exposure");

    const f = await createFixtures();
    // ไม่จำกัดเพดานต่อเลข งวดจริงขนาดนี้มีเลขเต็มบ้าง แต่การวัดต้องการให้ทุกบิลยืนยันผ่าน
    await prisma.draw.update({ where: { id: f.draw.id }, data: { numberCap: null } });
    const agents = [{ actor: f.actors.AGENT1 }, { actor: f.actors.AGENT2 }];
    for (let index = agents.length; index < AGENTS; index += 1) {
      const user = await prisma.user.create({ data: { organizationId: f.org.id, login: `m${index}`, displayName: `ตัวแทน ${index}`, passwordHash: "x", role: "AGENT" } });
      const agent = await prisma.agent.create({ data: { organizationId: f.org.id, code: `M${String(index).padStart(3, "0")}`, name: `ตัวแทน ${index}`, commissionRate: 250000n, userId: user.id } });
      agents.push({ actor: { ...f.actors.AGENT1, userId: user.id, displayName: user.displayName, agentId: agent.id } });
    }

    const prizeTypes = [f.prizeTypes.threeTop.id, f.prizeTypes.threeTod.id, f.prizeTypes.runTop.id];
    let seed = 12345;
    const random = (max: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % max);
    const started = Date.now();
    for (const { actor } of agents) {
      for (let bill = 0; bill < BILLS_PER_AGENT; bill += 1) {
        const items = Array.from({ length: ITEMS_PER_BILL }, (_, index) => {
          const prizeTypeId = prizeTypes[index % prizeTypes.length]!;
          const number = prizeTypeId === f.prizeTypes.runTop.id ? String(random(10)) : String(random(1000)).padStart(3, "0");
          return { prizeTypeId, number, stake: String(5 + random(50)) };
        });
        // รายการคีย์ซ้ำในบิลเดียวรวมกันไม่ได้ ใช้เลขไม่ซ้ำต่อประเภท (โต๊ดเทียบแบบเรียงหลัก 040 = 004)
        const keyOf = (item: { prizeTypeId: string; number: string }) => (item.prizeTypeId === f.prizeTypes.threeTod.id ? [...item.number].sort().join("") : item.number);
        const unique = [...new Map(items.map((item) => [`${item.prizeTypeId}:${keyOf(item)}`, item])).values()];
        await measure("ยืนยันบิล (placeBill)", () => placeBill(actor, { drawId: f.draw.id, title: `ลูกค้า ${random(400)}`, items: unique }));
      }
    }
    const placedSeconds = Math.round((Date.now() - started) / 1000);
    const [bills, items] = await Promise.all([prisma.bill.count({ where: { drawId: f.draw.id } }), prisma.billItem.count()]);

    await measure("สรุปยอดต่อเลข (exposureSummary)", () => exposureSummary(prisma, { organizationId: f.org.id, drawId: f.draw.id, cap: 200000n }));
    await measure("หน้ายอดต่อเลข (listExposure หน้าแรก)", () => listExposure(prisma, { organizationId: f.org.id, drawId: f.draw.id, cap: 200000n }, { pageSize: 200 }));
    await measure("ปิดงวด (lockDrawManually)", () => lockDrawManually(f.actors.ADMIN, f.draw.id));
    for (const [prizeTypeId, value] of [[prizeTypes[0]!, "123"], [prizeTypes[1]!, "321"], [prizeTypes[2]!, "123"]] as const) {
      await measure("ลงผล (enterResult)", () => enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId, value }));
    }
    for (const draft of await prisma.result.findMany({ where: { drawId: f.draw.id, status: "DRAFT" } })) {
      await measure("อนุมัติผล (approveResult)", () => approveResult(f.actors.OWNER, draft.id));
    }
    await measure("คำนวณ Settlement (calculateSettlement)", () => calculateSettlement(f.actors.ADMIN, f.draw.id));
    await measure("ปิดบัญชี (approveSettlement)", () => approveSettlement(f.actors.OWNER, f.draw.id));
    const winners = await prisma.billItem.count({ where: { isWinner: true } });

    console.log(`\nงวดขนาด: ${agents.length} Agent · ${bills.toLocaleString("en-US")} บิล · ${items.toLocaleString("en-US")} รายการ · ถูกรางวัล ${winners} รายการ (ยืนยันทั้งหมดใน ${placedSeconds} วินาที)\n`);
    const rows = [...stats.entries()].filter(([label]) => label !== "(setup)");
    const fail: string[] = [];
    console.log("การกระทำ | ครั้ง | คิวรีต่อครั้งสูงสุด* | คำสั่งต่อ batch สูงสุด | SQL ต่อคำสั่งสูงสุด (ไบต์) | พารามิเตอร์สูงสุด | ผลลัพธ์สูงสุด (ไบต์) | เวลาต่อคิวรีสูงสุด (ms)");
    for (const [label, s] of rows) {
      const perCall = Math.ceil(s.queries / s.calls);
      console.log(`${label} | ${s.calls} | ${perCall} | ${s.maxBatch} | ${s.maxSqlBytes.toLocaleString("en-US")} | ${s.maxParams} | ${s.maxResultBytes.toLocaleString("en-US")} | ${Math.round(s.maxDurationMs)}`);
      if (s.maxSqlBytes > LIMITS.sqlBytes) fail.push(`${label}: SQL ${s.maxSqlBytes} ไบต์ เกิน ${LIMITS.sqlBytes}`);
      if (s.maxParams > LIMITS.params) fail.push(`${label}: พารามิเตอร์ ${s.maxParams} เกิน ${LIMITS.params}`);
      if (s.maxResultBytes > LIMITS.resultBytes) fail.push(`${label}: ผลลัพธ์ ${s.maxResultBytes} ไบต์ เกิน ${LIMITS.resultBytes}`);
      if (s.maxDurationMs > LIMITS.durationMs) fail.push(`${label}: คิวรีนาน ${Math.round(s.maxDurationMs)} ms เกิน ${LIMITS.durationMs}`);
      if (perCall > LIMITS.queriesPaid) fail.push(`${label}: ${perCall} คิวรีต่อการเรียก เกินเพดาน Paid ${LIMITS.queriesPaid}`);
      else if (perCall > LIMITS.queriesFree) console.log(`   ⚠ ${label}: ${perCall} คิวรีต่อการเรียก เกินเพดาน Free (${LIMITS.queriesFree}) ต้องใช้ Workers Paid`);
    }
    if (traces.size > 0) {
      console.log(`\nรูป SQL ของ ${process.env.MEASURE_TRACE}:`);
      for (const [shape, n] of [...traces.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)} × ${shape}`);
    }
    console.log("\n* ค่าเฉลี่ยปัดขึ้นต่อการเรียกหนึ่งครั้ง (นับ round trip: batch หนึ่งก้อนนับหนึ่งตามกติกาของ D1) ไม่รวมการอ่านของ middleware/หน้าเว็บ");
    console.log("  เวลาเป็นของ D1 ในเครื่อง (Miniflare) ใช้ดูสัดส่วน ไม่ใช่เวลาบน D1 จริง");
    if (fail.length > 0) {
      console.log(`\n✗ เกินขีดจำกัด ${fail.length} ข้อ`);
      for (const line of fail) console.log(`  ${line}`);
      process.exitCode = 1;
    } else {
      console.log("\n✓ ทุกคำสั่งอยู่ในขีดจำกัดของ D1");
    }
    await prisma.$disconnect();
  } finally {
    await mf.dispose();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
