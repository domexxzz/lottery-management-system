-- แปลงคอลัมน์เงินและอัตราเป็นจำนวนเต็ม
-- สร้างโดย scripts/generate-satang-migration.ts ห้ามแก้ด้วยมือ
--
-- เงิน  numeric(18,2) -> bigint  หน่วยสตางค์ (คูณ 100)
-- อัตรา numeric(x,4)  -> bigint  หน่วยหนึ่งในหมื่น (คูณ 10000)
--
-- USING คูณแล้วปัดก่อนแปลง เพราะ numeric คูณจำนวนเต็มยังเป็น numeric
-- ที่อาจมีทศนิยมหลงเหลือจากการคำนวณ ROUND จึงรับประกันว่าลงตัวพอดี
-- ค่าที่ปัดแล้วไม่ตรงกับค่าเดิมคูณตัวคูณ แปลว่าข้อมูลมีปัญหา ต้องหยุด
-- ด่านนั้นอยู่ใน npm run verify:satang ซึ่งต้องรันก่อนเสมอ

-- CHECK constraint ของตาราง agents เข้ารหัสหน่วยของเงินไว้ข้างใน
--
-- agents_commission_promotion_valid ตรวจว่าเรตโปรโมชันอยู่ระหว่าง 0 ถึง 100
-- ซึ่งถูกต้องเมื่อเรตเก็บเป็นเปอร์เซ็นต์ตรง ๆ แต่พอเปลี่ยนเป็นหน่วยหนึ่งใน
-- หมื่น เรต 32% กลายเป็น 320000 ซึ่งเกิน 100 ทันที การ ALTER จึงล้มกลางทาง
-- (เจอจริงตอนรันกับฐานข้อมูลพัฒนาที่มีข้อมูลโปรโมชันอยู่)
--
-- เพดานยอดขายขั้นต่ำ (> 0) ยังถูกเสมอเพราะคูณร้อยแล้วก็ยังมากกว่าศูนย์
-- แต่เขียนใหม่ทั้งก้อนเพื่อให้หน่วยในเงื่อนไขชัดเจน ไม่ต้องเดา

ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "agents_commission_promotion_valid";

-- agents (8 คอลัมน์)
ALTER TABLE "agents"
  ALTER COLUMN "commissionRate" TYPE bigint USING ROUND("commissionRate" * 10000)::bigint,
  ALTER COLUMN "laoCommissionRate" TYPE bigint USING ROUND("laoCommissionRate" * 10000)::bigint,
  ALTER COLUMN "commissionPromotionThaiMinGross" TYPE bigint USING ROUND("commissionPromotionThaiMinGross" * 100)::bigint,
  ALTER COLUMN "commissionPromotionLaoMinGross" TYPE bigint USING ROUND("commissionPromotionLaoMinGross" * 100)::bigint,
  ALTER COLUMN "commissionPromotionThaiRate" TYPE bigint USING ROUND("commissionPromotionThaiRate" * 10000)::bigint,
  ALTER COLUMN "commissionPromotionLaoRate" TYPE bigint USING ROUND("commissionPromotionLaoRate" * 10000)::bigint,
  ALTER COLUMN "creditLimit" TYPE bigint USING ROUND("creditLimit" * 100)::bigint,
  ALTER COLUMN "perNumberLimit" TYPE bigint USING ROUND("perNumberLimit" * 100)::bigint;

-- prize_types (2 คอลัมน์)
ALTER TABLE "prize_types"
  ALTER COLUMN "payoutRate" TYPE bigint USING ROUND("payoutRate" * 10000)::bigint,
  ALTER COLUMN "maxStakePerItem" TYPE bigint USING ROUND("maxStakePerItem" * 100)::bigint;

-- draws (1 คอลัมน์)
ALTER TABLE "draws"
  ALTER COLUMN "numberCap" TYPE bigint USING ROUND("numberCap" * 100)::bigint;

-- number_cap_overrides (1 คอลัมน์)
ALTER TABLE "number_cap_overrides"
  ALTER COLUMN "cap" TYPE bigint USING ROUND("cap" * 100)::bigint;

-- restricted_numbers (1 คอลัมน์)
ALTER TABLE "restricted_numbers"
  ALTER COLUMN "payoutRate" TYPE bigint USING ROUND("payoutRate" * 10000)::bigint;

-- bills (2 คอลัมน์)
ALTER TABLE "bills"
  ALTER COLUMN "totalStake" TYPE bigint USING ROUND("totalStake" * 100)::bigint,
  ALTER COLUMN "totalPayout" TYPE bigint USING ROUND("totalPayout" * 100)::bigint;

-- bill_items (4 คอลัมน์)
ALTER TABLE "bill_items"
  ALTER COLUMN "stake" TYPE bigint USING ROUND("stake" * 100)::bigint,
  ALTER COLUMN "packagePrice" TYPE bigint USING ROUND("packagePrice" * 100)::bigint,
  ALTER COLUMN "payoutRateSnapshot" TYPE bigint USING ROUND("payoutRateSnapshot" * 10000)::bigint,
  ALTER COLUMN "payout" TYPE bigint USING ROUND("payout" * 100)::bigint;

-- bill_item_winning_prizes (2 คอลัมน์)
ALTER TABLE "bill_item_winning_prizes"
  ALTER COLUMN "payoutRateSnapshot" TYPE bigint USING ROUND("payoutRateSnapshot" * 10000)::bigint,
  ALTER COLUMN "payout" TYPE bigint USING ROUND("payout" * 100)::bigint;

-- bill_payments (1 คอลัมน์)
ALTER TABLE "bill_payments"
  ALTER COLUMN "amount" TYPE bigint USING ROUND("amount" * 100)::bigint;

-- settlements (6 คอลัมน์)
ALTER TABLE "settlements"
  ALTER COLUMN "gross" TYPE bigint USING ROUND("gross" * 100)::bigint,
  ALTER COLUMN "payout" TYPE bigint USING ROUND("payout" * 100)::bigint,
  ALTER COLUMN "commission" TYPE bigint USING ROUND("commission" * 100)::bigint,
  ALTER COLUMN "net" TYPE bigint USING ROUND("net" * 100)::bigint,
  ALTER COLUMN "commissionRateSnapshot" TYPE bigint USING ROUND("commissionRateSnapshot" * 10000)::bigint,
  ALTER COLUMN "commissionBaseRateSnapshot" TYPE bigint USING ROUND("commissionBaseRateSnapshot" * 10000)::bigint;

-- agent_commission_payments (3 คอลัมน์)
ALTER TABLE "agent_commission_payments"
  ALTER COLUMN "thaiCommissionSnapshot" TYPE bigint USING ROUND("thaiCommissionSnapshot" * 100)::bigint,
  ALTER COLUMN "laoCommissionSnapshot" TYPE bigint USING ROUND("laoCommissionSnapshot" * 100)::bigint,
  ALTER COLUMN "totalCommissionSnapshot" TYPE bigint USING ROUND("totalCommissionSnapshot" * 100)::bigint;


-- สร้าง CHECK constraint ใหม่ด้วยหน่วยใหม่
--
-- 1000000 = 100.0000% ในหน่วยหนึ่งในหมื่น
-- ไม่แตะ agents_commission_promotion_all_or_none เพราะตรวจแค่ว่าค่าเป็น null
-- หรือไม่ ซึ่งไม่ขึ้นกับหน่วย

ALTER TABLE "agents" ADD CONSTRAINT "agents_commission_promotion_valid" CHECK (
  "commissionPromotionStartsOn" IS NULL
  OR (
    "commissionPromotionStartsOn" <= "commissionPromotionEndsOn"
    AND ("commissionPromotionThaiMinGross" IS NULL OR "commissionPromotionThaiMinGross" > 0)
    AND ("commissionPromotionLaoMinGross" IS NULL OR "commissionPromotionLaoMinGross" > 0)
    AND ("commissionPromotionThaiRate" IS NULL OR ("commissionPromotionThaiRate" >= 0 AND "commissionPromotionThaiRate" <= 1000000))
    AND ("commissionPromotionLaoRate" IS NULL OR ("commissionPromotionLaoRate" >= 0 AND "commissionPromotionLaoRate" <= 1000000))
  )
);

-- ย้อนกลับ (เก็บไว้เผื่อต้องถอย ไม่ได้อยู่ใน migration)
--
-- ALTER TABLE "agents"
--   ALTER COLUMN "commissionRate" TYPE numeric(18,4) USING ("commissionRate"::numeric / 10000),
--   ALTER COLUMN "laoCommissionRate" TYPE numeric(18,4) USING ("laoCommissionRate"::numeric / 10000),
--   ALTER COLUMN "commissionPromotionThaiMinGross" TYPE numeric(18,2) USING ("commissionPromotionThaiMinGross"::numeric / 100),
--   ALTER COLUMN "commissionPromotionLaoMinGross" TYPE numeric(18,2) USING ("commissionPromotionLaoMinGross"::numeric / 100),
--   ALTER COLUMN "commissionPromotionThaiRate" TYPE numeric(18,4) USING ("commissionPromotionThaiRate"::numeric / 10000),
--   ALTER COLUMN "commissionPromotionLaoRate" TYPE numeric(18,4) USING ("commissionPromotionLaoRate"::numeric / 10000),
--   ALTER COLUMN "creditLimit" TYPE numeric(18,2) USING ("creditLimit"::numeric / 100),
--   ALTER COLUMN "perNumberLimit" TYPE numeric(18,2) USING ("perNumberLimit"::numeric / 100);
-- ALTER TABLE "prize_types"
--   ALTER COLUMN "payoutRate" TYPE numeric(18,4) USING ("payoutRate"::numeric / 10000),
--   ALTER COLUMN "maxStakePerItem" TYPE numeric(18,2) USING ("maxStakePerItem"::numeric / 100);
-- ALTER TABLE "draws"
--   ALTER COLUMN "numberCap" TYPE numeric(18,2) USING ("numberCap"::numeric / 100);
-- ALTER TABLE "number_cap_overrides"
--   ALTER COLUMN "cap" TYPE numeric(18,2) USING ("cap"::numeric / 100);
-- ALTER TABLE "restricted_numbers"
--   ALTER COLUMN "payoutRate" TYPE numeric(18,4) USING ("payoutRate"::numeric / 10000);
-- ALTER TABLE "bills"
--   ALTER COLUMN "totalStake" TYPE numeric(18,2) USING ("totalStake"::numeric / 100),
--   ALTER COLUMN "totalPayout" TYPE numeric(18,2) USING ("totalPayout"::numeric / 100);
-- ALTER TABLE "bill_items"
--   ALTER COLUMN "stake" TYPE numeric(18,2) USING ("stake"::numeric / 100),
--   ALTER COLUMN "packagePrice" TYPE numeric(18,2) USING ("packagePrice"::numeric / 100),
--   ALTER COLUMN "payoutRateSnapshot" TYPE numeric(18,4) USING ("payoutRateSnapshot"::numeric / 10000),
--   ALTER COLUMN "payout" TYPE numeric(18,2) USING ("payout"::numeric / 100);
-- ALTER TABLE "bill_item_winning_prizes"
--   ALTER COLUMN "payoutRateSnapshot" TYPE numeric(18,4) USING ("payoutRateSnapshot"::numeric / 10000),
--   ALTER COLUMN "payout" TYPE numeric(18,2) USING ("payout"::numeric / 100);
-- ALTER TABLE "bill_payments"
--   ALTER COLUMN "amount" TYPE numeric(18,2) USING ("amount"::numeric / 100);
-- ALTER TABLE "settlements"
--   ALTER COLUMN "gross" TYPE numeric(18,2) USING ("gross"::numeric / 100),
--   ALTER COLUMN "payout" TYPE numeric(18,2) USING ("payout"::numeric / 100),
--   ALTER COLUMN "commission" TYPE numeric(18,2) USING ("commission"::numeric / 100),
--   ALTER COLUMN "net" TYPE numeric(18,2) USING ("net"::numeric / 100),
--   ALTER COLUMN "commissionRateSnapshot" TYPE numeric(18,4) USING ("commissionRateSnapshot"::numeric / 10000),
--   ALTER COLUMN "commissionBaseRateSnapshot" TYPE numeric(18,4) USING ("commissionBaseRateSnapshot"::numeric / 10000);
-- ALTER TABLE "agent_commission_payments"
--   ALTER COLUMN "thaiCommissionSnapshot" TYPE numeric(18,2) USING ("thaiCommissionSnapshot"::numeric / 100),
--   ALTER COLUMN "laoCommissionSnapshot" TYPE numeric(18,2) USING ("laoCommissionSnapshot"::numeric / 100),
--   ALTER COLUMN "totalCommissionSnapshot" TYPE numeric(18,2) USING ("totalCommissionSnapshot"::numeric / 100);

-- ตั้งค่า default ใหม่ให้ตรงหน่วย
--
-- ALTER COLUMN TYPE พยายาม cast ค่า default เดิมด้วย ซึ่งจะได้ค่าผิด:
-- default 28.0000 ของ laoCommissionRate จะกลายเป็น 28 ไม่ใช่ 280000
-- และ default 2000 ของ numberCap จะกลายเป็น 2000 ไม่ใช่ 200000
--
-- ผลถ้าปล่อยไว้: Agent ที่สร้างใหม่ได้ค่าคอมหวยลาว 0.0028% แทน 28%
-- และงวดที่สร้างใหม่ได้เพดาน 20 บาทแทน 2,000 บาท ซึ่งปฏิเสธเกือบทุกบิล
-- ทั้งสองอย่างเงียบและกระทบเงินจริง จึงต้องตั้งใหม่ให้ชัดเจนที่นี่

ALTER TABLE "agents" ALTER COLUMN "laoCommissionRate" SET DEFAULT 280000;
ALTER TABLE "draws" ALTER COLUMN "numberCap" SET DEFAULT 200000;
ALTER TABLE "bills" ALTER COLUMN "totalStake" SET DEFAULT 0;
ALTER TABLE "bills" ALTER COLUMN "totalPayout" SET DEFAULT 0;
ALTER TABLE "bill_items" ALTER COLUMN "payout" SET DEFAULT 0;
