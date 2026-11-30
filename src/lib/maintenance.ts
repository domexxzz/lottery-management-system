import { AppError } from "@/lib/errors";

/**
 * โหมดปิดปรับปรุงแบบอ่านได้อย่างเดียว (MAINTENANCE_READ_ONLY=1) — ใช้ตอนย้ายข้อมูลจาก Postgres ไป D1
 *
 * ทำไมต้องมี
 *   ระหว่างคัดลอกข้อมูลจากต้นทาง ถ้ามีคนยืนยันบิลหรือบันทึกอะไรเพิ่ม แถวนั้นจะไม่อยู่ในสำเนา
 *   แล้วหายไปเมื่อสลับไปใช้ฐานใหม่ (เงินของลูกค้าหาย) โหมดนี้ปิดการเขียนทุกทางที่ชั้นฐานข้อมูล
 *   ไม่ใช่แค่ซ่อนปุ่ม ผู้ใช้ยังเปิดดูทุกหน้าได้ ส่วนการบันทึกได้ข้อความว่าปิดปรับปรุง
 *
 * จุดที่บังคับ: db.ts (ทุกเมธอดเขียนของ Prisma และ $executeRaw/$transaction) และ runBatch (batch.ts)
 * ตั้งที่ vars ของ worker แล้ว deploy ปิดด้วยการลบค่าแล้ว deploy ใหม่ อ่านค่าทุกครั้งที่ใช้ ไม่ cache
 */
export class MaintenanceError extends AppError {
  constructor() {
    super("ระบบกำลังปิดปรับปรุงชั่วคราว ดูข้อมูลได้ตามปกติ แต่ยังบันทึกหรือแก้ไขไม่ได้ กรุณาลองใหม่ภายหลัง", 503, "MAINTENANCE");
    this.name = "MaintenanceError";
  }
}

export function isReadOnlyMaintenance(): boolean {
  return typeof process !== "undefined" && process.env?.MAINTENANCE_READ_ONLY === "1";
}

export function assertWritable(): void {
  if (isReadOnlyMaintenance()) throw new MaintenanceError();
}

/** เมธอดของ Prisma model ที่เขียนข้อมูล */
export const PRISMA_WRITE_METHODS = new Set([
  "create", "createMany", "createManyAndReturn",
  "update", "updateMany", "updateManyAndReturn", "upsert",
  "delete", "deleteMany",
]);

/** เมธอดระดับ client ที่เขียนได้ ($queryRaw ใช้อ่านเท่านั้นในแอปนี้ batch เขียนผ่าน runBatch ซึ่งตรวจเอง) */
export const PRISMA_CLIENT_WRITE_METHODS = new Set(["$executeRaw", "$executeRawUnsafe", "$transaction"]);
