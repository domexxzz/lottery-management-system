import { Prisma } from "@prisma/client";
import { databaseSchema } from "@/lib/db";
import { toSatang, type Satang } from "@/lib/money";

/**
 * ยอดรับสะสมต่อเลข — ตัวบังคับเพดานด้วยคำสั่ง SQL เดียว
 *
 * ปัญหาที่แก้
 *   กลไกเดิมล็อกงวดด้วย pg_advisory_xact_lock แล้วรวมยอดจาก bill_items แล้วจึง
 *   ตัดสินใจ ถูกต้องบน Postgres แต่ย้ายไป Cloudflare D1 ไม่ได้ เพราะ SQLite
 *   ไม่มี advisory lock และ D1 ไม่มี transaction ที่ถือล็อกข้ามคำสั่งได้
 *   รูปแบบ "อ่าน-ตรวจ-เขียน" จึงต้องหายไปทั้งรูปแบบ ไม่ใช่แค่เปลี่ยนวิธีล็อก
 *
 * วิธีใหม่
 *   เก็บยอดสะสมไว้หนึ่งแถวต่อ (งวด, ประเภทรางวัล, เลข) แล้วจองด้วย
 *   INSERT ... ON CONFLICT DO UPDATE ... WHERE คำสั่งเดียว เงื่อนไขเพดานอยู่ใน
 *   WHERE จึงตัดสินในคำสั่งเดียวกับที่เขียน ไม่มีช่องให้ใครแทรกกลางทาง
 *
 *   อะตอมทั้งสองฝั่ง: บน Postgres เพราะ DO UPDATE ล็อกแถวที่ชน และบน D1 เพราะ
 *   เขียนทีละคำสั่งทั้งฐานข้อมูล
 *
 *   เร็วกว่าเดิมด้วย เพราะไม่ต้องรวมยอดรายการทั้งงวดทุกครั้งที่ยืนยันบิล
 *
 * ผลพลอยได้ที่สำคัญกับการย้ายไป D1
 *   เลขถูก normalize ไว้แล้วตอนเขียน SQL จึงไม่ต้องเรียงหลักเลขด้วย
 *   unnest/string_to_array ซึ่งเป็นไวยากรณ์ที่ SQLite ไม่มี และเป็นจุดที่
 *   แปลงยากที่สุดจุดหนึ่งในโค้ดชุดนี้
 *
 * ความเสี่ยงที่ต้องคุม
 *   ยอดสะสมเป็นข้อมูลที่รวมมาแล้ว ถ้ามีจุดที่แก้บิลแล้วลืมปรับยอด เพดานจะ
 *   คุมผิดโดยไม่มีอะไรฟ้อง reconcileNumberUsage จึงมีไว้เทียบกับ bill_items
 *   และมีเทสเรียกใช้ทุกครั้งหลังเปลี่ยนบิล
 */

type SqlClient = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

export type NumberReservation = {
  prizeTypeId: string;
  /** เลขที่ normalize แล้ว ต้องมาจาก dedupeKey ฝั่งตรวจบิลเสมอ */
  number: string;
  stake: Prisma.Decimal;
  itemCount: number;
  /** เพดานที่ใช้ตัดสิน null = ไม่จำกัด */
  cap: Prisma.Decimal | null;
};

/*
 * คอลัมน์ usedStake และ capStake เก็บเป็นจำนวนเต็มหน่วยสตางค์ ไม่ใช่บาท
 *
 * ผู้เรียกยังส่ง Decimal หน่วยบาทเข้ามา เพราะนั่นคือหน่วยที่โค้ดส่วนอื่นใช้
 * การแปลงจึงอยู่ที่ขอบของโมดูลนี้จุดเดียว ไม่กระจายออกไปให้ผู้เรียกต้องรู้
 *
 * ชั้นนี้เขียน SQL เอง จึงไม่มีชนิดจาก Prisma มาช่วยจับว่าลืมแปลงหน่วย
 * เทส number-cap-race.integration.test.ts เป็นด่านเดียวที่จับได้ ถ้าลืมคูณร้อย
 * เพดานจะคุมผิดร้อยเท่าและเทสเพดานจะแดงทันที
 */
const satangOf = (value: Prisma.Decimal): Satang => toSatang(value);

/*
 * $queryRaw ไม่ได้ schema จาก Prisma adapter ติดไปด้วย ถ้าปล่อยชื่อตารางเปล่า ๆ
 * Postgres จะหาใน search_path ซึ่งคือ public ทำให้ integration test ที่รันใน
 * schema แยกไปอ่านฐาน development แทนโดยไม่มี error
 */
function table(name: "number_usage" | "bills" | "bill_items" | "prize_types"): Prisma.Sql {
  return Prisma.raw(`"${databaseSchema().replace(/[^A-Za-z0-9_]/g, "")}"."${name}"`);
}

/** รวมรายการที่ตกคีย์เดียวกันเข้าด้วยกัน */
function groupByKey(reservations: readonly NumberReservation[]): NumberReservation[] {
  const merged = new Map<string, NumberReservation>();
  for (const reservation of reservations) {
    const key = `${reservation.prizeTypeId}:${reservation.number}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...reservation });
      continue;
    }
    /*
     * ต้องรวมก่อนส่งเข้า SQL เพราะ Postgres ปฏิเสธ ON CONFLICT DO UPDATE ที่
     * แตะแถวเดิมสองครั้งในคำสั่งเดียว ("cannot affect row a second time")
     * กรณีนี้เกิดได้กับรางวัลโต๊ดที่เลขต่างกันแต่ normalize แล้วเป็นเลขเดียวกัน
     */
    existing.stake = existing.stake.plus(reservation.stake);
    existing.itemCount += reservation.itemCount;
  }
  return [...merged.values()];
}

/**
 * จองยอดรับของแต่ละเลข คืนรายการที่จองไม่ได้เพราะจะทำให้เกินเพดาน
 *
 * ถ้าคืนอาเรย์ว่าง แปลว่าจองได้ครบทุกเลข
 */
export async function reserveNumbers(
  client: SqlClient,
  input: { organizationId: string; drawId: string; reservations: readonly NumberReservation[] },
): Promise<NumberReservation[]> {
  const wanted = groupByKey(input.reservations);
  if (wanted.length === 0) return [];

  /*
   * เลขที่ยอดเดียวก็เกินเพดานอยู่แล้ว ต้องคัดออกก่อนส่งเข้าคำสั่ง
   *
   * เพราะเงื่อนไขใน WHERE ของ DO UPDATE ทำงานเฉพาะตอนที่แถวมีอยู่แล้ว ถ้าเลขนั้น
   * ยังไม่มีใครแทง คำสั่งจะเดินทาง INSERT ซึ่งไม่มีเงื่อนไขและจะผ่านไปเลย
   *
   * การคัดที่นี่ไม่ใช่รูปแบบอ่าน-ตรวจ-เขียน เพราะไม่ได้อ่านยอดที่ใช้ไปแล้ว
   * เทียบแค่ยอดของบิลนี้กับเพดาน ซึ่งไม่มีใครมาแก้ให้เพี้ยนได้
   */
  const overCapAlone = wanted.filter((item) => item.cap !== null && item.stake.greaterThan(item.cap));
  const candidates = wanted.filter((item) => !overCapAlone.includes(item));
  if (candidates.length === 0) return overCapAlone;

  const now = new Date();
  /* CAST แทน ::bigint เพราะ SQLite ไม่มีไวยากรณ์ :: ทั้งสองแบบบอกชนิดพารามิเตอร์
     ให้ Postgres เท่ากัน (เพดานที่เป็น null ต้องรู้ชนิด ไม่งั้น Postgres เดาไม่ได้) */
  const values = candidates.map((item) => Prisma.sql`(
    ${input.organizationId}, ${input.drawId}, ${item.prizeTypeId}, ${item.number},
    CAST(${satangOf(item.stake)} AS BIGINT), CAST(${item.itemCount} AS INTEGER),
    CAST(${item.cap === null ? null : satangOf(item.cap)} AS BIGINT), ${now}
  )`);

  const accepted = await client.$queryRaw<{ prizeTypeId: string; number: string }[]>(Prisma.sql`
    INSERT INTO ${table("number_usage")}
      ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "capStake", "updatedAt")
    VALUES ${Prisma.join(values, ", ")}
    ON CONFLICT ("drawId", "prizeTypeId", "number") DO UPDATE
       SET "usedStake" = ${table("number_usage")}."usedStake" + excluded."usedStake",
           "itemCount" = ${table("number_usage")}."itemCount" + excluded."itemCount",
           -- เขียนเพดานใหม่ทุกครั้ง ค่าที่เก็บจึงเป็นแค่ร่องรอย ไม่ได้ใช้ตัดสิน
           "capStake"  = excluded."capStake",
           "updatedAt" = excluded."updatedAt"
     WHERE excluded."capStake" IS NULL
        OR ${table("number_usage")}."usedStake" + excluded."usedStake" <= excluded."capStake"
    RETURNING "prizeTypeId", "number"
  `);

  const acceptedKeys = new Set(accepted.map((row) => `${row.prizeTypeId}:${row.number}`));
  const rejected = candidates.filter((item) => !acceptedKeys.has(`${item.prizeTypeId}:${item.number}`));
  return [...overCapAlone, ...rejected];
}

/**
 * คืนยอดที่จองไว้ ใช้เมื่อบิลถูกลบหรือรายการถูกแก้
 *
 * ไม่มีเงื่อนไข เพราะการคืนยอดต้องสำเร็จเสมอ ถ้าคืนไม่ได้แปลว่ายอดสะสมเพี้ยน
 * ไปก่อนแล้ว ซึ่งเป็นเรื่องที่ reconcileNumberUsage ต้องจับ ไม่ใช่เรื่องที่
 * ปฏิเสธการลบบิล
 */
export async function releaseNumbers(
  client: SqlClient,
  input: { drawId: string; reservations: readonly NumberReservation[] },
): Promise<void> {
  const wanted = groupByKey(input.reservations);
  if (wanted.length === 0) return;

  const values = wanted.map((item) => Prisma.sql`(
    ${item.prizeTypeId}, ${item.number}, CAST(${satangOf(item.stake)} AS BIGINT), CAST(${item.itemCount} AS INTEGER)
  )`);

  /* ตั้งชื่อคอลัมน์ของ VALUES ผ่าน CTE แทน AS v(a, b, ...) ที่ SQLite ไม่รับ
     WITH ... UPDATE ... FROM ใช้ได้ทั้ง Postgres และ SQLite 3.33 ขึ้นไป (D1) */
  await client.$executeRaw(Prisma.sql`
    WITH v (prize_type_id, num, stake, item_count) AS (VALUES ${Prisma.join(values, ", ")})
    UPDATE ${table("number_usage")} AS u
       SET "usedStake" = u."usedStake" - v.stake,
           "itemCount" = u."itemCount" - v.item_count,
           "updatedAt" = ${new Date()}
      FROM v
     WHERE u."drawId" = ${input.drawId}
       AND u."prizeTypeId" = v.prize_type_id
       AND u."number" = v.num
  `);
}

export type UsageDrift = {
  prizeTypeId: string;
  number: string;
  /** ยอดในตารางสะสม หน่วยสตางค์ */
  counter: bigint;
  /** ยอดที่รวมจาก bill_items จริง หน่วยสตางค์ */
  actual: bigint;
};

/**
 * เทียบยอดสะสมกับยอดที่รวมจาก bill_items จริง คืนเฉพาะเลขที่ไม่ตรง
 *
 * ยอดสะสมเป็นข้อมูลที่รวมมาแล้ว จึงมีโอกาสเพี้ยนถ้ามีจุดที่แก้บิลแล้วลืมปรับยอด
 * ฟังก์ชันนี้เป็นด่านที่จับเรื่องนั้น ใช้ในเทสหลังทุกการเปลี่ยนบิล และเรียกเป็น
 * งานตรวจประจำได้
 *
 * นิยามของ "ยอดจริง" ต้องตรงกับ number-exposure.ts เป๊ะ ๆ ไม่งั้นด่านนี้จะฟ้อง
 * ผิดหรือเงียบผิด
 */
export async function reconcileNumberUsage(
  client: SqlClient,
  input: { drawId: string },
): Promise<UsageDrift[]> {
  return client.$queryRaw<UsageDrift[]>(Prisma.sql`
    WITH actual AS (
      -- numberKey normalize ไว้ตอนเขียนด้วยนิยามเดียวกับที่ reserveNumbers ใช้
      SELECT bi."prizeTypeId" AS prize_type_id,
             bi."numberKey" AS num,
             -- bill_items.stake เป็นสตางค์แล้วเหมือนกับ usedStake จึงรวมตรง ๆ
             -- รอยต่อที่เคยต้องคูณร้อยหายไปตอนแปลง bill_items ใน Phase 2c
             CAST(SUM(bi."stake") AS BIGINT) AS used
      FROM ${table("bill_items")} bi
      JOIN ${table("bills")} b ON b."id" = bi."billId"
      WHERE b."drawId" = ${input.drawId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
      GROUP BY 1, 2
    ),
    counter AS (
      SELECT "prizeTypeId" AS prize_type_id, "number" AS num, "usedStake" AS used
      FROM ${table("number_usage")}
      WHERE "drawId" = ${input.drawId}
    )
    SELECT COALESCE(c.prize_type_id, a.prize_type_id) AS "prizeTypeId",
           COALESCE(c.num, a.num) AS "number",
           CAST(COALESCE(c.used, 0) AS BIGINT) AS "counter",
           CAST(COALESCE(a.used, 0) AS BIGINT) AS "actual"
      FROM counter c
      FULL OUTER JOIN actual a ON a.prize_type_id = c.prize_type_id AND a.num = c.num
     WHERE COALESCE(c.used, 0) <> COALESCE(a.used, 0)
     ORDER BY 1, 2
  `);
}
