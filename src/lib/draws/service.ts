import { BillStatus, Prisma } from "@prisma/client";
import {
  auditStatement,
  BatchGuardError,
  enumLiteral,
  execute,
  guard,
  guardClaimed,
  idListJsonSql,
  jsonTextSql,
  jsonEscape,
  newToken,
  runBatch,
  table,
  type BatchStatement,
} from "@/lib/batch";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { getStorageProvider } from "@/lib/storage/provider";
import type { PrivateObjectStorage } from "@/lib/storage/types";
import { drawFamilyIds, familyDrawName } from "./family";
import { drawDateFromInput, drawNameForDate, parseBangkokDateTimeLocal } from "./schedule";

export type DrawInput = {
  drawDate: string;
  opensAt: string;
  cutoffAt: string;
};

export async function listDraws(
  actor: Actor,
  take: number | null = 50,
  order: "createdAt" | "opensAt" = "createdAt",
) {
  requirePermission(actor, "bill.viewOwn");

  const draws = await prisma.draw.findMany({
    where: orgScope(actor),
    orderBy: order === "opensAt"
      ? [{ opensAt: "desc" }, { createdAt: "desc" }, { id: "desc" }]
      : [{ createdAt: "desc" }, { id: "desc" }],
    ...(take === null ? {} : { take }),
    select: {
      id: true,
      name: true,
      drawDate: true,
      opensAt: true,
      cutoffAt: true,
      createdAt: true,
      status: true,
      lotteryType: true,
      laoFamilyId: true,
      lockedAt: true,
      settlements: { select: { status: true } },
      _count: { select: { bills: true, results: true } },
    },
  });
  // บิลหวยลาวใบเดียวอาจอยู่ทั้งสองฝั่งของงวด (เลข 2-3 ตัว และแบบชุด) จึงนับตามใบ ไม่ใช่ตามแถว
  const families = draws.some((draw) => draw.laoFamilyId !== null)
    ? await prisma.$queryRaw<{ laoFamilyId: string; slips: bigint | number }[]>(Prisma.sql`
        SELECT d."laoFamilyId" AS "laoFamilyId", COUNT(DISTINCT COALESCE(b."slipId", b."id")) AS "slips"
          FROM ${table("draws")} d JOIN ${table("bills")} b ON b."drawId" = d."id"
         WHERE d."organizationId" = ${actor.organizationId} AND d."laoFamilyId" IS NOT NULL
         GROUP BY d."laoFamilyId"`)
    : [];
  const slipsByFamily = new Map(families.map((row) => [row.laoFamilyId, Number(row.slips)]));
  return draws.map((draw) => ({
    ...draw,
    /** จำนวนบิลของทั้งงวด หวยลาวสองฝั่งได้เลขเดียวกัน */
    slipCount: draw.laoFamilyId === null ? draw._count.bills : slipsByFamily.get(draw.laoFamilyId) ?? 0,
  }));
}

/** จำนวนใบของบิลในงวด (ทั้งคู่ของหวยลาว) ตามสถานะ ใช้บอกผลหลังปิดหรือเปิดรับ */
export async function countDrawSlips(actor: Actor, drawId: string, status: BillStatus): Promise<number> {
  const drawIds = await drawFamilyIds(actor, drawId);
  const [row] = await prisma.$queryRaw<{ slips: bigint | number }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT COALESCE("slipId", "id")) AS "slips" FROM ${table("bills")}
     WHERE "drawId" IN (${Prisma.join(drawIds)}) AND "status" = ${enumLiteral(BillStatus, status)}`);
  return Number(row?.slips ?? 0);
}

/**
 * ตรวจวันและเวลาของงวดหวยรัฐบาล ใช้ทั้งตอนสร้างและตอนแก้
 *
 * เปิดงวดวันไหนก็ได้ ไม่ใช่เฉพาะวันที่ 1 และ 16 — หน้างานต้องเปิดงวดเพิ่มระหว่างเดือน
 * และตั้งเวลาปิดรับเองได้ เพราะเวลาที่คีย์บิลไม่ทันคือปัญหาจริงที่เจอทุกงวด
 *
 * เวลาเปิดรับและปิดรับเป็นอิสระจากกันและจากวันออกผล ตรวจแค่ว่าเป็นวันเวลาที่มีจริง
 * ลำดับที่ผิดปกติฟอร์มเตือนให้เห็นแต่ไม่ขวาง (DECISION_LOG ข้อ T-19)
 *
 * ⚠️ ไม่มีเพดาน 15:00 น. ของวันออกผลอีกแล้ว สำหรับงวดวันที่ 1 และ 16
 *    ที่มีผลสลากทางการออกบ่ายวันนั้น การตั้งปิดรับหลังเวลาผลออกแปลว่า
 *    ระบบจะรับบิลหลังรู้ผลแล้วได้ ผู้ตั้งเวลาต้องรับผิดชอบจุดนี้เอง
 *    (ด่านเดิมถูกถอดตามที่ฝ่ายธุรกิจสั่ง — ดู DECISION_LOG ข้อ T-18)
 */
function validateThaiDrawWindow(input: DrawInput): { name: string; drawDate: Date; opensAt: Date; cutoffAt: Date } {
  const name = drawNameForDate(input.drawDate);
  const drawDate = drawDateFromInput(input.drawDate);
  if (!name || !drawDate) throw new ValidationError("วันออกผลไม่ถูกต้อง");

  const opensAt = parseBangkokDateTimeLocal(input.opensAt);
  const cutoffAt = parseBangkokDateTimeLocal(input.cutoffAt);
  if (!opensAt) throw new ValidationError("เวลาเปิดรับไม่ถูกต้อง");
  if (!cutoffAt) throw new ValidationError("เวลาปิดรับไม่ถูกต้อง");

  return { name, drawDate, opensAt, cutoffAt };
}

export async function createDraw(actor: Actor, input: DrawInput): Promise<{ drawId: string; duplicate: boolean }> {
  requirePermission(actor, "draw.manage");

  const { name, drawDate, opensAt, cutoffAt } = validateThaiDrawWindow(input);

  // จำนวนงวดชื่อซ้ำใช้บอกผู้ใช้และบันทึกใน audit เท่านั้น ไม่ได้ใช้ตัดสินอะไร
  const duplicateCount = await prisma.draw.count({ where: { ...orgScope(actor), name } });
  const now = new Date();
  const drawId = newToken();
  // batch เดียว (Phase 3): สร้างงวดพร้อม audit
  await runBatch([
    execute(Prisma.sql`
      INSERT INTO ${table("draws")}
        ("id", "organizationId", "name", "lotteryType", "drawDate", "opensAt", "cutoffAt", "status", "numberCap", "billSequence", "createdAt", "updatedAt")
      VALUES (${drawId}, ${actor.organizationId}, ${name}, 'THAI_GOVERNMENT', ${drawDate}, ${opensAt}, ${cutoffAt},
              'OPEN', 200000, 0, ${now}, ${now})`),
    auditStatement({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "CREATE",
      entityType: "Draw",
      entityId: drawId,
      after: {
        name,
        opensAt: opensAt.toISOString(),
        cutoffAt: cutoffAt.toISOString(),
        duplicate: duplicateCount > 0,
        duplicateSequence: duplicateCount + 1,
      },
    }, now),
  ]);

  return { drawId, duplicate: duplicateCount > 0 };
}

export type UpdateDrawScheduleOutcome = { drawId: string; drawName: string; changed: string[] };

/**
 * แก้วันออกผล เวลาเปิดรับ และเวลาปิดรับของงวดหวยรัฐบาลหลังสร้างแล้ว
 *
 * แก้ได้เฉพาะงวดที่ยังเปิดรับ (OPEN) ยังไม่มีผลรางวัลและยังไม่คำนวณยอด เปลี่ยนวันงวดแล้วชื่องวดเปลี่ยนตาม
 * เวลาปิดรับใหม่ต้องอยู่หลังเวลาปัจจุบัน (ถ้าต้องการปิดทันทีใช้ "ปิดงวดตอนนี้")
 * ผู้ดูแลเลือกเวลาเปิด/ปิดได้อิสระ ไม่ผูกกับเวลามาตรฐานของงวด
 *
 * batch เดียว: เขียนเมื่อสถานะและ writeToken ยังเหมือนที่อ่านมา และยังไม่มีผลรางวัล/ยอดคำนวณ ตรวจใน SQL ณ ตอนเขียน
 * ถ้างวดถูกปิดรับ (cron) หรือถูกแก้พร้อมกัน จะไม่เขียนทับ พร้อม audit ค่าก่อน/หลัง
 */
export async function updateThaiDrawSchedule(actor: Actor, drawId: string, input: DrawInput): Promise<UpdateDrawScheduleOutcome> {
  requirePermission(actor, "draw.manage");
  // แก้หลังสร้างใช้กฎเดียวกับตอนสร้าง ส่วนเงื่อนไขเฉพาะของการแก้ (ต้องยังเปิดรับ
  // ยังไม่มีผลรางวัล และเวลาปิดต้องยังไม่ผ่าน) ตรวจต่อจากนี้
  const next = validateThaiDrawWindow(input);
  if (next.cutoffAt.getTime() <= Date.now()) {
    throw new ValidationError("เวลาปิดรับใหม่ต้องอยู่หลังเวลาปัจจุบัน ถ้าต้องการปิดรับทันทีให้ใช้ปุ่มปิดงวดตอนนี้");
  }

  const draw = await prisma.draw.findFirst({
    where: { id: drawId, ...orgScope(actor) },
    select: {
      id: true, name: true, lotteryType: true, status: true, drawDate: true, opensAt: true, cutoffAt: true,
      officialNumber: true, writeToken: true,
      _count: { select: { results: true, settlements: true } },
    },
  });
  if (!draw) throw new NotFoundError("ไม่พบงวด");
  if (draw.lotteryType !== "THAI_GOVERNMENT") throw new ValidationError("แก้วันและเวลาได้เฉพาะงวดหวยรัฐบาล");
  const notEditable = () => new ConflictError(`งวด "${draw.name}" แก้วันและเวลาไม่ได้ เพราะปิดรับแล้วหรือมีผลรางวัล/ยอดคำนวณแล้ว`);
  if (draw.status !== "OPEN" || draw.officialNumber !== null || draw._count.results > 0 || draw._count.settlements > 0) throw notEditable();

  const changed = [
    draw.drawDate?.getTime() !== next.drawDate.getTime() ? "drawDate" : null,
    draw.opensAt.getTime() !== next.opensAt.getTime() ? "opensAt" : null,
    draw.cutoffAt.getTime() !== next.cutoffAt.getTime() ? "cutoffAt" : null,
  ].filter((field): field is string => field !== null);
  if (changed.length === 0) throw new ValidationError("ไม่มีวันหรือเวลาที่เปลี่ยน");

  const now = new Date();
  const token = newToken();
  try {
    await runBatch([
      execute(Prisma.sql`
        UPDATE ${table("draws")} SET "name" = ${next.name}, "drawDate" = ${next.drawDate}, "opensAt" = ${next.opensAt}, "cutoffAt" = ${next.cutoffAt},
               "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${draw.id} AND "organizationId" = ${actor.organizationId}
           AND "lotteryType" = 'THAI_GOVERNMENT' AND "status" = 'OPEN' AND "officialNumber" IS NULL
           AND COALESCE("writeToken", '') = ${draw.writeToken ?? ""}
           AND NOT EXISTS (SELECT 1 FROM ${table("results")} r WHERE r."drawId" = ${draw.id})
           AND NOT EXISTS (SELECT 1 FROM ${table("settlements")} st WHERE st."drawId" = ${draw.id})`),
      guardClaimed("draws", draw.id, token),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "Draw",
        entityId: draw.id,
        before: {
          name: draw.name,
          drawDate: draw.drawDate?.toISOString() ?? null,
          opensAt: draw.opensAt.toISOString(),
          cutoffAt: draw.cutoffAt.toISOString(),
        },
        after: {
          name: next.name,
          drawDate: next.drawDate.toISOString(),
          opensAt: next.opensAt.toISOString(),
          cutoffAt: next.cutoffAt.toISOString(),
          changed,
        },
        reason: "แก้วันและเวลาของงวด",
      }, now),
    ]);
  } catch (error) {
    if (error instanceof BatchGuardError) throw notEditable();
    throw error;
  }
  return { drawId: draw.id, drawName: next.name, changed };
}

export type LockOutcome = {
  drawId: string;
  drawName: string;
  billsLocked: number;
  draftsCancelled: number;
};

type LockOptions = { actorId: string | null; reason: string; requestId?: string | undefined };

/**
 * ปิดงวดและล็อกบิลทั้งงวด
 *
 * ทำทั้งหมดในทรานแซกชันเดียว: เปลี่ยนสถานะงวด ล็อกบิลที่ยืนยันแล้ว
 * ยกเลิกบิลร่างที่ค้าง และเขียน audit
 *
 * บิลร่างที่ยังไม่ยืนยันถือว่าตกไป ไม่ใช่ปล่อยค้างเป็น DRAFT ตลอดไป
 * เพราะร่างที่ค้างอยู่หลังปิดงวดจะยืนยันไม่ได้อีกแล้วและทำให้รายงานสับสน
 *
 * actorId เป็น null ได้เมื่อ job อัตโนมัติเป็นผู้เรียก
 */
/**
 * ปิดงวดซ้ำ ให้คืนผลของการปิดครั้งแรกจาก audit แทนการตอบ error
 *
 * ผู้ใช้กดปิดซ้ำหรือเน็ตส่งซ้ำแล้วเห็น "ไม่ได้อยู่ในสถานะเปิดรับ" จะเข้าใจว่าปิดไม่สำเร็จ
 * ทั้งที่งวดปิดไปแล้ว ถ้าอ่านจำนวนจาก audit ไม่ได้ (ไม่มี หรือรูปแบบเปลี่ยน) ตอบ error เดิม
 * ไม่เดาตัวเลข เพราะคืนจำนวนบิลที่ล็อกผิดแย่กว่าคืน error
 */
async function previousLockOrThrow(
  draw: { id: string; name: string; status: string },
): Promise<LockOutcome> {
  const notOpen = new ConflictError(`งวด "${draw.name}" ไม่ได้อยู่ในสถานะเปิดรับ`);
  if (draw.status === "OPEN") throw notOpen;
  const audit = await prisma.auditEvent.findFirst({
    where: { entityType: "Draw", entityId: draw.id, action: "LOCK" },
    orderBy: { createdAt: "asc" },
    select: { after: true },
  });
  const after = audit?.after as { billsLocked?: unknown; draftsCancelled?: unknown } | null | undefined;
  if (typeof after?.billsLocked !== "number" || typeof after.draftsCancelled !== "number") throw notOpen;
  return { drawId: draw.id, drawName: draw.name, billsLocked: after.billsLocked, draftsCancelled: after.draftsCancelled };
}

const DRAFT_CANCEL_REASON = "บิลร่างค้างอยู่เมื่อถึงเวลาปิดรับ";

/**
 * คำสั่งปิดงวดหนึ่งงวด
 *
 * ปิดแถวงวดก่อนแตะบิล และเฉพาะเมื่อยังเปิดอยู่จริง ณ ตอนนี้ การยืนยันบิลแบบ batch แตะแถวงวดเป็นคำสั่ง
 * แรก (ดู confirmStatements) สองฝั่งจึงต่อคิวกันที่แถวงวด: ปิดก่อนก็ทำให้การยืนยันเห็นงวดปิดแล้วและถูก
 * ปฏิเสธ ยืนยันก่อนก็ทำให้คำสั่งล็อกบิลเห็นบิลนั้นแล้วล็อกตาม คำขอปิดพร้อมกันปิดได้ครั้งเดียว
 *
 * จำนวนบิลที่ล็อกและบิลร่างที่ยกเลิกใน audit นับใน SQL หลังคำสั่งเหล่านั้น งวดเพิ่งเปลี่ยนจาก OPEN
 * จึงไม่มีบิล LOCKED มาก่อน บิลร่างที่ยกเลิกนับจากเหตุผลและเวลาของการปิดครั้งนี้
 */
function lockStatements(draw: { id: string; organizationId: string }, options: LockOptions, now: Date) {
  const token = newToken();
  const bills = table("bills");
  const statements: BatchStatement[] = [
    execute(Prisma.sql`
      UPDATE ${table("draws")} SET "status" = 'LOCKED', "lockedAt" = ${now}, "writeToken" = ${token}, "updatedAt" = ${now}
       WHERE "id" = ${draw.id} AND "status" = 'OPEN'`),
    guardClaimed("draws", draw.id, token),
    execute(Prisma.sql`UPDATE ${bills} SET "status" = 'LOCKED', "updatedAt" = ${now} WHERE "drawId" = ${draw.id} AND "status" = 'CONFIRMED'`),
    execute(Prisma.sql`
      UPDATE ${bills} SET "status" = 'CANCELLED', "cancelledAt" = ${now}, "cancelReason" = ${DRAFT_CANCEL_REASON}, "updatedAt" = ${now}
       WHERE "drawId" = ${draw.id} AND "status" = 'DRAFT'`),
    auditStatement({
      organizationId: draw.organizationId,
      actorId: options.actorId,
      requestId: options.requestId,
      action: "LOCK",
      entityType: "Draw",
      entityId: draw.id,
      before: { status: "OPEN" },
      after: jsonTextSql([
        `{"status":"LOCKED","billsLocked":`,
        Prisma.sql`CAST((SELECT COUNT(*) FROM ${bills} WHERE "drawId" = ${draw.id} AND "status" = 'LOCKED') AS TEXT)`,
        `,"draftsCancelled":`,
        Prisma.sql`CAST((SELECT COUNT(*) FROM ${bills} WHERE "drawId" = ${draw.id} AND "status" = 'CANCELLED' AND "cancelledAt" = ${now} AND "cancelReason" = ${DRAFT_CANCEL_REASON}) AS TEXT)`,
        // id ของบิลที่เปลี่ยนแบบกลุ่ม ประวัติของบิลแต่ละใบจึงอธิบายได้จาก audit ระดับงวด ไม่ต้องมี audit รายบิล
        `,"lockedBillIds":`,
        idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM ${bills} WHERE "drawId" = ${draw.id} AND "status" = 'LOCKED'`),
        `,"cancelledBillIds":`,
        idListJsonSql(Prisma.sql`"id"`, Prisma.sql`FROM ${bills} WHERE "drawId" = ${draw.id} AND "status" = 'CANCELLED' AND "cancelledAt" = ${now} AND "cancelReason" = ${DRAFT_CANCEL_REASON}`),
        "}",
      ]),
      reason: options.reason,
    }, now),
  ];
  // ตำแหน่งของคำสั่งล็อกบิลและยกเลิกบิลร่างใน statements ใช้อ่านจำนวนแถวที่เปลี่ยนจากผลของ batch
  return { statements, lockedIndex: 2, cancelledIndex: 3 };
}

/**
 * ปิดงวดหลายงวด (งวดเดี่ยว หรือคู่งวดลาว) ใน batch เดียว ล้มงวดใดย้อนทั้งหมด
 * คำขอที่แพ้การจอง (ปิดซ้ำพร้อมกัน) ได้ผลของการปิดครั้งแรกจาก audit เหมือนการปิดซ้ำตามลำดับ
 */
async function lockDraws(
  draws: { id: string; name: string; organizationId: string }[],
  options: LockOptions,
): Promise<LockOutcome[]> {
  const now = new Date();
  const parts = draws.map((draw) => ({ draw, ...lockStatements(draw, options, now) }));
  let results: unknown[];
  try {
    results = await runBatch(parts.flatMap((part) => part.statements));
  } catch (error) {
    if (!(error instanceof BatchGuardError)) throw error;
    const current = await prisma.draw.findMany({ where: { id: { in: draws.map((draw) => draw.id) } }, select: { id: true, name: true, status: true } });
    const outcomes: LockOutcome[] = [];
    for (const draw of draws) outcomes.push(await previousLockOrThrow(current.find((row) => row.id === draw.id) ?? { ...draw, status: "OPEN" }));
    return outcomes;
  }
  let offset = 0;
  return parts.map((part) => {
    const outcome = {
      drawId: part.draw.id,
      drawName: part.draw.name,
      billsLocked: Number(results[offset + part.lockedIndex] ?? 0),
      draftsCancelled: Number(results[offset + part.cancelledIndex] ?? 0),
    };
    offset += part.statements.length;
    return outcome;
  });
}

export async function lockDraw(drawId: string, options: LockOptions): Promise<LockOutcome> {
  const draw = await prisma.draw.findUnique({
    where: { id: drawId },
    select: { id: true, name: true, status: true, organizationId: true },
  });
  if (!draw) throw new NotFoundError("ไม่พบงวด");
  if (draw.status !== "OPEN") return previousLockOrThrow(draw);
  const [outcome] = await lockDraws([draw], options);
  return outcome!;
}

/** ปิดงวดที่เลือกและงวดลาวคู่กันใน batch เดียว */
async function lockDrawFamily(drawId: string, options: LockOptions): Promise<LockOutcome> {
  const selected = await prisma.draw.findUnique({
    where: { id: drawId },
    select: { id: true, name: true, status: true, organizationId: true, lotteryType: true, laoFamilyId: true },
  });
  if (!selected) throw new NotFoundError("ไม่พบงวด");

  const paired = (selected.lotteryType === "LAO" || selected.lotteryType === "LAO_SET") && selected.laoFamilyId;
  const familyOf = (status?: "OPEN") => paired
    ? prisma.draw.findMany({
      where: {
        organizationId: selected.organizationId,
        laoFamilyId: selected.laoFamilyId,
        lotteryType: { in: ["LAO", "LAO_SET"] },
        ...(status ? { status } : {}),
      },
      orderBy: [{ lotteryType: "asc" }, { createdAt: "asc" }],
      select: { id: true, name: true, status: true, organizationId: true },
    })
    : Promise.resolve([selected]);
  const combine = (outcomes: LockOutcome[]): LockOutcome => ({
    drawId: selected.id,
    drawName: familyDrawName(outcomes.map((outcome) => outcome.drawName)),
    billsLocked: outcomes.reduce((sum, outcome) => sum + outcome.billsLocked, 0),
    draftsCancelled: outcomes.reduce((sum, outcome) => sum + outcome.draftsCancelled, 0),
  });

  // ปิดซ้ำ: คืนผลของการปิดครั้งแรกของทั้งคู่งวด แทนการตอบว่าไม่ได้อยู่ในสถานะเปิดรับ
  if (selected.status !== "OPEN") {
    const previous: LockOutcome[] = [];
    for (const member of await familyOf()) previous.push(await previousLockOrThrow(member));
    return combine(previous);
  }
  return combine(await lockDraws(await familyOf("OPEN"), options));
}

/** ปิดงวดด้วยมือ ใช้เมื่อต้องปิดก่อนเวลาหรือเมื่อ job ไม่ทำงาน */
export async function lockDrawManually(actor: Actor, drawId: string): Promise<LockOutcome> {
  requirePermission(actor, "draw.manage");

  const draw = await prisma.draw.findFirst({
    where: { id: drawId, ...orgScope(actor) },
    select: { id: true },
  });
  if (!draw) throw new NotFoundError("ไม่พบงวด");

  return lockDrawFamily(draw.id, {
    actorId: actor.userId,
    reason: "ปิดงวดด้วยมือโดยผู้ดูแล",
    requestId: actor.requestId,
  });
}

export type ReopenDrawOutcome = {
  drawId: string;
  drawName: string;
  drawsReopened: number;
  billsUnlocked: number;
  cutoffAt: Date;
};

/**
 * เปิดรับงวดที่ปิดรับแล้วอีกครั้ง ก่อนมีการกรอกผลหรือคำนวณยอดเท่านั้น
 * งวดหวยลาว/ลาวชุดในครอบครัวเดียวกันจะเปิดพร้อมกันและใช้ cutoff ใหม่เดียวกัน
 */
export async function reopenDrawManually(
  actor: Actor,
  drawId: string,
  cutoffAtInput: string,
): Promise<ReopenDrawOutcome> {
  requirePermission(actor, "draw.manage");
  const cutoffAt = parseBangkokDateTimeLocal(cutoffAtInput);
  if (!cutoffAt) throw new ValidationError("เวลาปิดรับใหม่ไม่ถูกต้อง");
  if (cutoffAt.getTime() <= Date.now()) throw new ValidationError("เวลาปิดรับใหม่ต้องอยู่หลังเวลาปัจจุบัน");

  const selected = await prisma.draw.findFirst({
    where: { id: drawId, ...orgScope(actor) },
    select: { id: true, laoFamilyId: true, lotteryType: true },
  });
  if (!selected) throw new NotFoundError("ไม่พบงวด");

  const paired = (selected.lotteryType === "LAO" || selected.lotteryType === "LAO_SET")
    && selected.laoFamilyId !== null;
  const members = await prisma.draw.findMany({
    where: paired
      ? { organizationId: actor.organizationId, laoFamilyId: selected.laoFamilyId!, lotteryType: { in: ["LAO", "LAO_SET"] } }
      : { id: selected.id, organizationId: actor.organizationId },
    orderBy: [{ lotteryType: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      name: true,
      status: true,
      cutoffAt: true,
      officialNumber: true,
      _count: { select: { results: true, settlements: true } },
    },
  });
  if (members.length === 0) throw new NotFoundError("ไม่พบงวด");

  const blocked = members.find((draw) => (
    draw.status !== "LOCKED"
    || draw.officialNumber !== null
    || draw._count.results > 0
    || draw._count.settlements > 0
  ));
  const blockedError = (name: string) => new ConflictError(`งวด "${name}" เปิดรับอีกครั้งไม่ได้ เพราะมีผลรางวัล/ยอดคำนวณแล้ว หรือไม่ได้อยู่ในสถานะปิดรับ`);
  if (blocked) throw blockedError(familyDrawName([blocked.name]));

  /*
   * batch เดียว (Phase 3): จองทุกงวดในคู่ด้วยเงื่อนไขเดียวกับที่ตรวจด้านบน ตรวจใน SQL ณ ตอนเขียน
   * ถ้ามีการกรอกผลพร้อมกัน การจองไม่สำเร็จ ไม่มีงวดที่เปิดรับใหม่ทั้งที่มีผลรางวัลแล้ว
   */
  const now = new Date();
  const statements: BatchStatement[] = [];
  const unlockIndexes: number[] = [];
  for (const draw of members) {
    const token = newToken();
    statements.push(
      execute(Prisma.sql`
        UPDATE ${table("draws")} SET "status" = 'OPEN', "cutoffAt" = ${cutoffAt}, "lockedAt" = NULL, "closedAt" = NULL, "writeToken" = ${token}, "updatedAt" = ${now}
         WHERE "id" = ${draw.id} AND "status" = 'LOCKED' AND "officialNumber" IS NULL
           AND NOT EXISTS (SELECT 1 FROM ${table("results")} r WHERE r."drawId" = ${draw.id})
           AND NOT EXISTS (SELECT 1 FROM ${table("settlements")} st WHERE st."drawId" = ${draw.id})`),
      guardClaimed("draws", draw.id, token),
    );
    unlockIndexes.push(statements.length);
    statements.push(
      execute(Prisma.sql`UPDATE ${table("bills")} SET "status" = 'CONFIRMED', "updatedAt" = ${now} WHERE "drawId" = ${draw.id} AND "status" = 'LOCKED'`),
      auditStatement({
        organizationId: actor.organizationId,
        actorId: actor.userId,
        requestId: actor.requestId,
        ipAddress: actor.ipAddress,
        action: "UPDATE",
        entityType: "Draw",
        entityId: draw.id,
        before: { status: draw.status, cutoffAt: draw.cutoffAt.toISOString() },
        // งวดเพิ่งเปลี่ยนจาก LOCKED บิล CONFIRMED ทั้งหมดในงวดจึงเป็นบิลที่เพิ่งปลดล็อก
        after: jsonTextSql([
          `{"status":"OPEN","cutoffAt":"${jsonEscape(cutoffAt.toISOString())}","billsUnlocked":`,
          Prisma.sql`CAST((SELECT COUNT(*) FROM ${table("bills")} WHERE "drawId" = ${draw.id} AND "status" = 'CONFIRMED') AS TEXT)`,
          "}",
        ]),
        reason: "ผู้ดูแลเปิดรับงวดอีกครั้งก่อนกรอกผล",
      }, now),
    );
  }

  let results: unknown[];
  try {
    results = await runBatch(statements);
  } catch (error) {
    if (error instanceof BatchGuardError) throw blockedError(familyDrawName(members.map((draw) => draw.name)));
    throw error;
  }
  return {
    drawId: selected.id,
    drawName: familyDrawName(members.map((draw) => draw.name)),
    drawsReopened: members.length,
    billsUnlocked: unlockIndexes.reduce((sum, index) => sum + Number(results[index] ?? 0), 0),
    cutoffAt,
  };
}

export type DeleteDrawOutcome = {
  drawId: string;
  drawName: string;
  /** จำนวนบิลตามที่ผู้ใช้เห็น บิลที่มีทั้งสองฝั่งของหวยลาวนับใบเดียว */
  slipsDeleted: number;
  billsDeleted: number;
  billItemsDeleted: number;
  attachmentsDeleted: number;
  paymentsDeleted: number;
  resultsDeleted: number;
  settlementsDeleted: number;
};

/**
 * ลบงวดถาวรพร้อมข้อมูลลูกทั้งหมด โดยสงวน Audit Log ไว้ตรวจสอบย้อนหลัง
 *
 * ความสัมพันธ์ Bill/Result/Settlement ไม่ได้ตั้ง onDelete: Cascade เพราะระบบปกติ
 * ต้องห้ามลบโดยอุบัติเหตุ จึงลบอย่างชัดเจนภายใน transaction นี้เท่านั้น
 * ไฟล์หลักฐานอยู่คนละระบบกับ PostgreSQL จึงลบหลัง transaction สำเร็จ
 */
/**
 * คำตอบของการลบงวดที่เคยทำสำเร็จไปแล้ว อ่านจากบันทึกการตรวจสอบ
 *
 * อ่านตัวเลขจาก before ซึ่งเป็นค่าที่ deleteDrawPermanently เขียนไว้ตอนลบ
 * ถ้าโครงสร้างนั้นเปลี่ยน ให้ถือว่าอ่านไม่ได้แล้วเดินเส้นทางปกติ ไม่เดาค่า
 * เพราะคืนจำนวนที่ลบผิดแย่กว่าคืน error
 */
async function previousDrawDeletion(actor: Actor, drawId: string): Promise<DeleteDrawOutcome | null> {
  const read = async (entityId: string) => {
    const event = await prisma.auditEvent.findFirst({
      where: { ...orgScope(actor), action: "DELETE", entityType: "Draw", entityId },
      orderBy: { createdAt: "asc" },
      select: { before: true },
    });
    if (!event || event.before === null || typeof event.before !== "object" || Array.isArray(event.before)) return null;
    return event.before as Record<string, unknown>;
  };
  const own = await read(drawId);
  if (!own) return null;
  // หวยลาวลบพร้อมกันทั้งคู่ บันทึกแยกคนละแถว ผลที่คืนต้องรวมทุกแถวที่ลบในครั้งเดียวกัน
  const deletedWith = Array.isArray(own.deletedWith) ? own.deletedWith.filter((id): id is string => typeof id === "string" && id !== drawId) : [];
  const events = [own, ...await Promise.all(deletedWith.map(read))];
  const names: string[] = [];
  const total = { billsDeleted: 0, billItemsDeleted: 0, attachmentsDeleted: 0, paymentsDeleted: 0, resultsDeleted: 0, settlementsDeleted: 0 };
  const keys = { billsDeleted: "bills", billItemsDeleted: "billItems", attachmentsDeleted: "attachments", paymentsDeleted: "payments", resultsDeleted: "results", settlementsDeleted: "settlements" } as const;
  for (const before of events) {
    if (!before || typeof before.name !== "string") return null;
    names.push(before.name);
    for (const field of Object.keys(keys) as (keyof typeof keys)[]) {
      const value = before[keys[field]];
      if (typeof value !== "number") return null;
      total[field] += value;
    }
  }
  return {
    drawId,
    drawName: familyDrawName(names),
    ...total,
    slipsDeleted: typeof own.slips === "number" ? own.slips : total.billsDeleted,
  };
}

export async function deleteDrawPermanently(
  actor: Actor,
  drawId: string,
  storage: PrivateObjectStorage = getStorageProvider(),
): Promise<DeleteDrawOutcome> {
  requirePermission(actor, "draw.delete");

  /*
   * ลบซ้ำงวดที่ลบไปแล้ว ให้คืนคำตอบเดิมจากบันทึกการตรวจสอบ
   *
   * การลบถาวรไม่เหลือสถานะไว้ให้ดูว่าทำไปแล้วหรือยัง สิ่งที่เหลืออยู่คือ
   * AuditEvent ซึ่งเก็บจำนวนที่ลบไปครบทุกช่อง จึงใช้เป็นคำตอบของการเรียกซ้ำได้
   *
   * ถ้าไม่ทำ การลองใหม่หลังเน็ตหลุดจะได้ "ไม่พบงวด" ซึ่งอ่านว่าลบไม่สำเร็จ
   * ทั้งที่งวดถูกลบไปแล้วพร้อมบิลและยอดเงินทั้งงวด เป็นข้อความที่ทำให้
   * เจ้าของกิจการเข้าใจผิดในเรื่องที่กู้คืนไม่ได้
   */
  const alreadyDeleted = await previousDrawDeletion(actor, drawId);
  if (alreadyDeleted) return alreadyDeleted;

  const outcome = await deleteDrawInTransaction(actor, drawId).catch(async (error: unknown) => {
    /*
     * ลบพร้อมกันหลายคำขอ: คำขอที่แพ้เจองวดที่ถูกลบไประหว่างทาง (Prisma P2025 หรือ "ไม่พบงวด")
     * ถ้ามีบันทึกการลบแล้ว แปลว่าอีกคำขอลบสำเร็จ คืนผลเดียวกับการลบซ้ำตามลำดับ
     * ไฟล์หลักฐานถูกลบโดยคำขอที่ชนะคำขอเดียว
     */
    const deletedMeanwhile = await previousDrawDeletion(actor, drawId);
    if (deletedMeanwhile) return { storageKeys: [] as string[], result: deletedMeanwhile };
    throw error;
  });

  await Promise.all(outcome.storageKeys.map(async (storageKey) => {
    try {
      await storage.delete(storageKey);
    } catch (error) {
      console.error("Draw deleted but evidence object cleanup failed", { storageKey, error });
    }
  }));
  return outcome.result;
}

/**
 * ลบงวดและข้อมูลลูกทั้งหมดใน batch เดียว (Phase 3)
 *
 * งวดหวยลาวเก็บเป็นสองแถว (เลข 2-3 ตัว กับแบบชุด) แต่ผู้ใช้เห็นงวดเดียว จึงลบทั้งคู่ใน batch เดียวกัน
 * ลบไม่ได้ฝั่งไหนก็ไม่ลบเลย ไม่เหลือครึ่งงวดที่มีบิลครึ่งใบ
 *
 * audit อยู่เป็นคำสั่งแรกหลังจองงวด และนับจำนวนที่จะลบใน SQL ณ ตอนนั้น จำนวนจึงตรงกับที่ลบจริงใน batch
 * เดียวกัน (เดิมนับจากการอ่านก่อนลบ บิลที่สร้างระหว่างนั้นจะไม่ถูกนับ) ลูกทุกตารางลบด้วย drawId ไม่ใช่
 * รายการ id ที่อ่านมา จึงไม่มีแถวที่เพิ่มขึ้นระหว่างนั้นค้างจนลบงวดไม่ได้
 */
async function deleteDrawInTransaction(actor: Actor, drawId: string) {
  const familyIds = await drawFamilyIds(actor, drawId);
  const found = await prisma.draw.findMany({
    where: { id: { in: familyIds }, ...orgScope(actor) },
    select: {
      id: true,
      name: true,
      status: true,
      writeToken: true,
      laoFamilyId: true,
      opensAt: true,
      cutoffAt: true,
      bills: { select: { attachments: { select: { storageKey: true } } } },
    },
  });
  if (!found.some((draw) => draw.id === drawId)) throw new NotFoundError("ไม่พบงวด");
  const draws = familyIds.flatMap((id) => found.filter((draw) => draw.id === id));
  const ids = draws.map((draw) => draw.id);

  const storageKeys = draws.flatMap((draw) => draw.bills.flatMap((bill) => bill.attachments.map((item) => item.storageKey)));
  const now = new Date();
  const count = (sql: Prisma.Sql) => Prisma.sql`CAST((${sql}) AS TEXT)`;
  /*
   * จองแถวงวดด้วย UPDATE (ไม่ใช่แค่ตรวจว่ามีอยู่) เพราะ UPDATE ล็อกแถว คำขอลบพร้อมกันคำขอถัดไปจะรอ
   * แล้วพบว่างวดถูกลบไปแล้ว การจองไม่สำเร็จและ batch ย้อน guard ที่อ่านอย่างเดียวไม่ล็อก คำขอพร้อมกัน
   * จึงผ่านได้ทุกคำขอและเขียน audit การลบซ้ำ จองทุกแถวของงวดก่อนตามลำดับเดียวกันเสมอ
   */
  const claims = draws.flatMap((draw) => {
    const token = newToken();
    return [
      execute(Prisma.sql`
        UPDATE ${table("draws")} SET "writeToken" = ${token}
         WHERE "id" = ${draw.id} AND COALESCE("writeToken", '') = ${draw.writeToken ?? ""}`),
      guardClaimed("draws", draw.id, token),
    ];
  });
  // audit ของทุกแถวเขียนก่อนลบแถวใด จำนวนบิลตามใบ (slips) จึงนับจากทั้งงวด
  const audits = draws.map((draw) => {
    const billsOfDraw = Prisma.sql`SELECT b."id" FROM ${table("bills")} b WHERE b."drawId" = ${draw.id}`;
    return auditStatement({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      requestId: actor.requestId,
      ipAddress: actor.ipAddress,
      action: "DELETE",
      entityType: "Draw",
      entityId: draw.id,
      before: jsonTextSql([
        `{"name":${JSON.stringify(draw.name)},"status":${JSON.stringify(draw.status)},"laoFamilyId":${JSON.stringify(draw.laoFamilyId)},`
          + `"opensAt":${JSON.stringify(draw.opensAt.toISOString())},"cutoffAt":${JSON.stringify(draw.cutoffAt.toISOString())},`
          + `"deletedWith":${JSON.stringify(ids.filter((id) => id !== draw.id))},"slips":`,
        count(Prisma.sql`SELECT COUNT(DISTINCT COALESCE("slipId", "id")) FROM ${table("bills")} WHERE "drawId" IN (${Prisma.join(ids)})`),
        `,"bills":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("bills")} WHERE "drawId" = ${draw.id}`),
        `,"billItems":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("bill_items")} WHERE "billId" IN (${billsOfDraw})`),
        `,"attachments":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("bill_attachments")} WHERE "billId" IN (${billsOfDraw})`),
        `,"payments":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("bill_payments")} WHERE "billId" IN (${billsOfDraw})`),
        `,"results":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("results")} WHERE "drawId" = ${draw.id}`),
        `,"settlements":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("settlements")} WHERE "drawId" = ${draw.id}`),
        `,"restrictedNumbers":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("restricted_numbers")} WHERE "drawId" = ${draw.id}`),
        `,"capOverrides":`,
        count(Prisma.sql`SELECT COUNT(*) FROM ${table("number_cap_overrides")} WHERE "drawId" = ${draw.id}`),
        "}",
      ]),
      reason: "Owner ลบงวดและข้อมูลที่ผูกกับงวดถาวร",
    }, now);
  });
  const deletions = draws.flatMap((draw) => {
    const billsOfDraw = Prisma.sql`SELECT b."id" FROM ${table("bills")} b WHERE b."drawId" = ${draw.id}`;
    return [
      execute(Prisma.sql`DELETE FROM ${table("settlements")} WHERE "drawId" = ${draw.id}`),
      execute(Prisma.sql`DELETE FROM ${table("results")} WHERE "drawId" = ${draw.id}`),
      execute(Prisma.sql`DELETE FROM ${table("restricted_numbers")} WHERE "drawId" = ${draw.id}`),
      execute(Prisma.sql`DELETE FROM ${table("number_cap_overrides")} WHERE "drawId" = ${draw.id}`),
      execute(Prisma.sql`DELETE FROM ${table("bill_attachments")} WHERE "billId" IN (${billsOfDraw})`),
      execute(Prisma.sql`DELETE FROM ${table("bill_payments")} WHERE "billId" IN (${billsOfDraw})`),
      execute(Prisma.sql`DELETE FROM ${table("bill_items")} WHERE "billId" IN (${billsOfDraw})`),
      execute(Prisma.sql`DELETE FROM ${table("bills")} WHERE "drawId" = ${draw.id}`),
      execute(Prisma.sql`DELETE FROM ${table("draws")} WHERE "id" = ${draw.id}`),
    ];
  });
  await runBatch([...claims, ...audits, ...deletions]);
  // จำนวนที่ลบอ่านจาก audit ซึ่งนับใน batch เดียวกัน คำตอบครั้งแรกกับการเรียกซ้ำจึงเป็นเลขเดียวกันเสมอ
  const result = await previousDrawDeletion(actor, drawId);
  if (!result) throw new Error("ลบงวดแล้วแต่อ่านบันทึกการลบไม่ได้");
  return { storageKeys, result };
}

/**
 * งานอัตโนมัติ: ปิดทุกงวดที่ถึงเวลา Cutoff แล้ว
 *
 * ไม่รับ Actor เพราะเรียกจาก scheduler ไม่ใช่จากผู้ใช้
 * ทำทีละงวดเพื่อให้งวดที่ล้มเหลวไม่ลากงวดอื่นตกไปด้วย
 */
export async function lockDueDraws(now: Date = new Date()): Promise<{
  locked: LockOutcome[];
  failed: { drawId: string; error: string }[];
}> {
  const due = await prisma.draw.findMany({
    where: { status: "OPEN", cutoffAt: { lte: now } },
    select: { id: true, lotteryType: true, laoFamilyId: true },
  });

  const locked: LockOutcome[] = [];
  const failed: { drawId: string; error: string }[] = [];

  const handled = new Set<string>();
  for (const draw of due) {
    const familyKey = (draw.lotteryType === "LAO" || draw.lotteryType === "LAO_SET") && draw.laoFamilyId
      ? `lao:${draw.laoFamilyId}`
      : `draw:${draw.id}`;
    if (handled.has(familyKey)) continue;
    handled.add(familyKey);
    try {
      locked.push(
        await lockDrawFamily(draw.id, { actorId: null, reason: "ถึงเวลาปิดรับอัตโนมัติ" }),
      );
    } catch (error) {
      failed.push({
        drawId: draw.id,
        error: error instanceof Error ? error.message : "ไม่ทราบสาเหตุ",
      });
    }
  }

  return { locked, failed };
}
