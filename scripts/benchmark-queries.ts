import "dotenv/config";

/**
 * วัดเวลาคิวรีของทุกหน้าที่อ่านข้อมูลหนัก บนข้อมูลปริมาณจริง
 *
 * ต้องรัน npm run benchmark:seed ก่อน ไม่งั้นวัดบนตารางว่างซึ่งไม่มีความหมาย
 *
 * อ่านตัวเลขอย่างไร
 *   วัดสามรอบแล้วรายงานค่าต่ำสุดกับค่ากลาง รอบแรกมักช้ากว่าเพราะ Postgres
 *   ยังไม่มีข้อมูลใน cache และ Prisma ยังไม่ได้ compile คิวรี ค่าต่ำสุดจึงสะท้อน
 *   "เร็วที่สุดที่คิวรีนี้ทำได้" ส่วนค่ากลางสะท้อนสิ่งที่ผู้ใช้เจอจริง
 *
 *   เกณฑ์ที่ใช้ตัดสิน: หน้าที่คนเปิดบ่อยต้องอยู่ใต้ 200 ms รายงานที่กดดูเป็น
 *   ครั้งคราวรับได้ถึง 1 วินาที เกินกว่านั้นถือว่าต้องแก้
 */

const BENCHMARK_URL = process.env.BENCHMARK_DATABASE_URL
  ?? "postgresql://lottery:lottery_dev_only@127.0.0.1:5433/lottery?schema=benchmark";

const schema = new URL(BENCHMARK_URL).searchParams.get("schema");
if (!schema?.startsWith("benchmark")) {
  throw new Error("BENCHMARK_DATABASE_URL ต้องใช้ schema ที่ขึ้นต้นด้วย benchmark เท่านั้น");
}

// ต้องตั้งก่อน import src/lib/db เพราะทั้ง client และ databaseSchema() อ่านค่านี้
process.env.DATABASE_URL = BENCHMARK_URL;

const REPETITIONS = Number(process.env.BENCHMARK_REPEATS ?? 3);
const WARN_MS = 200;
const FAIL_MS = 1000;

type Measurement = { name: string; min: number; median: number; max: number; rows: number | string };

/*
 * เคยพยายามนับจำนวนคำสั่ง SQL และความลึกของลำดับด้วยการแพตช์
 * pg.Client.prototype.query แต่ตรวจตัววัดแล้วพบว่ามันไม่อยู่ในเส้นทางจริง
 * (คิวรีที่สั่ง pg_sleep(0.3) วัดได้ 0.5 ms) ตัวเลขที่ได้จึงใช้ไม่ได้และถอดออก
 *
 * แทนที่ด้วยการวัดเวลาจริงผ่านพร็อกซีที่ใส่ค่าหน่วงเครือข่าย
 * (scripts/latency-proxy.ts) ซึ่งตรวจสอบตัวเองได้และสะท้อน production ตรง ๆ
 * รวมถึงผลของการยิงขนานด้วย Promise.all ซึ่งพิสูจน์แล้วว่าขนานจริง
 */

const measurements: Measurement[] = [];

async function measure(name: string, run: () => Promise<unknown>) {
  const times: number[] = [];
  let rows: number | string = "—";
  for (let index = 0; index < REPETITIONS; index += 1) {
    const started = performance.now();
    const result = await run();
    times.push(performance.now() - started);
    if (index === 0) rows = describe(result);
  }
  times.sort((a, b) => a - b);
  measurements.push({
    name,
    min: times[0]!,
    median: times[Math.floor(times.length / 2)]!,
    max: times[times.length - 1]!,
    rows,
  });
  process.stdout.write(`  ${name} … ${Math.round(times[0]!)} ms\n`);
}

function describe(result: unknown): number | string {
  if (Array.isArray(result)) return result.length;
  if (result && typeof result === "object") {
    const counts = Object.values(result).filter(Array.isArray).map((value) => value.length);
    if (counts.length > 0) return counts.reduce((sum, value) => sum + value, 0);
    return "object";
  }
  return "—";
}

async function main() {
  const { prisma } = await import("@/lib/db");

  const org = await prisma.organization.findFirst({ where: { name: "เบนช์มาร์ก" }, select: { id: true } });
  if (!org) throw new Error("ไม่พบข้อมูลเบนช์มาร์ก — รัน npm run benchmark:seed ก่อน");

  const [owner, agent, draws, counts] = await Promise.all([
    prisma.user.findFirstOrThrow({ where: { organizationId: org.id, role: "OWNER" }, select: { id: true, displayName: true } }),
    prisma.agent.findFirstOrThrow({ where: { organizationId: org.id }, select: { id: true, userId: true } }),
    prisma.draw.findMany({ where: { organizationId: org.id }, orderBy: { drawDate: "desc" }, select: { id: true, drawDate: true } }),
    Promise.all([prisma.bill.count(), prisma.billItem.count(), prisma.settlement.count()]),
  ]);

  console.log(`ข้อมูล: bills ${counts[0].toLocaleString("en-US")} · items ${counts[1].toLocaleString("en-US")} · settlements ${counts[2].toLocaleString("en-US")} · draws ${draws.length}`);
  console.log(`วัด ${REPETITIONS} รอบต่อคิวรี\n`);

  const actor = {
    userId: owner.id,
    organizationId: org.id,
    role: "OWNER" as const,
    displayName: owner.displayName,
    agentId: null,
    mustChangePassword: false,
    requestId: "benchmark",
    ipAddress: "127.0.0.1",
  };
  // รายงานฝั่ง Agent บังคับว่าผู้เรียกต้องเป็น Agent จึงต้องมี actor แยก
  const agentActor = { ...actor, role: "AGENT" as const, userId: agent.userId ?? owner.id, agentId: agent.id };
  const latestDraw = draws[0]!.id;
  const from = draws[draws.length - 1]!.drawDate!.toISOString().slice(0, 10);
  const to = draws[0]!.drawDate!.toISOString().slice(0, 10);

  const reports = await import("@/lib/reports/service");
  const accounting = await import("@/lib/reports/accounting");
  const accountingPeriod = await import("@/lib/reports/accounting-period");
  const winningBillsQuery = await import("@/lib/reports/winning-bills-query");
  const agentReport = await import("@/lib/reports/agent-report");
  const ownerReport = await import("@/lib/reports/owner-report");
  const analytics = await import("@/lib/analytics/service");
  const organizationMap = await import("@/lib/agents/organization-map");
  const management = await import("@/lib/dashboard/management");
  const winningBills = await import("@/lib/reports/winning-bills");

  console.log("งวดเดียว (หน้าที่เปิดบ่อย)");
  await measure("reports.drawSummary", () => reports.drawSummary(actor, latestDraw));
  await measure("reports.byAgent", () => reports.byAgent(actor, latestDraw));
  await measure("reports.byPrizeType", () => reports.byPrizeType(actor, latestDraw));
  await measure("reports.byDraw", () => reports.byDraw(actor, latestDraw));

  console.log("\nทุกงวดรวมกัน (จุดที่ข้อมูลโตแล้วจะเจ็บ)");
  await measure("reports.drawSummary (ทุกงวด)", () => reports.drawSummary(actor));
  await measure("reports.byAgent (ทุกงวด)", () => reports.byAgent(actor));
  await measure("reports.byDraw (ทุกงวด)", () => reports.byDraw(actor));
  await measure("reports.chartMatrix", () => reports.chartMatrix(actor, { drawIds: draws.slice(0, 6).map((row) => row.id) }));

  console.log("\nรายงานและแดชบอร์ด");
  // ใช้ parser ตัวเดียวกับหน้าเว็บ เพื่อให้ตัวกรองเหมือนที่ผู้ใช้เปิดหน้าจริง
  const accountingDefault = accountingPeriod.parseAccountingQuery({});
  await measure("accounting.loadAccountingReport", () => accounting.loadAccountingReport(actor, accountingDefault));
  await measure("agentReport.getAgentReport", () => agentReport.getAgentReport(agentActor, { dateFrom: from, dateTo: to }));
  await measure("agentReport.getSimpleAgentReport", () => agentReport.getSimpleAgentReport(agentActor, latestDraw));
  await measure("ownerReport.loadOwnerReport", () => ownerReport.loadOwnerReport(actor, latestDraw));
  await measure("analytics.getAnalyticsData", () => analytics.getAnalyticsData({ organizationId: org.id, drawId: latestDraw }));
  await measure("organizationMap.getOrganizationMapData", () => organizationMap.getOrganizationMapData(actor));
  await measure("management.loadManagementDashboard", () => management.loadManagementDashboard(actor, {}));
  const winnersDefault = winningBillsQuery.parseWinningBillsQuery({});
  await measure("winningBills.loadWinningBillsReport", () => winningBills.loadWinningBillsReport(actor, winnersDefault));

  console.log("\nผู้ช่วย AI (เรียกทุกครั้งที่ผู้ใช้พิมพ์ข้อความ)");
  const readOnlyContext = await import("@/lib/chat/read-only-context");
  await measure("chat.buildReadOnlyBusinessContext", () =>
    readOnlyContext.buildReadOnlyBusinessContext(actor, "ยอดขายงวดล่าสุดของตัวแทน B001 เท่าไร"));

  console.log("\nรายการบิล");
  await measure("bills.list หน้าแรก", () => prisma.bill.findMany({
    where: { organizationId: org.id, drawId: latestDraw },
    orderBy: { createdAt: "desc" }, take: 50,
    include: { agent: { select: { code: true, name: true } }, _count: { select: { items: true } } },
  }));
  await measure("bills.list ค้นชื่อลูกค้า", () => prisma.bill.findMany({
    where: { organizationId: org.id, title: { contains: "ลูกค้า B001", mode: "insensitive" } },
    orderBy: { createdAt: "desc" }, take: 50,
  }));
  await measure("billItems ของหนึ่งงวด", () => prisma.billItem.groupBy({
    by: ["prizeTypeId"], where: { bill: { drawId: latestDraw } }, _sum: { stake: true },
  }));

  // ---------------------------------------------------------------- สรุป
  const widest = Math.max(...measurements.map((row) => row.name.length));
  console.log(`\n${"คิวรี".padEnd(widest)}  ${"เร็วสุด".padStart(9)}  ${"ค่ากลาง".padStart(9)}  ${"ช้าสุด".padStart(9)}  แถว`);
  console.log("─".repeat(widest + 50));
  for (const row of [...measurements].sort((a, b) => b.median - a.median)) {
    const flag = row.median >= FAIL_MS ? " ✗" : row.median >= WARN_MS ? " !" : "  ";
    console.log(
      `${row.name.padEnd(widest)}  ${row.min.toFixed(0).padStart(6)} ms  ${row.median.toFixed(0).padStart(6)} ms  ${row.max.toFixed(0).padStart(6)} ms  ${String(row.rows).padStart(6)}${flag}`,
    );
  }

  const throughProxy = new URL(BENCHMARK_URL).port === (process.env.LATENCY_PROXY_PORT ?? "5544");
  console.log("");
  console.log(throughProxy
    ? `วัดผ่านพร็อกซีค่าหน่วง ${process.env.BENCHMARK_LATENCY_MS ?? 40} ms ต่อรอบ — ตัวเลขข้างบนใกล้เคียง production`
    : "วัดผ่าน localhost ซึ่งค่าหน่วงเกือบศูนย์ · production จะช้ากว่านี้ · เทียบด้วย npm run benchmark:latency");

  const slow = measurements.filter((row) => row.median >= FAIL_MS);
  const warn = measurements.filter((row) => row.median >= WARN_MS && row.median < FAIL_MS);
  console.log(`\n✗ เกิน ${FAIL_MS} ms: ${slow.length} · ! เกิน ${WARN_MS} ms: ${warn.length} · ผ่าน: ${measurements.length - slow.length - warn.length}`);

  await prisma.$disconnect();
  process.exitCode = slow.length > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
