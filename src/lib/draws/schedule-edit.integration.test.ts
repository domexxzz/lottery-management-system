import { beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { freshFixtures, type Fixtures } from "@/test/fixtures";
import { placeBill } from "@/lib/bills/service";
import { createDraw, lockDrawManually, updateThaiDrawSchedule } from "./service";
import { defaultOfficialDrawWindow, officialDrawName, toBangkokDateTimeLocal, upcomingOfficialDrawDates } from "./schedule";

/**
 * งวดหวยรัฐบาล: ค่าเริ่มต้นปิดรับ 20:00 ของวันก่อนงวด และแก้วัน/เวลาได้หลังสร้างจนกว่าจะปิดรับ
 * รันทั้ง Postgres และ D1
 */

let f: Fixtures;
// งวดที่สองถัดไป (อย่างน้อย ~2 สัปดาห์) เวลาปิดรับเริ่มต้นจึงอยู่ในอนาคตเสมอไม่ว่ารันวันไหน
const targetDate = () => upcomingOfficialDrawDates(new Date(), 2)[1]!;
const windowOf = (date: string) => {
  const window = defaultOfficialDrawWindow(date)!;
  return { drawDate: date, opensAt: toBangkokDateTimeLocal(window.opensAt), cutoffAt: toBangkokDateTimeLocal(window.cutoffAt) };
};

beforeEach(async () => {
  f = await freshFixtures();
});

describe("สร้างงวดหวยรัฐบาล", () => {
  test("ค่าเริ่มต้นปิดรับ 20:00 ของวันก่อนงวด สร้างได้", async () => {
    const input = windowOf(targetDate());
    expect(input.cutoffAt.endsWith("T20:00")).toBe(true);
    const { drawId } = await createDraw(f.actors.ADMIN, input);
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: drawId } });
    expect(toBangkokDateTimeLocal(draw.cutoffAt)).toBe(input.cutoffAt);
    expect(draw.name).toBe(officialDrawName(input.drawDate));
  });

  test("ปิดรับเกิน 15:00 ของวันออกผลไม่ได้ (ผลออกบ่ายวันนั้น)", async () => {
    const date = targetDate();
    await expect(createDraw(f.actors.ADMIN, { ...windowOf(date), cutoffAt: `${date}T15:01` })).rejects.toThrow(/15:00/);
    await expect(createDraw(f.actors.ADMIN, { ...windowOf(date), cutoffAt: `${date}T15:00` })).resolves.toBeTruthy();
  });
});

describe("แก้วันและเวลาของงวดหลังสร้าง", () => {
  test("Admin แก้วันงวด เวลาเปิด/ปิดรับได้ ชื่องวดเปลี่ยนตาม มี audit ค่าก่อน/หลัง และบิลเดิมไม่เปลี่ยน", async () => {
    const placed = await placeBill(f.actors.AGENT1, {
      drawId: f.draw.id,
      title: "บิลก่อนแก้เวลา",
      items: [{ prizeTypeId: f.prizeTypes.threeTop.id, number: "123", stake: "10" }],
    });
    const before = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    const input = { ...windowOf(targetDate()), cutoffAt: `${targetDate()}T12:30` };
    // วันเดียวกับงวด 12:30 ก่อน 15:00 จึงรับได้
    const outcome = await updateThaiDrawSchedule(f.actors.ADMIN, f.draw.id, input);

    const [draw, bill, audit] = await Promise.all([
      prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } }),
      prisma.bill.findUniqueOrThrow({ where: { id: placed.billId } }),
      prisma.auditEvent.findFirstOrThrow({ where: { entityType: "Draw", entityId: f.draw.id, action: "UPDATE" }, orderBy: { createdAt: "desc" } }),
    ]);
    expect(outcome.changed).toEqual(["drawDate", "opensAt", "cutoffAt"]);
    expect(draw.name).toBe(officialDrawName(input.drawDate));
    expect(draw.drawDate?.toISOString().slice(0, 10)).toBe(input.drawDate);
    expect(toBangkokDateTimeLocal(draw.opensAt)).toBe(input.opensAt);
    expect(toBangkokDateTimeLocal(draw.cutoffAt)).toBe(input.cutoffAt);
    expect(draw.status).toBe("OPEN");
    expect(draw.writeToken).not.toBe(before.writeToken);
    expect(bill.status).toBe("CONFIRMED");
    expect(audit.reason).toBe("แก้วันและเวลาของงวด");
    expect(audit.before).toMatchObject({ name: "งวดทดสอบ", cutoffAt: before.cutoffAt.toISOString() });
    expect(audit.after).toMatchObject({ name: draw.name, cutoffAt: draw.cutoffAt.toISOString(), changed: ["drawDate", "opensAt", "cutoffAt"] });
  });

  test("แก้เฉพาะเวลาปิดรับ วันงวดเดิม", async () => {
    const created = await createDraw(f.actors.ADMIN, windowOf(targetDate()));
    const input = { ...windowOf(targetDate()), cutoffAt: `${targetDate()}T10:00` };
    const outcome = await updateThaiDrawSchedule(f.actors.OWNER, created.drawId, input);
    expect(outcome.changed).toEqual(["cutoffAt"]);
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: created.drawId } });
    expect(toBangkokDateTimeLocal(draw.cutoffAt)).toBe(input.cutoffAt);
  });

  test("หลังสร้างแล้วแก้เวลาปิดรับเกิน 15:00 ของวันออกผลได้อิสระ", async () => {
    const date = targetDate();
    const created = await createDraw(f.actors.ADMIN, windowOf(date));
    const input = { ...windowOf(date), cutoffAt: `${date}T23:45` };
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, created.drawId, input)).resolves.toMatchObject({ changed: ["cutoffAt"] });
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: created.drawId } });
    expect(toBangkokDateTimeLocal(draw.cutoffAt)).toBe(input.cutoffAt);
  });

  test("ค่าที่ไม่ถูกต้องถูกปฏิเสธและงวดไม่เปลี่ยน", async () => {
    const date = targetDate();
    const base = windowOf(date);
    await expect(updateThaiDrawSchedule(f.actors.AGENT1, f.draw.id, base)).rejects.toThrow(/ไม่มีสิทธิ์/);
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, f.draw.id, { ...base, opensAt: base.cutoffAt })).rejects.toThrow(/หลังเวลาเปิดรับ/);
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, f.draw.id, { ...base, drawDate: date.replace(/-(01|16)$/, "-10") })).rejects.toThrow(/วันที่ 1 หรือ 16/);
    const past = toBangkokDateTimeLocal(new Date(Date.now() - 60_000));
    const yesterday = toBangkokDateTimeLocal(new Date(Date.now() - 2 * 86_400_000));
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, f.draw.id, { ...base, opensAt: yesterday, cutoffAt: past })).rejects.toThrow(/หลังเวลาปัจจุบัน/);

    const created = await createDraw(f.actors.ADMIN, base);
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, created.drawId, base)).rejects.toThrow(/ไม่มีวันหรือเวลาที่เปลี่ยน/);

    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } });
    expect(draw.name).toBe("งวดทดสอบ");
  });

  test("งวดที่ปิดรับแล้ว หรือไม่ใช่หวยรัฐบาล แก้ไม่ได้", async () => {
    const base = windowOf(targetDate());
    await lockDrawManually(f.actors.ADMIN, f.draw.id);
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, f.draw.id, base)).rejects.toThrow(/แก้วันและเวลาไม่ได้/);
    expect((await prisma.draw.findUniqueOrThrow({ where: { id: f.draw.id } })).status).toBe("LOCKED");

    const lao = await createDraw(f.actors.ADMIN, base);
    await prisma.draw.update({ where: { id: lao.drawId }, data: { lotteryType: "LAO" } });
    await expect(updateThaiDrawSchedule(f.actors.ADMIN, lao.drawId, { ...base, cutoffAt: `${targetDate()}T10:00` })).rejects.toThrow(/เฉพาะงวดหวยรัฐบาล/);
  });

  test("แก้พร้อมกันสองคำขอ: ไม่มีการเขียนทับเงียบ ๆ ค่าสุดท้ายเป็นของคำขอที่สำเร็จ และ audit ตรงจำนวนที่สำเร็จ", async () => {
    const base = windowOf(targetDate());
    const created = await createDraw(f.actors.ADMIN, base);
    const inputs = [`${targetDate()}T09:00`, `${targetDate()}T11:00`].map((cutoffAt) => ({ ...base, cutoffAt }));
    const settled = await Promise.allSettled(inputs.map((input) => updateThaiDrawSchedule(f.actors.ADMIN, created.drawId, input)));

    const succeeded = settled.filter((result) => result.status === "fulfilled").length;
    expect(succeeded).toBeGreaterThanOrEqual(1);
    for (const result of settled) {
      if (result.status === "rejected") expect(String(result.reason)).toMatch(/แก้วันและเวลาไม่ได้/);
    }
    const draw = await prisma.draw.findUniqueOrThrow({ where: { id: created.drawId } });
    const finalCutoff = toBangkokDateTimeLocal(draw.cutoffAt);
    expect(inputs.map((input) => input.cutoffAt)).toContain(finalCutoff);
    // ถ้าสำเร็จทั้งสอง แปลว่าทำงานต่อกัน คำขอหลังอ่าน writeToken ใหม่แล้ว ค่าสุดท้ายต้องเป็นของรายการ audit ล่าสุด
    const audits = await prisma.auditEvent.findMany({ where: { entityType: "Draw", entityId: created.drawId, action: "UPDATE" }, orderBy: { createdAt: "asc" } });
    expect(audits).toHaveLength(succeeded);
    expect((audits.at(-1)!.after as { cutoffAt: string }).cutoffAt).toBe(draw.cutoffAt.toISOString());
  });
});
