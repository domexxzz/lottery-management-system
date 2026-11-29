-- Phase 3: โทเคนการเขียนครั้งล่าสุดของผู้ใช้ Agent ประเภทรางวัล และเพดานเฉพาะเลข
--
-- เดิมการจองแถวของตารางเหล่านี้ตรวจผลด้วย "updatedAt" = เวลาของคำขอ คำขอพร้อมกันที่สร้างในมิลลิวินาที
-- เดียวกันได้เวลาเท่ากัน คำขอที่จองไม่สำเร็จจึงผ่าน guard และเขียน audit ซ้ำ (พบในเทสระงับบัญชีพร้อมกัน)
-- โทเคนสุ่มต่อคำขอแยกคำขอได้เสมอ ความหมายเดียวกับ 20261130090000_write_tokens
--
-- เพิ่มคอลัมน์เท่านั้น ไม่แก้ค่าเดิม
ALTER TABLE "users" ADD COLUMN "writeToken" TEXT;
ALTER TABLE "agents" ADD COLUMN "writeToken" TEXT;
ALTER TABLE "prize_types" ADD COLUMN "writeToken" TEXT;
ALTER TABLE "number_cap_overrides" ADD COLUMN "writeToken" TEXT;
