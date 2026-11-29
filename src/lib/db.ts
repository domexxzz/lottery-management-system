import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

// เพิ่มเลขนี้ทุกครั้งที่ schema เปลี่ยน เพื่อให้ next dev ทิ้ง Prisma Client
// ที่ cache ไว้จาก generated client รุ่นก่อนหน้า
/*
 * หมายเหตุสำหรับคนที่แก้ schema
 *
 * ค่านี้สร้าง PrismaClient ตัวใหม่เมื่อเปลี่ยน แต่ช่วยได้เฉพาะกรณีที่ client
 * ที่ generate ไว้บนดิสก์ถูกต้องแล้ว ถ้า dev server รันค้างอยู่ตั้งแต่ก่อน
 * prisma generate มันจะถือโมดูลเก่าในหน่วยความจำ แล้วพ่น
 * PrismaClientValidationError ว่าไม่รู้จักฟิลด์ใหม่ ซึ่งอ่านแล้วเหมือนโค้ดผิด
 *
 * กรณีนั้นต้องรีสตาร์ต dev server สถานเดียว package.json จึงมี predev
 * ที่สั่ง prisma generate ให้ทุกครั้งก่อนเริ่ม เพื่อไม่ให้เกิดซ้ำ
 */
const PRISMA_SCHEMA_VERSION = 4;
const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaSchemaVersion?: number;
};
let runtimeClient: PrismaClient | undefined;

type CloudflareHyperdriveContext = {
  env?: { HYPERDRIVE?: { connectionString?: string } };
};

/**
 * OpenNext ใส่ bindings ของ Workers ไว้ใน context กลางก่อนโหลด Next server bundle
 * จึงอ่าน connection string ของ Hyperdrive ได้โดยไม่ต้องเก็บรหัสฐานข้อมูลเป็น Worker secret ซ้ำ
 */
function cloudflareHyperdriveUrl(): string | undefined {
  const contextSymbol = Symbol.for("__cloudflare-context__");
  const workerGlobal = globalThis as typeof globalThis & Record<symbol, CloudflareHyperdriveContext | undefined>;
  return workerGlobal[contextSymbol]?.env?.HYPERDRIVE?.connectionString;
}

function createClient(): PrismaClient {
  const connectionString = cloudflareHyperdriveUrl() ?? process.env.DATABASE_URL;
  if (!connectionString) {
    // ตรวจตั้งแต่ตอนสร้าง client เพื่อให้ล้มตั้งแต่ startup ไม่ใช่ตอน query แรก (LOT-60)
    throw new Error("ไม่ได้ตั้งค่า DATABASE_URL — ดูตัวอย่างใน .env.example");
  }

  const schema = new URL(connectionString).searchParams.get("schema") ?? undefined;

  return new PrismaClient({
    // Prisma 7 driver adapters do not infer `?schema=` from the connection URL.
    // Passing it explicitly keeps development and integration-test schemas isolated.
    adapter: new PrismaPg({ connectionString }, schema ? { schema } : undefined),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

function currentClient(): PrismaClient {
  if (runtimeClient) return runtimeClient;

  const cachedClientIsCurrent =
    globalForPrisma.prisma !== undefined
    && globalForPrisma.prismaSchemaVersion === PRISMA_SCHEMA_VERSION;

  if (cachedClientIsCurrent) {
    runtimeClient = globalForPrisma.prisma!;
    return runtimeClient;
  }

  const client = createClient();
  runtimeClient = client;
  if (process.env.NODE_ENV !== "production") {
    if (globalForPrisma.prisma) void globalForPrisma.prisma.$disconnect();
    globalForPrisma.prisma = client;
    globalForPrisma.prismaSchemaVersion = PRISMA_SCHEMA_VERSION;
  }
  return client;
}

/**
 * เลื่อนการสร้าง client ไปจนถึงตอน query แรก ตอนนั้น OpenNext ได้ใส่
 * Hyperdrive binding ลงใน request context แล้ว การสร้าง client ตอน import
 * module จะเกิดเร็วเกินไปและเผลอใช้ DATABASE_URL ตรงจน Worker ค้าง
 */
export const prisma = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = currentClient();
    const value = Reflect.get(client, property, client) as unknown;
    return typeof value === "function" ? value.bind(client) : value;
  },
});

/**
 * Schema ที่ client ตัวนี้ทำงานอยู่
 *
 * Prisma แปลชื่อตารางให้เองเฉพาะคิวรีที่ผ่าน query builder
 * แต่ $queryRaw ส่ง SQL ดิบไปตรง ๆ จึงไม่ได้ schema ติดไปด้วย
 * ถ้าไม่ระบุ ตารางจะถูกมองหาใน search_path ซึ่งชี้ไป public
 * ทำให้ integration test ที่รันใน schema แยกไปอ่านฐาน development แทนโดยเงียบ ๆ
 */
export function databaseSchema(): string {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return "public";
  return new URL(connectionString).searchParams.get("schema") ?? "public";
}
