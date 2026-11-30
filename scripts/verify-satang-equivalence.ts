import "dotenv/config";
import { Prisma } from "@prisma/client";
import type pg from "pg";
import { commissionOf, commissionOfSatang, fromSatang, itemPayout, itemPayoutSatang, netOf, netOfSatang, sumMoney, sumSatang, toRateE4, toSatang } from "@/lib/money";
import { openReadOnly } from "@/lib/parity";
import { MONEY_COLUMNS } from "./d1/verify-migrated-money";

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
 * ใช้กับฐานที่ยังเป็น schema เดิม (เงินเป็น numeric หน่วยบาท) คือ production ก่อนย้าย
 * อ่านด้วย pg ตรง ไม่ผ่าน Prisma client ของสาขานี้ ซึ่งมองคอลัมน์เงินเป็น BigInt แล้วอ่าน numeric ไม่ได้
 * (เจอตอนซ้อมย้าย: client ล้ม "Cannot convert 10.25 to a BigInt" สคริปต์นี้จึงใช้กับ production ไม่ได้มาก่อน)
 * ฐานที่ migrate แล้วใช้ scripts/d1/verify-migrated-money.ts แทน
 *
 * วิธีรันกับฐานข้อมูล production (อ่านอย่างเดียวที่ Postgres บังคับ ปลอดภัย)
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

const decimal = (text: string | null) => new Prisma.Decimal(text ?? "0");

function compare(what: string, id: string, value: Prisma.Decimal, satang: bigint, stored?: Prisma.Decimal) {
  checks += 1;
  const decimalText = value.toFixed(2);
  const satangText = fromSatang(satang as never).toFixed(2);
  const storedText = stored?.toFixed(2);
  if (decimalText !== satangText || (storedText !== undefined && storedText !== decimalText)) {
    mismatches.push({ what, id, decimal: decimalText, satang: satangText, ...(storedText ? { stored: storedText } : {}) });
  }
}

async function checkBillItems(client: pg.Client, schema: string) {
  /*
   * อ่านเป็นก้อน ไม่ดึงทั้งตารางมาไว้ในหน่วยความจำ เพราะตารางนี้โตเร็วที่สุด
   * ในระบบ (หนึ่งแถวต่อหนึ่งเลขที่ลูกค้าแทง) และสคริปต์นี้อาจถูกรันชี้ไป
   * production ซึ่งมีแถวมากกว่าเครื่องพัฒนาหลายเท่า
   */
  const pageSize = 2000;
  let cursor = "";

  for (;;) {
    const { rows: items } = await client.query<{
      id: string; stake: string; payoutRateSnapshot: string; payout: string; isWinner: boolean;
      packagePrice: string | null; quantity: number; code: number;
    }>(`
      SELECT i."id", i."stake"::text AS "stake", i."payoutRateSnapshot"::text AS "payoutRateSnapshot", i."payout"::text AS "payout",
             i."isWinner", i."packagePrice"::text AS "packagePrice", i."quantity", p."code"
        FROM "${schema}"."bill_items" i JOIN "${schema}"."prize_types" p ON p."id" = i."prizeTypeId"
       WHERE i."id" > $1 ORDER BY i."id" LIMIT ${pageSize}`, [cursor]);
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
      const isGroupPriced = item.code === 201 || item.packagePrice !== null || item.quantity !== 1;
      if (isGroupPriced) skippedStoredChecks += 1;
      const stake = decimal(item.stake);
      const rate = decimal(item.payoutRateSnapshot);

      compare(
        "billItem.payout",
        item.id,
        itemPayout(stake, rate),
        itemPayoutSatang(toSatang(stake), toRateE4(rate)),
        // payout ที่เก็บไว้เป็นศูนย์เมื่อไม่ถูกรางวัล จึงเทียบเฉพาะแถวที่ถูก
        item.isWinner && !isGroupPriced ? decimal(item.payout) : undefined,
      );
    }

    cursor = items[items.length - 1]!.id;
    if (items.length < pageSize) break;
  }
}

async function checkBills(client: pg.Client, schema: string) {
  const { rows: bills } = await client.query<{ id: string; totalStake: string; stakes: string[] | null }>(`
    SELECT b."id", b."totalStake"::text AS "totalStake", ARRAY_AGG(i."stake"::text) FILTER (WHERE i."id" IS NOT NULL) AS "stakes"
      FROM "${schema}"."bills" b LEFT JOIN "${schema}"."bill_items" i ON i."billId" = b."id"
     GROUP BY b."id", b."totalStake"`);
  for (const bill of bills) {
    const stakes = (bill.stakes ?? []).map(decimal);
    compare("bill.totalStake", bill.id, sumMoney(stakes), sumSatang(stakes.map(toSatang)), decimal(bill.totalStake));
  }
}

async function checkSettlements(client: pg.Client, schema: string) {
  const { rows: settlements } = await client.query<{ id: string; gross: string; payout: string; commission: string; net: string; commissionRateSnapshot: string }>(`
    SELECT "id", "gross"::text AS "gross", "payout"::text AS "payout", "commission"::text AS "commission", "net"::text AS "net",
           "commissionRateSnapshot"::text AS "commissionRateSnapshot"
      FROM "${schema}"."settlements"`);

  for (const settlement of settlements) {
    const gross = decimal(settlement.gross);
    const payout = decimal(settlement.payout);
    const commission = decimal(settlement.commission);
    const rate = decimal(settlement.commissionRateSnapshot);
    compare(
      "settlement.commission",
      settlement.id,
      commissionOf({ gross, payout, commissionRatePercent: rate }),
      commissionOfSatang({ gross: toSatang(gross), payout: toSatang(payout), commissionRatePercent: toRateE4(rate) }),
      commission,
    );
    compare(
      "settlement.net",
      settlement.id,
      netOf({ gross, payout, commission }),
      netOfSatang({ gross: toSatang(gross), payout: toSatang(payout), commission: toSatang(commission) }),
      decimal(settlement.net),
    );
  }
}

/**
 * ด่านก่อนแปลงชนิดคอลัมน์ — ตรวจทุกคอลัมน์เงินและอัตราที่ migration แปลง (รายการเดียวกับ verify-migrated-money.ts)
 *
 * สิ่งที่ทำให้การแปลงพังได้
 *   1. NaN — ชนิด numeric ของ Postgres เก็บ NaN ได้ ซึ่งคูณแล้วยังเป็น NaN
 *      และแปลงเป็นจำนวนเต็มไม่ได้ ถ้ามีแถวแบบนี้ migration จะล้มกลางทาง
 *   2. ค่าที่คูณแล้วทะลุช่วง bigint — ปลายทางเป็นจำนวนเต็ม 64 บิต
 *   3. ค่าที่คูณแล้วไม่ลงตัว — ROUND ใน migration จะปัดเงินเงียบ ๆ (numeric(18,2) ไม่ควรมี แต่ตรวจของจริง)
 *   4. คอลัมน์ไม่มีหรือไม่ใช่ numeric — ฐานนี้ไม่ใช่ schema เดิม (ใช้ผิดฐาน) ไม่ใช่ "ผ่าน" ทั้งที่ไม่ได้ตรวจ
 */
const BIGINT_LIMIT = "9223372036854775807";

async function checkConvertible(client: pg.Client, schema: string) {
  const problems: string[] = [];
  let columns = 0;

  for (const { table, columns: factors } of MONEY_COLUMNS) {
    for (const [column, factor] of Object.entries(factors)) {
      columns += 1;
      const { rows: [type] } = await client.query<{ data_type: string }>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`, [schema, table, column]);
      if (type?.data_type !== "numeric") {
        problems.push(`${table}.${column}: ชนิด ${type?.data_type ?? "(ไม่มีคอลัมน์)"} ไม่ใช่ numeric — ฐานนี้ไม่ใช่ schema เดิม`);
        continue;
      }
      const ref = `"${column}"`;
      const { rows: [row] } = await client.query<{ nan: string; overflow: string; fraction: string }>(`
        SELECT COUNT(*) FILTER (WHERE ${ref} = 'NaN'::numeric) AS nan,
               COUNT(*) FILTER (WHERE ${ref} <> 'NaN'::numeric AND ABS(${ref}) * ${factor} > ${BIGINT_LIMIT}::numeric) AS overflow,
               COUNT(*) FILTER (WHERE ${ref} <> 'NaN'::numeric AND ${ref} * ${factor} <> ROUND(${ref} * ${factor})) AS fraction
          FROM "${schema}"."${table}" WHERE ${ref} IS NOT NULL`);
      if (Number(row?.nan) > 0) problems.push(`${table}.${column}: NaN ${row!.nan} แถว`);
      if (Number(row?.overflow) > 0) problems.push(`${table}.${column}: ล้น bigint ${row!.overflow} แถว`);
      if (Number(row?.fraction) > 0) problems.push(`${table}.${column}: คูณ ${factor} แล้วไม่ลงตัว ${row!.fraction} แถว (ROUND จะเปลี่ยนค่า)`);
    }
  }

  if (problems.length === 0) {
    console.log(`✓ ทั้ง ${columns} คอลัมน์แปลงเป็นจำนวนเต็มได้ครบ ไม่มี NaN ไม่ล้น bigint และคูณแล้วลงตัว`);
    return true;
  }
  console.log("✗ มีคอลัมน์ที่แปลงไม่ได้ ต้องแก้ข้อมูลก่อนย้าย:");
  for (const problem of problems) console.log(`    ${problem}`);
  return false;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("ต้องตั้ง DATABASE_URL เป็นฐานที่จะตรวจ");
  const target = new URL(url);
  const { client, schema } = await openReadOnly("ฐานที่ตรวจ", url);
  console.log(`ฐานข้อมูล: ${target.host}${target.pathname}  (อ่านอย่างเดียว)\n`);
  try {
    const convertible = await checkConvertible(client, schema);
    console.log("");
    if (convertible) {
      await checkBillItems(client, schema);
      await checkBills(client, schema);
      await checkSettlements(client, schema);
    }

    console.log(`เทียบไปทั้งหมด ${checks.toLocaleString("en-US")} ค่า`);
    if (skippedStoredChecks > 0) {
      console.log(`  (${skippedStoredChecks} แถวเป็นหวยลาวชุดหรือรายการคิดราคาเป็นชุด เทียบ decimal กับ satang ครบ แต่ข้ามการเทียบกับค่าที่เก็บไว้)`);
    }

    if (mismatches.length === 0 && convertible) {
      console.log("✓ สองสูตรให้ผลตรงกันทุกค่า และตรงกับที่เก็บไว้ในฐานข้อมูล");
    } else if (mismatches.length > 0) {
      console.log(`✗ ไม่ตรงกัน ${mismatches.length} ค่า (แสดง 20 รายการแรก)`);
      for (const row of mismatches.slice(0, 20)) {
        console.log(`    ${row.what} ${row.id}`);
        console.log(`      decimal=${row.decimal} satang=${row.satang}${row.stored ? ` stored=${row.stored}` : ""}`);
      }
    }
    // ออกด้วยรหัสไม่เป็นศูนย์เมื่อเจอปัญหา เพื่อให้เอาไปใส่ CI หรือ pipeline ได้
    process.exitCode = mismatches.length === 0 && convertible ? 0 : 1;
  } finally {
    await client.end();
  }
}

// ไม่ใช้ top-level await เพราะ tsx คอมไพล์ไฟล์ในโฟลเดอร์นี้เป็น CommonJS
main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
