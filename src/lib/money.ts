import { Prisma } from "@prisma/client";

/**
 * กฎการปัดเศษของทั้งระบบ — แหล่งความจริงเดียว
 *
 * ⚠️ ค่าทั้งหมดในไฟล์นี้เป็นค่าตั้งต้นที่ทีมพัฒนาเลือกไว้ ยังไม่ได้รับการยืนยัน
 *    จากฝ่ายการเงิน (LOT-31) เมื่อได้คำตอบจริงแล้วให้แก้ที่ไฟล์นี้จุดเดียว
 *    ไม่ต้องไล่แก้ตามที่ต่าง ๆ
 *
 * ค่าที่เลือกและเหตุผล
 *
 * 1. ทศนิยม 2 ตำแหน่ง — หน่วยเงินคือบาทและสตางค์
 *
 * 2. ปัดครึ่งขึ้น (ROUND_HALF_UP) — เป็นวิธีที่คนทั่วไปเข้าใจตรงกัน
 *    ถ้าฝ่ายการเงินใช้ปัดครึ่งคู่ (banker's rounding) ให้เปลี่ยนที่ ROUNDING
 *
 * 3. ปัดที่ระดับรายการ ไม่ใช่ปัดเฉพาะยอดรวม
 *    เหตุผล: ยอดจ่ายรายรายการคือตัวเลขที่พิมพ์ลงบิลและจ่ายจริงให้ลูกค้า
 *    ถ้าปัดเฉพาะยอดรวม ผลรวมของบรรทัดในบิลจะไม่เท่ากับยอดรวมท้ายบิล
 *    ซึ่งกลายเป็นข้อพิพาทกับ Agent ทันที
 *    ผลข้างเคียงที่ยอมรับ: ยอดรวมอาจต่างจากการปัดครั้งเดียวตอนท้ายเล็กน้อย
 *
 * 4. คอมมิชชันคิดจากยอดขายรวม (gross) ไม่ใช่ยอดหลังหักเงินรางวัล
 *    เหตุผล: Agent ควรได้ค่าตอบแทนตามยอดที่ขายได้ ไม่ผูกกับโชคของรอบนั้น
 *    ถ้าธุรกิจคิดจากยอดหลังหักรางวัล ให้เปลี่ยนที่ COMMISSION_BASE
 */

export const MONEY_DECIMALS = 2;
export const ROUNDING = Prisma.Decimal.ROUND_HALF_UP;

/** ฐานที่ใช้คำนวณคอมมิชชัน */
export const COMMISSION_BASE: "GROSS" | "GROSS_MINUS_PAYOUT" = "GROSS";

export const ZERO = new Prisma.Decimal(0);

/** ปัดเป็นหน่วยเงิน ใช้กับทุกค่าที่จะถูกบันทึกหรือแสดงเป็นเงิน */
export function toMoney(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(MONEY_DECIMALS, ROUNDING);
}

/**
 * ยอดจ่ายของหนึ่งรายการ = เงินเดิมพัน × อัตราจ่ายที่ล็อกไว้ตอนยืนยันบิล
 *
 * ต้องรับ payoutRateSnapshot ไม่ใช่เรตปัจจุบัน เพื่อให้คำนวณซ้ำได้ผลเดิม
 */
export function itemPayout(stake: Prisma.Decimal, payoutRateSnapshot: Prisma.Decimal): Prisma.Decimal {
  return toMoney(stake.times(payoutRateSnapshot));
}

/**
 * อัตราจ่ายเลขอั้น โดยค่าเริ่มต้นเท่ากับครึ่งหนึ่งของอัตราปกติ
 * รหัส 5 และ 6 (2 ตัวบน/ล่าง) เป็นกติกาธุรกิจเฉพาะ: อัตราปกติ 75 อั้นแล้วจ่าย 38
 */
export function reducedPayoutRate(payoutRate: Prisma.Decimal, prizeTypeCode?: number): Prisma.Decimal {
  // 2 ตัว (หวยไทย 5/6, หวยลาว 103/104) จ่ายบาทละ 75 อั้นแล้วปัดเป็น 38
  if (prizeTypeCode === 5 || prizeTypeCode === 6 || prizeTypeCode === 103 || prizeTypeCode === 104) return new Prisma.Decimal(38);
  return payoutRate.dividedBy(2).toDecimalPlaces(4, ROUNDING);
}

/** คอมมิชชันของ Agent ตามฐานที่กำหนดใน COMMISSION_BASE */
export function commissionOf(input: {
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commissionRatePercent: Prisma.Decimal;
}): Prisma.Decimal {
  const base =
    COMMISSION_BASE === "GROSS" ? input.gross : input.gross.minus(input.payout);

  // ฐานติดลบแปลว่าจ่ายรางวัลมากกว่ายอดขาย ไม่คิดคอมเป็นค่าติดลบ
  const safeBase = base.lessThan(ZERO) ? ZERO : base;
  return toMoney(safeBase.times(input.commissionRatePercent).dividedBy(100));
}

/**
 * ผลสุทธิของ Agent ในรอบหนึ่ง
 *
 * net เป็นบวก = ระบบได้เงิน · net เป็นลบ = ระบบต้องจ่ายออก
 */
export function netOf(input: {
  gross: Prisma.Decimal;
  payout: Prisma.Decimal;
  commission: Prisma.Decimal;
}): Prisma.Decimal {
  return toMoney(input.gross.minus(input.payout).minus(input.commission));
}

/** รวมค่าเงินหลายตัวโดยไม่ปัดระหว่างทาง ค่าที่รับเข้ามาควรปัดมาแล้ว */
export function sumMoney(values: readonly Prisma.Decimal[]): Prisma.Decimal {
  return toMoney(values.reduce<Prisma.Decimal>((acc, v) => acc.plus(v), ZERO));
}

/* ======================================================================
 * แกนสตางค์ — การคำนวณเงินแบบจำนวนเต็ม
 *
 * ทำไมต้องมี
 *   Cloudflare D1 คือ SQLite ซึ่งไม่มีชนิด decimal จริง คอลัมน์ที่ประกาศว่า
 *   DECIMAL จะถูกเก็บเป็น float 8 ไบต์ (ตรวจแล้ว: typeof(stake) คืน 'real'
 *   และ SUM ของ 0.1 กับ 0.2 ได้ 0.30000000000000004) ระบบนี้คำนวณ
 *   gross แล้วหัก payout แล้วหัก commission สะสมข้ามหลายพันรายการ
 *   ความคลาดเคลื่อนแบบนั้นจึงกลายเป็นเงินจริงที่หายไปจากบัญชี Agent
 *
 *   เก็บเป็นจำนวนเต็ม "สตางค์" แทน ทำให้การบวกลบและ SUM ใน SQL แม่นยำ
 *   สัมบูรณ์ ซึ่งแม่นกว่า Decimal(18,2) บน Postgres ด้วยซ้ำ
 *
 * ทำไมเป็น bigint ไม่ใช่ number
 *   SQLite INTEGER คือ 64 บิต ตรงกับ bigint พอดี ขณะที่ number ปลอดภัย
 *   แค่ 2^53 การคูณเงินกับอัตราจ่าย 900 เท่าทะลุเพดานนั้นได้จริง
 *   (เงิน 1 ล้านบาท = 1e8 สตางค์ คูณอัตรา 9e6 ได้ 9e14 ซึ่งเริ่มเฉียด)
 *
 * ทำไมอัตราเป็น RateE4
 *   ทั้ง payoutRate และ commissionRate เก็บทศนิยม 4 ตำแหน่งในฐานข้อมูล
 *   จึงแทนด้วยจำนวนเต็มหน่วยหนึ่งในหมื่น อัตรา 37.5 คือ 375000
 *   ต่างกันแค่สูตร: payout คูณตรง ๆ ส่วน commission ต้องหาร 100 เพราะเป็น %
 *
 * ของเดิมที่เป็น Decimal ยังอยู่ครบและยังใช้งานอยู่ สองชุดนี้ต้องให้ผลลัพธ์
 * ตรงกันทุกกรณี มี money-satang.test.ts ยืนยันด้วยการเทียบผลหลายพันคู่
 * ====================================================================== */

/** เงินเป็นจำนวนเต็มสตางค์ — ติดแบรนด์ไว้เพื่อไม่ให้เผลอใช้สลับกับบาท */
export type Satang = bigint & { readonly __brand: "satang" };

/** อัตราเป็นจำนวนเต็มหน่วยหนึ่งในหมื่น — 37.5 คือ 375000 */
export type RateE4 = bigint & { readonly __brand: "rateE4" };

const SATANG_PER_BAHT = 100n;
const RATE_SCALE = 10_000n;
// Prisma.Decimal รับเฉพาะ string, number หรือ Decimal จึงต้องมีคู่แฝดเป็น number
// ไว้ใช้ตอนแปลงข้ามฝั่ง ค่าต้องตรงกับสองตัวข้างบนเสมอ
const SATANG_PER_BAHT_DECIMAL = 100;
const RATE_SCALE_DECIMAL = 10_000;
/** คอมมิชชันเป็นเปอร์เซ็นต์ จึงต้องหารด้วยสเกลของอัตราคูณร้อย */
const PERCENT_SCALE = RATE_SCALE * 100n;

export const ZERO_SATANG = 0n as Satang;

/**
 * หารแล้วปัดครึ่งขึ้นแบบหนีศูนย์ ให้ตรงกับ Prisma.Decimal.ROUND_HALF_UP
 *
 * สูตร (2|n| + d) / 2d บน integer division ได้ผลเท่ากับปัดครึ่งขึ้นพอดี
 * เช่น n=5 d=10 ได้ (10+10)/20 = 1 ส่วน n=4 d=10 ได้ (8+10)/20 = 0
 * ต้องแยกเครื่องหมายออกมาทำ เพราะ integer division ของ bigint ปัดเข้าหาศูนย์
 * ถ้าไม่แยก ค่าลบที่ลงท้าย .5 จะปัดผิดทิศ
 */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const rounded = (2n * magnitude + denominator) / (2n * denominator);
  return negative ? -rounded : rounded;
}

/**
 * แปลงเงินจาก Decimal เป็นสตางค์ ด้วยกฎการปัดเดียวกับ toMoney
 *
 * ใช้ Decimal ทำการปัดตรงนี้จุดเดียว ไม่แปลงผ่าน Number เพราะ Number
 * จะทำให้ค่าเพี้ยนก่อนถึงมือเรา ซึ่งเป็นปัญหาที่การย้ายมาสตางค์ต้องการกำจัด
 */
export function toSatang(value: Prisma.Decimal | string | number): Satang {
  // รับสตริงและตัวเลขด้วย เพราะผู้เรียกจำนวนมากส่งค่าที่พิมพ์มาจากฟอร์มหรือ
  // จากเทสเป็นสตริง การบังคับให้ห่อ Decimal ก่อนทุกจุดไม่ได้เพิ่มความปลอดภัย
  // อะไร แต่เพิ่มโอกาสเขียนผิดในจุดที่ไม่จำเป็น
  const decimal = Prisma.Decimal.isDecimal(value) ? value : new Prisma.Decimal(value);
  return BigInt(decimal.times(SATANG_PER_BAHT_DECIMAL).toDecimalPlaces(0, ROUNDING).toFixed(0)) as Satang;
}

/** แปลงสตางค์กลับเป็น Decimal บาท สำหรับโค้ดและหน้าจอที่ยังใช้ Decimal */
export function fromSatang(value: Satang): Prisma.Decimal {
  return new Prisma.Decimal(value.toString()).dividedBy(SATANG_PER_BAHT_DECIMAL).toDecimalPlaces(MONEY_DECIMALS);
}

/** แปลงอัตราจาก Decimal เป็น RateE4 ปัดครึ่งขึ้นที่ทศนิยมตำแหน่งที่สี่ */
export function toRateE4(value: Prisma.Decimal | string | number): RateE4 {
  const decimal = Prisma.Decimal.isDecimal(value) ? value : new Prisma.Decimal(value);
  return BigInt(decimal.times(RATE_SCALE_DECIMAL).toDecimalPlaces(0, ROUNDING).toFixed(0)) as RateE4;
}

/** แปลง RateE4 กลับเป็น Decimal สำหรับแสดงผล */
export function fromRateE4(value: RateE4): Prisma.Decimal {
  return new Prisma.Decimal(value.toString()).dividedBy(RATE_SCALE_DECIMAL);
}

/** ยอดจ่ายของหนึ่งรายการ เทียบเท่า itemPayout แบบสตางค์ */
export function itemPayoutSatang(stake: Satang, payoutRateSnapshot: RateE4): Satang {
  return divideRoundHalfUp(stake * payoutRateSnapshot, RATE_SCALE) as Satang;
}

/** อัตราจ่ายเลขอั้น เทียบเท่า reducedPayoutRate แบบ RateE4 */
export function reducedPayoutRateE4(payoutRate: RateE4, prizeTypeCode?: number): RateE4 {
  if (prizeTypeCode === 5 || prizeTypeCode === 6 || prizeTypeCode === 103 || prizeTypeCode === 104) {
    return (38n * RATE_SCALE) as RateE4;
  }
  return divideRoundHalfUp(payoutRate, 2n) as RateE4;
}

/** คอมมิชชันของ Agent เทียบเท่า commissionOf แบบสตางค์ */
export function commissionOfSatang(input: {
  gross: Satang;
  payout: Satang;
  commissionRatePercent: RateE4;
}): Satang {
  const base = COMMISSION_BASE === "GROSS" ? input.gross : ((input.gross - input.payout) as Satang);
  // ฐานติดลบแปลว่าจ่ายรางวัลมากกว่ายอดขาย ไม่คิดคอมเป็นค่าติดลบ
  const safeBase = base < 0n ? ZERO_SATANG : base;
  return divideRoundHalfUp(safeBase * input.commissionRatePercent, PERCENT_SCALE) as Satang;
}

/**
 * ผลสุทธิของ Agent เทียบเท่า netOf แบบสตางค์
 *
 * ไม่มีการปัดเลย เพราะทุกตัวที่รับเข้ามาเป็นจำนวนเต็มสตางค์อยู่แล้ว
 * ต่างจากฝั่ง Decimal ที่ต้องเรียก toMoney กันค่าที่หลุดมาเกินสองตำแหน่ง
 */
export function netOfSatang(input: { gross: Satang; payout: Satang; commission: Satang }): Satang {
  return (input.gross - input.payout - input.commission) as Satang;
}

/** รวมเงินหลายตัว แม่นยำสัมบูรณ์เพราะเป็นการบวกจำนวนเต็ม */
export function sumSatang(values: readonly Satang[]): Satang {
  return values.reduce<bigint>((accumulator, value) => accumulator + value, 0n) as Satang;
}

/* ======================================================================
 * ตัวช่วยจัดรูปแบบและแปลงหน่วย สำหรับจุดที่อ่านค่าจากคอลัมน์เงิน
 *
 * ทำไมต้องมี
 *   ตอนเปลี่ยนคอลัมน์เงินเป็นจำนวนเต็มสตางค์ มีจุดที่เรียก .toFixed() อยู่
 *   เกือบร้อยจุด ถ้าแก้มือทีละจุดด้วย fromSatang(x).toFixed(2) จะมีโอกาส
 *   หยิบสเกลผิด (คูณร้อยกับคูณหนึ่งหมื่น) ซึ่งทำให้ตัวเลขเพี้ยนร้อยเท่า
 *   และความผิดแบบนั้นอ่านโค้ดแล้วไม่เห็น
 *
 *   แยกเป็นสองชุดตามความหมาย ชื่อฟังก์ชันจึงบอกสเกลเอง ที่เรียกใช้ไม่ต้องรู้
 *   ว่าต้องหารเท่าไร และหยิบผิดฟังก์ชันจะเห็นได้จากชื่อ
 *
 * รับ Decimal ด้วย เพราะระหว่างการย้ายจะมีทั้งคอลัมน์ที่แปลงแล้วและยังไม่แปลง
 * อยู่ในนิพจน์เดียวกัน เมื่อย้ายครบแล้วค่อยบีบชนิดให้แคบลง
 * ====================================================================== */

/**
 * เงินเป็น Decimal บาท รับสตางค์ (bigint) หรือบาท (Decimal) ก็ได้
 *
 * ตัวเลข number ถูกปฏิเสธเสียงดัง ไม่ใช่เดาหน่วยให้
 *   ชนิดห้ามส่ง number อยู่แล้ว ทางเดียวที่ number จะมาถึงคือผ่านช่องที่ชนิด
 *   หลวม เช่น ผลของ raw SQL ที่ประกาศเป็น unknown ซึ่งเกิดขึ้นจริงตอนย้าย:
 *   CAST(... AS INTEGER) บน Postgres เป็น int4 แล้ว Prisma คืนมาเป็น number
 *   ไม่ใช่ bigint ค่าเลยถูกมองว่าเป็นบาททั้งที่เป็นสตางค์ และผิดไปร้อยเท่า
 *   โดยไม่มีอะไรฟ้อง การเดาแทนจะกลบบัคชนิดนี้ไว้ จึงเลือกให้ล้มทันที
 */
export function moneyDecimal(value: bigint | Prisma.Decimal | null | undefined): Prisma.Decimal {
  if (value === null || value === undefined) return ZERO;
  if (typeof value === "bigint") return fromSatang(value as Satang);
  if (typeof value === "number") {
    throw new Error(`moneyDecimal ได้ number (${value}) ซึ่งไม่บอกหน่วย — ให้ SQL คืน BIGINT หรือแปลงที่ต้นทาง`);
  }
  return value;
}

/** อัตราเป็น Decimal รับหน่วยหนึ่งในหมื่น (bigint) หรืออัตราตรง (Decimal) ก็ได้ */
export function rateDecimal(value: bigint | Prisma.Decimal | null | undefined): Prisma.Decimal {
  if (value === null || value === undefined) return ZERO;
  if (typeof value === "bigint") return fromRateE4(value as RateE4);
  // เหตุผลเดียวกับ moneyDecimal: number ไม่บอกหน่วย จึงไม่เดาให้
  if (typeof value === "number") {
    throw new Error(`rateDecimal ได้ number (${value}) ซึ่งไม่บอกหน่วย — ให้ SQL คืน BIGINT หรือแปลงที่ต้นทาง`);
  }
  return value;
}

/** เงินเป็นสตริงสองตำแหน่ง */
export function moneyText(value: bigint | Prisma.Decimal | null | undefined): string {
  return moneyDecimal(value).toFixed(MONEY_DECIMALS);
}

/** อัตราเป็นสตริงสี่ตำแหน่ง */
export function rateText(value: bigint | Prisma.Decimal | null | undefined): string {
  return rateDecimal(value).toFixed(4);
}

/*
 * คู่แฝดที่รับค่าว่างได้ สำหรับคอลัมน์ที่เป็น null ได้ เช่น เพดานที่ไม่จำกัด
 * หรือวงเงินที่ไม่ได้กำหนด
 *
 * แยกเป็นฟังก์ชันคนละตัวโดยตั้งใจ ไม่ให้ toSatang รับ null แล้วคืน 0 เพราะ
 * null หมายถึง "ไม่กำหนด" ไม่ใช่ "ศูนย์" การกลืนความต่างนี้จะทำให้เพดานที่
 * ไม่จำกัดกลายเป็นเพดานศูนย์ ซึ่งปฏิเสธทุกบิลโดยไม่มีใครรู้ว่าทำไม
 */

/** เงินที่อาจเป็นค่าว่าง -> สตางค์ หรือ null */
export function toSatangOrNull(value: Prisma.Decimal | string | number | null | undefined): Satang | null {
  return value === null || value === undefined ? null : toSatang(value);
}

/** อัตราที่อาจเป็นค่าว่าง -> หน่วยหนึ่งในหมื่น หรือ null */
export function toRateE4OrNull(value: Prisma.Decimal | string | number | null | undefined): RateE4 | null {
  return value === null || value === undefined ? null : toRateE4(value);
}

/*
 * คู่แฝดฝั่งอ่านที่รักษาค่า null ไว้
 *
 * moneyDecimal(null) คืนศูนย์ ซึ่งสะดวกตอนรวมยอดแต่เป็นกับดักร้ายแรงกับคอลัมน์
 * ที่ null หมายถึง "ไม่กำหนด" ไม่ใช่ "ศูนย์"
 *
 * เจอจริงตอนย้าย: เพดานเลขของงวดที่ตั้งเป็นไม่จำกัด (numberCap = null) ถูกแปลง
 * เป็นศูนย์ ทำให้ทุกบิลถูกปฏิเสธด้วยข้อความ "เลขเต็ม ยอดครบ 0 บาทแล้ว"
 * ซึ่งอ่านแล้วไม่มีทางเดาว่าต้นเหตุคือการแปลงหน่วย
 *
 * คอลัมน์ที่ null มีความหมาย: numberCap, creditLimit, perNumberLimit,
 * maxStakePerItem, packagePrice, capStake, commissionBaseRateSnapshot
 * และ commissionPromotion* ทั้งชุด
 */

/** เงิน -> Decimal บาท โดย null ยังเป็น null */
export function moneyDecimalOrNull(value: bigint | Prisma.Decimal | null | undefined): Prisma.Decimal | null {
  return value === null || value === undefined ? null : moneyDecimal(value);
}

/** อัตรา -> Decimal โดย null ยังเป็น null */
export function rateDecimalOrNull(value: bigint | Prisma.Decimal | null | undefined): Prisma.Decimal | null {
  return value === null || value === undefined ? null : rateDecimal(value);
}
