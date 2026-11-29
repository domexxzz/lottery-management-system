import "dotenv/config";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
// import แบบ type เท่านั้น ถูกลบตอนคอมไพล์ จึงไม่ได้สร้าง client ก่อนตั้ง DATABASE_URL
import { type Prisma } from "@prisma/client";
import { rateDecimal, toRateE4, toSatang } from "@/lib/money";
import { normalizedNumber } from "@/lib/bills/betting";

/**
 * สร้างข้อมูลปริมาณจริงไว้วัดความเร็วคิวรี
 *
 * ทำไมต้องมี
 *   ฐานข้อมูลพัฒนามีบิลไม่ถึงยี่สิบใบ คิวรีทุกตัวจึงเร็วเท่ากันหมดเพราะ
 *   Postgres อ่านทั้งตารางจบในพริบตา ไม่ว่าจะมี index หรือไม่ การวัดบน
 *   ข้อมูลเท่านั้นบอกอะไรไม่ได้เลย และ "เร็วบนเครื่องพัฒนา" คือกับดัก
 *   ที่ทำให้คิวรีที่ขาด index หลุดขึ้น production ไปโดยไม่มีใครเห็น
 *
 * ปริมาณที่ใช้อ้างอิงจากการใช้งานจริงหนึ่งปี
 *   หวยออกเดือนละสองงวด หนึ่งปีราว 24 งวด ตัวแทนหลายสิบราย แต่ละรายมี
 *   บิลหลักสิบใบต่องวด บิลหนึ่งใบมีเลขที่ลูกค้าแทงหลักสิบรายการ
 *
 * ความปลอดภัย
 *   เขียนลง schema แยกที่ชื่อขึ้นต้นด้วย benchmark เท่านั้น และปฏิเสธถ้า URL
 *   ตรงกับ DATABASE_URL ของเครื่องพัฒนา เพราะสคริปต์นี้ล้างข้อมูลก่อนสร้างใหม่
 *   ถ้าเผลอชี้ผิด งานที่ทำค้างไว้จะหายทั้งหมด
 */

const BENCHMARK_URL = process.env.BENCHMARK_DATABASE_URL
  ?? "postgresql://lottery:lottery_dev_only@127.0.0.1:5433/lottery?schema=benchmark";

const parsed = new URL(BENCHMARK_URL);
const schema = parsed.searchParams.get("schema");
if (!schema?.startsWith("benchmark")) {
  throw new Error("BENCHMARK_DATABASE_URL ต้องใช้ schema ที่ขึ้นต้นด้วย benchmark เท่านั้น");
}
if (BENCHMARK_URL === process.env.DATABASE_URL) {
  throw new Error("BENCHMARK_DATABASE_URL ต้องไม่ซ้ำกับ DATABASE_URL — สคริปต์นี้ล้างข้อมูลก่อนสร้างใหม่");
}

// ต้องตั้งก่อน import src/lib/db เพราะ client อ่านค่านี้ตอนสร้าง
process.env.DATABASE_URL = BENCHMARK_URL;

const AGENTS = Number(process.env.BENCHMARK_AGENTS ?? 60);
const DRAWS = Number(process.env.BENCHMARK_DRAWS ?? 24);
const BILLS_PER_AGENT_PER_DRAW = Number(process.env.BENCHMARK_BILLS ?? 15);
const ITEMS_PER_BILL = Number(process.env.BENCHMARK_ITEMS ?? 15);
const CHUNK = 5_000;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

async function main() {
  const { prisma } = await import("@/lib/db");
  const { Prisma: PrismaRuntime } = await import("@prisma/client");

  console.log(`schema ${schema} · agents ${AGENTS} · draws ${DRAWS}`);

  const prismaCli = fileURLToPath(new URL("../node_modules/prisma/build/index.js", import.meta.url));
  const migrate = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: BENCHMARK_URL },
    stdio: "inherit",
  });
  if (migrate.status !== 0) throw new Error(`migrate deploy ไม่สำเร็จ (exit ${migrate.status})`);

  console.log("\nล้างข้อมูลเดิมใน schema นี้...");
  // ลบตามลำดับ foreign key จากปลายไปต้น ใช้ raw SQL เพราะเร็วกว่าการลบผ่าน client มาก
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE "${schema}"."bill_items", "${schema}"."bills", "${schema}"."settlements",
      "${schema}"."results", "${schema}"."draws", "${schema}"."agents",
      "${schema}"."prize_types", "${schema}"."users", "${schema}"."organizations" CASCADE
  `);

  const random = seededRandom(20_261_129);
  const started = Date.now();

  const org = await prisma.organization.create({ data: { name: "เบนช์มาร์ก", timezone: "Asia/Bangkok" } });
  const owner = await prisma.user.create({
    data: {
      organizationId: org.id, login: "bench-owner", displayName: "เจ้าของเบนช์มาร์ก",
      passwordHash: "$pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      role: "OWNER", mustChangePassword: false,
    },
  });

  const prizeTypes = await Promise.all([
    prisma.prizeType.create({ data: { organizationId: org.id, code: 1, name: "3 ตัวบน", digits: 3, matchRule: "EXACT", payoutRate: toRateE4(new PrismaRuntime.Decimal("900"))} }),
    prisma.prizeType.create({ data: { organizationId: org.id, code: 2, name: "3 ตัวโต๊ด", digits: 3, matchRule: "PERMUTATION", payoutRate: toRateE4(new PrismaRuntime.Decimal("150"))} }),
    prisma.prizeType.create({ data: { organizationId: org.id, code: 5, name: "2 ตัวบน", digits: 2, matchRule: "EXACT", payoutRate: toRateE4(new PrismaRuntime.Decimal("75"))} }),
    prisma.prizeType.create({ data: { organizationId: org.id, code: 6, name: "2 ตัวล่าง", digits: 2, matchRule: "EXACT", payoutRate: toRateE4(new PrismaRuntime.Decimal("75"))} }),
  ]);

  const agents = [];
  for (let index = 0; index < AGENTS; index += 1) {
    const code = `B${String(index + 1).padStart(3, "0")}`;
    const user = await prisma.user.create({
      data: {
        organizationId: org.id, login: `bench-agent-${index + 1}`, displayName: `ตัวแทน ${code}`,
        passwordHash: owner.passwordHash, role: "AGENT", mustChangePassword: false,
      },
    });
    agents.push(await prisma.agent.create({
      data: {
        organizationId: org.id, code, name: `ตัวแทน ${code}`,
        commissionRate: toRateE4(new PrismaRuntime.Decimal(20 + (index % 15))), userId: user.id,
      },
    }));
  }
  console.log(`  agents ${agents.length} ราย`);

  // งวดย้อนหลัง 24 งวด วันที่ 1 และ 16 ของแต่ละเดือน ตามปฏิทินจริงของหวยไทย
  const draws = [];
  for (let index = 0; index < DRAWS; index += 1) {
    const monthsAgo = Math.floor(index / 2);
    const day = index % 2 === 0 ? 1 : 16;
    const drawDate = new Date(Date.UTC(2026, 11 - monthsAgo, day));
    draws.push(await prisma.draw.create({
      data: {
        organizationId: org.id, name: `งวด ${drawDate.toISOString().slice(0, 10)}`,
        drawDate, opensAt: new Date(drawDate.getTime() - 10 * 86_400_000),
        cutoffAt: new Date(drawDate.getTime() - 3_600_000),
        status: "CLOSED", closedAt: drawDate,
        officialNumber: String(Math.floor(random() * 1_000_000)).padStart(6, "0"),
      },
    }));
  }
  console.log(`  draws ${draws.length} งวด`);

  type BillRow = { id: string; organizationId: string; agentId: string; drawId: string; title: string; createdById: string; status: "SETTLED"; totalStake: bigint; totalPayout: bigint; billNumber: string; drawSequence: number; sequencePeriod: string; confirmedAt: Date; createdAt: Date };
  type ItemRow = { organizationId: string; billId: string; prizeTypeId: string; number: string; numberKey: string; stake: bigint; payoutRateSnapshot: bigint; isWinner: boolean; payout: bigint };

  const bills: BillRow[] = [];
  const items: ItemRow[] = [];
  let totalBills = 0;
  let totalItems = 0;

  /*
   * ต้อง insert bills ให้ครบก่อน items ทุกครั้ง เพราะ items อ้าง billId
   *
   * ของเดิมเขียนแยกเงื่อนไขกันไว้ แล้ว items สะสมเร็วกว่า bills สิบห้าเท่า
   * จึงถึง CHUNK ก่อนและถูก insert ไปก่อนที่บิลของมันจะมีอยู่ ได้
   * ForeignKeyConstraintViolation ทันที
   */
  async function flush(force = false) {
    if (!force && bills.length < CHUNK && items.length < CHUNK) return;

    while (bills.length > 0) {
      const batch = bills.splice(0, CHUNK);
      await prisma.bill.createMany({ data: batch });
      totalBills += batch.length;
    }
    while (items.length > 0) {
      const batch = items.splice(0, CHUNK);
      await prisma.billItem.createMany({ data: batch });
      totalItems += batch.length;
    }
  }

  for (const [drawIndex, draw] of draws.entries()) {
    const settlements = [];
    for (const agent of agents) {
      let gross = new PrismaRuntime.Decimal(0);
      let payout = new PrismaRuntime.Decimal(0);

      for (let sequence = 1; sequence <= BILLS_PER_AGENT_PER_DRAW; sequence += 1) {
        const billId = randomUUID();
        let billStake = new PrismaRuntime.Decimal(0);
        let billPayout = new PrismaRuntime.Decimal(0);

        for (let itemIndex = 0; itemIndex < ITEMS_PER_BILL; itemIndex += 1) {
          const prizeType = prizeTypes[Math.floor(random() * prizeTypes.length)]!;
          const stake = new PrismaRuntime.Decimal(Math.floor(random() * 200 + 1) * 10);
          // ประมาณหนึ่งในร้อยรายการถูกรางวัล ใกล้เคียงสัดส่วนจริง
          const isWinner = random() < 0.01;
          const itemPayout = isWinner ? stake.times(rateDecimal(prizeType.payoutRate)) : new PrismaRuntime.Decimal(0);
          const number = String(Math.floor(random() * 10 ** prizeType.digits)).padStart(prizeType.digits, "0");
          items.push({
            organizationId: org.id, billId, prizeTypeId: prizeType.id,
            number, numberKey: normalizedNumber(number, prizeType.matchRule),
            stake: toSatang(stake), payoutRateSnapshot: prizeType.payoutRate, isWinner, payout: toSatang(itemPayout),
          });
          billStake = billStake.plus(stake);
          billPayout = billPayout.plus(itemPayout);
        }

        bills.push({
          id: billId, organizationId: org.id, agentId: agent.id, drawId: draw.id,
          title: `ลูกค้า ${agent.code}-${sequence}`, createdById: owner.id, status: "SETTLED",
          totalStake: toSatang(billStake), totalPayout: toSatang(billPayout),
          // เลขบิล unique ต่อองค์กร ใช้ลำดับงวดไม่ใช่ตัด id เพราะ cuid ที่สร้าง
          // ในมิลลิวินาทีเดียวกันมี prefix เหมือนกัน ตัดมาหกตัวแล้วชนกันทุกงวด
          billNumber: `${agent.code}-D${String(drawIndex).padStart(3, "0")}-${String(sequence).padStart(4, "0")}`,
          drawSequence: sequence, sequencePeriod: `draw:${draw.id}`,
          confirmedAt: draw.cutoffAt, createdAt: draw.cutoffAt,
        });
        gross = gross.plus(billStake);
        payout = payout.plus(billPayout);
        await flush();
      }

      const commission = gross.times(rateDecimal(agent.commissionRate)).dividedBy(100).toDecimalPlaces(2);
      settlements.push({
        organizationId: org.id, drawId: draw.id, agentId: agent.id,
        gross: toSatang(gross), payout: toSatang(payout), commission: toSatang(commission), net: toSatang(gross.minus(payout).minus(commission)),
        commissionRateSnapshot: agent.commissionRate, status: "APPROVED" as const,
      });
    }
    await flush(true);
    await prisma.settlement.createMany({ data: settlements });
    process.stdout.write(`\r  bills ${totalBills.toLocaleString("en-US")} · items ${totalItems.toLocaleString("en-US")}   `);
  }
  await flush(true);

  console.log(`\n\nANALYZE เพื่อให้ planner มีสถิติจริง ไม่งั้นเวลาที่วัดได้ไม่น่าเชื่อถือ...`);
  await prisma.$executeRawUnsafe(`ANALYZE`);

  console.log(`เสร็จใน ${Math.round((Date.now() - started) / 1000)} วินาที`);
  console.log(`  bills ${totalBills.toLocaleString("en-US")} · items ${totalItems.toLocaleString("en-US")} · settlements ${(draws.length * agents.length).toLocaleString("en-US")}`);
  console.log(`\nวัดความเร็วด้วย: npm run benchmark:queries`);

  await prisma.$disconnect();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
