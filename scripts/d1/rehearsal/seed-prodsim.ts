/**
 * สร้างข้อมูลจำลอง production ด้วยโค้ดของ production (main) ลงฐาน lottery_prodsim สำหรับซ้อมย้าย (scripts/d1/CUTOVER.md)
 * ต้องรันจาก checkout ของ main (เช่น worktree ../lottery-hotfix) เพราะใช้ Prisma client และ service ของ schema เดิม
 * คัดลอกไฟล์นี้ไปที่ <checkout ของ main>/scripts/ แล้วรัน DATABASE_URL=<lottery_prodsim> npx tsx scripts/seed-prodsim.ts
 * ใช้ซ้อมขั้นย้ายข้อมูลไป D1 ของสาขา phase-2c-satang
 */
import { prisma } from "@/lib/db";
import { createFixtures } from "@/test/fixtures";
import { createDraftBill, placeBill, softDeleteBillBeforeCutoff } from "@/lib/bills/service";
import { lockDrawManually } from "@/lib/draws/service";
import { enterResult } from "@/lib/results/service";
import { calculateSettlement, approveSettlement } from "@/lib/settlement/service";
import { addRestriction } from "@/lib/draws/restrictions";
import { markAgentCommissionPaid } from "@/lib/reports/commission-payment";

async function main() {
  if (!process.env.DATABASE_URL?.includes("/lottery_prodsim")) throw new Error("ต้องชี้ lottery_prodsim เท่านั้น");
  process.env.BILL_ORDER_EVIDENCE_REQUIRED = "false";
  process.env.BILL_PAYMENT_EVIDENCE_REQUIRED = "false";
  const f = await createFixtures();
  const top = f.prizeTypes.threeTop.id;
  const tod = f.prizeTypes.threeTod.id;
  const run = f.prizeTypes.runTop.id;

  // งวดที่ปิดบัญชีแล้ว: บิลหลายใบ ยอดมีเศษสตางค์ บิลถูกยกเลิกหนึ่งใบ บิลร่างค้างหนึ่งใบ
  const stakes = ["10.25", "99.99", "500", "1.50", "734.75", "7.05", "60", "15.10"];
  let n = 0;
  for (const actor of [f.actors.AGENT1, f.actors.AGENT2]) {
    for (let i = 0; i < 12; i += 1) {
      const number = String((n * 37 + 123) % 1000).padStart(3, "0");
      await placeBill(actor, {
        drawId: f.draw.id,
        title: `ลูกค้า ${n % 7}`,
        items: [
          { prizeTypeId: top, number, stake: stakes[n % stakes.length]! },
          { prizeTypeId: tod, number: String((n * 53 + 321) % 1000).padStart(3, "0"), stake: stakes[(n + 3) % stakes.length]! },
          { prizeTypeId: run, number: String(n % 10), stake: "5" },
        ],
      });
      n += 1;
    }
  }
  const cancel = await placeBill(f.actors.AGENT1, { drawId: f.draw.id, title: "ยกเลิก", items: [{ prizeTypeId: top, number: "999", stake: "40" }] });
  await softDeleteBillBeforeCutoff(f.actors.AGENT1, cancel.billId);
  await createDraftBill(f.actors.AGENT2, { drawId: f.draw.id, title: "ร่างค้าง" });
  await lockDrawManually(f.actors.ADMIN, f.draw.id);
  for (const [prizeTypeId, value] of [[top, "160"], [tod, "374"], [run, "123"]] as const) await enterResult(f.actors.ADMIN, { drawId: f.draw.id, prizeTypeId, value });
  await calculateSettlement(f.actors.ADMIN, f.draw.id);
  await approveSettlement(f.actors.OWNER, f.draw.id);
  const month = f.draw.cutoffAt.toISOString().slice(0, 7);
  await markAgentCommissionPaid(f.actors.OWNER, { agentId: f.agents.agent1.id, month, note: "โอนแล้ว" });

  // งวดที่ยังเปิดรับ: มีเลขอั้นและบิลยืนยันแล้ว
  const open = await prisma.draw.create({ data: { organizationId: f.org.id, name: "งวดเปิดรับ", opensAt: new Date(Date.now() - 3600_000), cutoffAt: new Date(Date.now() + 86400_000), status: "OPEN" } });
  await addRestriction(f.actors.ADMIN, { drawId: open.id, prizeTypeId: top, number: "777", kind: "REDUCED_RATE" });
  await placeBill(f.actors.AGENT1, { drawId: open.id, title: "ลูกค้าใหม่", items: [{ prizeTypeId: top, number: "777", stake: "33.33" }, { prizeTypeId: top, number: "778", stake: "12.5" }] });

  const [bills, items, settlements, audits] = await Promise.all([prisma.bill.count(), prisma.billItem.count(), prisma.settlement.count(), prisma.auditEvent.count()]);
  console.log(`prodsim: บิล ${bills} · รายการ ${items} · Settlement ${settlements} · audit ${audits}`);
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
