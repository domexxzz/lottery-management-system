import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { buildReadOnlyBusinessContext } from "./read-only-context";

let f: Fixtures;

beforeEach(async () => {
  f = await freshFixtures();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Owner AI read-only business context", () => {
  test("คำถามข้อมูลทั้งหมดเปิดโมดูลธุรกิจครบ แต่ไม่มีเครื่องมือแก้ไข", async () => {
    const context = await buildReadOnlyBusinessContext(f.actors.OWNER, "ขอดูข้อมูลทั้งหมดในระบบ");

    expect(context.accessMode).toBe("READ_ONLY");
    expect(context.safety.mutationToolsAvailable).toBe(false);
    expect(context.queryIntent.includedDetailModules).toEqual([
      "users",
      "bills_and_items",
      "results",
      "settlements",
      "evidence_and_payments",
      "audit",
    ]);
    expect(context.rulebook).toHaveLength(3);
    expect(context.directory.agents).toHaveLength(2);
    expect(context.directory.draws).toHaveLength(1);
  });

  test("ไม่ส่ง password hash หรือ session token/hash ให้โมเดล", async () => {
    await prisma.user.update({
      where: { id: f.users.owner.id },
      data: { passwordHash: "SECRET_PASSWORD_HASH_MUST_NOT_LEAK" },
    });
    await prisma.session.create({
      data: {
        userId: f.users.owner.id,
        tokenHash: "SECRET_SESSION_HASH_MUST_NOT_LEAK",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const serialized = JSON.stringify(
      await buildReadOnlyBusinessContext(f.actors.OWNER, "ขอดูบัญชีผู้ใช้ทั้งหมด"),
    );
    expect(serialized).not.toContain("SECRET_PASSWORD_HASH_MUST_NOT_LEAK");
    expect(serialized).not.toContain("SECRET_SESSION_HASH_MUST_NOT_LEAK");
  });

  test("การสร้าง context ไม่เปลี่ยนจำนวนข้อมูลในฐานข้อมูล", async () => {
    const before = await Promise.all([
      prisma.user.count(),
      prisma.agent.count(),
      prisma.draw.count(),
      prisma.bill.count(),
      prisma.auditEvent.count(),
    ]);

    await buildReadOnlyBusinessContext(f.actors.OWNER, "ขอดูข้อมูลทั้งหมดในระบบ");

    const after = await Promise.all([
      prisma.user.count(),
      prisma.agent.count(),
      prisma.draw.count(),
      prisma.bill.count(),
      prisma.auditEvent.count(),
    ]);
    expect(after).toEqual(before);
  });
});

/*
 * การจับชื่อลูกค้าจากคำถาม
 *
 * ของเดิมโหลดชื่อลูกค้าที่ไม่ซ้ำกันทั้งองค์กรมากรองใน JS ซึ่งโตตามจำนวนบิล
 * แบบไม่มีเพดาน ย้ายไปให้ Postgres เทียบแล้ว เทสชุดนี้จึงล็อกพฤติกรรมที่
 * ต้องไม่เปลี่ยน และล็อกกรณีที่โค้ดใหม่พลาดได้ง่ายกว่าเดิม
 */
/*
 * การจับชื่อลูกค้าจากคำถาม
 *
 * ของเดิมโหลดชื่อลูกค้าที่ไม่ซ้ำกันทั้งองค์กรขึ้นมากรองใน JS ซึ่งโตตามจำนวนบิล
 * แบบไม่มีเพดาน และทำงานทุกครั้งที่มีคนพิมพ์ถาม ย้ายไปให้ Postgres เทียบแล้ว
 * เทสชุดนี้ล็อกพฤติกรรมที่ต้องไม่เปลี่ยน โดยดูที่บิลที่ถูกส่งเข้าบริบทจริง
 * ไม่ใช่ดูค่ากลางทาง เพราะบิลคือสิ่งที่โมเดลได้เห็น
 */
describe("จับชื่อลูกค้าที่ถูกเอ่ยถึงในคำถาม", () => {
  async function billFor(title: string) {
    const { createDraftBill, replaceDraftItems } = await import("@/lib/bills/service");
    const { billId } = await createDraftBill(f.actors.AGENT1, { drawId: f.draw.id, title });
    await replaceDraftItems(f.actors.AGENT1, billId, [
      { prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" },
    ]);
    return billId;
  }

  const customersIn = (context: Awaited<ReturnType<typeof buildReadOnlyBusinessContext>>) =>
    context.details.bills.map((bill) => bill.customerReference);

  test("ถามถึงชื่อไหน ได้บิลของคนนั้น ไม่พาคนอื่นมาด้วย", async () => {
    await billFor("สมชาย");
    await billFor("วิภาดา");

    const customers = customersIn(await buildReadOnlyBusinessContext(f.actors.OWNER, "บิลของลูกค้าสมชายมีกี่ใบ"));

    expect(customers).toContain("สมชาย");
    expect(customers).not.toContain("วิภาดา");
  });

  test("ไม่เอ่ยชื่อใครเลย ได้บิลล่าสุดตามปกติ ไม่ใช่ว่าง", async () => {
    await billFor("สมชาย");
    const customers = customersIn(await buildReadOnlyBusinessContext(f.actors.OWNER, "ขอดูบิลล่าสุด"));
    expect(customers).toContain("สมชาย");
  });

  /*
   * % กับ _ เป็นอักขระแทนตัวอื่นของ LIKE ถ้าไม่ escape ลูกค้าชื่อ "ลูกค้า100%"
   * จะกลายเป็นแพตเทิร์นที่ตรงกับทุกคำถามที่มีคำว่า ลูกค้า100 อยู่
   */
  test("ชื่อที่มีอักขระของ LIKE ไม่กลายเป็นตัวแทนตัวอื่น", async () => {
    await billFor("ลูกค้า100%");
    await billFor("วิภาดา");

    const exact = customersIn(await buildReadOnlyBusinessContext(f.actors.OWNER, "บิลของลูกค้า100% วันนี้"));
    expect(exact).toContain("ลูกค้า100%");
    expect(exact).not.toContain("วิภาดา");
  });

  // เคสข้างบนจับไม่ได้ว่า escape จริงไหม เพราะ % ท้ายชื่อตรงกับคำถามอยู่ดี
  // _ กลางชื่อต้องตรงกับ _ เท่านั้น ไม่ใช่อักขระอะไรก็ได้หนึ่งตัว
  test("_ ในชื่อลูกค้าไม่ตรงกับอักขระอื่น", async () => {
    await billFor("ร้าน_ดี");
    await billFor("ป้า%ศรี");
    await billFor("สมชาย");

    // เอ่ยชื่อสมชายด้วย เพื่อให้เข้าทางจับชื่อ ถ้าไม่ตรงใครเลยระบบจะคืนบิลล่าสุดทั้งหมดแทน
    const unrelated = customersIn(await buildReadOnlyBusinessContext(f.actors.OWNER, "บิลของสมชาย ร้านXดี กับป้าคนนี้ศรี"));
    expect(unrelated).toContain("สมชาย");
    expect(unrelated).not.toContain("ร้าน_ดี");
    expect(unrelated).not.toContain("ป้า%ศรี");

    const exact = customersIn(await buildReadOnlyBusinessContext(f.actors.OWNER, "บิลของร้าน_ดี"));
    expect(exact).toContain("ร้าน_ดี");
  });
});
