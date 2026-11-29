-- ยอดรับสะสมต่อเลขของงวด เพื่อบังคับเพดานด้วยคำสั่ง SQL เดียว
--
-- แทน pg_advisory_xact_lock ที่ใช้อยู่ ซึ่งถูกต้องบน Postgres แต่ย้ายไป
-- Cloudflare D1 ไม่ได้ เพราะ SQLite ไม่มี advisory lock และ D1 ไม่มี
-- transaction ที่ถือล็อกข้ามคำสั่งได้
--
-- ตารางนี้เป็นข้อมูลที่รวมมาแล้ว (denormalized) จาก bill_items จึงมี
-- reconcileNumberUsage กับเทสที่เทียบสองฝั่งเป็นด่านกันยอดไม่ตรงกัน

CREATE TABLE "number_usage" (
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    -- เลขที่ normalize แล้ว รางวัลโต๊ดเรียงหลักก่อน ตรงกับ dedupeKey ฝั่งตรวจบิล
    "number" TEXT NOT NULL,
    "usedStake" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    -- เพดานที่ใช้ตัดสินครั้งล่าสุด เขียนทับใหม่ทุกครั้งที่จอง จึงไม่เก่า
    "capStake" DECIMAL(18,2),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "number_usage_pkey" PRIMARY KEY ("drawId","prizeTypeId","number")
);

CREATE INDEX "number_usage_organizationId_drawId_idx" ON "number_usage"("organizationId", "drawId");

ALTER TABLE "number_usage" ADD CONSTRAINT "number_usage_drawId_fkey"
    FOREIGN KEY ("drawId") REFERENCES "draws"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "number_usage" ADD CONSTRAINT "number_usage_prizeTypeId_fkey"
    FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- เติมยอดจากข้อมูลที่มีอยู่
--
-- ต้องตรงกับนิยามใน number-exposure.ts เป๊ะ ๆ
--   นับเฉพาะบิลสถานะ CONFIRMED, LOCKED, SETTLED (บิลร่างและบิลที่ลบแล้วไม่นับ)
--   รางวัลโต๊ด (PERMUTATION) เรียงหลักก่อนรวม 123 กับ 321 จึงเป็นเลขเดียวกัน
--   เพดานเฉพาะเลขทับเพดานทั้งงวด
--
-- การเรียงหลักใช้ไวยากรณ์ของ Postgres ตรงนี้ได้ เพราะรันครั้งเดียวตอน migrate
-- ไม่ใช่โค้ดที่ต้องย้ายไป SQLite
INSERT INTO "number_usage" ("organizationId", "drawId", "prizeTypeId", "number", "usedStake", "itemCount", "capStake", "updatedAt")
SELECT agg."organizationId",
       agg."drawId",
       agg."prizeTypeId",
       agg."number",
       agg."usedStake",
       agg."itemCount",
       COALESCE(o."cap", d."numberCap") AS "capStake",
       NOW()
FROM (
    SELECT b."organizationId",
           b."drawId",
           bi."prizeTypeId",
           CASE WHEN pt."matchRule" = 'PERMUTATION'
                THEN array_to_string(ARRAY(SELECT ch FROM unnest(string_to_array(bi."number", NULL)) AS ch ORDER BY ch), '')
                ELSE bi."number" END AS "number",
           SUM(bi."stake") AS "usedStake",
           COUNT(*)::int AS "itemCount"
    FROM "bill_items" bi
    JOIN "bills" b ON b."id" = bi."billId"
    JOIN "prize_types" pt ON pt."id" = bi."prizeTypeId"
    WHERE b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
    GROUP BY 1, 2, 3, 4
) agg
JOIN "draws" d ON d."id" = agg."drawId"
LEFT JOIN "number_cap_overrides" o
       ON o."drawId" = agg."drawId"
      AND o."prizeTypeId" = agg."prizeTypeId"
      AND o."number" = agg."number";
