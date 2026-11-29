-- Phase 3: โทเคนการเขียนครั้งล่าสุดของงวด ผลรางวัล และ Settlement
--
-- ความหมายเดียวกับ bills."writeToken" (20261129190000_batch_primitives): คำสั่ง "จอง" ใน batch
-- เปลี่ยนสถานะแบบมีเงื่อนไขแล้วเขียนโทเคนสุ่มใหม่ guard ตามหลังตรวจว่าโทเคนของเราลงจริง
-- ถ้าไม่ลง (คำขออื่นเปลี่ยนสถานะไปก่อน) ทั้ง batch ย้อน
--
-- เพิ่มคอลัมน์เท่านั้น ไม่แก้ค่าเดิม
ALTER TABLE "draws" ADD COLUMN "writeToken" TEXT;
ALTER TABLE "results" ADD COLUMN "writeToken" TEXT;
ALTER TABLE "settlements" ADD COLUMN "writeToken" TEXT;
