import { beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import {
  addBillItemBeforeCutoff,
  getBill,
  listBetBills,
  placeBill,
  restoreDeletedBill,
  softDeleteBillBeforeCutoff,
  updateBillBeforeCutoff,
  updateBillWithAddedItemsBeforeCutoff,
} from "./service";

/**
 * บิลใหญ่บน D1 (17 ธ.ค. 2569: บิล 169 รายการบันทึกสำเร็จแต่เปิดหน้าบิลไม่ได้)
 *
 * D1 รับได้ 100 parameters ต่อคำสั่ง คำสั่งใดที่ส่ง id ของทุกรายการในบิลจะล้มเมื่อบิลเกินราว 98 รายการ
 * เทสอื่นใช้บิลไม่กี่รายการจึงไม่เห็น ที่นี่ทดสอบถึงเพดานที่หน้าแทงยอมให้ส่ง (500 รายการ)
 */
let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

const bigItems = (count: number) => Array.from({ length: count }, (_, index) => ({
  prizeTypeId: f.prizeTypes.threeTop.id,
  number: String(index).padStart(3, "0"),
  stake: "10",
}));

describe("บิลขนาดใหญ่", () => {
  for (const count of [98, 99, 169, 500]) {
    test(`บิล ${count} รายการ: บันทึก เปิดดู แก้ ลบ และกู้คืนได้`, async () => {
      const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้ารายใหญ่", items: bigItems(count) });

      const bill = await getBill(f.actors.AGENT1, billId);
      expect(bill.items).toHaveLength(count);
      expect(new Set(bill.items.map((item) => item.number)).size).toBe(count);
      expect((await listBetBills(f.actors.AGENT1, { tab: "ALL" })).bills).toHaveLength(1);

      await updateBillBeforeCutoff(f.actors.AGENT1, billId, {
        title: "แก้ชื่อแล้ว",
        items: bill.items.map((item) => ({ id: item.id, prizeTypeId: item.prizeTypeId, number: item.number, stake: "20" })),
      });
      const edited = await getBill(f.actors.AGENT1, billId);
      expect(edited.title).toBe("แก้ชื่อแล้ว");
      expect(edited.totalStake).toBe(BigInt(count) * 2_000n);

      await softDeleteBillBeforeCutoff(f.actors.OWNER, billId);
      expect((await getBill(f.actors.OWNER, billId)).status).toBe("CANCELLED");
      await restoreDeletedBill(f.actors.OWNER, billId);
      expect((await getBill(f.actors.OWNER, billId)).items).toHaveLength(count);
    });
  }

  test("รางวัลย่อยของบิลเกิน 98 รายการมาครบและเรียงยอดจ่ายมากไปน้อย", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้ารายใหญ่", items: bigItems(150) });
    const last = (await getBill(f.actors.AGENT1, billId)).items.at(-1)!;
    for (const [prizeKey, payout] of [["b", 100n], ["c", 900n], ["a", 100n]] as const) {
      await prisma.billItemWinningPrize.create({
        data: { organizationId: f.org.id, billItemId: last.id, prizeTypeId: last.prizeTypeId, resultValue: "000", prizeKey, prizeLabelSnapshot: prizeKey, payoutRateSnapshot: 1n, payout },
      });
    }
    const bill = await getBill(f.actors.AGENT1, billId);
    expect(bill.items.find((item) => item.id === last.id)?.winningPrizes.map((prize) => prize.prizeKey)).toEqual(["c", "a", "b"]);
    expect(bill.items.filter((item) => item.winningPrizes.length > 0)).toHaveLength(1);
  });

  test("เพิ่มรายการเข้าบิลใหญ่ได้ทั้งแบบทีละรายการและจากหน้าแทง", async () => {
    const { billId } = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ลูกค้ารายใหญ่", items: bigItems(150) });
    await addBillItemBeforeCutoff(f.actors.AGENT1, billId, { prizeTypeId: f.prizeTypes.threeTop.id, number: "998", stake: "10" });
    await updateBillWithAddedItemsBeforeCutoff(f.actors.AGENT1, billId, {
      title: "ลูกค้ารายใหญ่",
      items: [...bigItems(150), ...["998", "999"].map((number) => ({ prizeTypeId: f.prizeTypes.threeTop.id, number, stake: "10" }))],
    });
    expect((await getBill(f.actors.AGENT1, billId)).items).toHaveLength(152);
  });
});
