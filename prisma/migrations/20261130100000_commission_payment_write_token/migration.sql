-- Phase 3: โทเคนการเขียนครั้งล่าสุดของรายการจ่ายค่าคอม (ความหมายเดียวกับ bills."writeToken")
-- เพิ่มคอลัมน์เท่านั้น ไม่แก้ค่าเดิม
ALTER TABLE "agent_commission_payments" ADD COLUMN "writeToken" TEXT;
