# HANDOFF — ย้ายระบบไป Cloudflare (Workers + D1 + R2 + KV)

เอกสารส่งงานต่อ เขียนวันที่ 29 พ.ย. 2569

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

```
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
| unit (`npm test`) | 559/559 ผ่าน |
| integration (`npm run test:integration`) | 393/393 ผ่าน |
| SQLite dialect (`scripts/check-sqlite-dialect.ts`) | **74/102 ประโยค** ที่ SQLite รับได้ |

**Phase ที่เสร็จ:** 1 (audit), 2a (idempotency), 2b (เพดานเลขด้วย conditional SQL), 2c (คอลัมน์เงินเป็นสตางค์)
**Phase ที่กำลังทำ:** 2d (raw SQL ให้ SQLite อ่านได้) — เสร็จประมาณ 70%
**ยังไม่เริ่ม:** 3 (transaction → batch), 4 (ชุดทดสอบความถูกต้องทางการเงิน), 5 (ตั้ง D1/R2/KV และขึ้นจริง)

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

### Phase 2d — raw SQL ให้ SQLite อ่านได้ (เหลือ 28 จาก 102 ประโยค)

เรียงตามจำนวนประโยคที่ติด มากไปน้อย

#### (ก) 13 ประโยค — เรียงหลักเลขสำหรับรางวัลโต๊ด

`src/lib/draws/number-exposure.ts:89` และ `src/lib/draws/number-usage.ts:198`

```sql
array_to_string(ARRAY(SELECT d FROM unnest(string_to_array(bi.number, NULL)) AS d ORDER BY d), '')
```

`unnest`/`string_to_array`/`ARRAY(SELECT ...)` ไม่มีใน SQLite

**ทางแก้ที่แนะนำ:** เพิ่มคอลัมน์ `numberKey` ใน `bill_items` เก็บรูปแบบ canonical
(เรียงหลักแล้วถ้าเป็น `PERMUTATION` ไม่เรียงถ้าไม่ใช่) คำนวณฝั่ง TS ตอนบันทึก
ให้ตรงกับ `dedupeKey()` ใน [src/lib/bills/validation.ts:100](src/lib/bills/validation.ts#L100)
แล้ว SQL เหลือแค่ `GROUP BY bi."numberKey"` — พอร์ตได้ **และเร็วกว่าเดิม** เพราะไม่ต้องเรียงทีละแถว
ต้องมี migration backfill ข้อมูลเก่า

#### (ข) 3 ประโยค — `TO_CHAR(d."cutoffAt", 'YYYY-MM')`

`src/lib/chat/market.ts:176,183,206` · `src/lib/chat/query-tools.ts:375,385`

**ทางแก้ที่แนะนำ:** เลิกจัดกลุ่มรายเดือนใน SQL — คืนแถวรายงวดพร้อม `cutoffAt`
แล้วจัดกลุ่มเป็นเดือนฝั่ง TS (จำนวนงวดต่อองค์กรน้อย ไม่มีปัญหาเรื่องขนาด)
ได้ผลเท่ากันและไม่ต้องแตะเรื่องวันเวลาใน SQL เลย

#### (ค) 3 ประโยค — `COUNT(DISTINCT (a, b))`

`src/lib/reports/owner-report.ts:351` — SQLite ฟ้อง `row value misused`
**ทางแก้:** `COUNT(DISTINCT a || ':' || b)` ใช้ได้ทั้งสองฐาน

#### (ง) 2 ประโยค — `+ INTERVAL '7 hours'` และ `::date`

`src/lib/reports/accounting.ts:176`

```sql
AND COALESCE(d."drawDate", (d."cutoffAt" + INTERVAL '7 hours')::date) BETWEEN $1::date AND $2::date
```

**ทางแก้ที่แนะนำ:** คำนวณขอบเขตเวลาเป็น instant UTC ฝั่ง TS แล้วส่งมาเทียบตรง ๆ
(`d."cutoffAt" >= $from AND d."cutoffAt" < $to`) ไม่ต้องมีฟังก์ชันวันเวลาใน SQL

> **หมายเหตุสำคัญ:** งานที่เกี่ยวกับวันเวลาอื่น ๆ (`EXTRACT(HOUR ... AT TIME ZONE 'Asia/Bangkok')`
> ที่ `src/lib/analytics/service.ts:180-181`) **ยังไม่แก้โดยเจตนา** เพราะต้องรู้ก่อนว่า Prisma
> เก็บ `DateTime` บน SQLite เป็นรูปแบบไหน (INTEGER มิลลิวินาที หรือ TEXT ISO) ซึ่งยืนยันได้เฉพาะ
> เมื่อมี D1 จริงต่ออยู่ **การเดารูปแบบนี้คือการเดาที่เงียบและผิด** ให้ยกไปทำใน Phase 5
> พร้อมกับการตรวจบน D1 จริง

#### (จ) 1 ประโยคต่ออย่าง

| ของ | ที่ | ทางแก้ |
|---|---|---|
| `ARRAY_AGG(DISTINCT rate) FILTER (...)` | `agents/organization-map.ts:133-136` | คืนหนึ่งแถวต่อ (agent, ประเภทหวย, เข้าโปรฯ, อัตรา) แล้วรวมเป็นรายการฝั่ง TS |
| `(ARRAY_AGG(d."name" ORDER BY ...))[1]` | `chat/query-tools.ts:426` | correlated subquery `ORDER BY ... LIMIT 1` พอร์ตได้ |
| `REGEXP_REPLACE` | `analytics/service.ts:85` | SQLite ไม่มี — ย้ายการ normalize ชื่อลูกค้าไปฝั่ง TS |
| `ILIKE` ย้อนทาง | `chat/read-only-context.ts:49` | `LOWER(...) LIKE LOWER(...) ESCAPE '\'` (ที่ `bills/service.ts` ทำแล้ว ดูเป็นตัวอย่าง) |
| `TRUNCATE ... RESTART IDENTITY CASCADE` | `src/test/fixtures.ts:63` | **เป็น test helper ไม่ต้องแก้** เทสรันบน Postgres เท่านั้น ควรใส่ข้อยกเว้นในตัวตรวจแทน |

### Phase 3 — transaction → batch (43 จุด)

- 20 จุดเขียนอย่างเดียว → `batch()`
- 23 จุดอ่านแล้วเขียน → conditional SQL (`UPDATE ... WHERE <เงื่อนไขที่อ่านมา>` + ตรวจ `changes()`)
  เช่น `UPDATE results ... WHERE status = 'PENDING' AND "makerId" <> ?`
  และแบบตัวนับ `agent_bill_counters ... RETURNING "lastSequence"`
- ดูตัวอย่างที่ทำแล้วใน [src/lib/draws/number-usage.ts](src/lib/draws/number-usage.ts)
  (`INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`) ซึ่งแทน advisory lock ได้โดยเทส race ยังผ่าน
- **ข้อควรระวัง:** Postgres ไม่ยอมให้ `ON CONFLICT` แตะแถวเดิมสองครั้งในคำสั่งเดียว
  จึงต้องรวมรายการที่คีย์ซ้ำกันก่อน (ดู `groupByKey()` ในไฟล์เดียวกัน)

### Phase 4 — ชุดทดสอบความถูกต้องทางการเงิน

rollback · การเขียนพร้อมกัน · race · คำขอซ้ำ (idempotency) · กระทบยอด (reconciliation) ·
ความครบถ้วนของ audit · ข้อมูลขนาดใหญ่ · เทียบกับ production

มีอยู่แล้ว: `number-cap-race.integration.test.ts` (16) · `idempotency.integration.test.ts` (17) ·
`bet-history.integration.test.ts` (27) · `money-satang.test.ts` (6,238 คู่)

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
- **สาขา `phase-2c-satang` ยังไม่ push** — main อยู่ที่ `51f98fb` และยังไม่ถูก push ขึ้น origin ด้วย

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
