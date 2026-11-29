# HANDOFF — ย้ายระบบไป Cloudflare (Workers + D1 + R2 + KV)

เอกสารส่งงานต่อ เขียนวันที่ 29 พ.ย. 2569 · ปรับหลังปิด Phase 2d วันเดียวกัน

---

## 0. กฎที่ห้ามละเมิด (จากเจ้าของระบบ)

1. ห้ามทำให้ข้อมูลเงินสูญหายหรือคลาดเคลื่อน
2. ห้ามใช้ Prisma `$transaction` กับ D1 (D1 ไม่มี interactive transaction — Prisma D1 adapter **เงียบ ๆ ไม่ทำเป็น transaction** แต่รันทีละคำสั่ง)
3. ใช้ D1 `batch()` สำหรับงานหลายคำสั่งที่ต้องเป็นก้อนเดียว
4. ออกแบบ conditional SQL สำหรับการเขียนพร้อมกัน
5. ใช้ Integer เก็บจำนวนเงินในหน่วยสตางค์
6. ตรวจ AuditEvent JSON และกัน field collision
7. ทุก financial operation ต้องรองรับ idempotency
8. ห้ามลบหรือแก้ production data ระหว่าง migration
9. ห้ามใช้ mock data แทนข้อมูลจริงในการทดสอบ migration

**วิธีทำงาน:** ทำทีละ Phase · ห้ามแก้ 400 จุดพร้อมกันโดยไม่มีแผน · แก้เฉพาะไฟล์ที่เกี่ยวข้อง ·
ห้ามลบระบบเดิมก่อนผ่าน verification · หลังแต่ละ Phase ต้องรันเทสและรายงานผล ·
เจอความเสี่ยงทางการเงินให้หยุดและรายงานทันที

**ข้อควรระวังอื่น:** อย่าปิดหรือลบ Render PostgreSQL ตอนนี้ · อย่าเปลี่ยน PBKDF2 เกิน 100000 iterations ·
ห้าม commit `.env`, database URL, password, credential · `*.dump` มีชื่อลูกค้าและยอดเงินจริง ห้ามเข้า git ·
รหัสผ่านบัญชีให้ขอจากเจ้าของระบบโดยตรง

---

## 1. สถานะปัจจุบัน

**สาขา:** `phase-2c-satang` (ยังไม่ push ยังไม่ merge เข้า main)
origin/main อยู่ที่ `6ea4db9` ซึ่งเป็นบรรพบุรุษของสาขานี้ (ไม่แยกทาง) ·
main ในเครื่องอยู่ที่ `51f98fb` มี commit เดียวที่สาขานี้ไม่มี (แก้ `money-columns.ts`
ซึ่งสาขานี้เขียนทับไปแล้วใน Phase 2c) จึงไม่ต้อง merge กลับ

```
9a07cec  fix: Phase 2d ด่าน dialect ตรวจคิวรีดิบใน $transaction ด้วย และพอร์ต number_usage
55b132f  feat: Phase 2d (จ) พอร์ตคิวรีที่เหลือ และแก้ namedSales เพี้ยนร้อยเท่า
97eafde  feat: Phase 2d (ค) นับลูกค้าที่ถูกรางวัลด้วยคีย์ข้อความแทน row value
e4e8cbb  feat: Phase 2d (ข) จัดกลุ่มรายเดือนฝั่ง TS แทน TO_CHAR
03c1f9b  feat: Phase 2d (ก) เก็บ numberKey ใน bill_items แทนการเรียงหลักใน SQL
ef34f13  docs: HANDOFF.md เอกสารส่งงานต่อ
fd064cf  feat: Phase 2d ขั้นแรก ย้ายการแปลงหน่วยเงินออกจาก SQL และทำ raw SQL ให้พอร์ตได้
9537589  feat: แปลงคอลัมน์เงินทั้งหมดเป็นจำนวนเต็มสตางค์ (Phase 2c เสร็จ)
392e487  wip: Phase 2c หาร raw SQL กลับเป็นบาท และกวาดจุดที่ _sum อ่านสตางค์
560b2ea  wip: Phase 2c แปลงคอลัมน์เงินเป็นสตางค์ — ยังคอมไพล์ไม่ผ่าน อย่า merge
d96d752  feat: แปลง number_usage เป็นจำนวนเต็มสตางค์ (Phase 2c ขั้นแรก)
5abd2c9  feat: บังคับเพดานเลขด้วย conditional SQL แทน advisory lock (Phase 2b)
329e948  fix: ธุรกรรมเงินเรียกซ้ำได้โดยไม่เกิดผลสองรอบ (Phase 2a)
```

**ผลทดสอบล่าสุด (วัดจริง ไม่ใช่คาดการณ์):**

| ด่าน | ผล |
|---|---|
| `npx tsc --noEmit` | 0 error |
| `npx eslint .` | 0 error (29 warning เดิมเรื่อง unused eslint-disable) |
| unit (`npm test`) | 569/569 ผ่าน |
| integration (`npm run test:integration`) | 511 ผ่าน + 8 expected fail (ปัญหาจริงที่ล็อกไว้ ดู Phase 4) |
| SQLite dialect (`scripts/check-sqlite-dialect.ts`) | **โค้ดแอป 145/148** · ไม่รับ 3 (ยกไป Phase 5 โดยเจตนา) · SQL ของเทส 43 แยกรายงาน |

ตัวหารเปลี่ยนจาก 102 เป็น 115 เพราะตัวดักเดิมมองไม่เห็นคิวรีดิบใน `$transaction`
(ดู 2.1) ไม่ใช่เพราะมีคิวรีพังเพิ่ม เทียบตัวเลขเก่ากับใหม่ตรง ๆ ไม่ได้

**Phase ที่เสร็จ:** 1 (audit), 2a (idempotency), 2b (เพดานเลขด้วย conditional SQL), 2c (คอลัมน์เงินเป็นสตางค์),
2d (raw SQL ให้ SQLite อ่านได้ — เหลือเฉพาะ 3 ประโยคเรื่องวันเวลาที่ต้องรอ D1 จริง)
**กำลังทำ:** 3 (transaction → batch) — ยืนยันบิลและลบบิลเสร็จ ที่เหลือดูตารางใน Phase 3
**Phase 4:** เขียนชุดทดสอบครบ ยังไม่ได้รัน parity กับ production
**ยังไม่เริ่ม:** 5 (ตั้ง D1/R2/KV และขึ้นจริง)

**migration ใหม่ที่ยังไม่ได้รันกับ production:** `20261129180000_bill_items_number_key`
(เพิ่มคอลัมน์ ไม่แก้ค่าเดิม) ก่อนรันกับข้อมูลจริงให้รัน `npx tsx scripts/verify-number-key.ts`
ชี้ฐานนั้น (อ่านอย่างเดียว) ต้องได้ "ไม่ตรง 0" — บนฐาน local 96 แถวได้ 0

---

## 2. เครื่องมือที่สร้างไว้ให้ใช้ต่อ — อ่านก่อนเริ่ม

### 2.1 ชุดทดสอบว่า D1 รับคิวรีของเราไหม

เทส integration ทั้ง 393 ข้อรันบน **PostgreSQL** เท่านั้น ผ่านหมดจึงพิสูจน์แค่ว่าคิวรีถูกบน Postgres
**ไม่ได้พิสูจน์ว่ารันบน D1 ได้เลย** ของที่ Postgres มีแต่ SQLite ไม่มีจะพังตอนขึ้น production
ซึ่งเป็นที่ที่แพงที่สุดที่จะรู้ ด่านนี้จึงปิดช่องนั้น

```powershell
$env:CAPTURE_SQL_PATH="$env:TEMP\sql.jsonl"; Remove-Item $env:CAPTURE_SQL_PATH -ErrorAction SilentlyContinue; npm run test:integration; Remove-Item Env:CAPTURE_SQL_PATH
```

```powershell
npx tsx scripts/check-sqlite-dialect.ts "$env:TEMP\sql.jsonl" --show
```

กลไก: ตัวดักใน [src/lib/db.ts](src/lib/db.ts) (เปิดด้วย `CAPTURE_SQL_PATH` เท่านั้น ปิดสนิทตอน production)
บันทึก SQL **ที่ฐานข้อมูลได้รับจริง** ลงไฟล์ · สคริปต์ลอกโครงตารางจาก Postgres มาสร้างบน SQLite
ในหน่วยความจำด้วย `node:sqlite` (มาพร้อม Node ไม่ต้องลง dependency) แล้วลอง `prepare` ทุกประโยค

**ทำไมดักตอนรันไม่ใช่อ่านจากซอร์ส:** คิวรีในโปรเจกต์นี้ประกอบจากชิ้นส่วน
(`${table("bills")}`, `${billWhere(actor, draws)}`) ข้อความในซอร์สจึงไม่ใช่ SQL จริง
ตัวดักแยกชิ้นส่วน `Prisma.raw` ออกจากพารามิเตอร์ให้แล้ว — ถ้าไม่แยก ประโยคที่บันทึกจะกลายเป็น `FROM ?`

ใช้ด่านนี้ทุกครั้งหลังแก้ raw SQL ตัวเลข "รับได้" ต้องเพิ่มขึ้นไม่ลด

**ตัวดักครอบ `$transaction` แล้ว (9a07cec)** — เดิมห่อแค่ client ตัวบนสุด `tx` ที่ Prisma ส่งเข้า
callback ไม่ผ่าน Proxy คิวรีดิบในธุรกรรมทั้งหมดจึงหลุดด่าน (เจอ 12 ประโยค พัง 8)
ตัวตรวจลอก primary key/unique index มาด้วยแล้ว เพราะ SQLite ตรวจ `ON CONFLICT (...)` ตอน prepare
ข้อยกเว้นอยู่ใน `POSTGRES_ONLY` ของสคริปต์ รายงานแยกทุกครั้ง ไม่นับเป็น "รับได้"

**ข้อจำกัดที่ด่านนี้ไม่ตรวจ:** prepare ผ่านไม่ได้แปลว่าผลเท่ากัน (collation, ชนิดที่คืนมา,
รูปแบบ DateTime) และไม่ตรวจขีดจำกัดของ D1 เช่นจำนวนพารามิเตอร์ต่อคำสั่ง (ดู Phase 3)

### 2.2 เทียบสูตรเงินสองชุดบนข้อมูลจริง

```powershell
npm run verify:satang
```

ต้องมี `RENDER_DATABASE_URL` ใน `.env` · อ่านอย่างเดียว ชี้ production ได้ปลอดภัย
**ยังไม่ได้รันกับข้อมูล production — ต้องผ่านก่อนย้ายข้อมูลจริง**

### 2.3 ด่านอื่น

- `npm run satang:sql` — สร้าง SQL แปลงคอลัมน์ที่ยังเป็น Decimal (ตอนนี้ไม่มีเหลือ จึงไม่สร้างอะไร)
- `src/lib/money-columns.test.ts` — อ่าน schema ใหม่ทุกครั้ง ล้มถ้ามีใครเพิ่มคอลัมน์เงินเป็น Decimal
- `npm run benchmark:queries` — วัดเวลาคิวรี

---

## 3. สิ่งที่ต้องรู้ก่อนแตะโค้ดเงิน (ไม่รู้แล้วพลาดแน่)

### 3.1 หน่วยเงินและจุดแปลง

ทุกคอลัมน์เงินใน DB เป็น `BigInt`:
- เงิน = **สตางค์** (บาท × 100)
- อัตรา = **หน่วยหนึ่งในหมื่น** (เปอร์เซ็นต์ × 10,000) — 30% เก็บเป็น `300000`

จุดแปลงทั้งหมดอยู่ใน [src/lib/money.ts](src/lib/money.ts):

| ฟังก์ชัน | ใช้เมื่อ |
|---|---|
| `moneyDecimal(x)` / `rateDecimal(x)` | อ่านจาก DB → Decimal หน่วยบาท/เปอร์เซ็นต์ (`null` → 0) |
| `moneyDecimalOrNull` / `rateDecimalOrNull` | คอลัมน์ที่ `null` หมายถึง "ไม่กำหนด" ไม่ใช่ "ศูนย์" |
| `moneyText(x)` / `rateText(x)` | แสดงผลเป็นสตริง |
| `toSatang(x)` / `toRateE4(x)` | เขียนลง DB |
| `itemPayoutSatang`, `commissionOfSatang`, `netOfSatang`, `sumSatang` | คำนวณในหน่วยจำนวนเต็ม |

**`moneyDecimalOrNull` ไม่ใช่เรื่องสวยงาม มันเคยทำให้ระบบล่ม:** `numberCap = null`
(ไม่จำกัดเพดาน) ผ่าน `moneyDecimal` กลายเป็นเพดาน 0 แล้วทุกบิลถูกปฏิเสธด้วยข้อความ
"เลขเต็ม ยอดครบ 0 บาทแล้ว" ซึ่งอ่านแล้วไม่มีทางเดาว่าต้นเหตุคือการแปลงหน่วย
คอลัมน์ที่ `null` มีความหมาย: `numberCap`, `creditLimit`, `perNumberLimit`,
`maxStakePerItem`, `packagePrice`, `capStake`, `commissionBaseRateSnapshot`, `commissionPromotion*`

### 3.2 สี่ด่านที่คอมไพเลอร์มองไม่เห็น — ของจริงที่เสียเวลาเป็นชั่วโมง

**(1) `Number(bigint)` ถูกต้องตามชนิด** คอมไพเลอร์จึงไม่ฟ้องจุดที่อ่านสตางค์มาแสดงเป็นบาท
วิธีจับ: ห่อทุกจุดที่ชื่อคอลัมน์เข้าเกณฑ์ด้วย `moneyDecimal` แล้วให้ `tsc` คัดทิ้งเอง —
จุดที่ห่อผิดกลายเป็น type error เพราะ `moneyDecimal` รับแค่ `bigint | Decimal`
**คอมไพเลอร์เป็นคนตัดสินว่าจุดไหนมาจาก DB ไม่ใช่การเดา**

**(2) `SUM` ของ `bigint` บน Postgres คืน `numeric` ไม่ใช่ `bigint`** → Prisma ส่ง `Decimal` กลับมา
→ `moneyDecimal` มองว่าเป็นบาทอยู่แล้ว → ค่าใหญ่เกินจริง **ร้อยเท่า** แบบไม่มีอะไรฟ้อง
ทางแก้: ห่อทุกผลรวมเงินด้วย `CAST(... AS BIGINT)` ใน SQL

**`CAST(... AS INTEGER)` ไม่พอ** — บน Postgres เป็น `int4` ที่ Prisma คืนมาเป็น `number`
ไม่ใช่ `bigint` แล้วหลุดด่านเดิมอีก **ยอดเงินต้องเป็น `BIGINT` เสมอ**
ตอนนี้ `moneyDecimal`/`rateDecimal` จะ **throw** ถ้าได้ `number` เพื่อให้พลาดแบบนี้ดังทันที

**(3) ชนิดที่ซ่อนหน่วย** — `unknown` และ `{ toString(): string }` รับได้ทุกอย่าง
พอประกาศชนิดจริงบัคก็โผล่ เจอมาแล้ว 4 แห่ง (แจ้งเตือนสลิป Telegram โชว์ยอด 25000 แทน 250 ·
เลขฮิตในแชทโชว์ 15000 แทน 150 · `...bill` พาคอลัมน์ดิบออกหน้าจอ · `customer-aggregation`)

**(4) DTO ที่ประกาศเป็น `bigint | Decimal`** ผลักภาระแปลงหน่วยไปให้ผู้เรียก แล้วหลุดเสมอ
(`AgentPromotionProgress.baseRate` โชว์ 250000% แทน 25%) **DTO ต้องเป็นหน่วยบาทล้วน แปลงที่จุดสร้าง**

### 3.3 ฝั่งเขียนก็หลุดได้

`commission-payment.ts` เคยเก็บค่าคอมหน่วย**บาท**ลงคอลัมน์**สตางค์** → บันทึก 25 บาทได้ **0.25 บาท**
Prisma ยอมรับทั้ง `number` และ `bigint` ในฟิลด์ `BigInt` คอมไพเลอร์จึงไม่ฟ้อง
**ทุกการเขียนลงคอลัมน์เงินต้องผ่าน `toSatang`/`toRateE4`**

### 3.4 คอลัมน์จริงของตาราง vs คอลัมน์ผลลัพธ์ของ CTE

ในโค้ดนี้ **คอลัมน์จริงเขียนใส่เครื่องหมายคำพูด** (`b."totalStake"`) ส่วน **คอลัมน์ผลลัพธ์ของ CTE
เขียนแบบไม่ใส่** (`AS gross` แล้วอ้างว่า `ba.gross`) ตอนแก้หน่วยต้องแยกให้ออก
alias ที่ผูกกับ `${table(...)}` คือคอลัมน์จริง — แปลงหน่วยซ้ำสองชั้นคือเพี้ยนไปร้อยเท่า

อีกกับดัก: `b."totalPayout"` ใน SELECT พึ่งชื่อคอลัมน์โดยปริยาย พอห่อวงเล็บชื่อหาย
แล้ว CTE ถัดไปพังด้วย `column "totalPayout" does not exist` — **ห่อแล้วต้องใส่ `AS` คืน**

### 3.5 ห้ามเขียน `${...}` ในคอมเมนต์ของ SQL

template literal ยังแทนค่าให้ กลายเป็นพารามิเตอร์ที่ซ่อนอยู่ในคอมเมนต์ แล้ว Postgres
ฟ้อง `could not determine data type of parameter $6` ซึ่งหาต้นเหตุยากมาก

### 3.6 schema ของเทสกับ production อาจไม่ตรงกัน

`integration_test` ได้ migration `20261129170000_money_columns_satang` ไปตอนที่ไฟล์ยังไม่มีส่วน
สร้าง CHECK constraint ใหม่ จึงยังถือเพดานเรต 100 ทั้งที่คอลัมน์เป็นหน่วยหนึ่งในหมื่น
**แก้ในฐานข้อมูลด้วยมือไปแล้ว** ถ้าสร้าง schema ทดสอบใหม่จาก migration จะได้ค่าที่ถูกเลย
ถ้าเจออาการ `agents_commission_promotion_valid` ฟ้องตอนตั้งโปรโมชั่น ให้ตรวจ constraint นี้ก่อน

### 3.7 อย่ารัน vitest สองชุดพร้อมกัน

ทุกไฟล์เทสล้างและสร้างข้อมูลใน schema เดียวกัน รันซ้อนกันคือกวนกันเองและได้ผลลวง
(เคยอ่านว่าพลาด 69 ข้อ ทั้งที่จริงพลาด 39)

---

## 4. งานที่เหลือ

### Phase 2d — raw SQL ให้ SQLite อ่านได้ (เสร็จ เหลือ 3 ประโยคที่รอ Phase 5)

ผล: 74/102 → **111/115** (ตัวหารเพิ่มเพราะเห็นคิวรีในธุรกรรมแล้ว ดู 2.1)

| ข้อ | ทำอะไร | commit |
|---|---|---|
| (ก) เรียงหลักเลขโต๊ด | คอลัมน์ `bill_items."numberKey"` NOT NULL คำนวณด้วย `normalizedNumber()` ตอนเขียน · ตอนยืนยันบิลเขียนทับด้วยกฎจริง (บิลร่างอาจบันทึกตอนประเภทรางวัลถูกปิดใช้) · migration backfill ด้วยนิพจน์เดิม `ORDER BY ... COLLATE "C"` · `scripts/verify-number-key.ts` | `03c1f9b` |
| (ข) `TO_CHAR` รายเดือน | คืนแถวรายงวด แล้วจัดกลุ่มใน [src/lib/utc-month.ts](src/lib/utc-month.ts) **เป็นเดือนแบบ UTC** เพื่อให้ผลเท่าเดิม · ข้อความเวลาที่ไม่มีเขตเวลา throw แทนการเดา | `e4e8cbb` |
| (ค) `COUNT(DISTINCT (a, b))` | `agentId \|\| ':' \|\| ...` (cuid ไม่มี `:` และทั้งสองคอลัมน์ NOT NULL จึงเท่าเดิม) | `97eafde` |
| (จ) ที่เหลือ | organization-map: SELECT DISTINCT แทน ARRAY_AGG · churned: subquery LIMIT 1 · ILIKE → LOWER LIKE ESCAPE '!' · REGEXP_REPLACE → `customerNameKey()` · `::text` → CAST · TRUNCATE ของเทสข้ามโดยเจตนา | `55b132f` |
| ในธุรกรรม | `reserveNumbers`/`releaseNumbers`: `::bigint` → CAST · `AS v(a, b)` → `WITH v(a, b) AS (VALUES ...)` | `9a07cec` |

**ที่เหลือ (ตั้งใจ ยกไป Phase 5 ทำพร้อมตรวจบน D1 จริง)**

- (ง) `src/lib/reports/accounting.ts:176` — `+ INTERVAL '7 hours'` และ `::date` (2 ประโยค)
  ทางแก้ที่แนะนำเดิม: คำนวณขอบเขตเป็น instant UTC ฝั่ง TS แล้วเทียบ `d."cutoffAt" >= $from AND < $to`
- `src/lib/analytics/service.ts` — `EXTRACT(HOUR FROM ... AT TIME ZONE 'Asia/Bangkok')` (1 ประโยค)

**บัคที่เจอระหว่างทาง (แก้แล้ว)**

- `analytics namedSales` เพี้ยน **ร้อยเท่า** ตั้งแต่ Phase 2c (`SUM(cb.spend) OVER ()` ไม่ได้ CAST AS BIGINT
  — กับดัก 3.2 (2) อีกแห่ง) ใช้แค่ตัดสินว่าจะขึ้นข้อเสนอแนะ "ลูกค้า 2 อันดับแรก..." ไหม ไม่กระทบเงินที่เก็บ
  อยู่เฉพาะสาขานี้ ไม่อยู่บน main · `unknownBills` เป็น 0 เมื่อทุกบิลไม่ระบุชื่อ
- `read-only-context` escape `%`/`_` ไม่ทำงานจริงมาตลอด: backslash ใน tagged template ถูก JS กิน
  SQL ที่ส่งจริงคือ `replace(x, '%', '%')` (กวาดแล้ว ไม่มีจุดอื่น — `bills/service.ts` escape ในพารามิเตอร์จึงถูก)
  **ห้ามเขียน backslash ในข้อความ SQL ของ tagged template** ให้ใช้อักขระ escape อื่น หรือ escape ในพารามิเตอร์

**ความต่างเชิงความหมายที่ด่าน prepare ไม่เห็น ต้องตรวจตอน Phase 5**

- **collation:** Postgres ที่นี่ `en_US.utf8` ส่วน SQLite เป็น BINARY ทุก `ORDER BY`/`MIN` บนข้อความ
  (ชื่อลูกค้า ชื่องวด) อาจเรียงต่างกันบน D1 ฝั่ง TS ที่เขียนใหม่ (analytics) เทียบแบบ BINARY แล้ว
- **`\s` ของ Postgres ขึ้นกับ libc** (U+0085, U+1680 ต่างกันระหว่าง musl กับ glibc) — `customerNameKey`
  ยึดตาม Postgres 17 (musl) ที่ใช้รันเทส
- **ชนิดที่ raw query คืนบน D1:** boolean เป็น 0/1, DateTime อาจเป็นข้อความหรือตัวเลข ·
  organization-map ใช้ `CASE ... THEN 1 ELSE 0` แล้ว · `toInstant()` รับ Date/ตัวเลข/ข้อความที่มีเขตเวลา

### Phase 3 — transaction → batch (กำลังทำ: เสร็จ 2 จาก 8 ธุรกรรม)

**รูปแบบที่ใช้ทุกธุรกรรม** — อ่านรายละเอียดที่หัวไฟล์ [src/lib/batch.ts](src/lib/batch.ts) ก่อนแตะ

1. อ่านและตรวจล่วงหน้า (นอก transaction) เพื่อข้อความ error ที่อ่านรู้เรื่องเท่านั้น **ห้ามใช้ตัดสิน**
2. batch เดียว (`runBatch`) ที่ทุกเงื่อนไขอยู่ใน SQL ของ batch เอง:
   - คำสั่ง **จอง** แถวหลัก: `UPDATE ... WHERE status = <ที่อ่านมา> AND COALESCE("writeToken",'') = <ที่อ่านมา>`
     แล้วเขียน `writeToken` สุ่มใหม่
   - `guardClaimed()` ตามทันที: แถวไม่มีโทเคนของเรา = ทั้ง batch ย้อน (ตาราง `batch_guards` CHECK (false))
   - เงื่อนไขที่อ่านมาตรวจ (วงเงิน เลขปิด งวดเปิด ฯลฯ) ตรวจซ้ำหรือคำนวณใหม่ใน SQL
   - เพดานต่อเลข = constraint `number_usage_within_cap` (เกิน = ย้อนทั้ง batch)
   - `auditStatement()` อยู่ในก้อนเดียวกัน
3. batch ถูกย้อน → อ่านใหม่: เป็นคำขอซ้ำที่แข่งกันก็คืนผลเดิม (idempotent) ไม่ใช่ก็ตรวจใหม่เพื่อบอกเหตุผล

**ลำดับคำสั่งสำคัญบน Postgres (READ COMMITTED):** คำสั่งแรกต้องล็อกแถวที่แข่งกัน คำขอที่มาทีหลัง
จะรอ แล้วคำสั่งถัดไปของมันเห็นผลของคำขอแรก — ทุกฝั่งที่แข่งกันต้องแตะแถวเดียวกันก่อน
(เช่น `lockDraw` ต้องปิดแถวงวดก่อนแตะบิล เพราะ confirm แตะแถวงวดเป็นคำสั่งแรก)

**ทุกการเขียนรายการบิลต้องเปลี่ยน `bills.writeToken`** ไม่งั้น confirm ที่อ่านรายการชุดเก่าจะจองสำเร็จ

| ธุรกรรม | สถานะ | หมายเหตุ |
|---|---|---|
| Confirm Bill | ✅ `87f0596` | `confirmStatements` · placeSlip ยังใช้ `confirmInTx` เดิม |
| Number Limit | ✅ ส่วน confirm/delete | `reserveNumbersStatements`/`releaseNumbersStatements` · เส้นทางแก้บิลยังใช้ตัวเดิม |
| Delete Bill | ✅ `87f0596` | |
| Audit Logging | 🔶 ทยอยตามธุรกรรม | `writeAudit` เดิมยังใช้ในธุรกรรมที่ยังไม่ย้าย |
| Update Bill Items | ⬜ | ดูแผนด้านล่าง |
| Settlement | ⬜ | |
| Approve Result | ⬜ | |
| Delete Period | ⬜ | |

**แผนที่เหลือ (จากการสำรวจทุกจุด ดูช่องโหว่ที่เจอในแต่ละข้อ)**

- **Update Bill Items** — `replaceDraftItems`, `updateBillBeforeCutoff` (+ ตัวแก้/ลบรายการเดียว), `placeSlip`/`createDraftBill`
  - ช่องโหว่เดิม: `replaceDraftItems` ตรวจ DRAFT นอก tx → แทนรายการของบิลที่เพิ่งยืนยันได้ (ยอดต่อเลขไม่ตรง)
    · แก้บิลยืนยันแล้วพร้อมกันสองคำขอ → คืนยอดชุดเก่าสองครั้ง
  - batch: จองบิล (สถานะ+โทเคน) → guard → ลบรายการ → สร้างรายการ (id สุ่มใน TS, chunked) →
    คืนยอดชุดเก่า + จองชุดใหม่ (constraint ตัดสิน) → audit
  - placeSlip: บิลยังไม่มี ตัว "จอง" คือ INSERT เอง กันซ้ำด้วย unique `(organizationId, submissionKey, drawId)`
    เลขลำดับร่วมหลายงวด: upsert ตัวนับทุกงวดเรียงตาม drawId แล้ว `UPDATE ... SET lastSequence = (SELECT MAX ...)`
- **Settlement** — `calculateSettlementSingle`, `reconcileSettlement`, `approveSettlementSingle`
  - ช่องโหว่เดิม: approveSettlement แข่งกับการแก้ผล (invalidate) แล้วเขียนทับเป็น CLOSED ได้ · reconcile ซ้ำได้ audit สองรายการ
  - ต้องเพิ่ม `writeToken` ให้ `draws` (และ `settlements`) · คำนวณยอดใน TS จากการอ่าน แล้ว batch จองงวดด้วย
    status + token ที่อ่านมา — งวด LOCKED แก้บิลไม่ได้ ผลการอ่านจึงยังจริงถ้าจองงวดสำเร็จ
  - payout ต่อรายการเป็นคำสั่งจำนวนมาก ต้อง chunked และวัดขนาด batch ของงวดจริง (D1 จำกัดจำนวนคำสั่งต่อ batch ด้วย ยืนยันใน Phase 5)
- **Approve Result** — `approveResult`, `rejectResult`, `enterResultsBatch`, `proposeResultCorrection`
  - ช่องโหว่เดิม: approve กับ reject ผลเดียวกันพร้อมกัน ผ่านทั้งคู่ (เขียนทับกัน audit สองรายการ) · approve ซ้ำ invalidate สองครั้ง
  - เพิ่ม `writeToken` ให้ `results` · จอง: `UPDATE results ... WHERE status = 'DRAFT' AND writeToken ...`
    และ **maker≠checker ต้องอยู่ใน WHERE** (`AND ("makerId" <> ? OR <actor เป็น OWNER>)`) ไม่ใช่แค่ตรวจตอนอ่าน
- **Delete Period** — `deleteDrawPermanently`
  - ช่องโหว่เดิม: บิลที่สร้างระหว่างอ่านกับลบทำให้ลบงวดล้มด้วย FK (ตอนนี้ rollback ช่วยไว้) · จำนวนใน audit มาจากการอ่าน
  - batch: จองงวด (token) → guard → ลบลูกด้วย `WHERE "drawId" = ?` (ไม่ใช่ตามรายการ id ที่อ่านมา) → ลบงวด → audit
    จำนวนที่ลบให้ได้จากผลของแต่ละคำสั่ง (execute คืนจำนวนแถว) ไม่ใช่จากการอ่าน
    ลบไฟล์ใน storage **หลัง** batch สำเร็จเท่านั้น (เหมือนเดิม)

**ข้อควรรู้สำหรับ Phase 5 ที่เกิดจาก Phase 3**

- `jsonValue()` ใน batch.ts ใช้ `CAST(... AS JSONB)` ซึ่ง **SQLite prepare ผ่านแต่แปลงข้อความ JSON เป็นตัวเลข
  (ข้อมูล audit หายทั้งหมด)** ตอนขึ้น D1 ต้องเปลี่ยนเป็นค่าข้อความตรง ๆ — ด่าน dialect จับเรื่องนี้ไม่ได้
- `runBatch` ต้องแปลง `Prisma.Sql` เป็น `env.DB.prepare(sql.sql).bind(...sql.values)` และแปลงชนิด (Date, bigint)
- id ของแถวที่สร้างด้วย raw SQL เป็น UUID ไม่ใช่ cuid (ไม่มีโค้ดไหนตรวจรูปแบบ id)
- บน Postgres การยืนยันบิลทุกใบในงวดเดียวกันต่อคิวกันที่แถวงวด (สั้น ระดับมิลลิวินาที) บน D1 ต่อคิวทั้งฐานอยู่แล้ว
- **ความเสี่ยงที่ต้องออกแบบก่อนขึ้น D1: จำนวนพารามิเตอร์ต่อคำสั่ง** — D1 จำกัด bound parameter
  ต่อคำสั่ง (เอกสาร limits ของ D1 ระบุ 100 — ยืนยันตัวเลขอีกครั้งตอน Phase 5) เส้นทาง batch ใช้ `chunked()`
  แบ่งคำสั่งแล้ว (ยังอะตอมเพราะอยู่ใน batch เดียว) แต่ `reserveNumbers` เดิมที่ยังใช้ในการแก้บิลยังไม่แบ่ง
  คิวรีอ่านที่ใช้ `IN (${Prisma.join(ids)})` กับรายการยาวก็เข้าข่าย
- **ข้อควรระวัง:** Postgres ไม่ยอมให้ `ON CONFLICT` แตะแถวเดิมสองครั้งในคำสั่งเดียว
  จึงต้องรวมรายการที่คีย์ซ้ำกันก่อน (ดู `groupByKey()` ใน number-usage.ts) — คำสั่งที่ chunked แล้วก็ต้องรวมก่อนแบ่ง

### Phase 4 — ชุดทดสอบความถูกต้องทางการเงิน (เขียนครบ `66eeba0` · รันกับ production ยังไม่ได้)

ไฟล์ใน `src/lib/integrity/` ทุกไฟล์รันบน Postgres จริง ผล: integration **477 ผ่าน + 23 expected fail**

| หัวข้อ | ไฟล์ / เครื่องมือ | ผล |
|---|---|---|
| rollback | `rollback-audit` — trigger ทำให้ audit ตัวสุดท้ายล้ม + fingerprint 18 ตาราง | 20 ธุรกรรมย้อนครบ · คู่หวยลาวไม่อะตอม (ดูล่าง) |
| ยืนยันพร้อมกัน | `concurrency`, `bills/confirm-batch` | ผ่าน: เลขลำดับ 1..n ไม่ซ้ำไม่ข้าม audit เดียว วงเงิน ปิดงวด |
| เพดานต่อเลข | `concurrency` (โต๊ดสลับหลัก + เพดานเฉพาะเลข) | ผ่านทุกเส้นทางที่ย้ายแล้ว · แก้บิลพร้อมกันพัง |
| คำขอซ้ำ | `duplicate-requests` — ทุกธุรกรรม ทีละครั้งและพร้อมกัน | 20 ผ่าน · 15 พัง (ดูล่าง) |
| settlement | `settlement-reconciliation` — คำนวณอิสระในเทส เทียบทุกรายการ/Agent/รายงาน | ถูกทุกสตางค์ · dashboard ผิด 2 จุด |
| audit | `rollback-audit` | ครบ 1 รายการต่อการเปลี่ยน รูปแบบเงินถูก · บิลที่เปลี่ยนแบบกลุ่มไม่มี audit รายบิล |
| ข้อมูลใหญ่ | `npm run benchmark:writes` (หลัง `benchmark:seed`) | ยืนยัน p50 25 ms · พร้อมกัน 20 p50 118 ms · พารามิเตอร์/คำสั่งสูงสุด 88 (D1 100) · ยอดต่อเลขไม่ตรง 0 |
| production parity | `scripts/verify-parity.ts` + `parity` (พิสูจน์ว่าจับเงินต่าง 1 สตางค์ได้) | **ยังไม่ได้รันกับ production** — ต้องมี URL จากเจ้าของ |

**`test.fails` = ปัญหาจริงที่ล้มทุกครั้ง** เมื่อแก้แล้ว vitest จะฟ้องว่า "ผ่านโดยไม่คาด" ให้เปลี่ยนเป็น `test` ธรรมดา

- **แก้แล้ว ยังไม่ขึ้น production:** สาขา `hotfix/production-money-fixes` (`e9d5e65`, `83aaf3e`, `52e3bf3`, `69bdb97` ต่อจาก origin/main)
  `52e3bf3` = Phase 2a (idempotency) ที่ production ยังไม่มี · `69bdb97` = อนุมัติ/ตีกลับผล ตรวจยอด ปิดบัญชี ปิดงวด ลบงวด
  และบันทึกจ่ายค่าคอม ทั้งเรียกซ้ำและพร้อมกัน (จองด้วย UPDATE ... WHERE status เป็นการเขียนแรก) · hotfix integration 396
  แก้ dashboard (ค่าคอมใช้ Settlement + ปัดต่อ Agent ทั้งการ์ดและกล่องบิลถูก/ไม่ถูก) · คู่งวดลาวคำนวณ/ปิดบัญชีใน transaction เดียว ·
  บันทึกรายการร่างพร้อมกัน (จองแถวบิลด้วย UPDATE ... WHERE status = DRAFT) — เทสใหม่ล้มบนโค้ดเดิมทุกข้อ ·
  unit 555 · integration 367 · build ผ่าน · **ยังไม่ push ต้องให้เจ้าของอนุมัติ** · merge เข้าสาขานี้แล้ว (`b018922`, `1d85468`)
  worktree ของสาขานี้อยู่ที่ `C:\Users\ACER\Desktop\lottery-hotfix` (มี .env สำเนา ห้าม commit)
- **มีบน production ด้วย (รายงานเจ้าของแล้ว · ข้อด้านล่างแก้ใน hotfix ข้างบนแล้ว ยกเว้นที่ระบุ):**
  - settlement คู่หวยลาว `calculateSettlement`/`approveSettlement` วนทีละงวดคนละ transaction ล้มงวดที่สอง
    → งวดแรก SETTLED/CLOSED ค้าง (เรียกซ้ำแล้วซ่อมได้ ยอดที่เก็บไม่เพี้ยน แต่ระหว่างนั้นรายงานเห็นครึ่งคู่)
  - dashboard ผู้บริหาร `dashboard/management.ts`: การ์ดค่าคอม/สุทธิใช้ **อัตราปัจจุบัน** แทน snapshot ของงวดที่ปิดแล้ว
    (เทส: เปลี่ยนเรตหลังปิดบัญชี ผิด 150 บาท) และปัดเศษหลังรวมแทนปัดต่อ Agent (ผิด 1 สตางค์) — ตัวเลขแสดงผล ไม่ใช่เงินที่เก็บ
  - `replaceDraftItems` บันทึกพร้อมกันทำรายการซ้อน — **ยืนยันไม่ได้** (validateBill ปฏิเสธรายการซ้ำ มีเทสล็อกไว้) จึงไม่กลายเป็นยอดเงิน
- **เส้นทางที่ Phase 3 ยังไม่ย้าย:** แก้บิลยืนยันแล้วพร้อมกัน/แข่งกับลบ (ยอดต่อเลขติดลบ — อยู่เฉพาะสาขานี้เพราะ number_usage มาจาก Phase 2b)
  · approve/reject ผล · reconcile/approve settlement · ลบงวดพร้อมกัน (คนแพ้ได้ P2025)
- **ไม่ idempotent แม้เรียกตามลำดับ:** `lockDraw`, `rejectResult`, `reconcileSettlement` ตอบ error ในการเรียกซ้ำ ·
  `replaceDraftItems`, `updateBillBeforeCutoff`, `calculateSettlement`, `markAgentCommissionPaid` เขียน audit ซ้ำ
  (commission payment ไม่อยู่ในรายการ 8 ธุรกรรมของ Phase 3 — **ต้องเพิ่ม**)
- อื่น ๆ: `resolveAgentId` สร้าง Agent ใน transaction แยกจากการสร้างบิล · ปิดงวด/คำนวณผลเปลี่ยนสถานะบิลแบบกลุ่มโดยมี
  audit ระดับงวดเท่านั้น · `enterResultsBatch` เปลี่ยนงวดเป็น RESULT_PENDING โดยไม่มี audit

**รัน production parity (ต้องให้เจ้าของทำ หรือให้ URL แบบอ่านอย่างเดียว):**

```powershell
$env:PARITY_SOURCE_URL = "<Render Postgres ?schema=public>"; $env:PARITY_TARGET_URL = "<ฐานปลายทาง>"; npx tsx scripts/verify-parity.ts
```

ทั้งสองฝั่งเปิดแบบ `default_transaction_read_only=on` และตรวจก่อนอ่าน ปลายทาง D1 ต้องเขียน `RowSource` ของ D1 ใน Phase 5
(แปลง boolean/เวลา/bigint ให้อยู่ในรูปเดียวกับ `normalizeValue`) · ด่าน `npm run verify:satang` ก็ยังต้องรันกับ production เช่นกัน

**ด่าน dialect:** ตัวดัก SQL บันทึก `origin` (frame แรกนอก db.ts) SQL ที่โค้ดเทสเขียนเอง (fingerprint, trigger) รายงานแยก
ไม่นับ — โค้ดแอปที่เทสเรียกยังนับเหมือนเดิม ผลล่าสุด: แอป 145/148

**schema ทดสอบที่สร้างไว้ในฐาน local:** `integration_test_p4_*` (ของแต่ละชุดตอนเขียน) และ `benchmark` — ลบได้เมื่อไม่ใช้

### Phase 5 — ตั้งของจริงและขึ้น

1. ลง `@prisma/adapter-d1` (ยังไม่ได้ลง)
2. สร้าง schema ของ D1 จาก Prisma แล้ว **ยืนยันรูปแบบที่ Prisma เก็บ `DateTime` และ `BigInt` บน SQLite**
   แล้วค่อยกลับไปทำข้อ (ง) ของ Phase 2d
3. ตั้ง bindings ใน `wrangler.jsonc` (D1 / R2 / KV) และ secrets
4. ย้ายข้อมูล: **รัน `npm run verify:satang` กับข้อมูล production ให้ผ่านก่อน**
5. ตรวจ backup/recovery · smoke test บน production

**ของที่ต้องให้เจ้าของระบบทำเอง (ผมทำแทนไม่ได้):** สร้าง resource ใน Cloudflare dashboard ·
กรอก credential/secret · ยืนยันตัวตน · ทดสอบอัปโหลดหลักฐานบนเครื่องจริง (เฉพาะ Safari/iPhone
เพราะมี fallback ของ webp)

---

## 5. ของค้างอื่นที่ไม่ใช่ Phase

- **หมุน credential ที่เคยวางในแชท** — Supabase storage secret, `TYPHOON_API_KEY`,
  `TELEGRAM_BOT_TOKEN` ถูกวางเป็นข้อความธรรมดาในการสนทนา ควรถือว่ารั่วแล้วและหมุนทิ้ง
- **ทดสอบอัปโหลดหลักฐานบน production** โดยเฉพาะ Safari/iPhone (ย่อรูปในเบราว์เซอร์ + ลบ EXIF ที่เซิร์ฟเวอร์)
- **`npm run verify:satang` กับข้อมูล production** — ยังไม่ได้รัน เป็นเงื่อนไขก่อนย้ายข้อมูลจริง
- **สาขา `phase-2c-satang` ยังไม่ push** — origin/main อยู่ที่ `6ea4db9` (บรรพบุรุษของสาขานี้) main ในเครื่องอยู่ที่ `51f98fb`

---

## 6. Cloudflare ที่ตั้งไว้แล้ว

| ของ | ค่า |
|---|---|
| Worker | `lottery789` → https://lottery789.aundev169.workers.dev |
| Hyperdrive | `6243fd332df54545bac458f6cd513788` (ต่อ Render PostgreSQL) |
| D1 | `c09be0d4-fcda-4154-90da-f5ca552332c9` (ยังไม่ใช้ ยังไม่มี binding ใน `wrangler.jsonc`) |
| deploy | `npm run cf:deploy` |

**บน Workers ต้องสร้าง Prisma client ใหม่ทุก request** — Workers ผูก socket ไว้กับ request ที่เปิดมัน
ถ้า request ถัดไปหยิบ socket เดิมจาก pool runtime จะโยน
"Cannot perform I/O on behalf of a different request" แล้ว request นั้นถูกยกเลิกทั้งอัน
ส่วน request หลังจากนั้นสำเร็จเพราะ pool เปิด socket ใหม่ อาการจึงออกมาเป็น
**"ค้างหนึ่งครั้งแล้วหายเอง"** ซึ่งโผล่เฉพาะตอนมีคนใช้งานจริง
วิธีกันอยู่ใน [src/lib/db.ts](src/lib/db.ts) (WeakMap ผูก client กับ ExecutionContext)

**อย่าเปิด `maxUses: 1` ในเส้นทางปกติ** — วัดแล้วช้าลง 4 เท่า (186ms → 748ms)
เพราะหน้าแดชบอร์ดยิง 19 คำสั่งต่อการเปิดหนึ่งครั้ง เปิดไว้เฉพาะเส้นทางที่ไม่ได้ ExecutionContext มา
