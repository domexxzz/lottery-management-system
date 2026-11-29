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
 * วิธีกัน
 *   WeakMap ผูก client กับ ExecutionContext ของ request ซึ่งเป็น object ใหม่
 *   ทุกครั้ง pool จึงเกิดและตายไปพร้อม request และ socket ไม่มีทางข้าม request
 *   ใช้ WeakMap เพื่อให้ client ถูกเก็บกวาดพร้อม request ไม่ต้องปิดเอง
 *
 *   ถ้าบาง path ไม่ส่ง ExecutionContext มาให้ ต้องถอยไปผูกกับตัว context เอง
 *   ซึ่งไม่รู้ว่าถูกใช้ซ้ำหรือไม่ เส้นทางนั้นจึงเปิด maxUses = 1 เพิ่มให้ pg
 *   ทิ้ง connection หลังใช้ครั้งเดียว ยอมช้าแลกความถูกต้อง (ดู createClient)
 *
 * Node (dev, test, Docker) ยังใช้ client ตัวเดียวร่วมกันเหมือนเดิม เพราะที่นั่น
 * socket ไม่ผูกกับ request และการสร้าง pool ใหม่ทุก request จะเปลืองเปล่า ๆ
 */
const clientsByRequest = new WeakMap<object, PrismaClient>();

/*
 * singleUseSockets บังคับทิ้ง connection หลังใช้คำสั่งเดียว
 *
 * วัดแล้วว่าหน้าแดชบอร์ดผู้บริหารยิง SQL 19 คำสั่งต่อการเปิดหนึ่งครั้ง โดย
 * 14 คำสั่งอยู่ใน Promise.all เดียว ถ้าเปิดค่านี้ไว้ทุก request คำสั่งพวกนั้น
 * ต้องเปิด connection คนละเส้นและทิ้งทันที บน Hyperdrive ทุกการเปิดมีค่า
 * handshake ของตัวเอง หน้านั้นจะช้าขึ้นเท่ากับค่าหน่วงคูณจำนวนคำสั่ง
 * (วัดบนเครื่องพัฒนาตอนใช้ connection ซ้ำได้: 19 คำสั่งเปิดแค่ 4 เส้น)
 *
 * ไม่จำเป็นเมื่อ client เป็นของ request นั้นคนเดียว เพราะ pool เกิดและตายไป
 * พร้อม request socket จึงไม่มีทางข้าม request อยู่แล้ว เปิดเฉพาะกรณีที่
 * ผูก client ไว้กับ object ที่ไม่แน่ใจว่าเป็นของ request เดียวจริง
 */
function createClient(connectionString: string, singleUseSockets: boolean): PrismaClient {
  const schema = new URL(connectionString).searchParams.get("schema") ?? undefined;

  return new PrismaClient({
    // Prisma 7 driver adapters do not infer `?schema=` from the connection URL.
    // Passing it explicitly keeps development and integration-test schemas isolated.
    adapter: new PrismaPg(
      singleUseSockets ? { connectionString, maxUses: 1, idleTimeoutMillis: 1 } : { connectionString },
      schema ? { schema } : undefined,
    ),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

function currentClient(): PrismaClient {
  const context = cloudflareContext();
  const hyperdriveUrl = context?.env?.HYPERDRIVE?.connectionString;

  if (context && hyperdriveUrl) {
    /*
     * ExecutionContext เป็น object ใหม่ทุก request จึงเป็นกุญแจที่เชื่อถือได้
     * ถ้าบาง path ของ OpenNext ไม่ส่งมาให้ ต้องถอยไปใช้ตัว context เองซึ่ง
     * ไม่รู้ว่าถูกใช้ซ้ำข้าม request หรือไม่ เส้นทางนั้นจึงบังคับทิ้ง socket
     * ทุกคำสั่ง ยอมช้าแลกกับความถูกต้อง ส่วนเส้นทางปกติได้ใช้ connection ซ้ำ
     */
    const requestContext = context.ctx;
    const key = requestContext ?? context;
    const cached = clientsByRequest.get(key);
    if (cached) return cached;
    const client = createClient(hyperdriveUrl, requestContext === undefined);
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
