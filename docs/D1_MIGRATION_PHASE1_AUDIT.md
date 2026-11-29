# Phase 1 — Migration Impact Report: PostgreSQL/Render → Cloudflare D1

ตรวจเมื่อ 29 พ.ย. 2569 · commit `6dfad7f` · ยังไม่แก้โค้ด production ใด ๆ ในเฟสนี้

เอกสารนี้คือผลของ Phase 1 ตาม mission ย้ายระบบไป Cloudflare D1 โดยรักษาความถูกต้อง
ของข้อมูลทางการเงิน 100% ตัวเลขทุกตัวในเอกสารนี้มาจากการนับโค้ดจริงและคิวรีข้อมูลจริง
ไม่ใช่การประมาณ

---

## 1. สรุปผู้บริหาร

| หัวข้อ | ผล |
|---|---|
| คอลัมน์เงินและอัตราที่ต้องแปลงเป็นจำนวนเต็ม | **31** คอลัมน์ ใน 11 ตาราง |
| `$transaction` ที่ D1 ไม่รองรับ | **43** ตัว ใน 14 ไฟล์ |
| ‣ แปลงเป็น `batch()` ได้ตรง ๆ | **20** ตัว (เขียนล้วน ไม่มีการอ่านข้างใน) |
| ‣ ต้องออกแบบใหม่ด้วย conditional SQL | **23** ตัว |
| ไวยากรณ์ SQL ที่ SQLite ไม่รองรับ | **~160** จุด ใน 14 ไฟล์ |
| ธุรกรรมเงินที่ยังไม่มีกลไกกันทำซ้ำ | **7** จาก 9 |
| กลไกกันแข่งกันเขียนที่ต้องสร้างใหม่ | **2** (เพดานเลข, เลขบิล) |

**หลักฐานที่ยืนยันว่าต้องเปลี่ยนเป็นจำนวนเต็ม** — คิวรีจาก D1 ของจริงที่ซิงก์ข้อมูลไว้แล้ว:

```
SELECT commission, typeof(commission), printf('%.20f', commission) FROM settlements

  99.68  →  real  →  99.68000000000001

settlements.commission:  integer 12 แถว · real 13 แถว
settlements.net:         integer 12 แถว · real 13 แถว
```

ค่าคอม 99.68 บาท ถูกเก็บเป็น `99.68000000000001` แล้วใน snapshot ปัจจุบัน ความคลาดเคลื่อน
ระดับนี้ไม่ทำให้เงินหายในตัวมันเอง แต่ทำให้การเทียบเท่ากันพลาด ทำให้ `SUM` สะสม
ความคลาดเคลื่อน และทำให้สมการ `ยอดขาย − จ่ายรางวัล − ค่าคอม = กำไร` ไม่ลงตัวในรายงาน

---

## 2. ความเสี่ยงทางการเงินที่ต้องปิดก่อนขึ้น production

เรียงตามความรุนแรง หัวข้อที่ทำเครื่องหมาย 🔴 คือข้อที่ถ้าปล่อยไว้จะทำให้เงินผิดโดยไม่มี
อะไรฟ้องให้เห็น

### 🔴 R1 — `$transaction` ถูกเพิกเฉยอย่างเงียบ ๆ

Prisma adapter ของ D1 **ไม่ error และไม่เตือน** เมื่อเจอ `$transaction` มันรันคำสั่งข้างใน
เป็นคิวรีเดี่ยว ๆ แยกกัน โค้ดยังคอมไพล์ผ่าน เทสที่ไม่ได้จำลองความล้มเหลวกลางทางยังผ่าน
แต่ความเป็นอะตอมหายไป

ผลที่เกิดได้จริงกับระบบนี้:

| ธุรกรรม | ถ้าล้มกลางทาง |
|---|---|
| แก้รายการในบิล | ลบรายการเดิมสำเร็จ ใส่รายการใหม่ล้ม → **บิลเหลือศูนย์รายการ** |
| ปิดงวด | เขียน settlement สำเร็จ mark บิล SETTLED ล้ม → **ยอดกับบิลไม่ตรงกันถาวร** |
| ลบงวด | ลบข้อมูลสำเร็จ เขียนบันทึกการลบล้ม → **ลบโดยไม่มีหลักฐานว่าใครลบ** |
| จ่ายค่าคอม | เขียนใบจ่ายสำเร็จ mark settlement ล้ม → **จ่ายซ้ำได้** |

**ทางแก้ (Phase 3):** `batch()` สำหรับกลุ่ม A และ conditional SQL สำหรับกลุ่ม B — ดูข้อ 4

### 🔴 R2 — เพดานเลขทะลุได้เมื่อยืนยันบิลพร้อมกัน

ปัจจุบัน `src/lib/bills/service.ts:614` เรียก `lockDrawNumberCap()` ซึ่งใช้
`pg_advisory_xact_lock` ล็อกงวดไว้ก่อนอ่านยอดที่ใช้ไปแล้ว แล้วจึงตัดสินใจ

SQLite ไม่มี advisory lock และ D1 ไม่มี transaction ที่ถือล็อกข้ามคำสั่งได้ รูปแบบ
อ่าน-ตรวจ-เขียนนี้จึงใช้บน D1 ไม่ได้เลย สองบิลที่ยืนยันพร้อมกันจะอ่านยอดเดิมทั้งคู่
แล้วผ่านด่านทั้งคู่ → **ยอดรวมต่อเลขเกินเพดาน** ซึ่งคือการรับความเสี่ยงเกินที่ตั้งใจ

**ทางแก้ที่เสนอ** — ตาราง running total + คำสั่งเดียวที่มีเงื่อนไขในตัว:

```sql
INSERT INTO number_usage (drawId, prizeTypeId, number, usedSatang, capSatang)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(drawId, prizeTypeId, number) DO UPDATE
   SET usedSatang = usedSatang + excluded.usedSatang
 WHERE usedSatang + excluded.usedSatang <= capSatang;
```

ถ้า `changes() = 0` แปลว่าเงื่อนไขไม่ผ่าน คือจะเกินเพดาน ให้ปฏิเสธบิล ไม่ต้องล็อก
ไม่ต้อง transaction และเป็นคำสั่งเดียวจึงอะตอมโดยตัวมันเอง

ผลพลอยได้: ด่านนี้กลายเป็น O(1) แทนการ `SUM` รายการทั้งงวดทุกครั้งที่ยืนยันบิล

### 🔴 R3 — ธุรกรรมเงิน 7 ใน 9 ตัวยังไม่มีกลไกกันทำซ้ำ

เมื่อไม่มี transaction การลองใหม่หลังล้มกลางทางกลายเป็นเรื่องปกติ กฎข้อ 7 ของ mission
จึงจำเป็น ไม่ใช่ของแถม

| ธุรกรรม | กลไกกันซ้ำที่มีอยู่ |
|---|---|
| `placeBill` / `placeSlip` | ✅ `submissionKey` + unique `(organizationId, submissionKey, drawId)` |
| `uploadBillAttachment` | ✅ `idempotencyKey` unique |
| `confirmBill` | ❌ มีแต่การตรวจสถานะ |
| `replaceDraftItems` | ❌ |
| `calculateSettlement` | ❌ |
| `approveSettlement` | ❌ มีแต่การตรวจสถานะ |
| `softDeleteBill` | ❌ |
| `deleteDrawPermanently` | ❌ |
| `approveResult` | ❌ มีแต่การตรวจสถานะ |

"มีแต่การตรวจสถานะ" คือรูปแบบอ่าน-ตรวจ-เขียน ซึ่งกฎข้อ 4 ห้าม แต่**แปลงเป็นกลไกที่
ถูกต้องได้ด้วยการเขียนเงื่อนไขลงใน UPDATE เอง**:

```sql
UPDATE bills SET status = 'CONFIRMED', confirmedAt = ?
 WHERE id = ? AND status IN ('DRAFT', 'CONFIRMED');
```

`changes() = 0` แปลว่ามีคนอื่นทำไปแล้วหรือสถานะไม่ถูกต้อง คำสั่งเดียวนี้จึงเป็นทั้ง
การกันแข่งกันเขียนและการกันทำซ้ำในตัว

### 🟡 R4 — เลขบิลซ้ำได้

`reserveDrawSequence` (`bills/service.ts:633`) อ่าน `MAX(drawSequence)` เพื่อหาค่าเริ่ม
แล้วจึง `upsert` ตัวนับ ส่วน `upsert` ใช้ `increment` ซึ่งอะตอมอยู่แล้ว แต่การอ่าน `MAX`
ก่อนนั้นไม่ใช่ สองการยืนยันพร้อมกันอาจได้ค่าเริ่มเดียวกัน

**ทางแก้:** ย้ายการหาค่าเริ่มไปทำครั้งเดียวตอน migration (เติม `agentBillCounter` ให้ครบ
ทุกคู่ agent × งวดจากข้อมูลจริง) แล้วตอนใช้งานเหลือคำสั่งเดียว:

```sql
INSERT INTO agent_bill_counters (agentId, period, lastSequence) VALUES (?, ?, 1)
ON CONFLICT(agentId, period) DO UPDATE SET lastSequence = lastSequence + 1
RETURNING lastSequence;
```

### 🟡 R5 — JSON ของบันทึกการตรวจสอบมีคีย์ชื่อเดียวกับคอลัมน์เงิน

`AuditEvent.before` และ `.after` เก็บสำเนาแถวทั้งแถว ข้างในจึงมีคีย์ `totalStake`,
`gross`, `commission` ฯลฯ ถ้าโค้ดแปลงหน่วยเงินเดินเข้าไปในก้อน JSON นี้ด้วย บันทึก
การตรวจสอบจะเพี้ยนร้อยเท่าและ **กู้ไม่ได้** เพราะไม่มีที่อื่นเก็บค่าเดิมไว้

ตรวจแล้ว: มีคอลัมน์ `Json` แค่สองตัวนี้ในทั้ง schema และชื่อคอลัมน์เงินทั้ง 27 ชื่อ
**ไม่ชนกับฟิลด์ชนิดอื่นเลย** จึงกันได้ด้วยการข้ามสองคีย์นี้ทั้งก้อน

---

## 3. การแปลงเงินเป็นจำนวนเต็ม

### 3.1 คอลัมน์ที่ต้องแปลง

31 คอลัมน์ · แบ่งเป็นเงิน 22 ตัว (ทศนิยม 2 → คูณ 100 เป็นสตางค์) และอัตรา 9 ตัว
(ทศนิยม 4 → คูณ 10,000) · บัญชีฉบับเต็มอยู่ใน `src/lib/money-columns.ts` ซึ่งมีเทส
อ่าน `schema.prisma` ใหม่ทุกครั้งแล้วเทียบ จึงไม่มีคอลัมน์หลุดเพราะมีคนลืมแก้สองที่

| ตาราง | เงิน | อัตรา |
|---|---|---|
| `agents` | 4 | 4 |
| `prize_types` | 1 | 1 |
| `draws` | 1 | — |
| `number_cap_overrides` | 1 | — |
| `restricted_numbers` | — | 1 |
| `bills` | 2 | — |
| `bill_items` | 3 | 1 |
| `bill_item_winning_prizes` | 1 | 1 |
| `bill_payments` | 1 | — |
| `settlements` | 4 | 2 |
| `agent_commission_payments` | 3 | — |

### 3.2 ความปลอดภัยของช่วงตัวเลข

`bigint` รองรับถึง 9.22 × 10¹⁸ · เงิน `numeric(18,2)` คูณ 100 ได้สูงสุด 10¹⁸ ·
อัตรา `numeric(12,4)` คูณ 10,000 ได้สูงสุด 10¹² — **อยู่ในช่วงทั้งหมด**

SQLite `INTEGER` เป็น 64 บิตเท่ากับ `bigint` พอดี จึงแทนได้ครบไม่เสียค่า

ตรวจข้อมูลจริงแล้วด้วย `npm run verify:satang`: ทั้ง 31 คอลัมน์ไม่มี `NaN`
(ชนิด `numeric` ของ Postgres เก็บ NaN ได้) และไม่มีค่าที่คูณแล้วล้น `bigint`

### 3.3 กฎการปัดเศษ

`src/lib/money.ts` รวมกฎไว้ที่เดียวแล้ว: ทศนิยม 2 ตำแหน่ง ปัดครึ่งขึ้น ปัดที่ระดับ
รายการไม่ใช่เฉพาะยอดรวม และคอมมิชชันคิดจากยอดขายรวม

มีแกนคำนวณแบบจำนวนเต็มพร้อมแล้วใน `money.ts` (`toSatang`, `itemPayoutSatang`,
`commissionOfSatang`, `netOfSatang`, `sumSatang`) และมีเทสเทียบผลกับชุด `Decimal` เดิม
บนกรณีขอบ 238 คู่ บวกคู่สุ่มแบบกำหนดเมล็ด 6,000 คู่ → **ตรงกันทุกค่า**

### 3.4 SQL แปลงชนิดคอลัมน์

`npm run satang:sql` สร้าง `ALTER TABLE` จากบัญชีคอลัมน์ ทดสอบกับข้อมูลรูปแบบจริง
21,600 บิล / 324,000 รายการแล้ว:

```
46236.00   → 4623600      เงินลงตัว
46890.90   → 4689090      เงินมีเศษ
-332556.00 → -33255600    ค่าลบ
20.0000    → 200000       อัตรา
```

> **ข้อจำกัดที่พบ และเป็นเหตุผลที่ต้องแก้โค้ด ไม่ใช่แปลงที่ขอบ**
>
> เคยออกแบบชั้นแปลงหน่วยที่ขอบ Prisma เพื่อไม่ต้องแก้ ~400 จุด เขียนเสร็จและเทสผ่าน
> 41 ตัว แต่ใช้ไม่ได้: Prisma generate ชนิดจาก schema ถ้าคอลัมน์เป็น `BigInt` ชนิดที่
> ทุกจุดเห็นก็เป็น `bigint` ไม่ใช่ `Decimal` ชั้นแปลงตอน runtime แก้เรื่องนี้ไม่ได้
> โค้ดที่ลองไว้ถูกลบออกแล้ว

---

## 4. การจัดกลุ่ม 43 transaction

### กลุ่ม A — เขียนล้วน ไม่มีการอ่านข้างใน (20 ตัว)

แปลงเป็น `batch()` ได้ตรง ๆ เพราะคำสั่งทั้งหมดรู้ล่วงหน้า ไม่มีการตัดสินใจกลางทาง
`batch()` ของ D1 เป็น SQL transaction จริง ถ้าคำสั่งใดล้มจะย้อนทั้งชุด

| ไฟล์ | บรรทัด | ฟังก์ชัน |
|---|---|---|
| `agents/service.ts` | 88 | `createAgent` |
| `agents/service.ts` | 145 | `setAgentStatus` |
| `auth/login.ts` | 134 | `changePassword` |
| `bills/service.ts` | 137 | `resolveAgentId` |
| `bills/service.ts` | 198 | `createDraftBill` |
| `bills/service.ts` | 283 | `replaceDraftItems` |
| `bills/service.ts` | 924 | `placeSlip` |
| `evidence/retention.ts` | 48 | `runEvidenceRetention` |
| `evidence/service.ts` | 200 | `uploadBillAttachment` |
| `evidence/service.ts` | 361 | `deleteDraftAttachment` |
| `evidence/service.ts` | 549 | `signedAttachmentUrl` |
| `lao/service.ts` | 287 | `setLaoResult` |
| `prizeTypes/service.ts` | 154 | `upsertPrizeType` |
| `users/service.ts` | 192 | `createManagedUser` |
| `users/service.ts` | 355 | `updateManagedUser` |
| `users/service.ts` | 453 | `setManagedUserPassword` |
| `users/service.ts` | 491 | `deleteManagedUser` |
| `users/service.ts` | 512 | `deleteManagedUser` |
| `users/service.ts` | 547 | `setManagedUserStatus` |
| `users/service.ts` | 670 | `writePromotionToAgents` |

### กลุ่ม B — อ่าน ตัดสินใจ แล้วเขียน (23 ตัว)

ต้องออกแบบใหม่ ส่วนใหญ่แปลงเป็น conditional `UPDATE` ได้ เพราะเงื่อนไขที่อ่านมาตรวจ
คือเงื่อนไขที่เขียนลง `WHERE` ได้ตรง ๆ

| ไฟล์ | บรรทัด | ฟังก์ชัน | อ่าน | เขียน | แนวทาง |
|---|---|---|---|---|---|
| `bills/service.ts` | 336 | `updateBillBeforeCutoff` | 2 | 3 | conditional + เพดานเลข |
| `bills/service.ts` | 522 | `softDeleteBillBeforeCutoff` | 1 | 1 | conditional |
| `chat/history.ts` | 105 | `saveOwnerChatExchange` | 2 | 3 | ไม่ใช่ข้อมูลเงิน |
| `draws/restrictions.ts` | 88 | `saveRestrictions` | 1 | 2 | upsert + conditional |
| `draws/restrictions.ts` | 188 | `removeRestriction` | 1 | 1 | conditional |
| `draws/restrictions.ts` | 245 | `updateNumberCap` | 1 | 1 | conditional |
| `draws/service.ts` | 62 | `createDraw` | 1 | 1 | unique constraint |
| `draws/service.ts` | 188 | `lockDrawFamily` | 2 | 0 | conditional |
| `draws/service.ts` | 272 | `reopenDrawManually` | 2 | 2 | conditional |
| `draws/service.ts` | 367 | `deleteDrawPermanently` | 1 | 10 | batch + conditional |
| `evidence/service.ts` | 398 | `reviewAttachment` | 2 | 2 | conditional |
| `evidence/service.ts` | 471 | `verifyBillEvidence` | 3 | 2 | conditional |
| `lao/service.ts` | 60 | `createLaoDraws` | 1 | 1 | unique constraint |
| `lao/service.ts` | 253 | `setCapOverride` | 1 | 1 | upsert |
| `reports/commission-payment.ts` | 51 | `markAgentCommissionPaid` | 3 | 1 | **conditional + idempotency** |
| `reports/commission-payment.ts` | 130 | `unmarkAgentCommissionPaid` | 1 | 1 | conditional |
| `results/service.ts` | 217 | `enterResultsBatch` | 2 | 2 | conditional |
| `results/service.ts` | 353 | `proposeResultCorrection` | 3 | 1 | conditional |
| `results/service.ts` | 441 | `approveResult` | 3 | 1 | **conditional (maker ≠ checker)** |
| `results/service.ts` | 524 | `rejectResult` | 1 | 1 | conditional |
| `settlement/service.ts` | 362 | `calculateSettlementSingle` | 1 | 8 | **batch + idempotency** |
| `settlement/service.ts` | 502 | `reconcileSettlement` | 1 | 1 | conditional |
| `settlement/service.ts` | 539 | `approveSettlementSingle` | 3 | 2 | **conditional + idempotency** |

ตัวที่ตัวหนาคือตัวที่แตะเงินโดยตรงและต้องมีทั้ง conditional SQL และกลไกกันทำซ้ำ

**ข้อสังเกตสำคัญ:** `approveResult` บังคับว่าผู้บันทึกผลกับผู้อนุมัติต้องเป็นคนละคน
เงื่อนไขนี้ต้องย้ายลงไปอยู่ใน `WHERE` ด้วย ไม่ใช่ตรวจใน JS:

```sql
UPDATE results SET status = 'APPROVED', checkerId = ?, checkedAt = ?
 WHERE id = ? AND status = 'PENDING' AND makerId <> ?;
```

---

## 5. ไวยากรณ์ SQL ที่ต้องเขียนใหม่

raw SQL มี 22 คิวรีใน 14 ไฟล์ และใช้ของเฉพาะ Postgres ประมาณ 160 จุด

| ของที่ใช้ | จำนวน | SQLite รองรับ | ทางแก้ |
|---|---|---|---|
| `::` cast | 88 | ❌ | `CAST(x AS ...)` |
| `FILTER (WHERE ...)` | 36 | ❌ | `SUM(CASE WHEN ... THEN x ELSE 0 END)` |
| `OVER (...)` window | 17 | ✅ | ใช้ได้ตามเดิม |
| `BTRIM` | 12 | ❌ | `TRIM` |
| `ARRAY_AGG` | 5 | ❌ | `group_concat` + แยกสตริงฝั่งแอป |
| `ILIKE` | 5 | ❌ | `LIKE` (ไม่สนตัวพิมพ์เฉพาะ ASCII — ภาษาไทยไม่มีตัวพิมพ์ จึงไม่กระทบ) |
| `numeric` | 4 | ❌ | จะหายไปเองเมื่อเป็นจำนวนเต็ม |
| `::date` | 3 | ❌ | เก็บวันเป็น `TEXT` รูป `YYYY-MM-DD` |
| `AT TIME ZONE` | 2 | ❌ | บวกออฟเซ็ต +07:00 เองหรือคำนวณฝั่งแอป |
| `INTERVAL` | 1 | ❌ | `datetime(x, '+7 hours')` |
| `json_build_object` / `json_object_agg` / `json_agg` | 3 | บางส่วน | `json_object` / `json_group_array` |
| `pg_advisory_xact_lock` | 1 | ❌ | **ไม่มีตัวแทน** → ดู R2 |

ไฟล์ที่ต้องแก้: `agents/customers.ts`, `agents/organization-map.ts`, `analytics/service.ts`,
`bills/service.ts`, `chat/analytics.ts`, `chat/market.ts`, `chat/query-tools.ts`,
`chat/read-only-context.ts`, `draws/number-cap.ts`, `draws/number-exposure.ts`,
`evidence/retention.ts`, `reports/accounting.ts`, `reports/agent-report.ts`,
`reports/owner-report.ts`, `reports/service.ts`

---

## 6. ข้อจำกัดอื่นของ D1 ที่กระทบระบบนี้

| ข้อจำกัด | กระทบ |
|---|---|
| ขนาดฐานข้อมูลสูงสุด 10 GB ต่อ database | ปัจจุบัน snapshot 2.86 MB — ยังห่างมาก แต่ `bill_items` โตเร็วสุด ควรมีแผนตัดยอดย้อนหลัง |
| เขียนได้ทีละคำสั่ง (single-writer) | การยืนยันบิลพร้อมกันหลายคนจะเข้าคิว ต้องวัดจริงใน Phase 4 |
| ไม่มี `ALTER COLUMN TYPE` | migration ต้องสร้างตารางใหม่แล้วคัดลอกข้อมูล ไม่ใช่แก้คอลัมน์ |
| ไม่มีชนิด `DATE` / `TIMESTAMPTZ` | เก็บเป็น `TEXT` ISO-8601 หรือ `INTEGER` epoch — ต้องเลือกให้ตรงกันทั้งระบบ |
| `caching` ของ Hyperdrive ไม่เกี่ยวกับ D1 | แต่ปัจจุบันปิดอยู่และ**ถูกต้องแล้ว** อย่าเปิด เพราะยอดขายที่เพิ่งบันทึกจะยังไม่โผล่ได้ถึงหนึ่งนาที |

---

## 7. สิ่งที่ยังไม่ได้ตรวจ และต้องตรวจก่อน Phase 2

1. **ข้อมูล production จริง** — ด่าน `verify:satang` รันกับฐานข้อมูลพัฒนา (142 ค่า)
   เท่านั้น ต้องรันกับ Render ก่อนแปลงจริง ต้องใส่ `RENDER_DATABASE_URL` ใน `.env`
   แล้วสั่ง `npm run verify:satang` (อ่านอย่างเดียว ไม่เขียนอะไร ชี้ production ได้)
2. **ความเร็วการเขียนของ D1 เมื่อยืนยันบิลพร้อมกัน** — D1 เขียนทีละคำสั่ง ต้องวัดว่า
   ตอนปิดรับงวดซึ่งคนยืนยันพร้อมกันเยอะ ยังรับได้หรือไม่ (Phase 4)
3. **พฤติกรรมของ `batch()` เมื่อคำสั่งกลางชุดล้ม** — เอกสารบอกว่าย้อนทั้งชุด ต้อง
   ทดสอบจริงก่อนพึ่ง (Phase 4 — transaction rollback tests)

---

## 8. ลำดับที่แนะนำสำหรับ Phase 2 และ 3

ทำตามลำดับนี้ เพราะแต่ละขั้นตรวจสอบได้เองและไม่ทำให้ขั้นก่อนหน้าเสีย

1. **Phase 2a** — เพิ่มกลไกกันทำซ้ำให้ธุรกรรมเงิน 7 ตัวที่ยังไม่มี **บน Postgres เดิม**
   เพราะเป็นเรื่องที่ควรมีอยู่แล้วไม่ว่าจะย้ายหรือไม่ และ deploy ได้ทันที
2. **Phase 2b** — สร้างตาราง `number_usage` และเปลี่ยนด่านเพดานเลขมาใช้ conditional SQL
   **บน Postgres เดิม** (Postgres รองรับ `ON CONFLICT ... WHERE` เหมือนกัน) ทดสอบการ
   แข่งกันเขียนให้ผ่านก่อน แล้วค่อยถอด advisory lock
3. **Phase 2c** — แปลงคอลัมน์เงินเป็นจำนวนเต็ม **บน Postgres เดิม** พร้อมแก้โค้ดทุกจุด
   ครั้งเดียว ยัง deploy ได้และย้อนได้
4. **Phase 3** — เปลี่ยน 43 transaction เป็น `batch()` และ conditional SQL
5. **Phase 2d** — แปลง raw SQL 22 คิวรีเป็นไวยากรณ์ที่ทั้ง Postgres และ SQLite รองรับ
6. **Phase 5** — สลับ adapter ไป D1 แล้วย้ายข้อมูล โดย**ไม่ลบ Render** จนผ่านการตรวจ
   ความตรงกันของข้อมูลหลายงวด

เหตุผลที่สี่ขั้นแรกทำบน Postgres ก่อน: ทุกขั้นได้ประโยชน์ในตัวเอง ทดสอบได้ด้วยเทส
921 ตัวที่มีอยู่ ย้อนกลับได้ และเมื่อถึงวันสลับไป D1 จะเหลือความเสี่ยงแค่เรื่อง
adapter กับการย้ายข้อมูล ไม่ใช่เรื่องความถูกต้องของตัวเลขพร้อมกันทีเดียว

---

## 9. ผลการรันเทสของ Phase 1

เฟสนี้ไม่แก้โค้ด production ใด ๆ เทสทั้งหมดจึงต้องผ่านเหมือนเดิม

```
unit         561 ผ่าน
integration  360 ผ่าน
lint         0 errors (29 warnings เดิม)
build        ผ่าน
```
