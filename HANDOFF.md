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

## 1. สถานะปัจจุบัน (2026-11-30)

**สาขา:** `phase-2c-satang` (push แล้ว มี PR เข้า main ยังไม่ merge)

**production ใช้ D1 แล้วตั้งแต่ 2026-11-30** ผ่าน `npm run d1:go-live` · บริการ lottery บน Render ถูก Suspend · ฐานบน Render ยังอยู่ครบ ห้ามลบ ·
วิธีย้อนกลับอยู่ใน scripts/d1/CUTOVER.md · version เดิม backup และ bookmark ของ D1 อยู่ใน manifest.json ของโฟลเดอร์สำรองในเครื่องเจ้าของ (ไม่อยู่ใน git)
hotfix ที่ต้องขึ้น production ก่อนอยู่ที่สาขา `hotfix/production-money-fixes` (push แล้ว เจ้าของเปิด PR เอง ดู Phase 4)

```
52cd941  fix: จองแถวผู้ใช้ Agent ประเภทรางวัล และเพดานเฉพาะเลขด้วย writeToken แทนเวลา
29fe2a0  feat: Phase 3 ผู้ใช้ เปลี่ยนรหัสผ่าน และประวัติแชทเป็น batch
f9669f2  fix: หน้าแก้ไข Agent แสดงค่าสตางค์ดิบในฟอร์ม บันทึกแล้ววงเงินคูณ 100
9f0f67e  feat: Phase 3 หลักฐานแนบบิลเป็น batch
e286675  feat: Phase 3 หวยลาว ประเภทรางวัล และ Agent เป็น batch
2db9e83  fix: คิวรีวันเวลา 3 ประโยคเลิกใช้ไวยากรณ์เฉพาะ Postgres และแก้กราฟช่วงเวลาเพี้ยน 14 ชั่วโมง
5ed0dbf  feat: audit ระดับงวดระบุ id บิลที่เปลี่ยนแบบกลุ่ม และล็อกพฤติกรรม audit ต่อการกด
694c098 … 5907673  Phase 3 ธุรกรรมเงินทั้งหมด (ดูตารางใน Phase 3)
```

**ผลทดสอบล่าสุด (วัดจริง รันชุดเต็มทีละชุด ไม่ซ้อนกัน):**

| ด่าน | ผล |
|---|---|
| `npx tsc --noEmit` | 0 error |
| `npx eslint .` | 0 error · 0 warning |
| unit (`npm test`) | 601/601 ผ่าน |
| integration บน Postgres (`npm run test:integration`) | **579 ผ่าน + 1 ข้ามเฉพาะ D1** |
| integration บน D1 (`npm run test:d1`) | **535 ผ่าน + 2 ข้ามพร้อมเหตุผล** (ชุดเดียวกับ Postgres ตัด 4 ไฟล์ที่ใช้ Postgres โดยตรง เหตุผลใน `vitest.d1.config.mts`) |
| SQLite dialect (`scripts/check-sqlite-dialect.ts`) | **โค้ดแอป 0 ประโยคที่ SQLite ไม่รับ** (401 ไม่ซ้ำ · 362 รับ · 36 SQL ของเทสเอง · 3 ใช้ตัวช่วยที่สลับตาม dialect) |
| D1 จริง (`npm run d1:probe`) | 24/24 (Miniflare) · `npm run d1:measure` งวดขนาดจริงอยู่ในขีดจำกัด · ซ้อม go-live ครบทุกขั้น · bundle 14,882 KiB (ขีดจำกัด 64 MiB) |

**Phase ที่เสร็จ:** 1, 2a, 2b, 2c, 2d, 3 (ไม่เหลือ `prisma.$transaction` ในโค้ดแอป), 4 (เขียนและรันครบ ยกเว้น parity กับ production)
**Phase 5:** ส่วนที่ทำในเครื่องได้เสร็จ (adapter, schema/migration ของ D1, ตรวจรูปแบบการเก็บบน D1 จริง, runBatch ไป D1,
ตัวอ่าน/ตัวคัดลอกสำหรับ parity) — เหลือส่วนที่ต้องมี resource จริงและการตัดสินใจของเจ้าของ ดู Phase 5

**migration ใหม่ที่ยังไม่ได้รันกับ production:**
- เพิ่มคอลัมน์/ตาราง/constraint ไม่แก้ค่าเดิม: `20261129180000_bill_items_number_key` (ก่อนรันให้
  `npx tsx scripts/verify-number-key.ts` ชี้ฐานนั้นต้องได้ "ไม่ตรง 0") · `20261129190000_batch_primitives` ·
  `20261130090000_write_tokens` · `20261130100000_commission_payment_write_token` · `20261130110000_account_write_tokens`
- **แปลงค่าเดิม (เจ้าของอนุมัติให้เตรียม 2026-11-30 · รันกับ production ต้องขออนุมัติอีกครั้ง):** `20261130120000_result_values_json` — `results.values` จาก text[] เป็น jsonb
  ด้วย `to_jsonb` (ลำดับเลขเดิม ความหมายเดิม) หยุดทั้ง migration ถ้ามีสมาชิกเป็น NULL · ก่อนรันกับ production ตรวจ
  `SELECT COUNT(*) FROM "results" WHERE array_position("values", NULL) IS NOT NULL` ต้องได้ 0 และ backup ตาราง results ·
  SQL ย้อนกลับอยู่ในหัวไฟล์ migration · เทส `result-values-migration` รันไฟล์นี้จริงกับข้อมูลรูปแบบเดิม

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

### Phase 2d — raw SQL ให้ SQLite อ่านได้ (เสร็จ 3 ประโยคที่เหลือทำแล้วใน `2db9e83`)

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

### Phase 3 — transaction → batch (เสร็จ: ไม่เหลือ `prisma.$transaction` ในโค้ดแอป)

**รูปแบบที่ใช้ทุกธุรกรรม** — อ่านรายละเอียดที่หัวไฟล์ [src/lib/batch.ts](src/lib/batch.ts) ก่อนแตะ

1. อ่านและตรวจล่วงหน้า (นอก transaction) เพื่อข้อความ error ที่อ่านรู้เรื่องเท่านั้น **ห้ามใช้ตัดสิน**
2. batch เดียว (`runBatch`) ที่ทุกเงื่อนไขอยู่ใน SQL ของ batch เอง:
   - คำสั่ง **จอง** แถวหลัก: `UPDATE ... WHERE <สถานะ/updatedAt ที่อ่านมา> AND COALESCE("writeToken",'') = <ที่อ่านมา>`
     แล้วเขียน `writeToken` สุ่มใหม่ของคำขอนี้
   - `guardClaimed()` ตามทันที: แถวไม่มีโทเคนของเรา = ทั้ง batch ย้อน (ตาราง `batch_guards` CHECK (false))
   - **ห้ามตรวจผลการจองด้วยเวลา** (`"updatedAt" = now`) คำขอพร้อมกันในมิลลิวินาทีเดียวกันได้เวลาเท่ากัน
     คำขอที่จองไม่สำเร็จจะผ่าน guard แล้วเขียน audit ซ้ำ (เจอจริงในเทสระงับบัญชีพร้อมกัน แก้ใน `52cd941`)
   - เงื่อนไขที่อ่านมาตรวจ (วงเงิน เลขปิด งวดเปิด ฯลฯ) ตรวจซ้ำหรือคำนวณใหม่ใน SQL
   - เพดานต่อเลข = constraint `number_usage_within_cap` (เกิน = ย้อนทั้ง batch)
   - `auditStatement()` อยู่ในก้อนเดียวกัน · ส่วนที่คำนวณใน SQL ใช้ `jsonTextSql`
3. batch ถูกย้อน → อ่านใหม่: ถ้าสถานะตอนนี้เท่ากับที่ขอ คืนสำเร็จ (คำขอซ้ำที่แข่งกัน) ไม่ใช่ก็ตรวจใหม่เพื่อบอกเหตุผล

**ลำดับคำสั่งสำคัญบน Postgres (READ COMMITTED):** คำสั่งแรกต้อง **เขียน** แถวที่แข่งกัน (guard ที่อ่านอย่างเดียวไม่ล็อก)
คำขอที่มาทีหลังจะรอ แล้วคำสั่งถัดไปของมันเห็นผลของคำขอแรก — ทุกฝั่งที่แข่งกันต้องแตะแถวเดียวกันก่อน
(ยืนยันบิล เลขอั้น เพดานเฉพาะเลข ปิดงวด แตะแถวงวดเป็นคำสั่งแรกทั้งหมด)

**ทุกการเขียนรายการบิลต้องเปลี่ยน `bills.writeToken`** ไม่งั้น confirm ที่อ่านรายการชุดเก่าจะจองสำเร็จ

**ตารางที่มี `writeToken`:** bills, draws, results, settlements, agent_commission_payments,
users, agents, prize_types, number_cap_overrides (4 ตารางหลังเพิ่มใน `20261130110000_account_write_tokens`)

| กลุ่ม | ไฟล์ | commit |
|---|---|---|
| ยืนยัน/ลบบิล สร้างบิล รายการร่าง แก้บิลยืนยันแล้ว บิลหลายประเภท (placeSlip) | `bills/service.ts` | `87f0596` `5907673` `5262a7b` |
| ลงผล เสนอแก้ อนุมัติ (maker≠checker อยู่ใน WHERE) ตีกลับ | `results/service.ts` | `5c7ddf8` |
| คำนวณ ตรวจยอด ปิดบัญชี Settlement (ทั้งคู่งวดลาวใน batch เดียว) | `settlement/service.ts` | `a683a4e` |
| สร้าง ปิด เปิดใหม่ ลบถาวรงวด | `draws/service.ts` | `9d87823` |
| จ่ายค่าคอม | `reports/commission-payment.ts` | `96172dd` |
| เลขเต็ม/เลขอั้น เพดานต่อเลข | `draws/restrictions.ts` | `694c098` |
| หวยลาว เพดานเฉพาะเลข ประเภทรางวัล Agent | `lao`, `prizeTypes`, `agents` | `e286675` |
| หลักฐานแนบบิล และลบตามอายุ | `evidence/service.ts`, `evidence/retention.ts` | `9f0f67e` |
| ผู้ใช้ เปลี่ยนรหัสผ่าน ประวัติแชท | `users`, `auth/login.ts`, `chat/history.ts` | `29fe2a0` |

**ตัดสินใจแล้ว (2026-11-30):**
- กดซ้ำด้วยข้อมูลเดิม (บันทึกรายการร่าง แก้บิล คำนวณ Settlement) **เขียน audit ทุกครั้ง** เพราะผู้ใช้กดจริง
  ข้อมูลเงินต้องไม่เปลี่ยน — `duplicate-requests` ล็อกทั้งสองข้อ
- Agent ที่สร้างอัตโนมัติตอนสร้างบิลอยู่ใน batch เดียวกับบิล
- เปลี่ยนสถานะบิลแบบกลุ่ม (ปิดงวด คำนวณ Settlement) ไม่เขียน audit รายบิล audit ระดับงวดระบุ id ของบิลที่เปลี่ยน
  (`lockedBillIds` `cancelledBillIds` `settledBillIds` ผ่าน `idListJsonSql`) — `rollback-audit` 4b ตรวจว่าประวัติของบิลทุกใบ
  อธิบายสถานะปัจจุบันได้

**ข้อควรระวังที่ยังจริง:**
- Postgres ไม่ยอมให้ `ON CONFLICT` แตะแถวเดิมสองครั้งในคำสั่งเดียว รวมรายการที่คีย์ซ้ำก่อน (`groupByKey()` ใน number-usage.ts)
- id ของแถวที่สร้างด้วย raw SQL เป็น UUID ไม่ใช่ cuid (ไม่มีโค้ดไหนตรวจรูปแบบ id)
- INSERT ใช้ VALUES เสมอ (INSERT ... SELECT ทำให้ Postgres ตีความพารามิเตอร์ Date เป็น text) ·
  ไม่ใช้ `::` · CAST ได้เฉพาะ BIGINT/INTEGER/TEXT (ยกเว้น `jsonValue` ที่สลับตาม dialect)
- `confirmBill` ตรวจหลักฐานจากการอ่านก่อน batch อาจเห็นหลักฐานที่เก่าไปเล็กน้อยระหว่างรอล็อกแถวบิลที่ batch ของหลักฐานถืออยู่
  (ไม่กระทบเงิน หลักฐานเป็นเงื่อนไขของการยืนยัน ไม่ใช่ยอด)

### Phase 4 — ชุดทดสอบความถูกต้องทางการเงิน (เขียนครบ `66eeba0` · รันกับ production ยังไม่ได้)

ไฟล์ใน `src/lib/integrity/` ทุกไฟล์รันบน Postgres จริง ผลตอนเขียน: 477 ผ่าน + 23 expected fail · **ตอนนี้ 562/562 ไม่เหลือ test.fails**
(ทุกข้อที่เคยเป็น test.fails ถูกแก้ใน hotfix หรือ Phase 3 หรือเปลี่ยนเป็นเทสที่ล็อกพฤติกรรมที่ตัดสินใจแล้ว — รายการเดิมด้านล่างเก็บไว้เป็นประวัติ)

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
  - `replaceDraftItems` บันทึกพร้อมกันทำรายการซ้อน — แก้แล้ว เป็น batch เหลือรายการชุดเดียว (มีเทสล็อกไว้) · validateBill รับเลขซ้ำแล้ว (T-23) จึงไม่ใช่ด่านสำรองอีก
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

ทั้งสองฝั่งเปิดแบบ `default_transaction_read_only=on` และตรวจก่อนอ่าน · ตัวอ่าน D1 (`d1Source`) และตัวคัดลอก (`copyToD1`) มีแล้ว ดู Phase 5 ·
ด่าน `npm run verify:satang` ก็ยังต้องรันกับ production เช่นกัน

**ด่าน dialect:** ตัวดัก SQL บันทึก `origin` (frame แรกนอก db.ts) SQL ที่โค้ดเทสเขียนเอง (fingerprint, trigger) รายงานแยก
ไม่นับ — โค้ดแอปที่เทสเรียกยังนับเหมือนเดิม ประโยคที่มีป้าย `dialect-switch` (สาขา Postgres ของตัวช่วยที่สลับตาม dialect) ข้ามและรายงานแยก
ผลล่าสุด: แอป 0 ประโยคที่ไม่รับ (ตัวหารเปลี่ยนเพราะ Phase 3 ย้ายทุกธุรกรรมเป็น raw SQL เทียบกับตัวเลขเก่าตรง ๆ ไม่ได้)

**schema ทดสอบที่สร้างไว้ในฐาน local:** `integration_test_p4_*` (ของแต่ละชุดตอนเขียน) และ `benchmark` — ลบได้เมื่อไม่ใช้

### Phase 5 — ตั้งของจริงและขึ้น (ส่วนที่ทำในเครื่องได้เสร็จแล้ว)

**ยืนยันกับ D1 จริงแล้ว** (workerd ของ Miniflare ในเครื่อง ฐานในหน่วยความจำ ไม่แตะ Cloudflare) — `npm run d1:probe` 24/24

| เรื่อง | ผลที่วัดได้ |
|---|---|
| DateTime / `@db.Date` ที่ Prisma (`@prisma/adapter-d1`) เขียน | ข้อความ ISO ลงท้าย **`+00:00`** (ไม่ใช่ `Z`) เช่น `2026-11-16T00:00:00.000+00:00` |
| BigInt (เงินสตางค์) | `integer` · adapter แปลงเป็น number และปฏิเสธค่าที่เกิน 2^53 · อ่านกลับเป็น `bigint` |
| Boolean / enum / Json | `integer` 0/1 · `text` · ข้อความ JSON (คอลัมน์ประกาศเป็น `JSONB`) |
| `CAST(... AS JSONB)` บน D1 | **ได้เลข 0** (JSON หายทั้งหมด) — `jsonValue` สลับเป็นข้อความตรงเมื่อ `SQL_DIALECT=sqlite` แล้ว |
| พารามิเตอร์ต่อคำสั่ง | 100 รับได้ · 101 ถูกปฏิเสธ "too many SQL variables" (batch.ts ใช้ 90) |
| D1 batch | อะตอมจริง: guard ล้มแล้วคำสั่งก่อนหน้าย้อน · CHECK ได้ชื่อ constraint · UNIQUE ได้ชื่อคอลัมน์ (แปลงเป็นชื่อของ Postgres ใน `src/lib/d1/batch.ts`) · บังคับ foreign key |
| Prisma `$transaction` บน D1 | **ไม่อะตอมจริง** คำสั่งแรกค้างเมื่อคำสั่งที่สองล้ม (กฎข้อ 2 ถูก) |
| `"main"."ตาราง"` | D1 รับ — `databaseSchema()` คืน `main` เมื่อ `SQL_DIALECT=sqlite` ตัวช่วย `table()` ทุกตัวจึงไม่ต้องแก้ |
| `sqlite_version()` | D1 ไม่อนุญาต ("not authorized") |
| compound SELECT | **ไม่เกิน 5 term** (6 term ถูกปฏิเสธ "too many terms in compound SELECT" ไม่มีในหน้า limits ของ D1) · VALUES หลายแถวไม่นับ · ด่าน dialect ตรวจให้แล้ว |
| รูปแบบ LIKE | ไม่เกิน 50 ไบต์ (ภาษาไทยราว 16 ตัว) เกินแล้วทั้งคิวรีล้ม "LIKE or GLOB pattern too complex" — `containsText` / `likeContainsPattern` ใน `src/lib/text-search.ts` |
| raw query บน D1 | เงินคืนเป็น number boolean เป็น 0/1 — ทุก raw query ที่คืนเงิน/เวลา/boolean อ่านผ่าน `rawRows` (`src/lib/raw-rows.ts`) |
| โค้ดแอปจริง | `runBatch` + `auditStatement` + `guardClaimed` + `jsonTextSql` + `idListJsonSql` รันบน D1 ผ่าน · Prisma อ่าน audit ที่ runBatch เขียนได้ |

**ทำแล้ว**

1. ลง `@prisma/adapter-d1@7.10.1` (รุ่นเดียวกับ Prisma ตัวอื่น)
2. `npm run d1:schema` สร้าง `prisma/d1/schema.prisma` และ `prisma/d1/migrations/0001_init.sql` จาก schema หลัก
   (`scripts/d1/build-schema.ts`) ตัด `@db.Date`/`@db.VarChar` · หยุดถ้ามี scalar list (SQLite ไม่มี) · ใส่เครื่องหมายคำพูดให้
   ค่าเริ่มต้นของคอลัมน์ Json (Prisma สร้าง `DEFAULT []` ให้ SQLite ซึ่งได้ข้อความว่าง ไม่ใช่ JSON) ·
   ใส่ CHECK constraint ที่ Postgres เพิ่มด้วย migration มือ **ชื่อเดียวกัน** (5 ตัว) ลงใน CREATE TABLE · client ของ D1 ไป
   `node_modules/.prisma-d1/client` ไม่ทับ client ของ Postgres · **เพิ่ม CHECK ใหม่ใน Postgres ต้องเพิ่มใน `CHECKS` ของสคริปต์นี้ด้วย**
3. คิวรีวันเวลา 3 ประโยคเลิกใช้ไวยากรณ์ของ Postgres (`2db9e83`) — และพบบัคเดิม: กราฟช่วงเวลาในหน้าวิเคราะห์เพี้ยน
   14 ชั่วโมงบนเซิร์ฟเวอร์ UTC (`AT TIME ZONE` กับ timestamp ไม่มีโซน) แก้แล้ว
4. `SQL_DIALECT` (`src/lib/sql-dialect.ts`) ตั้งด้วยตัวแปรแวดล้อม `SQL_DIALECT=sqlite` — ค่าเดียวที่ต้องตั้งตอนสลับ:
   `runBatch` ไป `env.DB.batch()` (binding ชื่อ `DB`) · `jsonValue` เป็นข้อความ · `databaseSchema()` = `main` ·
   ตัวช่วยที่ต่างกันสองฐาน (`bangkokHourSql` `idListJsonSql`) ใส่ป้าย `dialect-switch` ในสาขา Postgres ด่าน dialect ข้าม
   และสาขา SQLite รันจริงใน `src/lib/batch.test.ts`
5. ตัวอ่าน D1 สำหรับ parity (`d1Source` ใน `src/lib/parity.ts`) ปฏิเสธทุกคำสั่งที่ไม่ใช่ SELECT/PRAGMA อ่านอย่างเดียว ·
   ตัวอ่านทั้งสองฝั่งคืนรูปกลางเดียวกัน (เวลา UTC แบบ Z, int8 เป็นข้อความ, boolean, JSON) — ตัวอ่าน Postgres เดิมแปลง
   timestamp ไม่มีโซนเป็นเวลาเครื่อง ถ้าเทียบกับ D1 ตรง ๆ จะต่างทุกแถว 7 ชั่วโมงบนเครื่อง UTC+7
6. ตัวคัดลอก Postgres → D1 (`copyToD1` ใน `src/lib/d1/copy.ts`) เรียงตามการอ้างอิงของ foreign key คัดลอกได้เฉพาะลง D1 ว่าง ·
   `d1-parity.integration.test.ts` ซ้อมวงจรเต็มหนึ่งงวด: คัดลอกแล้ว parity ผ่านทุกตาราง ต่างหนึ่งสตางค์/หนึ่งมิลลิวินาที/หนึ่งแถว ถูกจับ

7. **แอปรันบน D1 ได้แล้ว** `db.ts` สร้าง client ของ D1 (`@prisma/adapter-d1` + binding `DB`) เมื่อ `SQL_DIALECT=sqlite`
   และล้มทันทีถ้า client ที่ generate ไม่ตรงกับ dialect (ไม่ปล่อยให้พังตอน query แรก) ·
   build: `npm run cf:build:d1` (`scripts/d1/build-worker.mjs`) ตรวจ `prisma/d1` ว่าตรงกับ schema หลัก → generate client ของ sqlite
   → build → **ผูก query compiler (WASM) ของ sqlite ไว้ใน `.open-next/prisma-d1`** → generate client ของ Postgres กลับ
   (ไม่ผูก = worker ได้ compiler ของ Postgres กับ client ของ sqlite "unknown variant `sqlite`" เจอจริงตอนทดสอบ) ·
   env `d1` ใน `wrangler.jsonc`: worker ชื่อแยก `lottery789-d1` ไม่มี HYPERDRIVE `SQL_DIALECT=sqlite` binding `DB` → D1 ของเจ้าของ
   (ใช้จริงเฉพาะตอน deploy หรือ `--remote`) · ขึ้นเว็บจริงด้วย `npm run cf:deploy` เท่านั้น (ดู T-21 ใน `docs/DECISION_LOG.md`)
8. **ชุดเทส integration ทั้งชุดรันบน D1** `npm run test:d1` (`vitest.d1.config.mts` + `src/test/setup-d1.ts`) — เทสชุดเดียวกับ Postgres
   ไม่ใช่ชุดแยก ตัดเฉพาะ 4 ไฟล์ที่ตัวเทสเองใช้ SQL ของ Postgres โดยเจตนา (รายการและเหตุผลใน config) · เทส 1 ข้อข้ามบน D1
   พร้อมเหตุผล (จำลองแถวเก่าที่เกินเพดานด้วย DDL ของ Postgres ซึ่งเกิดบน D1 ไม่ได้)
9. **ค่าจาก raw query** `rawRows(sql, { คอลัมน์: "bigint" | "date" | "boolean" | "json" })` ทุก raw query ที่คืนเงิน เวลา boolean
   (ราว 50 จุด) บน D1 แปลงชนิด บน Postgres นอก production ตรวจว่าประกาศตรงกับที่ฐานคืน (ประกาศผิด = ชุดเทส Postgres ล้ม)
   **raw query ใหม่ที่คืนเงินต้องใช้ `rawRows`** ไม่งั้น `moneyDecimal` โยนบน D1 (ปลอดภัย ไม่เพี้ยน แต่หน้านั้นล้ม)
10. **รายการ id ยาว** `inListSql(column, ids)` (`src/lib/sql-in-list.ts`): D1 ส่งทั้งรายการเป็นพารามิเตอร์เดียวผ่าน `json_each`
    Postgres เป็น `IN (...)` เหมือนเดิม ใช้กับรายการที่โตตามข้อมูลทุกจุด (id งวด id Agent ในรายงาน/วิเคราะห์/ประวัติบิล)
    · Prisma แบ่ง `in: [...]` ของคิวรีผ่าน model ให้เองบน D1 (adapter ประกาศ `maxBindValues` 98) ·
    รายการที่มีขอบเขตแน่นอน (สถานะ ประเภทหวย เลขสลับหลัก) ยังใช้ `Prisma.join`
11. **วัดกับงวดขนาดจริง** `npm run d1:measure` (60 Agent × 15 บิล × 15 รายการ = 900 บิล 11,865 รายการ) ทุกคำสั่งอยู่ในขีดจำกัด:
    SQL ต่อคำสั่งสูงสุด 2,135 / 100,000 ไบต์ · พารามิเตอร์ 98 / 100 · ผลลัพธ์ 306 KB / 50 MB · batch ใหญ่สุด 43 คำสั่ง ·
    คิวรีต่อการกระทำสูงสุด 27 (คำนวณ Settlement) จาก 150 ก่อนแก้ (relation ซ้อนของประเภทรางวัล) — **เดิมเกินเพดาน 50 คิวรีต่อ request
    ของ Workers Free** ตอนนี้อยู่ใต้เพดานทั้ง Free และ Paid (1,000) · ตัวเลขเวลาเป็นของ D1 ในเครื่อง ไม่ใช่ของจริง
12. **verify-parity ต่อ D1 ได้** `PARITY_TARGET_D1=local` (D1 ในเครื่องของ env d1) หรือ `remote` (D1 จริง ผ่าน remote binding ของ
    wrangler ต้อง `wrangler login` ใช้ config ชั่วคราว ไม่แก้ wrangler.jsonc) · `scripts/d1/copy-to-d1.ts` คัดลอกลง D1 (remote ต้องตั้ง
    `COPY_REMOTE_CONFIRM` เป็น database_id) · ทดสอบแล้วกับ D1 ในเครื่อง: คัดลอก → ตรงกัน exit 0 → แก้ค่าหนึ่งช่อง → จับได้ exit 1
13. **ทดสอบแอปทั้งระบบบน workerd + D1 ในเครื่อง** (`npm run cf:preview:d1` ข้อมูลจาก `scripts/d1/seed-local-preview.ts`):
    เข้าระบบ ภาพรวมผู้บริหาร (ยอดตรงที่คำนวณมือ) รายงาน วิเคราะห์ ประวัติบิล (รวมค้นชื่อไทยยาว) จัดการงวด
    สร้างงวดผ่านหน้าเว็บ (server action → runBatch → D1 batch พร้อม audit) ผ่านทั้งหมด

14. **ย้ายข้อมูลและสลับระบบในคำสั่งเดียว** `npm run d1:go-live` — วิธีใช้และผลซ้อมอยู่ใน [scripts/d1/CUTOVER.md](scripts/d1/CUTOVER.md)
    build → หน้าปิดปรับปรุงทับ lottery789 → `npm run d1:cutover` (verify:satang · dump · migrate บนสำเนาในเครื่อง · เงินทุกค่า ·
    จำนวนแถวทุกตาราง · ยอดต่อเลข · parity) → deploy env `d1-production` → health · ขั้นไหนล้มย้อน lottery789 กลับ version เดิม
    ซ้อมครบทุกขั้นด้วย `GO_LIVE_DRY_RUN=1` กับฐานจำลอง production (schema ของ main ข้อมูลจากโค้ดของ main) ผ่าน
    และยอดบนหน้าเว็บของแอปบน D1 ตรงกับที่โค้ดของ production คำนวณทุกสตางค์
15. **โหมดปิดปรับปรุงอ่านอย่างเดียว** `MAINTENANCE_READ_ONLY=1` (`src/lib/maintenance.ts`) ปิดการเขียนทุกทางที่ชั้นฐานข้อมูล
    (Prisma ทุกเมธอดเขียน, `$executeRaw`, `runBatch`) ลบหลักฐานตามอายุไม่แตะ storage แถบสถานะขึ้น "ปิดปรับปรุง" เข้าระบบใหม่ไม่ได้
    (สำหรับปิดเขียนบน D1 ในอนาคต ตอนย้ายครั้งแรกใช้หน้าปิดปรับปรุงแยกเพราะ production ยังเป็นโค้ดของ main)
16. **`verify:satang` ใช้กับ production ได้จริงแล้ว** เดิมอ่านผ่าน Prisma client ของสาขานี้ (เงินเป็น BigInt) อ่าน numeric ของ production
    ไม่ได้ และรายการคอลัมน์ที่ตรวจว่างเปล่า (รายงาน "ทั้ง 0 คอลัมน์ผ่าน") — เจอตอนซ้อม เขียนใหม่ให้อ่านด้วย pg ตรงแบบอ่านอย่างเดียว
    ตรวจครบ 31 คอลัมน์ และปฏิเสธฐานที่ไม่ใช่ schema เดิมแทนการบอกว่าผ่าน
17. **งานตามเวลาไม่พึ่ง Render** จุดเข้า worker `cloudflare/worker.ts` (env `d1-production`) มี Cron Trigger ทุกนาที เรียก
    `/api/jobs/cutoff` (ปิดงวดที่ถึงเวลา) `/api/jobs/telegram-inbox` (อ่านการกดปุ่มบอทรอบเดียว ไม่ค้างสาย — route ใหม่) และ
    `/api/jobs/notify` ผ่าน `fetch` ของแอปเอง ด้วย token เดิม แทน `lottery-cutoff` และ `lottery-notify` บน Render
    ทุก route: ไม่ตั้ง token = 503 · token ผิด = 401 · ปิดปรับปรุง = 503 ไม่แตะข้อมูล (`jobs-routes.integration.test.ts` ทั้งสองฐาน)
    การยืนยันบิลตรวจ cutoffAt ใน SQL อยู่แล้ว cron ล่าช้าไม่ทำให้รับบิลหลังปิด
18. **backup ของ production เก็บถาวร** `d1:cutover` เก็บ dump ต้นทางที่ `~/lottery-backups/<เวลา>/` (นอก repo) พร้อม SHA-256
    bookmark ของ D1 Time Travel ก่อนคัดลอก · export ของ D1 หลังคัดลอก · `manifest.json` จำนวนแถวทุกตาราง วิธีกู้คืนใน CUTOVER.md
19. **go-live ตั้ง token ของ cron เอง** (ค่าสุ่ม ไม่พิมพ์) · ตรวจหน้า login redirect และ static หลัง deploy · รายงานชื่อ secret ที่ขาด ·
    บังคับ `RENDER_JOBS_STOPPED=1` (งานบน Render ต้องหยุดก่อน ไม่งั้นตัวเฝ้า Telegram แย่งการกดปุ่มไปลงฐานเก่า)
20. **ขนาด worker ผ่าน** 14,882 KiB ไม่บีบอัด (ขีดจำกัด 64 MiB ทุกแผนตั้งแต่ ก.ย. 2569 เลิกนับ gzip แล้ว)
21. **Render เป็น legacy** `render.yaml` `docs/DEPLOY_RENDER.md` `RENDER_DATABASE_URL` ใน `.env.example` ติดป้าย legacy ไม่ลบ
    (ยังเป็นระบบที่รันอยู่จนกว่าจะสลับ) · โค้ดแอปไม่อ้าง Render เลย · CI ไม่ deploy ไป Render

**ยังไม่ทำ — รอเจ้าของระบบ (ผมทำแทนไม่ได้)**

- **รันจริง** `npm run d1:go-live` ต้องใช้ External Database URL ของ Render (เครื่องนี้ไม่มี รหัสอยู่ใน Hyperdrive บน Cloudflare เท่านั้น)
  และเลือกช่วงเวลาปิดปรับปรุงที่ไม่มีคนใช้ ทั้งสองอย่างเป็นการตัดสินใจของเจ้าของ
- remote mode ของ verify-parity / copy-to-d1 ทดสอบจากเครื่องนี้ไม่ได้จนกว่าจะรันจริง (go-live ตรวจ parity กับ D1 จริงให้ในขั้นที่ 3)
- **หยุด `lottery-notify` และ `lottery-cutoff` บน Render** ก่อนรัน go-live (ตรวจจากเครื่องนี้ไม่ได้ว่ายังมีอยู่ไหม —
  `lottery-web.onrender.com` ตอบ 404 แล้ว)
- **secret บน worker lottery789 ว่างทั้งหมด** (ตรวจ 2026-11-30 ระบบที่ใช้งานอยู่ก็ไม่มี) Telegram ที่เก็บหลักฐาน (R2 bucket + R2 API token)
  และ Typhoon ยังไม่ทำงานบน Cloudflare · ตารางค่าที่ต้องตั้งอยู่ใน CUTOVER.md หัวข้อ secret
- **ตรวจหลังขึ้นด้วยบัญชีจริง** (login ทุกบทบาท ยอดภาพรวม บิลเก่า Settlement audit) รายการอยู่ใน CUTOVER.md
- `equalsText` บน D1 เทียบชื่อลูกค้าแบบตรงตัวพิมพ์สำหรับอักษรละติน (Prisma บน SQLite ไม่รองรับ mode) ภาษาไทยไม่ต่าง
- คำค้นที่ยาวเกิน 50 ไบต์บน D1 ถูกตัด ผลค้นหาครอบคลุมเสมอแต่อาจมีแถวเกินมา

**ของที่ต้องให้เจ้าของระบบทำเอง (ผมทำแทนไม่ได้):** สร้าง resource ใน Cloudflare dashboard ·
กรอก credential/secret · ยืนยันตัวตน · ทดสอบอัปโหลดหลักฐานบนเครื่องจริง (เฉพาะ Safari/iPhone
เพราะมี fallback ของ webp)

---

## 5. ของค้างอื่นที่ไม่ใช่ Phase

- **หมุน credential ที่เคยวางในแชท** — Supabase storage secret, `TYPHOON_API_KEY`,
  `TELEGRAM_BOT_TOKEN` ถูกวางเป็นข้อความธรรมดาในการสนทนา ควรถือว่ารั่วแล้วและหมุนทิ้ง
- **ทดสอบอัปโหลดหลักฐานบน production** โดยเฉพาะ Safari/iPhone (ย่อรูปในเบราว์เซอร์ + ลบ EXIF ที่เซิร์ฟเวอร์)
- **`npm run verify:satang` กับข้อมูล production** — ยังไม่ได้รัน go-live รันให้ในขั้นแรก (ต้องมี URL ของ Render)
- **เหตุการณ์ 2026-11-30:** ตอนทดสอบ cron ในเครื่อง wrangler อ่าน `.env` (token Telegram จริง) ส่งสรุปรายวันจากข้อมูลจำลองเข้ากลุ่มจริง
  1 ข้อความ · getUpdates ถูกเรียก 1 ครั้งได้ 0 รายการ (ไม่มีการกดของใครหาย) · แก้แล้ว: `.dev.vars` + `.dev.vars.example` และเทสลบ `TELEGRAM_*`

---

## 6. Cloudflare ที่ตั้งไว้แล้ว

| ของ | ค่า |
|---|---|
| Worker | `lottery789` → https://lottery789.aundev169.workers.dev |
| Hyperdrive | `6243fd332df54545bac458f6cd513788` (ต่อ Render PostgreSQL) |
| D1 | `b8b5fd09-c67d-4400-958c-9daefa17ab0a` (`lottery789-prod`, APAC) binding `DB` ใน env `d1` และ `d1-production` · D1 เดิม `c09be0d4-…` มีสำเนาทดลองค้างจากสาขา `codex/cloudflare-d1-migration` (schema คนละแบบ ข้อมูลถึง 28 พ.ย.) ไม่ใช้ ยังไม่ลบ |
| deploy | `npm run cf:deploy` (ทดสอบ → build D1 → deploy env `d1-production` → ตรวจเว็บ) · deploy ตรงถูก `scripts/d1/deploy-guard.mjs` ปฏิเสธ |
| version ที่ใช้งานอยู่ | `f4c7bbf3-b29e-4017-a279-3fee92731eed` (ตรวจ 2026-11-30 · binding ASSETS + HYPERDRIVE · ไม่มี secret) |

**บน Workers ต้องสร้าง Prisma client ใหม่ทุก request** — Workers ผูก socket ไว้กับ request ที่เปิดมัน
ถ้า request ถัดไปหยิบ socket เดิมจาก pool runtime จะโยน
"Cannot perform I/O on behalf of a different request" แล้ว request นั้นถูกยกเลิกทั้งอัน
ส่วน request หลังจากนั้นสำเร็จเพราะ pool เปิด socket ใหม่ อาการจึงออกมาเป็น
**"ค้างหนึ่งครั้งแล้วหายเอง"** ซึ่งโผล่เฉพาะตอนมีคนใช้งานจริง
วิธีกันอยู่ใน [src/lib/db.ts](src/lib/db.ts) (WeakMap ผูก client กับ ExecutionContext)

**อย่าเปิด `maxUses: 1` ในเส้นทางปกติ** — วัดแล้วช้าลง 4 เท่า (186ms → 748ms)
เพราะหน้าแดชบอร์ดยิง 19 คำสั่งต่อการเปิดหนึ่งครั้ง เปิดไว้เฉพาะเส้นทางที่ไม่ได้ ExecutionContext มา
