<#
.SYNOPSIS
  ก๊อปฐานข้อมูล production (Render) ลงมาที่ Postgres ในเครื่อง

.DESCRIPTION
  ใช้ pg_dump/pg_restore จากในคอนเทนเนอร์ postgres:17-alpine ที่ docker compose
  รันอยู่แล้ว จึงไม่ต้องติดตั้ง Postgres client tools บนเครื่อง และได้เวอร์ชัน
  ที่ตรงกับปลายทางเสมอ

  ข้อควรรู้ก่อนรัน
    - ข้อมูลจริงมีชื่อลูกค้า ยอดเงิน และหลักฐานการซื้อ การ clone ลงเครื่อง
      คือการเอาข้อมูลจริงออกจากเซิร์ฟเวอร์มาไว้บนโน้ตบุ๊ก ควรลบเมื่อใช้เสร็จ
    - สคริปต์นี้ "เขียนทับ" schema public ของฐานข้อมูลในเครื่องทั้งหมด
      งานที่ทำค้างไว้ใน dev จะหายไป จึงถามยืนยันก่อนเสมอ
    - ไม่แตะฝั่ง production เลย อ่านอย่างเดียว (pg_dump)
    - schema integration_test ไม่ถูกแตะ เทสจึงยังรันได้ตามปกติ

.PARAMETER SourceUrl
  connection string ของ Render เช่น postgresql://user:pass@host/db
  ถ้าไม่ใส่ จะอ่านจากตัวแปรแวดล้อม RENDER_DATABASE_URL
  อย่าพิมพ์ลงแชทหรือ commit ลง git — ใส่ไว้ใน .env แล้วเรียกแบบไม่ส่งพารามิเตอร์

.EXAMPLE
  $env:RENDER_DATABASE_URL = "postgresql://..."   # หรือใส่ไว้ใน .env
  .\scripts\clone-production-db.ps1

.EXAMPLE
  .\scripts\clone-production-db.ps1 -DumpOnly     # เอาแค่ไฟล์ dump ไม่เขียนทับเครื่อง
#>

[CmdletBinding()]
param(
  [string] $SourceUrl,
  [string] $Container = "lottery-postgres",
  [string] $LocalUrl = "postgresql://lottery:lottery_dev_only@127.0.0.1:5432/lottery",
  [switch] $DumpOnly,
  [switch] $Force
)

$ErrorActionPreference = "Stop"

function Read-EnvValue([string] $name) {
  $envFile = Join-Path $PSScriptRoot "..\.env"
  if (-not (Test-Path $envFile)) { return $null }
  foreach ($line in Get-Content $envFile) {
    if ($line -match "^\s*$([regex]::Escape($name))\s*=\s*(.+?)\s*$") {
      return $matches[1].Trim('"').Trim("'")
    }
  }
  return $null
}

if (-not $SourceUrl) { $SourceUrl = $env:RENDER_DATABASE_URL }
if (-not $SourceUrl) { $SourceUrl = Read-EnvValue "RENDER_DATABASE_URL" }
if (-not $SourceUrl) {
  throw "ไม่พบ connection string ของ production — ใส่ RENDER_DATABASE_URL ใน .env หรือส่ง -SourceUrl"
}

# ไม่พิมพ์ connection string ออกหน้าจอ เพราะมีรหัสผ่านอยู่ข้างใน แสดงแค่ host
$sourceHost = ([uri] $SourceUrl).Host
Write-Host "ต้นทาง  : $sourceHost" -ForegroundColor Cyan
Write-Host "ปลายทาง : คอนเทนเนอร์ $Container (schema public)" -ForegroundColor Cyan

docker inspect $Container *> $null
if ($LASTEXITCODE -ne 0) {
  throw "ไม่พบคอนเทนเนอร์ $Container — รัน npm run db:up ก่อน"
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$dumpName = "render-$stamp.dump"
$dumpInContainer = "/tmp/$dumpName"

Write-Host "`n[1/3] ดึงข้อมูลจาก production (อ่านอย่างเดียว)..." -ForegroundColor Yellow
# -Fc = custom format บีบอัดในตัวและ restore แบบเลือกได้
# --no-owner --no-privileges = ไม่พก role ของ Render มา เพราะเครื่องนี้ไม่มี role เหล่านั้น
docker exec $Container pg_dump --dbname=$SourceUrl --format=custom --no-owner --no-privileges --file=$dumpInContainer
if ($LASTEXITCODE -ne 0) { throw "pg_dump ล้มเหลว" }

$localDump = Join-Path (Join-Path $PSScriptRoot "..") $dumpName
docker cp "${Container}:${dumpInContainer}" $localDump | Out-Null
$sizeMb = [math]::Round((Get-Item $localDump).Length / 1MB, 2)
Write-Host "      ได้ไฟล์ $dumpName ($sizeMb MB)" -ForegroundColor Green

if ($DumpOnly) {
  Write-Host "`nโหมด -DumpOnly จบแค่นี้ ไม่ได้เขียนทับฐานข้อมูลในเครื่อง" -ForegroundColor Green
  Write-Host "ไฟล์อยู่ที่ $localDump — ลบทิ้งเมื่อใช้เสร็จ เพราะมีข้อมูลลูกค้าจริง" -ForegroundColor Yellow
  exit 0
}

if (-not $Force) {
  Write-Host "`nขั้นต่อไปจะลบ schema public ในเครื่องทิ้งแล้วเขียนทับด้วยข้อมูล production" -ForegroundColor Red
  Write-Host "งานที่ทำค้างไว้ใน dev จะหายทั้งหมด (schema integration_test ไม่ถูกแตะ)" -ForegroundColor Red
  $answer = Read-Host "พิมพ์ yes เพื่อยืนยัน"
  if ($answer -ne "yes") {
    Write-Host "ยกเลิก — ไฟล์ dump ยังอยู่ที่ $localDump" -ForegroundColor Yellow
    exit 1
  }
}

Write-Host "`n[2/3] ล้าง schema public ในเครื่อง..." -ForegroundColor Yellow
docker exec $Container psql --dbname=$LocalUrl -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"
if ($LASTEXITCODE -ne 0) { throw "ล้าง schema ไม่สำเร็จ" }

Write-Host "`n[3/3] เขียนข้อมูลลงเครื่อง..." -ForegroundColor Yellow
# --no-owner กับ --role ไม่ต้องใช้ เพราะ dump ไม่ได้พก owner มาแล้ว
docker exec $Container pg_restore --dbname=$LocalUrl --no-owner --no-privileges --schema=public $dumpInContainer
if ($LASTEXITCODE -ne 0) {
  Write-Host "pg_restore คืนค่าไม่เป็นศูนย์ — มักเป็นคำเตือนเรื่อง extension ที่ไม่มีสิทธิ์สร้าง" -ForegroundColor Yellow
  Write-Host "ตรวจจำนวนแถวด้านล่างก่อนสรุปว่าล้มเหลว" -ForegroundColor Yellow
}

Write-Host "`nตรวจผล:" -ForegroundColor Cyan
docker exec $Container psql --dbname=$LocalUrl -t -c @"
SELECT 'bills: ' || (SELECT COUNT(*) FROM public.bills)
     || ' | draws: ' || (SELECT COUNT(*) FROM public.draws)
     || ' | agents: ' || (SELECT COUNT(*) FROM public.agents)
     || ' | users: ' || (SELECT COUNT(*) FROM public.users)
     || ' | settlements: ' || (SELECT COUNT(*) FROM public.settlements);
"@

docker exec $Container rm -f $dumpInContainer

Write-Host "`nเสร็จแล้ว" -ForegroundColor Green
Write-Host "ขั้นต่อไป: npx prisma migrate deploy  (เผื่อ production ยังไม่ได้รัน migration ล่าสุด)" -ForegroundColor Cyan
Write-Host "ไฟล์ dump อยู่ที่ $localDump — ลบทิ้งเมื่อใช้เสร็จ เพราะมีข้อมูลลูกค้าจริง" -ForegroundColor Yellow
