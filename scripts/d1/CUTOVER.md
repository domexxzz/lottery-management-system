# ย้ายระบบจาก Render (Postgres) ไป Cloudflare D1

หลังย้าย worker `lottery789` อ่านเขียน D1 อย่างเดียว ไม่ต่อ Render อีก ฐานบน Render **ไม่ถูกแก้และไม่ถูกลบ** ตลอดทาง
(กฎ HANDOFF ข้อ 0) ใช้ย้อนกลับได้เสมอ

## ต้องมีก่อนเริ่ม

| ของ | ที่มา |
|---|---|
| `CUTOVER_SOURCE_URL` | External Database URL ของ Render (Dashboard → ฐานข้อมูล → Connect) ถ้าสร้าง user อ่านอย่างเดียวได้ยิ่งดี สคริปต์บังคับอ่านอย่างเดียวที่ระดับ session อยู่แล้ว |
| Docker Desktop เปิดอยู่ | ใช้ `pg_dump`/`pg_restore` ใน container `lottery-postgres` และสร้างสำเนา `lottery_cutover` ใน Postgres ในเครื่อง |
| `npx wrangler whoami` ผ่าน | บัญชี Cloudflare ที่เป็นเจ้าของ worker `lottery789` และ D1 `c09be0d4-…` |
| หยุดงานบน Render แล้ว | Render Dashboard → suspend `lottery-notify` (worker) และ `lottery-cutoff` (cron) แล้วตั้ง `RENDER_JOBS_STOPPED=1` หลังสลับ Cron Trigger ของ `lottery789` ทำงานแทน ถ้า Render ยังรัน ตัวเฝ้า Telegram จะแย่งอ่านการกดปุ่มแล้วบันทึกลงฐานเก่า |
| ช่วงเวลาที่ไม่มีคนใช้ | ระบบปิดปรับปรุงระหว่างคัดลอก (ซ้อมกับข้อมูลจำลอง 10 วินาที ข้อมูลจริงขึ้นกับขนาด) |

## คำสั่งเดียว

```powershell
$env:CUTOVER_SOURCE_URL = "<External Database URL ของ Render>"
$env:RENDER_JOBS_STOPPED = "1"
$env:GO_LIVE_CONFIRM = "lottery789"
npm run d1:go-live
```

`scripts/d1/go-live.ts` ทำตามลำดับนี้ ขั้นไหนล้มหยุดทันทีและย้อน `lottery789` กลับ version เดิม (ระบบบน Render กลับมาทำงาน)

1. `tsc` · build worker ของ D1 (`npm run cf:build:d1`) · จด version ที่ใช้งานอยู่ — ระบบยังเปิดอยู่ระหว่างนี้
2. deploy หน้าปิดปรับปรุง (`scripts/d1/maintenance`) ทับ `lottery789` — ไม่มีบิลใหม่เข้าฐานเดิมระหว่างคัดลอก
3. `npm run d1:cutover` ไป D1 จริง
   - ต้นทางเปิดแบบอ่านอย่างเดียว · `verify:satang` (สูตรเงินสองชุดตรงกันบนข้อมูลจริง ทุกคอลัมน์เงินแปลงได้พอดี)
   - `pg_dump` → สำเนา `lottery_cutover` ในเครื่อง → `prisma migrate deploy` (แปลงเงินเป็นสตางค์บนสำเนา ไม่ใช่บน Render)
   - เงินทุกแถวทุกคอลัมน์ ต้นทาง × ตัวคูณ = สำเนา พอดี · จำนวนแถวทุกตารางเท่าเดิม · ยอดต่อเลขตรงกับรายการบิลทุกงวด
     · ไม่มีแถวเกินเพดาน (D1 ตรวจ CHECK ทุกแถว)
   - D1 ลง migration และต้องว่าง → คัดลอก → parity สำเนา ↔ D1 ตรงทุกแถวทุกยอดรวม
   - backup ของ production: `~/lottery-backups/<เวลา>/<ชื่อฐานต้นทาง>.dump` (นอก repo, SHA-256 ใน manifest) **เก็บถาวร ไม่ลบ**
     การ restore ลงสำเนาในขั้นถัดไปคือการพิสูจน์ว่า backup กู้คืนได้จริง
   - ก่อนคัดลอกจด bookmark ของ D1 Time Travel · หลังคัดลอก `wrangler d1 export` ลง `d1-after-copy.sql` ในโฟลเดอร์เดียวกัน
   - `manifest.json` ในโฟลเดอร์สำรอง: จำนวนแถวทุกตารางทั้งสองฝั่ง hash ต่อตาราง checksum และ bookmark
4. deploy แอปที่ใช้ D1 เป็น `lottery789` (env `d1-production` ใน `wrangler.jsonc` จุดเข้า `cloudflare/worker.ts` มี Cron Trigger ทุกนาที)
   - ตั้ง `CUTOFF_JOB_TOKEN`/`NOTIFY_JOB_TOKEN` เป็นค่าสุ่มถ้ายังไม่มี (ไม่พิมพ์ค่า) · รายงานชื่อ secret ที่เจ้าของยังต้องตั้ง
   - `/api/health` ต้องตอบ ok · `/login` 200 · `/` redirect ไป login · ไฟล์ static ของ Next 200 · ไม่ผ่าน = ย้อน version เดิมอัตโนมัติ

## ซ้อมก่อนทำจริง (ไม่แตะ Cloudflare)

```powershell
$env:CUTOVER_SOURCE_URL = "<ฐานที่จะซ้อม เช่น lottery_prodsim>"
$env:GO_LIVE_DRY_RUN = "1"
npm run d1:go-live
```

deploy ทั้งสองครั้งเป็น `wrangler deploy --dry-run` (bundle และตรวจ config ของ `lottery789` จริง ไม่ขึ้น) ย้ายข้อมูลลง D1 ในเครื่อง
ดูผลด้วย `npx tsx scripts/d1/local-login.ts` แล้ว `npm run cf:preview:d1`

ฐานจำลอง production (schema เดิมของ main ข้อมูลสร้างด้วยโค้ดของ main): สร้างฐาน `lottery_prodsim` ใน Postgres ในเครื่อง
รัน `prisma migrate deploy` จาก checkout ของ main แล้วรัน `scripts/d1/rehearsal/seed-prodsim.ts` จาก checkout นั้น

ผลซ้อมล่าสุด (2026-11-30, ฐานจำลอง 27 บิล 75 รายการ 2 Settlement): ผ่านทุกขั้น · ยอดบนหน้าภาพรวมของแอปบน D1
ตรงกับที่โค้ดของ production คำนวณทุกสตางค์ (ยอดขาย 8,737.67 · จ่ายรางวัล 200,316.00 · ค่าคอม 1,954.98 · สุทธิ -193,579.14)
· ทำให้ยอดบิลหนึ่งใบเพี้ยน 1 สตางค์ → หยุดที่ขั้น verify:satang และชี้บิลได้

## หลังขึ้นแล้ว (เจ้าของต้องตรวจด้วยบัญชีจริง)

ขั้นเหล่านี้สคริปต์ทำแทนไม่ได้ เพราะต้องใช้รหัสผ่านของบัญชีจริงและข้อมูลจริง:

1. login ด้วยบัญชีเจ้าของ แอดมิน และ Agent อย่างละหนึ่ง ดูว่าเห็นเฉพาะเมนูของบทบาทตัวเอง
2. หน้าภาพรวม: ยอดขาย จ่ายรางวัล ค่าคอม สุทธิ ของงวดล่าสุดตรงกับที่จดจากระบบเดิมก่อนสลับ
3. เปิดบิลเก่าสองสามใบ ยอดและรายการตรงกับระบบเดิม · รายงานและ Settlement ของงวดที่ปิดแล้วตรง
4. ประวัติ audit ของงวดล่าสุดแสดงครบ
5. รอ 1–2 นาที: งวดที่ถึงเวลาปิดรับถูกปิดเอง (Cron Trigger) · ดู log ด้วย `npx wrangler tail lottery789`
6. ตั้ง secret ที่ go-live รายงานว่าขาด (ดูหัวข้อถัดไป) แล้วทดสอบ Telegram และแนบหลักฐาน

## secret ที่เจ้าของต้องตั้ง (worker ที่ใช้งานอยู่ตอนนี้ก็ยังไม่มี)

ตรวจเมื่อ 2026-11-30: `npx wrangler secret list --name lottery789` ว่าง · binding มีแค่ ASSETS และ HYPERDRIVE
แปลว่าบน Cloudflare วันนี้ Telegram ที่เก็บหลักฐาน และผู้ช่วย AI ยังไม่ทำงานอยู่แล้ว ไม่ใช่ผลของการย้าย

อัปเดต 2026-11-30 (version `981fb340`): เจ้าของตั้งค่าใน Dashboard แล้ว 20 ตัว เป็น **ตัวแปรข้อความ** ทั้งหมด ยังขาด
`STORAGE_PROVIDER` (เพิ่มให้แล้ว version `5254939c` สืบทอด binding เดิมทุกตัว · ค่าทั้งหมดผ่าน getStorageConfig() · อยู่ใน `wrangler.jsonc` ด้วย)
และ `TELEGRAM_BOT_TOKEN` `TELEGRAM_CHAT_ID` · ค่าที่เป็นความลับ (`STORAGE_ACCESS_KEY` `STORAGE_SECRET_KEY` `TYPHOON_API_KEY`
`CUTOFF_JOB_TOKEN` `NOTIFY_JOB_TOKEN`) ควรเปลี่ยนชนิดเป็น Secret ใน Dashboard · `NODE_ENV` ตั้งเป็น development ควรลบ
(โค้ดแอปถูกแทนค่าตอน build แล้วจึงไม่มีผล แต่ทำให้สับสน) · `SEED_MUST_CHANGE_PASSWORD` แอปไม่ได้ใช้

**`keep_vars: true`** อยู่ใน `wrangler.jsonc` และ `scripts/d1/maintenance/wrangler.jsonc` แล้ว: ไม่มีบรรทัดนี้ `wrangler deploy` ทุกครั้ง
(รวม `cf:deploy` และหน้าปิดปรับปรุงของ go-live) ลบตัวแปรที่ตั้งใน Dashboard ทั้งหมด (secret ไม่ถูกลบ)

| ฟีเจอร์ | ค่า | วิธีได้มา |
|---|---|---|
| แจ้งเตือน Telegram | `TELEGRAM_BOT_TOKEN` `TELEGRAM_CHAT_ID` (และ `TELEGRAM_TOPIC_*` ถ้าใช้หัวข้อ) | ค่าเดียวกับบน Render |
| หลักฐานแนบบิล | `STORAGE_PROVIDER=s3` `STORAGE_REGION=auto` `STORAGE_BUCKET` `STORAGE_ENDPOINT=https://<account>.r2.cloudflarestorage.com` `STORAGE_ACCESS_KEY` `STORAGE_SECRET_KEY` | สร้าง R2 bucket และ R2 API token (Object Read & Write) ใน Dashboard · ไฟล์หลักฐานเก่าต้องคัดลอกจากที่เก็บเดิมเข้า bucket ด้วย key เดิม |
| ผู้ช่วย AI | `TYPHOON_API_KEY` | ค่าเดียวกับบน Render |

ตั้งทีละค่า: `npx wrangler secret put <ชื่อ> --name lottery789` (พิมพ์ค่าตอนถาม ไม่ใส่ในคำสั่ง)
บิลบังคับแนบหลักฐานการสั่ง (`BILL_ORDER_EVIDENCE_REQUIRED` ค่าเริ่มต้น true) ถ้ายังไม่ตั้งที่เก็บหลักฐาน การสร้างบิลที่ต้องแนบไฟล์จะไม่ผ่าน

## ย้อนกลับและกู้คืน

| สถานการณ์ | ทำ |
|---|---|
| go-live ล้มกลางทาง | สคริปต์ย้อน `lottery789` กลับ version เดิมเอง (ระบบเดิมบน Render กลับมา ข้อมูลบน Render ไม่ถูกแตะ) |
| หลังสลับแล้วพบปัญหา ยังไม่มีข้อมูลใหม่ | `npx wrangler rollback <version เดิม> --name lottery789` แล้ว Resume `lottery-web` `lottery-notify` `lottery-cutoff` บน Render (Dashboard → บริการ → Settings → Resume) |
| หลังสลับแล้วมีข้อมูลใหม่บน D1 | ข้อมูลใหม่ไม่อยู่บน Render · ห้าม rollback ทันที ปิดปรับปรุงก่อน (`npx wrangler deploy --config scripts/d1/maintenance/wrangler.jsonc`) แล้วตัดสินใจว่าจะแก้บน D1 หรือย้ายรายการใหม่กลับ |
| ข้อมูลบน D1 เสีย | `npx wrangler d1 time-travel restore DB --env d1 --bookmark <bookmark ใน manifest.json>` (ย้อนไปก่อนคัดลอก) หรือ timestamp ที่ต้องการ · Free เก็บ 7 วัน Paid 30 วัน |
| ต้องการฐาน Postgres กลับมาจาก backup | `pg_restore --no-owner --dbname <ฐานใหม่> ~/lottery-backups/<เวลา>/<ชื่อฐานต้นทาง>.dump` (ตรวจ SHA-256 กับ manifest ก่อน) |

โค้ดกับฐาน: version เดิมของ `lottery789` ต่อ Render ผ่าน Hyperdrive (schema เดิม) · version ใหม่ต่อ D1 อย่างเดียว ไม่มี version ใดเขียนทั้งสองฐาน
version เดิม backup และ bookmark ของการย้ายจริงอยู่ใน `manifest.json` และ `README-cutover.md` ในโฟลเดอร์สำรองของเครื่องเจ้าของ (ไม่อยู่ใน git)

## ตรวจงานตามเวลาบน production

- Cron เริ่มรันจริงประมาณ 10 นาทีหลัง deploy (Cloudflare ต้องกระจาย trigger) ไม่ใช่ทันที
- ดู log สด: `npx wrangler tail lottery789 --format pretty` ทุกนาทีต้องเห็น `/api/jobs/cutoff: 200` `/api/jobs/telegram-inbox: 200` `/api/jobs/notify: 200`
- ประวัติการรัน: GraphQL dataset `workersInvocationsScheduled` (ตัวกรอง `scriptName` ของ dataset นี้คืนค่าว่าง ให้กรองชื่อเองหลังดึง)

## ตั้ง Telegram (ทดสอบกับบอทและกลุ่มทดสอบก่อน)

1. สร้างบอททดสอบกับ @BotFather และกลุ่มทดสอบที่มีแค่เจ้าของ เพิ่มบอทเข้ากลุ่ม (ถ้าใช้หัวข้อ เปิด Topics แล้วสร้างหัวข้อ)
2. หา chat id ของกลุ่มทดสอบ: ส่งข้อความในกลุ่ม แล้วเปิด `https://api.telegram.org/bot<token>/getUpdates` ในเบราว์เซอร์ของตัวเอง
3. ตั้งค่าบน worker (พิมพ์ค่าตอนถาม ไม่ใส่ในคำสั่ง): `npx wrangler secret put TELEGRAM_BOT_TOKEN --name lottery789` และ `TELEGRAM_CHAT_ID`
   (ถ้าใช้หัวข้อ: `TELEGRAM_TOPIC_EVIDENCE` `TELEGRAM_TOPIC_DAILY_SUMMARY`)
4. ทดสอบ: ลูกค้าแนบหลักฐานในบิลทดสอบ → ภายใน 1–2 นาทีต้องมีข้อความในกลุ่มทดสอบ กดปุ่มยืนยัน → นาทีถัดไป telegram-inbox ต้องรายงาน `verified: 1`
5. ผ่านแล้วเปลี่ยน `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` เป็นของกลุ่มจริงด้วยคำสั่งเดิม (ค่าใหม่ทับค่าเดิม)
   ถ้าใช้บอทเดิมของ Render: Render ถูก Suspend แล้วจึงไม่มีตัวแย่งอ่านคิวปุ่ม แต่ token เคยถูกวางในแชท ควรออก token ใหม่ (BotFather → /revoke)

## ห้ามใช้ .env กับ worker ในเครื่อง

`wrangler dev`/`cf:preview:d1` อ่าน `.env` ถ้าไม่มี `.dev.vars` · `.env` ของเครื่องพัฒนามี token Telegram จริง
เคยส่งสรุปรายวันจากข้อมูลจำลองเข้ากลุ่มจริงหนึ่งข้อความ (2026-11-30) ต้องมี `.dev.vars` (คัดจาก `.dev.vars.example`) เสมอ
integration test ลบตัวแปร `TELEGRAM_*` ทุกตัวก่อนรัน (`src/test/setup.ts`)


- ย้อนกลับไปใช้ Render: `npx wrangler rollback <version เดิมที่สคริปต์พิมพ์ไว้> --name lottery789`
  ข้อมูลที่เขียนบน D1 หลังสลับจะไม่อยู่บน Render ย้อนเฉพาะเมื่อจำเป็นจริง
- ห้ามลบฐานบน Render จนกว่าใช้ D1 ไปสักระยะและสำรอง D1 แล้ว (D1 Time Travel เก็บย้อนหลัง 30 วันบน Workers Paid)
- เทียบซ้ำได้ทุกเมื่อ (อ่านอย่างเดียวทั้งสองฝั่ง): สำเนาที่ migrate แล้วกับ D1 จริง
  `PARITY_SOURCE_URL=<lottery_cutover> PARITY_TARGET_D1=remote npx tsx scripts/verify-parity.ts`

## ขนาด worker

bundle ของ D1 (2026-11-30, env d1-production): 14,882 KiB ไม่บีบอัด / 3,380 KiB gzip · ขีดจำกัดของ Cloudflare ตั้งแต่ ก.ย. 2569 คือ 64 MiB
ไม่บีบอัด ทุกแผน (เลิกนับขนาด gzip แล้ว) · ตรวจเองด้วย `npx wrangler deploy --env d1-production --dry-run --outdir .wrangler/size`
