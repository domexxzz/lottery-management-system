import "dotenv/config";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  commissionOf,
  commissionOfSatang,
  fromSatang,
  itemPayout,
  itemPayoutSatang,
  netOf,
  netOfSatang,
  sumMoney,
  sumSatang,
  toRateE4,
  toSatang,
} from "@/lib/money";

/**
 * เทียบสูตรคำนวณเงินสองชุดบนข้อมูลจริง — อ่านอย่างเดียว ไม่เขียนอะไรเลย
 *
 * ทำไมต้องมีทั้งที่มี unit test อยู่แล้ว
 *   money-satang.test.ts เทียบสองชุดบนค่าที่สคริปต์สร้างขึ้น ซึ่งพิสูจน์ได้ว่า
 *   สูตรตรงกันในขอบเขตที่เราคิดถึง แต่ไม่ได้พิสูจน์ว่าข้อมูลจริงอยู่ในขอบเขตนั้น
 *
 *   ข้อมูลจริงมีสิ่งที่ค่าสุ่มไม่มี เช่น อัตราที่ใช้งานจริงกระจุกอยู่ไม่กี่ค่า
 *   ยอดเงินมีรูปแบบซ้ำ ๆ ตามราคาที่ขายจริง และอาจมีแถวเก่าที่ตกค้างจากกฎ
 *   ธุรกิจรุ่นก่อน ซึ่งเป็นที่ที่ความต่างจะโผล่
 *
 * สคริปต์นี้จึงเทียบบน "ค่าที่มีอยู่จริงในฐานข้อมูล" ไม่ได้คำนวณ settlement
 * ใหม่ทั้งก้อน เพราะการลอกตรรกะปิดงวดมาเขียนซ้ำจะเป็นการเทียบโค้ดใหม่กับ
 * โค้ดใหม่ ไม่ได้พิสูจน์อะไรเลย
 *
 * ยังเทียบกับ "ค่าที่เก็บไว้" ให้อีกชั้น ซึ่งจับได้ถ้ามีแถวที่ตัวเลขเพี้ยนอยู่
 * ก่อนแล้ว — ถ้าเจอ ต้องสืบว่าทำไมก่อนจะย้ายฐานข้อมูล ไม่ใช่ย้ายตามไป
 *
 * วิธีรันกับฐานข้อมูล production (อ่านอย่างเดียว ปลอดภัย)
 *   $env:DATABASE_URL = "<Render External Database URL>"
 *   npm run verify:satang
 */

type Mismatch = {
  what: string;
  id: string;
  decimal: string;
  satang: string;
  stored?: string;
};

const mismatches: Mismatch[] = [];
let checks = 0;
/** แถวที่ข้ามการเทียบกับค่าที่เก็บไว้ เพราะคิดยอดจ่ายเป็นกลุ่ม ไม่ใช่รายแถว */
let skippedStoredChecks = 0;

function compare(what: string, id: string, decimal: Prisma.Decimal, satang: bigint, stored?: Prisma.Decimal) {
  checks += 1;
  const decimalText = decimal.toFixed(2);
  const satangText = fromSatang(satang as never).toFixed(2);
  const storedText = stored?.toFixed(2);
  if (decimalText !== satangText || (storedText !== undefined && storedText !== decimalText)) {
    mismatches.push({ what, id, decimal: decimalText, satang: satangText, ...(storedText ? { stored: storedText } : {}) });
  }
}

async function checkBillItems() {
  /*
   * อ่านเป็นก้อน ไม่ดึงทั้งตารางมาไว้ในหน่วยความจำ เพราะตารางนี้โตเร็วที่สุด
   * ในระบบ (หนึ่งแถวต่อหนึ่งเลขที่ลูกค้าแทง) และสคริปต์นี้อาจถูกรันชี้ไป
   * production ซึ่งมีแถวมากกว่าเครื่องพัฒนาหลายเท่า
   */
  const pageSize = 2000;
  let cursor: string | undefined;

  for (;;) {
    const items = await prisma.billItem.findMany({
      take: pageSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: "asc" },
      select: {
        id: true, stake: true, payoutRateSnapshot: true, payout: true, isWinner: true,
        packagePrice: true, quantity: true, prizeType: { select: { code: true } },
      },
    });
    if (items.length === 0) break;

    for (const item of items) {
      /*
       * เทียบกับค่าที่เก็บไว้ได้เฉพาะรายการธรรมดา
       *
       * หวยลาวชุด (รหัส 201) คิดยอดจ่ายเป็นกลุ่มตามเลขและราคาต่อชุด แล้วคูณ
       * จำนวนชุดของทั้งกลุ่ม ไม่ได้คิดจาก stake ของแถวนั้น และ stake ของ
       * หวยลาวชุดเท่ากับ packagePrice x quantity อยู่แล้ว การเอา stake ไปคูณ
       * อัตราตรง ๆ จึงนับ quantity ซ้ำสองรอบ ได้ค่าเป็นเท่าตัว
       *
       * ไม่ใช่ความผิดของข้อมูล แต่เป็นกติกาธุรกิจ จึงข้ามการเทียบกับค่าที่เก็บ
       * สำหรับแถวพวกนี้ แต่ยังเทียบ decimal กับ satang ให้ทุกแถวเหมือนกันหมด
       * เพราะนั่นคือสิ่งที่สคริปต์นี้ต้องพิสูจน์
       */
      const isGroupPriced = item.prizeType.code === 201 || item.packagePrice !== null || item.quantity !== 1;
      if (isGroupPriced) skippedStoredChecks += 1;

      compare(
        "billItem.payout",
        item.id,
        itemPayout(item.stake, item.payoutRateSnapshot),
        itemPayoutSatang(toSatang(item.stake), toRateE4(item.payoutRateSnapshot)),
        // payout ที่เก็บไว้เป็นศูนย์เมื่อไม่ถูกรางวัล จึงเทียบเฉพาะแถวที่ถูก
        item.isWinner && !isGroupPriced ? item.payout : undefined,
      );
    }

    cursor = items[items.length - 1]!.id;
    if (items.length < pageSize) break;
  }
}

async function checkBills() {
  const bills = await prisma.bill.findMany({
    select: { id: true, totalStake: true, items: { select: { stake: true } } },
  });
  for (const bill of bills) {
    const stakes = bill.items.map((item) => item.stake);
    compare(
      "bill.totalStake",
      bill.id,
      sumMoney(stakes),
      sumSatang(stakes.map(toSatang)),
      bill.totalStake,
    );
  }
}

async function checkSettlements() {
  const settlements = await prisma.settlement.findMany({
    select: {
      id: true, gross: true, payout: true, commission: true, net: true,
      commissionRateSnapshot: true,
    },
  });

  for (const settlement of settlements) {
    compare(
      "settlement.commission",
      settlement.id,
      commissionOf({
        gross: settlement.gross,
        payout: settlement.payout,
        commissionRatePercent: settlement.commissionRateSnapshot,
      }),
      commissionOfSatang({
        gross: toSatang(settlement.gross),
        payout: toSatang(settlement.payout),
        commissionRatePercent: toRateE4(settlement.commissionRateSnapshot),
      }),
      settlement.commission,
    );

    compare(
      "settlement.net",
      settlement.id,
      netOf({ gross: settlement.gross, payout: settlement.payout, commission: settlement.commission }),
      netOfSatang({
        gross: toSatang(settlement.gross),
        payout: toSatang(settlement.payout),
        commission: toSatang(settlement.commission),
      }),
      settlement.net,
    );
  }
}

/** ตรวจว่าค่าทุกตัวในคอลัมน์เงินมีทศนิยมไม่เกินสองตำแหน่งจริง */
async function checkPrecisionAssumption() {
  const offenders = await prisma.$queryRaw<{ table_name: string; column_name: string; bad: bigint }[]>`
    SELECT 'bill_items' AS table_name, 'stake' AS column_name, COUNT(*) AS bad
      FROM bill_items WHERE stake <> ROUND(stake, 2)
    UNION ALL
    SELECT 'bill_items', 'payout', COUNT(*) FROM bill_items WHERE payout <> ROUND(payout, 2)
    UNION ALL
    SELECT 'settlements', 'gross', COUNT(*) FROM settlements WHERE gross <> ROUND(gross, 2)
    UNION ALL
    SELECT 'settlements', 'payout', COUNT(*) FROM settlements WHERE payout <> ROUND(payout, 2)
    UNION ALL
    SELECT 'settlements', 'commission', COUNT(*) FROM settlements WHERE commission <> ROUND(commission, 2)
    UNION ALL
    SELECT 'settlements', 'net', COUNT(*) FROM settlements WHERE net <> ROUND(net, 2)
  `;

  const bad = offenders.filter((row) => Number(row.bad) > 0);
  if (bad.length === 0) {
    console.log("✓ ทุกคอลัมน์เงินมีทศนิยมไม่เกินสองตำแหน่ง — สตางค์แทนได้ครบไม่เสียค่า");
    return true;
  }
  console.log("✗ พบค่าที่ละเอียดกว่าสตางค์ ซึ่งจะถูกปัดตอนย้าย:");
  for (const row of bad) console.log(`    ${row.table_name}.${row.column_name}: ${row.bad} แถว`);
  return false;
}

async function main() {
  const target = new URL(process.env.DATABASE_URL ?? "postgresql://unknown/unknown");
  console.log(`ฐานข้อมูล: ${target.host}${target.pathname}  (อ่านอย่างเดียว)\n`);

  const precisionOk = await checkPrecisionAssumption();
  console.log("");

  await checkBillItems();
  await checkBills();
  await checkSettlements();

  console.log(`เทียบไปทั้งหมด ${checks.toLocaleString("en-US")} ค่า`);
  if (skippedStoredChecks > 0) {
    console.log(`  (${skippedStoredChecks} แถวเป็นหวยลาวชุดหรือรายการคิดราคาเป็นชุด เทียบ decimal กับ satang ครบ แต่ข้ามการเทียบกับค่าที่เก็บไว้)`);
  }

  if (mismatches.length === 0) {
    console.log("✓ สองสูตรให้ผลตรงกันทุกค่า และตรงกับที่เก็บไว้ในฐานข้อมูล");
  } else {
    console.log(`✗ ไม่ตรงกัน ${mismatches.length} ค่า (แสดง 20 รายการแรก)`);
    for (const row of mismatches.slice(0, 20)) {
      console.log(`    ${row.what} ${row.id}`);
      console.log(`      decimal=${row.decimal} satang=${row.satang}${row.stored ? ` stored=${row.stored}` : ""}`);
    }
  }

  await prisma.$disconnect();
  // ออกด้วยรหัสไม่เป็นศูนย์เมื่อเจอปัญหา เพื่อให้เอาไปใส่ CI หรือ pipeline ได้
  process.exitCode = mismatches.length === 0 && precisionOk ? 0 : 1;
}

// ไม่ใช้ top-level await เพราะ tsx คอมไพล์ไฟล์ในโฟลเดอร์นี้เป็น CommonJS
main().catch(async (error: unknown) => {
  console.error(error);
  await prisma.$disconnect();
  process.exitCode = 1;
});
