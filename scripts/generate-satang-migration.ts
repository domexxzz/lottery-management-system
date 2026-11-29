import { MONEY_COLUMNS, multiplierFor } from "@/lib/money-columns";

/**
 * สร้าง SQL ที่แปลงคอลัมน์เงินและอัตราเป็นจำนวนเต็ม
 *
 * ทำไมต้องสร้างจากโค้ด ไม่เขียนมือ
 *   มี 31 คอลัมน์ใน 11 ตาราง แต่ละตัวมีตัวคูณไม่เหมือนกัน (เงินคูณ 100
 *   อัตราคูณ 10000) การเขียนมือ 31 บรรทัดคือ 31 โอกาสที่จะใช้ตัวคูณผิด
 *   ซึ่งทำให้ตัวเลขเพี้ยนไปร้อยเท่าแบบที่ตรวจตาไม่เห็น
 *
 *   สร้างจาก MONEY_COLUMNS ซึ่งมีเทสเทียบกับ schema อยู่ จึงไม่มีคอลัมน์หลุด
 *
 * ยังไม่เอาไปใส่โฟลเดอร์ migrations จริง เพราะการแปลงชนิดคอลัมน์ทำให้
 * generated client เปลี่ยนชนิด แล้วโค้ดที่ยังใช้ Decimal จะคอมไพล์ไม่ผ่าน
 * ทั้งหมด ต้องแปลงโค้ดให้เสร็จก่อน แล้วจึงใส่ migration นี้พร้อมกัน
 *
 * วิธีใช้: npm run satang:sql > prisma/satang-migration.sql
 */

const lines: string[] = [];

lines.push("-- แปลงคอลัมน์เงินและอัตราเป็นจำนวนเต็ม");
lines.push("-- สร้างโดย scripts/generate-satang-migration.ts ห้ามแก้ด้วยมือ");
lines.push("--");
lines.push("-- เงิน  numeric(18,2) -> bigint  หน่วยสตางค์ (คูณ 100)");
lines.push("-- อัตรา numeric(x,4)  -> bigint  หน่วยหนึ่งในหมื่น (คูณ 10000)");
lines.push("--");
lines.push("-- USING คูณแล้วปัดก่อนแปลง เพราะ numeric คูณจำนวนเต็มยังเป็น numeric");
lines.push("-- ที่อาจมีทศนิยมหลงเหลือจากการคำนวณ ROUND จึงรับประกันว่าลงตัวพอดี");
lines.push("-- ค่าที่ปัดแล้วไม่ตรงกับค่าเดิมคูณตัวคูณ แปลว่าข้อมูลมีปัญหา ต้องหยุด");
lines.push("-- ด่านนั้นอยู่ใน npm run verify:satang ซึ่งต้องรันก่อนเสมอ");
lines.push("");

const byTable = new Map<string, typeof MONEY_COLUMNS[number][]>();
for (const column of MONEY_COLUMNS) {
  byTable.set(column.table, [...(byTable.get(column.table) ?? []), column]);
}

for (const [table, columns] of byTable) {
  lines.push(`-- ${table} (${columns.length} คอลัมน์)`);
  // รวมทุกคอลัมน์ของตารางเดียวกันไว้ใน ALTER TABLE เดียว Postgres จะเขียนตารางใหม่
  // รอบเดียวแทนรอบละคอลัมน์ ซึ่งบนตารางหลายแสนแถวคือความต่างที่วัดได้
  const alters = columns.map((column) => {
    const multiplier = multiplierFor(column);
    const reference = `"${column.column}"`;
    return `  ALTER COLUMN ${reference} TYPE bigint USING ROUND(${reference} * ${multiplier})::bigint`;
  });
  lines.push(`ALTER TABLE "${table}"`);
  lines.push(`${alters.join(",\n")};`);
  lines.push("");
}

lines.push("-- ย้อนกลับ (เก็บไว้เผื่อต้องถอย ไม่ได้อยู่ใน migration)");
lines.push("--");
for (const [table, columns] of byTable) {
  const alters = columns.map((column) => {
    const multiplier = multiplierFor(column);
    const scale = column.scale;
    return `--   ALTER COLUMN "${column.column}" TYPE numeric(18,${scale}) USING ("${column.column}"::numeric / ${multiplier})`;
  });
  lines.push(`-- ALTER TABLE "${table}"`);
  lines.push(`${alters.join(",\n")};`);
}

console.log(lines.join("\n"));
