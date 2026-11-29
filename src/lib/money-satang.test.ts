import { describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import {
  commissionOf,
  commissionOfSatang,
  fromRateE4,
  fromSatang,
  itemPayout,
  itemPayoutSatang,
  netOf,
  netOfSatang,
  reducedPayoutRate,
  reducedPayoutRateE4,
  sumMoney,
  sumSatang,
  toRateE4,
  toSatang,
  type Satang,
} from "./money";

/**
 * เทสชุดนี้คือตัวค้ำทั้งการย้ายไป D1
 *
 * การย้ายไป Cloudflare D1 บังคับให้เลิกเก็บเงินเป็น decimal เพราะ SQLite
 * ไม่มีชนิดนั้นจริงและจะกลายเป็น float งานเปลี่ยนไปใช้จำนวนเต็มสตางค์แตะ
 * ทุกสูตรที่เกี่ยวกับเงินของ Agent ซึ่งเป็นจุดที่บั๊กแปลเป็นเงินหายทันที
 *
 * จึงไม่พอที่จะเทสว่าสูตรใหม่ "ดูถูก" ต้องเทสว่ามันให้ผลลัพธ์ตรงกับสูตรเดิม
 * ที่ production ใช้อยู่ ทุกกรณี ไม่ใช่แค่กรณีที่คนเขียนเทสนึกออก
 *
 * วิธี: เทียบผลของสองชุดบนคู่ค่านับพันคู่ ที่สุ่มแบบกำหนดเมล็ดไว้ (ล้มแล้ว
 * ทำซ้ำได้เสมอ) บวกกรณีขอบที่เลือกมือ โดยเน้นค่าที่ลงท้าย .5 พอดี เพราะ
 * ตรงนั้นคือที่เดียวที่กฎการปัดจะเผยตัวว่าต่างกัน
 *
 * ขอบเขตที่เทียบกันได้: เงินทศนิยมไม่เกิน 2 ตำแหน่งและอัตราไม่เกิน 4 ตำแหน่ง
 * ซึ่งคือสิ่งที่ฐานข้อมูลเก็บจริง (Decimal(18,2) และ Decimal(7,4))
 * ค่าที่ละเอียดกว่านั้นแทนด้วยสตางค์ไม่ได้อยู่แล้วตามนิยาม
 */

const d = (value: string | number) => new Prisma.Decimal(value);

const ZERO_PAYOUT = 0n as Satang;

/** ตัวสุ่มแบบกำหนดเมล็ด ไม่ใช้ Math.random เพื่อให้เทสที่แดงทำซ้ำได้ */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/** จำนวนเงินทศนิยมสองตำแหน่ง ตามที่คอลัมน์เงินเก็บได้ */
function randomMoney(random: () => number, maxBaht: number): Prisma.Decimal {
  const satang = Math.floor(random() * maxBaht * 100);
  return d(satang).dividedBy(100);
}

/** อัตราทศนิยมสี่ตำแหน่ง ตามที่คอลัมน์อัตราเก็บได้ */
function randomRate(random: () => number, maxRate: number): Prisma.Decimal {
  const units = Math.floor(random() * maxRate * 10_000);
  return d(units).dividedBy(10_000);
}

/*
 * เงินทศนิยมไม่เกินสองตำแหน่ง ซึ่งคือทุกอย่างที่คอลัมน์เงินเก็บได้จริง
 * (ตรวจแล้วว่าทุกคอลัมน์เงินใน schema เป็น Decimal(18,2) และทุกคอลัมน์
 * อัตราเป็น Decimal(7,4) หรือ Decimal(12,4) สตางค์จึงแทนได้ครบไม่เสียค่า)
 *
 * ค่าที่ละเอียดกว่าสตางค์ เช่น 1.005 แทนด้วยจำนวนเต็มสตางค์ไม่ได้ตามนิยาม
 * จึงไม่อยู่ในชุดนี้ และมี describe แยกด้านล่างกำกับพฤติกรรมของมันไว้
 */
const MONEY_EDGE_CASES = [
  "0", "0.01", "0.5", "0.99", "1", "1.01", "10.50", "33.33", "99.99",
  "333.33", "1000", "20000.07", "123456.78", "9999999.99",
].map(d);

const RATE_EDGE_CASES = [
  "0", "0.0001", "0.5", "1", "2.5", "3.2", "22.5", "25", "30", "32",
  "37.5", "38", "75", "550.5", "650", "900", "999.9999",
].map(d);

describe("toSatang และ fromSatang — เดินทางไปกลับโดยไม่เสียค่า", () => {
  test.each(MONEY_EDGE_CASES.map((value) => [value.toFixed(2)]))("%s", (text) => {
    const original = d(text);
    expect(fromSatang(toSatang(original)).toFixed(2)).toBe(original.toFixed(2));
  });

  test("ปัดครึ่งขึ้นเหมือน toMoney เมื่อค่าละเอียดกว่าสตางค์", () => {
    expect(toSatang(d("1.005"))).toBe(101n);
    expect(toSatang(d("1.004"))).toBe(100n);
    expect(toSatang(d("-1.005"))).toBe(-101n);
  });

  test("อัตราเดินทางไปกลับได้ครบสี่ตำแหน่ง", () => {
    for (const rate of RATE_EDGE_CASES) {
      expect(fromRateE4(toRateE4(rate)).toFixed(4)).toBe(rate.toFixed(4));
    }
  });
});

describe("ค่าที่ละเอียดกว่าสตางค์", () => {
  /*
   * ฝั่ง Decimal คูณค่าเต็มก่อนแล้วปัดผลลัพธ์ครั้งเดียว ส่วนฝั่งสตางค์ต้อง
   * ปัดค่าตั้งต้นให้ลงสตางค์ก่อนคูณ เพราะเก็บละเอียดกว่านั้นไม่ได้
   * สองวิธีนี้ให้ผลต่างกันได้ และนั่นไม่ใช่บั๊ก แต่เป็นผลของการเปลี่ยน
   * หน่วยเก็บข้อมูล ต้องเขียนกำกับไว้ไม่ใช่ปล่อยให้คนรุ่นหลังมาเจอเอง
   *
   * กรณีนี้เกิดกับข้อมูลจริงไม่ได้ เพราะคอลัมน์เงินเก็บแค่สองตำแหน่ง
   * และค่ากลางทุกตัวผ่าน toMoney ซึ่งปัดลงสองตำแหน่งก่อนแล้ว
   */
  test("ปัดลงสตางค์ก่อนคูณ ไม่ใช่คูณแล้วค่อยปัด", () => {
    // 1.005 ปัดเป็น 1.01 สตางค์ก่อน แล้ว x 0.5 ได้ 0.505 ปัดเป็น 0.51
    expect(fromSatang(itemPayoutSatang(toSatang(d("1.005")), toRateE4(d("0.5")))).toFixed(2)).toBe("0.51");
    // ฝั่ง Decimal คูณเต็ม 1.005 x 0.5 = 0.5025 แล้วปัดได้ 0.50
    expect(itemPayout(d("1.005"), d("0.5")).toFixed(2)).toBe("0.50");
  });

  test("toSatang ปัดครึ่งขึ้นตามกฎเดียวกับ toMoney", () => {
    expect(toSatang(d("99.995"))).toBe(10_000n);
    expect(toSatang(d("99.994"))).toBe(9_999n);
  });
});

describe("itemPayoutSatang ให้ผลตรงกับ itemPayout", () => {
  test("ทุกคู่ของกรณีขอบ", () => {
    for (const stake of MONEY_EDGE_CASES) {
      for (const rate of RATE_EDGE_CASES) {
        const expected = itemPayout(stake, rate).toFixed(2);
        const actual = fromSatang(itemPayoutSatang(toSatang(stake), toRateE4(rate))).toFixed(2);
        expect(actual, `stake=${stake.toFixed(2)} rate=${rate.toFixed(4)}`).toBe(expected);
      }
    }
  });

  test("คู่สุ่ม 2000 คู่", () => {
    const random = seededRandom(20_261_129);
    for (let index = 0; index < 2000; index += 1) {
      const stake = randomMoney(random, 100_000);
      const rate = randomRate(random, 1000);
      const expected = itemPayout(stake, rate).toFixed(2);
      const actual = fromSatang(itemPayoutSatang(toSatang(stake), toRateE4(rate))).toFixed(2);
      expect(actual, `stake=${stake.toFixed(2)} rate=${rate.toFixed(4)}`).toBe(expected);
    }
  });

  test("ค่าที่ตกครึ่งพอดี ซึ่งเป็นที่เดียวที่กฎการปัดเผยตัว", () => {
    // 0.01 บาท × 50.0000 = 0.5 สตางค์พอดี
    const cases: [string, string][] = [
      ["0.01", "0.5"], ["0.01", "1.5"], ["0.03", "0.5"], ["0.05", "0.1"],
      ["1.11", "0.5"], ["33.33", "1.5"], ["0.07", "2.5"],
    ];
    for (const [stake, rate] of cases) {
      expect(
        fromSatang(itemPayoutSatang(toSatang(d(stake)), toRateE4(d(rate)))).toFixed(2),
        `stake=${stake} rate=${rate}`,
      ).toBe(itemPayout(d(stake), d(rate)).toFixed(2));
    }
  });
});

describe("commissionOfSatang ให้ผลตรงกับ commissionOf", () => {
  test("ทุกคู่ของกรณีขอบ", () => {
    for (const gross of MONEY_EDGE_CASES) {
      for (const rate of RATE_EDGE_CASES) {
        const expected = commissionOf({ gross, payout: d(0), commissionRatePercent: rate }).toFixed(2);
        const actual = fromSatang(commissionOfSatang({
          gross: toSatang(gross),
          payout: toSatang(d(0)),
          commissionRatePercent: toRateE4(rate),
        })).toFixed(2);
        expect(actual, `gross=${gross.toFixed(2)} rate=${rate.toFixed(4)}`).toBe(expected);
      }
    }
  });

  test("คู่สุ่ม 2000 คู่ รวมกรณีที่จ่ายรางวัลมากกว่ายอดขาย", () => {
    const random = seededRandom(778_899);
    for (let index = 0; index < 2000; index += 1) {
      const gross = randomMoney(random, 5_000_000);
      const payout = randomMoney(random, 10_000_000);
      const rate = randomRate(random, 60);
      const expected = commissionOf({ gross, payout, commissionRatePercent: rate }).toFixed(2);
      const actual = fromSatang(commissionOfSatang({
        gross: toSatang(gross),
        payout: toSatang(payout),
        commissionRatePercent: toRateE4(rate),
      })).toFixed(2);
      expect(actual, `gross=${gross.toFixed(2)} payout=${payout.toFixed(2)} rate=${rate.toFixed(4)}`).toBe(expected);
    }
  });

  test("อัตราโปรโมชัน 32% ได้ตัวเลขที่ตั้งไว้เป๊ะ ไม่ใช่ 31.97", () => {
    const commission = commissionOfSatang({
      gross: toSatang(d("20000")),
      payout: ZERO_PAYOUT,
      commissionRatePercent: toRateE4(d("32")),
    });
    expect(fromSatang(commission).toFixed(2)).toBe("6400.00");
  });
});

describe("netOfSatang ให้ผลตรงกับ netOf", () => {
  test("คู่สุ่ม 2000 คู่ ทั้งบวกและลบ", () => {
    const random = seededRandom(424_242);
    for (let index = 0; index < 2000; index += 1) {
      const gross = randomMoney(random, 5_000_000);
      const payout = randomMoney(random, 10_000_000);
      const commission = randomMoney(random, 1_000_000);
      const expected = netOf({ gross, payout, commission }).toFixed(2);
      const actual = fromSatang(netOfSatang({
        gross: toSatang(gross),
        payout: toSatang(payout),
        commission: toSatang(commission),
      })).toFixed(2);
      expect(actual).toBe(expected);
    }
  });
});

describe("sumSatang ให้ผลตรงกับ sumMoney", () => {
  test("ชุดค่าสุ่ม 300 ชุด ชุดละไม่เกิน 50 รายการ", () => {
    const random = seededRandom(31_415_926);
    for (let round = 0; round < 300; round += 1) {
      const count = 1 + Math.floor(random() * 50);
      const values = Array.from({ length: count }, () => randomMoney(random, 100_000));
      const expected = sumMoney(values).toFixed(2);
      const actual = fromSatang(sumSatang(values.map(toSatang))).toFixed(2);
      expect(actual).toBe(expected);
    }
  });

  test("ชุดว่างได้ศูนย์", () => {
    expect(fromSatang(sumSatang([])).toFixed(2)).toBe("0.00");
  });

  test("ไม่เพี้ยนแบบ float ซึ่งเป็นเหตุผลทั้งหมดที่ทำเรื่องนี้", () => {
    // SQLite เก็บ DECIMAL เป็น float: SUM(0.1, 0.2) ได้ 0.30000000000000004
    const sum = sumSatang([toSatang(d("0.1")), toSatang(d("0.2"))]);
    expect(sum).toBe(30n);
    expect(fromSatang(sum).toFixed(2)).toBe("0.30");
  });

  test("รวมยอดหนึ่งแสนรายการยังแม่นยำสัมบูรณ์", () => {
    const values = Array.from({ length: 100_000 }, () => 1n as Satang); // หนึ่งสตางค์ต่อรายการ
    expect(sumSatang(values)).toBe(100_000n);
  });
});

describe("reducedPayoutRateE4 ให้ผลตรงกับ reducedPayoutRate", () => {
  test("ทุกอัตราในกรณีขอบ", () => {
    for (const rate of RATE_EDGE_CASES) {
      expect(
        fromRateE4(reducedPayoutRateE4(toRateE4(rate))).toFixed(4),
        `rate=${rate.toFixed(4)}`,
      ).toBe(reducedPayoutRate(rate).toFixed(4));
    }
  });

  test.each([5, 6, 103, 104])("รหัส %i ใช้กติกา 38 ตามธุรกิจ", (code) => {
    expect(fromRateE4(reducedPayoutRateE4(toRateE4(d("75")), code)).toFixed(4))
      .toBe(reducedPayoutRate(d("75"), code).toFixed(4));
  });

  test("อัตราคี่ที่หารสองไม่ลงตัวในหน่วยหนึ่งในหมื่น", () => {
    // 0.0001 / 2 = 0.00005 ซึ่งละเอียดกว่าที่เก็บได้ ต้องปัดเหมือนกันทั้งสองชุด
    expect(fromRateE4(reducedPayoutRateE4(toRateE4(d("0.0001")))).toFixed(4))
      .toBe(reducedPayoutRate(d("0.0001")).toFixed(4));
  });
});

describe("รอบจริงหนึ่งรอบ คำนวณด้วยสตางค์ทั้งเส้น", () => {
  test("ได้ตัวเลขเดียวกับที่ฝั่ง Decimal ให้", () => {
    const stakes = ["100", "50"].map(d);
    const grossDecimal = sumMoney(stakes);
    const payoutDecimal = sumMoney([itemPayout(d("100"), d("900"))]);
    const commissionDecimal = commissionOf({ gross: grossDecimal, payout: payoutDecimal, commissionRatePercent: d("25") });
    const netDecimal = netOf({ gross: grossDecimal, payout: payoutDecimal, commission: commissionDecimal });

    const gross = sumSatang(stakes.map(toSatang));
    const payout = sumSatang([itemPayoutSatang(toSatang(d("100")), toRateE4(d("900")))]);
    const commission = commissionOfSatang({ gross, payout, commissionRatePercent: toRateE4(d("25")) });
    const net = netOfSatang({ gross, payout, commission });

    expect(fromSatang(gross).toFixed(2)).toBe(grossDecimal.toFixed(2));
    expect(fromSatang(payout).toFixed(2)).toBe(payoutDecimal.toFixed(2));
    expect(fromSatang(commission).toFixed(2)).toBe(commissionDecimal.toFixed(2));
    expect(fromSatang(net).toFixed(2)).toBe(netDecimal.toFixed(2));
    expect(fromSatang(net).toFixed(2)).toBe("-89887.50");
  });
});

describe("เพดานของชนิดข้อมูล", () => {
  test("คูณเงินก้อนใหญ่กับอัตรา 900 เท่าไม่ล้น เพราะใช้ bigint ไม่ใช่ number", () => {
    // หนึ่งล้านบาท คูณ 900 เท่า = 900 ล้านบาท = 9e10 สตางค์
    // ตัวกลางของการคูณคือ 1e8 × 9e6 = 9e14 ซึ่งเกินช่วงปลอดภัยของ number ไปแล้ว
    const payout = itemPayoutSatang(toSatang(d("1000000")), toRateE4(d("900")));
    expect(payout).toBe(90_000_000_000n);
    expect(fromSatang(payout).toFixed(2)).toBe("900000000.00");
  });

  test("ค่าที่ทะลุ 2^53 ยังแม่นยำทุกสตางค์", () => {
    const huge = 9_007_199_254_740_993n as Satang; // 2^53 + 1 สตางค์
    expect(sumSatang([huge, 1n as Satang])).toBe(9_007_199_254_740_994n);
  });
});
