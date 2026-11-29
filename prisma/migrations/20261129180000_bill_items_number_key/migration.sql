-- เลขรูปแบบ canonical ของแต่ละรายการ เก็บไว้ตอนเขียน ไม่ต้องคำนวณตอนอ่าน
--
-- รางวัลโต๊ด (matchRule = PERMUTATION) เรียงหลักแล้ว 123 กับ 321 จึงเป็นเลขเดียวกัน
-- ประเภทอื่นเป็นเลขเดิม ตรงกับ dedupeKey/normalizedNumber ฝั่ง TS เป๊ะ ๆ
--
-- เหตุผล: คิวรียอดรับต่อเลขเดิมเรียงหลักทีละแถวด้วย unnest/string_to_array/ARRAY(...)
-- ซึ่ง SQLite (Cloudflare D1) ไม่มี เก็บคีย์ไว้ในคอลัมน์ทำให้คิวรีเหลือแค่
-- GROUP BY "numberKey" ที่รันได้ทั้งสองฐาน และเร็วกว่าเพราะไม่ต้องเรียงทุกแถว
--
-- migration นี้ไม่แก้ค่าเดิมของคอลัมน์ใดเลย เพิ่มคอลัมน์ใหม่แล้วเติมค่าที่คำนวณจาก
-- "number" กับ matchRule ของประเภทรางวัล ซึ่งเป็นนิยามเดียวกับที่คิวรีเดิมใช้

ALTER TABLE "bill_items" ADD COLUMN "numberKey" TEXT;

-- ไวยากรณ์ Postgres ใช้ได้ตรงนี้ เพราะรันครั้งเดียวตอน migrate ไม่ใช่โค้ดที่ต้องย้ายไป SQLite
-- COLLATE "C" ให้เรียงตามรหัสอักขระแบบเดียวกับ Array.prototype.sort ฝั่ง TS
UPDATE "bill_items" bi
   SET "numberKey" = CASE WHEN pt."matchRule" = 'PERMUTATION'
                          THEN array_to_string(ARRAY(SELECT ch FROM unnest(string_to_array(bi."number", NULL)) AS ch ORDER BY ch COLLATE "C"), '')
                          ELSE bi."number" END
  FROM "prize_types" pt
 WHERE pt."id" = bi."prizeTypeId";

-- ทุกรายการมีประเภทรางวัล (foreign key บังคับ) จึงต้องเติมได้ครบทุกแถว
-- ถ้ามีแถวที่ยังเป็น NULL คำสั่งนี้จะล้มและ migration ทั้งก้อนถูกยกเลิก
ALTER TABLE "bill_items" ALTER COLUMN "numberKey" SET NOT NULL;
