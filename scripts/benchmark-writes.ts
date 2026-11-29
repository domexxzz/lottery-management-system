import "dotenv/config";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * วัดเส้นทางเขียนเงินบนข้อมูลปริมาณจริง (Phase 4: large dataset performance)
 *
 * benchmark-queries วัดแค่การอ่าน สคริปต์นี้วัดสิ่งที่ D1 จะต้องรับจริง:
 *   - เวลาต่อการยืนยันบิลแบบ batch เมื่องวดมีบิลและยอดต่อเลขจำนวนมาก (ทีละใบและพร้อมกัน)
 *   - ขนาดของแต่ละ batch: จำนวนคำสั่ง พารามิเตอร์สูงสุดต่อคำสั่ง ความยาว SQL
 *     เพราะ D1 จำกัดสิ่งเหล่านี้ (ยืนยันตัวเลขจริงใน Phase 5) และเกินเพดานคือพังทั้งธุรกรรม
 *   - ลบบิล ปิดงวด กรอกผล คำนวณ settlement ของงวดใหญ่
 *   - ความถูกต้องที่ปริมาณนี้: ยอดต่อเลขต้องตรงกับรายการจริงทุกเลข (reconcile ว่าง)
 *
 * ต้องรัน npm run benchmark:seed ก่อน (ใช้องค์กร ตัวแทน และประเภทรางวัลของข้อมูลชุดนั้น)
 * ทุกรอบสร้างงวดใหม่ของตัวเอง จึงรันซ้ำได้โดยไม่ต้อง seed ใหม่
 *
 * ความปลอดภัย: เขียนเฉพาะ schema ที่ขึ้นต้นด้วย benchmark เหมือน benchmark-seed
 * และบังคับไม่ใช้หลักฐาน/ที่เก็บไฟล์ภายนอก
 */

const BENCHMARK_URL = process.env.BENCHMARK_DATABASE_URL
  ?? "postgresql://lottery:lottery_dev_only@127.0.0.1:5433/lottery?schema=benchmark";
const schema = new URL(BENCHMARK_URL).searchParams.get("schema");
if (!schema?.startsWith("benchmark")) throw new Error("BENCHMARK_DATABASE_URL ต้องใช้ schema ที่ขึ้นต้นด้วย benchmark เท่านั้น");
if (BENCHMARK_URL === process.env.DATABASE_URL) throw new Error("BENCHMARK_DATABASE_URL ต้องไม่ซ้ำกับ DATABASE_URL");
process.env.DATABASE_URL = BENCHMARK_URL;
// ไม่แตะที่เก็บไฟล์และไม่บังคับหลักฐาน เหมือนค่าเริ่มต้นของ integration test
process.env.BILL_ORDER_EVIDENCE_REQUIRED = "false";
process.env.BILL_PAYMENT_EVIDENCE_REQUIRED = "false";
process.env.STORAGE_PROVIDER = "minio";
process.env.STORAGE_ENDPOINT = "http://127.0.0.1:9000";
process.env.STORAGE_FORCE_PATH_STYLE = "true";

const BILLS = Number(process.env.BENCH_WRITE_BILLS ?? 600);
const ITEMS = Number(process.env.BENCH_WRITE_ITEMS ?? 15);
const WAVE = Number(process.env.BENCH_WRITE_WAVE ?? 20);
const STATS_PATH = join(tmpdir(), `batch-stats-${process.pid}.jsonl`);
process.env.BATCH_STATS_PATH = STATS_PATH;

/** เพดานของ D1 ที่ใช้ตัดสิน (ตามเอกสาร limits ของ D1 — ยืนยันอีกครั้งตอน Phase 5) */
const D1_MAX_PARAMS = 100;
const D1_MAX_SQL_BYTES = 100_000;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;
}

type Row = { step: string; count: number; total: number; p50: number; p95: number; max: number; note?: string };
const rows: Row[] = [];

async function timed<T>(step: string, runs: (() => Promise<T>)[], options: { concurrency?: number; note?: string } = {}) {
  const latencies: number[] = [];
  const results: PromiseSettledResult<T>[] = [];
  const started = performance.now();
  const concurrency = options.concurrency ?? 1;
  for (let index = 0; index < runs.length; index += concurrency) {
    const wave = runs.slice(index, index + concurrency).map(async (run) => {
      const begin = performance.now();
      try {
        return await run();
      } finally {
        latencies.push(performance.now() - begin);
      }
    });
    results.push(...(await Promise.allSettled(wave)));
  }
  const total = performance.now() - started;
  latencies.sort((a, b) => a - b);
  const failed = results.filter((result) => result.status === "rejected");
  rows.push({
    step,
    count: runs.length,
    total,
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    max: latencies[latencies.length - 1] ?? 0,
    note: [options.note, failed.length > 0 ? `ล้ม ${failed.length}` : ""].filter(Boolean).join(" · ") || undefined,
  });
  process.stdout.write(`  ${step} … ${Math.round(total)} ms${failed.length > 0 ? ` (ล้ม ${failed.length})` : ""}\n`);
  const first = failed[0];
  if (first?.status === "rejected") {
    const reason = first.reason as unknown;
    process.stdout.write(`    ตัวอย่างที่ล้ม: ${reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason)}\n`);
  }
  return results;
}

async function main() {
  const { prisma } = await import("@/lib/db");
  const bills = await import("@/lib/bills/service");
  const draws = await import("@/lib/draws/service");
  const results = await import("@/lib/results/service");
  const settlement = await import("@/lib/settlement/service");
  const { reconcileNumberUsage } = await import("@/lib/draws/number-usage");
  const { listExposure } = await import("@/lib/draws/number-exposure");
  const { toSatang } = await import("@/lib/money");
  const { BillItemsRejectedError } = await import("@/lib/errors");
  const { normalizedNumber } = await import("@/lib/bills/betting");

  const org = await prisma.organization.findFirst({ where: { name: "เบนช์มาร์ก" }, select: { id: true } });
  if (!org) throw new Error("ไม่พบข้อมูลเบนช์มาร์ก — รัน npm run benchmark:seed ก่อน");
  const owner = await prisma.user.findFirstOrThrow({ where: { organizationId: org.id, role: "OWNER" } });
  const agents = (await prisma.agent.findMany({ where: { organizationId: org.id, userId: { not: null } }, select: { userId: true }, orderBy: { code: "asc" } }))
    .map((agent) => agent.userId!);
  const prizeTypes = await prisma.prizeType.findMany({ where: { organizationId: org.id, isActive: true }, orderBy: { code: "asc" } });
  const actor = {
    userId: owner.id, organizationId: org.id, role: owner.role, displayName: owner.displayName,
    agentId: null, mustChangePassword: false, requestId: "benchmark-writes", ipAddress: undefined,
  };

  const now = Date.now();
  const draw = await prisma.draw.create({
    data: {
      organizationId: org.id,
      name: `เบนช์มาร์กเขียน ${new Date(now).toISOString()}`,
      opensAt: new Date(now - 3_600_000),
      cutoffAt: new Date(now + 6 * 3_600_000),
      status: "OPEN",
      // เพดานต่ำพอให้บางเลขเต็มจริง จึงวัดเส้นทาง constraint ด้วย ไม่ใช่แค่เส้นทางปกติ
      numberCap: toSatang("3000"),
    },
  });
  const existing = await prisma.billItem.count({ where: { organizationId: org.id } });
  console.log(`schema ${schema} · งวดใหม่ ${draw.id} · บิล ${BILLS} × ${ITEMS} รายการ · ข้อมูลเดิมในองค์กร ${existing.toLocaleString("en-US")} รายการ\n`);

  const random = seededRandom(20261129);
  // เลขไม่ซ้ำกันในบิลเดียว (รวมเลขโต๊ดที่สลับหลักแล้วเป็นเลขเดียวกัน) เพราะระบบปฏิเสธรายการซ้ำ
  const itemsFor = () => {
    const seen = new Set<string>();
    const items: { prizeTypeId: string; number: string; stake: string }[] = [];
    while (items.length < ITEMS) {
      const type = prizeTypes[Math.floor(random() * prizeTypes.length)]!;
      const number = String(Math.floor(random() * 10 ** type.digits)).padStart(type.digits, "0");
      const key = `${type.id}:${normalizedNumber(number, type.matchRule)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ prizeTypeId: type.id, number, stake: String(Math.floor(random() * 50 + 1) * 10) });
    }
    return items;
  };

  const draftIds: string[] = [];
  await timed("สร้างบิลร่าง + ใส่รายการ", Array.from({ length: BILLS }, (_, index) => async () => {
    // Owner ระบุผู้รับบิลด้วยบัญชีผู้ใช้ของ Agent เหมือนหน้าสร้างบิลจริง
    const representativeUserId = agents[index % agents.length]!;
    const { billId } = await bills.createDraftBill(actor, { drawId: draw.id, title: `ลูกค้า ${index % 200}`, representativeUserId });
    await bills.replaceDraftItems(actor, billId, itemsFor());
    draftIds.push(billId);
  }), { concurrency: 10, note: "เตรียมข้อมูล ไม่ใช่ตัวชี้วัด" });

  rmSync(STATS_PATH, { force: true });
  const half = Math.floor(draftIds.length / 2);
  const sequential = await timed("ยืนยันบิลทีละใบ (batch)", draftIds.slice(0, half).map((id) => () => bills.confirmBill(actor, id)));
  const concurrent = await timed(`ยืนยันบิลพร้อมกันครั้งละ ${WAVE}`, draftIds.slice(half).map((id) => () => bills.confirmBill(actor, id)), { concurrency: WAVE });
  const rejectedByCap = [...sequential, ...concurrent].filter((result) => result.status === "rejected"
    && result.reason instanceof BillItemsRejectedError).length;
  rows.push({ step: "ถูกปฏิเสธเพราะเลขเต็ม (คาดไว้)", count: rejectedByCap, total: 0, p50: 0, p95: 0, max: 0 });

  const confirmedIds = (await prisma.bill.findMany({ where: { drawId: draw.id, status: "CONFIRMED" }, select: { id: true } })).map((bill) => bill.id);
  await timed("ลบบิลที่ยืนยันแล้ว (batch)", confirmedIds.slice(0, Math.ceil(confirmedIds.length / 10)).map((id) => () => bills.softDeleteBillBeforeCutoff(actor, id)));

  const batchStats = (existsSync(STATS_PATH) ? readFileSync(STATS_PATH, "utf8") : "").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { statements: number; totalParams: number; maxParams: number; sqlBytes: number });

  let drift: unknown[] = [];
  await timed("reconcileNumberUsage ทั้งงวด", [async () => { drift = await reconcileNumberUsage(prisma, { drawId: draw.id }); }]);
  await timed("listExposure หน้าแรก", [() => listExposure(prisma, { drawId: draw.id, cap: draw.numberCap })], { note: "×1" });
  await timed("ปิดงวด (lockDraw)", [() => draws.lockDraw(draw.id, { actorId: owner.id, reason: "benchmark", requestId: "benchmark-writes" })]);
  await timed("กรอกผลทุกประเภท (Owner อนุมัติทันที)", [() => results.enterResultsBatch(actor, {
    drawId: draw.id,
    results: prizeTypes.map((type) => ({ prizeTypeId: type.id, value: "123456".slice(0, type.resultDigits ?? type.digits) })),
  })]);
  await timed("คำนวณ settlement ทั้งงวด (ยังเป็น interactive tx)", [() => settlement.calculateSettlement(actor, draw.id)]);

  const [itemCount, winners, settlementRows] = await Promise.all([
    prisma.billItem.count({ where: { bill: { drawId: draw.id, status: { in: ["LOCKED", "SETTLED"] } } } }),
    prisma.billItem.count({ where: { bill: { drawId: draw.id }, isWinner: true } }),
    prisma.settlement.count({ where: { drawId: draw.id } }),
  ]);

  console.log("\nผล (ms)");
  console.table(rows.map((row) => ({
    ขั้น: row.step, จำนวน: row.count, รวม: Math.round(row.total), p50: Math.round(row.p50), p95: Math.round(row.p95), สูงสุด: Math.round(row.max), หมายเหตุ: row.note ?? "",
  })));

  const worst = (key: "statements" | "totalParams" | "maxParams" | "sqlBytes") => Math.max(0, ...batchStats.map((stat) => stat[key]));
  console.log(`\nขนาด batch (${batchStats.length} batch จากยืนยัน/ลบ)`);
  console.log(`  คำสั่งต่อ batch สูงสุด ${worst("statements")} · พารามิเตอร์รวมสูงสุด ${worst("totalParams")}`);
  console.log(`  พารามิเตอร์ต่อคำสั่งสูงสุด ${worst("maxParams")} (เพดาน D1 ${D1_MAX_PARAMS})${worst("maxParams") > D1_MAX_PARAMS ? " ✗ เกิน" : " ✓"}`);
  console.log(`  ความยาว SQL ต่อ batch สูงสุด ${worst("sqlBytes").toLocaleString("en-US")} ไบต์ (เพดานต่อคำสั่งของ D1 ${D1_MAX_SQL_BYTES.toLocaleString("en-US")})`);
  console.log(`\nงวดนี้: รายการที่นับ ${itemCount.toLocaleString("en-US")} · ถูกรางวัล ${winners.toLocaleString("en-US")} · settlement ${settlementRows} แถว`);
  console.log(`  settlement แบบ batch (Phase 3) จะต้องเขียน payout อย่างน้อย ${winners.toLocaleString("en-US")} รายการ + รีเซ็ตทั้งงวด — ใช้ตัวเลขนี้ออกแบบการแบ่ง batch`);
  console.log(`\nความถูกต้อง: ยอดต่อเลขไม่ตรงกับรายการจริง ${drift.length} เลข ${drift.length === 0 ? "✓" : "✗"}`);

  rmSync(STATS_PATH, { force: true });
  await prisma.$disconnect();
  const failed = drift.length > 0 || worst("maxParams") > D1_MAX_PARAMS;
  process.exitCode = failed ? 1 : 0;
}

void main();
