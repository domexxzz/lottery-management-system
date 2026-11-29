-- results.values: text[] -> jsonb (อาร์เรย์ JSON ของข้อความ)
--
-- ทำไม: D1 (SQLite) ไม่มี scalar list schema ของสองฐานจึงต่างกันหนึ่งคอลัมน์ และ Prisma client
-- ของสองฐานได้ชนิดต่างกัน (string[] กับ string) เปลี่ยนเป็น Json ทั้งสองฐานให้ชนิดเดียวกัน
--
-- แปลงค่าเดิมทุกแถวในที่เดียว ค่าไม่เปลี่ยนความหมาย: ARRAY['975','900'] -> ["975","900"] · ARRAY[]::text[] -> []
-- ลำดับเลขคงเดิม (to_jsonb รักษาลำดับของอาร์เรย์)
--
-- ถ้ามีสมาชิกเป็น NULL ในอาร์เรย์ หยุดทั้ง migration ไม่แปลง: จะกลายเป็น null ใน JSON ซึ่ง
-- storedResultValues ปฏิเสธ (ผลรางวัลผิดรูปต้องดัง ไม่ใช่จ่ายผิดเงียบ ๆ) ให้ตรวจแถวนั้นด้วยคนก่อน
-- ตรวจก่อนรันกับ production: SELECT COUNT(*) FROM "results" WHERE array_position("values", NULL) IS NOT NULL; ต้องได้ 0
--
-- ย้อนกลับ (ไม่อยู่ใน migration):
--   ALTER TABLE "results" ALTER COLUMN "values" DROP DEFAULT;
--   ALTER TABLE "results" ALTER COLUMN "values" TYPE TEXT[] USING ARRAY(SELECT jsonb_array_elements_text("values"));
--   ALTER TABLE "results" ALTER COLUMN "values" SET DEFAULT ARRAY[]::TEXT[];
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "results" WHERE array_position("values", NULL) IS NOT NULL) THEN
    RAISE EXCEPTION 'results.values มีสมาชิกเป็น NULL ตรวจแถวเหล่านั้นก่อนแปลงเป็น jsonb';
  END IF;
END $$;

ALTER TABLE "results" ALTER COLUMN "values" DROP DEFAULT;
ALTER TABLE "results" ALTER COLUMN "values" TYPE JSONB USING to_jsonb("values");
ALTER TABLE "results" ALTER COLUMN "values" SET DEFAULT '[]';
