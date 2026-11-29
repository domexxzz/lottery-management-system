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
let nodeClient: PrismaClient | undefined;

type CloudflareContext = {
  env?: { HYPERDRIVE?: { connectionString?: string } };
  ctx?: object;
};

/**
 * OpenNext ใส่ bindings ของ Workers ไว้ใน context กลางก่อนเรียก handler ของแต่ละ request
 * จึงอ่าน connection string ของ Hyperdrive ได้โดยไม่ต้องเก็บรหัสฐานข้อมูลเป็น Worker secret ซ้ำ
 */
function cloudflareContext(): CloudflareContext | undefined {
  const contextSymbol = Symbol.for("__cloudflare-context__");
  const workerGlobal = globalThis as typeof globalThis & Record<symbol, CloudflareContext | undefined>;
  return workerGlobal[contextSymbol];
}

/*
 * ทำไมบน Workers ต้องสร้าง client ใหม่ทุก request
 *
 * Workers ผูก socket ไว้กับ request ที่เปิดมัน ถ้า request ถัดไปหยิบ socket เดิม
 * จาก pool มาใช้ runtime จะโยน "Cannot perform I/O on behalf of a different request"
 * แล้ว request นั้นถูกยกเลิกทั้งอัน ส่วน request หลังจากนั้นสำเร็จเพราะ pool
 * เปิด socket ใหม่ให้ อาการจึงออกมาเป็น "ค้างหนึ่งครั้งแล้วหายเอง" ซึ่งหาต้นเหตุยาก
 * และโผล่เฉพาะตอนมีคนใช้งานจริง ไม่โผล่ตอนกดทดสอบทีละครั้ง
 *
 * กันสองชั้น
 *   1. WeakMap ผูก client กับ ExecutionContext ของ request จึงไม่ข้าม request
 *      ใช้ WeakMap เพื่อให้ client ถูกเก็บกวาดพร้อม request ไม่ต้องปิดเอง
 *   2. maxUses = 1 บอก pg ให้ทิ้ง connection หลังใช้ครั้งเดียว เผื่อชั้นแรกพลาด
 *      socket จึงไม่มีทางถูกใช้ซ้ำข้าม request แม้ client จะหลงไปถูกแชร์
 *
 * Node (dev, test, Docker) ยังใช้ client ตัวเดียวร่วมกันเหมือนเดิม เพราะที่นั่น
 * socket ไม่ผูกกับ request และการสร้าง pool ใหม่ทุก request จะเปลืองเปล่า ๆ
 */
const clientsByRequest = new WeakMap<object, PrismaClient>();

function createClient(connectionString: string, perRequest: boolean): PrismaClient {
  const schema = new URL(connectionString).searchParams.get("schema") ?? undefined;

  return new PrismaClient({
    // Prisma 7 driver adapters do not infer `?schema=` from the connection URL.
    // Passing it explicitly keeps development and integration-test schemas isolated.
    adapter: new PrismaPg(
      perRequest ? { connectionString, maxUses: 1, idleTimeoutMillis: 1 } : { connectionString },
      schema ? { schema } : undefined,
    ),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

function currentClient(): PrismaClient {
  const context = cloudflareContext();
  const hyperdriveUrl = context?.env?.HYPERDRIVE?.connectionString;

  if (context && hyperdriveUrl) {
    // ถ้าไม่มี ExecutionContext ให้ผูก (บาง path ของ OpenNext) ใช้ตัว context เองเป็นกุญแจ
    // ซึ่งแย่ที่สุดก็เท่ากับ cache ต่อ invocation ไม่ใช่ตลอดอายุ isolate
    const key = context.ctx ?? context;
    const cached = clientsByRequest.get(key);
    if (cached) return cached;
    const client = createClient(hyperdriveUrl, true);
    clientsByRequest.set(key, client);
    return client;
  }

  if (nodeClient) return nodeClient;

  const cachedClientIsCurrent =
    globalForPrisma.prisma !== undefined
    && globalForPrisma.prismaSchemaVersion === PRISMA_SCHEMA_VERSION;

  if (cachedClientIsCurrent) {
    nodeClient = globalForPrisma.prisma!;
    return nodeClient;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    // ตรวจตั้งแต่ตอนสร้าง client เพื่อให้ล้มตั้งแต่ startup ไม่ใช่ตอน query แรก (LOT-60)
    throw new Error("ไม่ได้ตั้งค่า DATABASE_URL — ดูตัวอย่างใน .env.example");
  }

  const client = createClient(connectionString, false);
  nodeClient = client;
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
