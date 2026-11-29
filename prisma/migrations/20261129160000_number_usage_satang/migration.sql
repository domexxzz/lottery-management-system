-- ยอดรับสะสมต่อเลขเปลี่ยนเป็นจำนวนเต็มหน่วยสตางค์
--
-- ตารางนี้เป็นตารางแรกที่แปลง เพื่อพิสูจน์รูปแบบทั้งหมด (migration + โค้ด + เทส)
-- บนพื้นที่เล็กก่อนไล่แปลงตารางที่เหลือ
--
-- เหตุผลที่ต้องเป็นจำนวนเต็ม: Cloudflare D1 คือ SQLite ซึ่งเก็บ DECIMAL เป็น
-- float ตรวจจากข้อมูลจริงที่ซิงก์ไปแล้ว ค่าคอม 99.68 กลายเป็น 99.68000000000001
--
-- ตารางนี้สำคัญเป็นพิเศษเพราะใช้เทียบเพดาน (usedStake + stake <= capStake)
-- ถ้าเทียบด้วย float ความคลาดเคลื่อนจะทำให้เพดานทะลุหรือปฏิเสธผิดได้

ALTER TABLE "number_usage"
  ALTER COLUMN "usedStake" TYPE bigint USING ROUND("usedStake" * 100)::bigint,
  ALTER COLUMN "capStake" TYPE bigint USING ROUND("capStake" * 100)::bigint;

ALTER TABLE "number_usage" ALTER COLUMN "usedStake" SET DEFAULT 0;

-- ย้อนกลับ (เก็บไว้เผื่อต้องถอย ไม่ได้อยู่ใน migration)
--
-- ALTER TABLE "number_usage"
--   ALTER COLUMN "usedStake" TYPE numeric(18,2) USING ("usedStake"::numeric / 100),
--   ALTER COLUMN "capStake" TYPE numeric(18,2) USING ("capStake"::numeric / 100);
