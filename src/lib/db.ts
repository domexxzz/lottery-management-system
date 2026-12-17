import { PrismaD1 } from "@prisma/adapter-d1";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { createD1Adapter } from "@/lib/d1/prisma-adapter";
import { SQL_DIALECT } from "@/lib/sql-dialect";
import { isReadOnlyMaintenance, MaintenanceError, PRISMA_CLIENT_WRITE_METHODS, PRISMA_WRITE_METHODS } from "@/lib/maintenance";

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
const PRISMA_SCHEMA_VERSION = 5;
const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaSchemaVersion?: number;
};
let nodeClient: PrismaClient | undefined;

type CloudflareContext = {
  env?: { HYPERDRIVE?: { connectionString?: string }; DB?: object };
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

  const client = new PrismaClient({
    // Prisma 7 driver adapters do not infer `?schema=` from the connection URL.
    // Passing it explicitly keeps development and integration-test schemas isolated.
    adapter: new PrismaPg(
      singleUseSockets ? { connectionString, maxUses: 1, idleTimeoutMillis: 1 } : { connectionString },
      schema ? { schema } : undefined,
    ),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
  // client ที่ค้างจาก build ของ D1 (sqlite) ต่อ Postgres ไม่ได้ ล้มทันทีพร้อมบอกวิธีแก้ ไม่ใช่ error แปลก ๆ ตอน query แรก
  if (providerOf(client) !== "postgresql") {
    throw new Error(`@prisma/client ถูก generate เป็น ${providerOf(client)} แต่ SQL_DIALECT=postgres — รัน prisma generate ใหม่ (build ของ D1 อาจค้าง)`);
  }
  return client;
}

/*
 * D1 (SQL_DIALECT=sqlite) — Phase 5
 *
 * client ต้อง generate จาก prisma/d1/schema.prisma (provider sqlite) ใช้ client ของ Postgres กับ D1 ไม่ได้
 *   - build ของ Workers สำหรับ D1 (npm run cf:build:d1) generate client ของ D1 ลง @prisma/client
 *     bundle จึงมี client ชุดเดียว
 *   - บนเครื่องพัฒนา @prisma/client เป็นของ Postgres เทสที่รันบน D1 ใช้ client แยกที่ npm run d1:schema
 *     สร้างไว้ใน node_modules/.prisma-d1 (โหลดตอนรันเท่านั้น bundler จึงไม่ดึงเข้า build)
 * สอง client ใช้ @prisma/client-runtime-utils ร่วมกัน error class (instanceof) และ Prisma.sql จึงใช้ข้ามกันได้
 * ชนิดของ model ตรงกันเพราะ schema สองฐานเหมือนกันทุกชนิด (ตรวจโดย scripts/d1/build-schema.ts)
 */
type PrismaClientClass = typeof PrismaClient;
const d1Clients = new WeakMap<object, PrismaClient>();
let d1ClientClass: PrismaClientClass | undefined;

/** provider ที่ client ถูก generate มา ("postgresql" หรือ "sqlite") */
function providerOf(client: PrismaClient): string {
  return String((client as unknown as { _activeProvider?: string })._activeProvider);
}

function loadD1ClientClass(): PrismaClientClass {
  if (d1ClientClass) return d1ClientClass;
  // build ของ D1: @prisma/client คือ client ของ sqlite อยู่แล้ว (Prisma ปฏิเสธ adapter ของ sqlite
  // ตั้งแต่ตอนสร้างถ้า client เป็นของ Postgres "is not compatible with the provider")
  try {
    const probe = new PrismaClient({ adapter: new PrismaD1({} as never) });
    if (providerOf(probe) === "sqlite") return (d1ClientClass = PrismaClient);
  } catch (error) {
    if (!/not compatible with the provider/.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  const nodeModule = typeof process !== "undefined" ? process.getBuiltinModule?.("node:module") : undefined;
  if (!nodeModule) {
    throw new Error("SQL_DIALECT=sqlite แต่ @prisma/client เป็นของ Postgres — build ของ Workers ต้องใช้ npm run cf:build:d1");
  }
  const load = nodeModule.createRequire(`${process.cwd()}/`);
  try {
    d1ClientClass = (load("./node_modules/.prisma-d1/client") as { PrismaClient: PrismaClientClass }).PrismaClient;
  } catch (error) {
    throw new Error("SQL_DIALECT=sqlite แต่ยังไม่มี client ของ D1 — รัน npm run d1:schema ก่อน", { cause: error });
  }
  return d1ClientClass;
}

function currentD1Client(): PrismaClient {
  const binding = cloudflareContext()?.env?.DB;
  if (!binding) throw new Error("SQL_DIALECT=sqlite แต่ไม่พบ D1 binding ชื่อ DB ใน Cloudflare context");
  const cached = d1Clients.get(binding);
  if (cached) return cached;
  const ClientClass = loadD1ClientClass();
  const client = new ClientClass({
    adapter: createD1Adapter(binding),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
  if (providerOf(client) !== "sqlite") throw new Error(`client ของ D1 ต้องเป็น sqlite ได้ ${providerOf(client)}`);
  d1Clients.set(binding, client);
  return client;
}

function currentClient(): PrismaClient {
  if (SQL_DIALECT === "sqlite") return currentD1Client();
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

/*
 * บันทึก SQL ดิบลงไฟล์เมื่อ CAPTURE_SQL_PATH ถูกตั้ง (ใช้ตอนทดสอบเท่านั้น)
 *
 * ทำไมต้องดักตอนรัน ไม่ใช่อ่านจากซอร์ส
 *   คิวรีดิบในโปรเจกต์นี้ประกอบจากชิ้นส่วน เช่น ${table("bills")} และ
 *   ${billWhere(actor, draws)} การอ่านจากซอร์สจึงได้ข้อความที่ยังไม่ใช่ SQL
 *   จริง ประโยคที่ฐานข้อมูลได้รับจริงมีแค่ตอนรัน
 *
 * ใช้คู่กับ scripts/check-sqlite-dialect.ts ซึ่งเอาประโยคที่บันทึกไว้ไปลอง
 * prepare บน SQLite เพื่อหาไวยากรณ์และฟังก์ชันที่ D1 ไม่มี
 */
const RAW_METHODS = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);

type RawSql = { sql: string; values: unknown[] };

/** ชิ้นส่วน SQL ที่ประกอบไว้แล้ว เช่นผลของ Prisma.sql หรือ Prisma.raw */
function composedSql(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { sql?: unknown };
  return typeof candidate.sql === "string" ? candidate.sql : null;
}

function statementOf(args: unknown[]): RawSql | null {
  const [first, ...rest] = args;
  if (typeof first === "string") return { sql: first, values: rest };
  if (Array.isArray(first)) {
    /*
     * รูปแบบ tagged template: prisma.$queryRaw`...${value}...`
     *
     * ค่าที่แทรกมีสองชนิดที่ต่างกันโดยสิ้นเชิง ค่าปกติกลายเป็นพารามิเตอร์
     * แต่ชิ้นส่วนที่สร้างด้วย Prisma.raw (เช่นชื่อตารางจาก table()) ถูกต่อ
     * เป็นข้อความ ถ้านับเป็นพารามิเตอร์ทั้งหมด ประโยคที่บันทึกจะกลายเป็น
     * FROM ? ซึ่งไม่ใช่ SQL ที่ฐานข้อมูลได้รับและทำให้ตัวตรวจรายงานผิด
     */
    const parts: string[] = [];
    const values: unknown[] = [];
    first.forEach((text, index) => {
      parts.push(String(text));
      if (index >= rest.length) return;
      const fragment = composedSql(rest[index]);
      if (fragment === null) {
        parts.push("?");
        values.push(rest[index]);
      } else {
        parts.push(fragment);
      }
    });
    return { sql: parts.join(""), values };
  }
  const composed = composedSql(first);
  if (composed !== null) {
    return { sql: composed, values: (first as { values?: unknown[] }).values ?? [] };
  }
  return null;
}

/**
 * ใครเขียนประโยคนี้: โค้ดแอป หรือโค้ดเทสที่ยิง SQL เอง (เช่นตัวช่วย fingerprint หรือ trigger
 * จำลองความล้มเหลว ซึ่งเป็น SQL ของ Postgres โดยเจตนาและไม่มีวันรันบน D1)
 *
 * ดูจาก frame แรกของ stack ที่อยู่นอกไฟล์นี้และนอก node_modules คือจุดที่เรียก $queryRaw
 * จริง ไม่ใช่ดูว่า stack มีไฟล์เทสไหม เพราะโค้ดแอปที่เทสเรียกก็มีไฟล์เทสอยู่ใน stack เสมอ
 */
function sqlOrigin(): "app" | "test" {
  const frames = (new Error().stack ?? "").split("\n").slice(1).map((line) => line.replaceAll("\\", "/"));
  const caller = frames.find((line) => !line.includes("/src/lib/db.ts") && !line.includes("/node_modules/") && !line.includes("node:"));
  return caller && /\.test\.ts|\/src\/test\//.test(caller) ? "test" : "app";
}

function recordSql(method: string, args: unknown[]): void {
  const path = process.env.CAPTURE_SQL_PATH;
  if (!path) return;
  const statement = statementOf(args);
  if (!statement) return;
  try {
    // require แบบ dynamic เพื่อไม่ให้ bundle ของ Workers ต้องมี node:fs
    const { appendFileSync } = require("node:fs") as typeof import("node:fs");
    appendFileSync(path, `${JSON.stringify({ method, sql: statement.sql, count: statement.values.length, origin: sqlOrigin() })}
`, "utf8");
  } catch {
    // การบันทึกล้มเหลวต้องไม่ทำให้คิวรีล้ม เพราะนี่เป็นเครื่องมือตรวจ ไม่ใช่ฟีเจอร์
  }
}

/** model ของ Prisma (prisma.bill ฯลฯ) ที่อ่านได้อย่างเดียว เมธอดเขียนคืน MaintenanceError */
function readOnlyDelegate(delegate: object): object {
  return new Proxy(delegate, {
    get(target, method, receiver) {
      if (typeof method === "string" && PRISMA_WRITE_METHODS.has(method)) return () => Promise.reject(new MaintenanceError());
      return Reflect.get(target, method, receiver) as unknown;
    },
  });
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
    if (isReadOnlyMaintenance() && typeof property === "string") {
      // โหมดปิดปรับปรุง: บล็อกการเขียนที่ชั้นนี้ ทุกเส้นทางที่เขียนผ่าน Prisma จึงหยุดหมด (ดู maintenance.ts)
      if (PRISMA_CLIENT_WRITE_METHODS.has(property)) return () => Promise.reject(new MaintenanceError());
      if (value !== null && typeof value === "object" && !property.startsWith("$")) return readOnlyDelegate(value);
    }
    if (typeof value !== "function") return value;
    const method = value.bind(client) as (...args: unknown[]) => unknown;
    if (!process.env.CAPTURE_SQL_PATH || typeof property !== "string") return method;
    if (property === "$transaction") return capturingTransaction(method);
    if (!RAW_METHODS.has(property)) return method;
    return (...args: unknown[]) => {
      recordSql(property, args);
      return method(...args);
    };
  },
});

/*
 * ดักคิวรีดิบที่ยิงผ่าน tx ภายใน prisma.$transaction(async (tx) => ...) ด้วย
 *
 * tx เป็น client ที่ Prisma สร้างให้ ไม่ได้ผ่าน Proxy ด้านบน ถ้าไม่ห่อตรงนี้
 * คิวรีดิบทุกประโยคในธุรกรรม (เช่น reserveNumbers, releaseNumbers) จะไม่ถูกบันทึก
 * และด่าน check-sqlite-dialect จะรายงานว่าผ่านทั้งที่ไม่ได้ตรวจเลย
 * ทำงานเฉพาะตอน CAPTURE_SQL_PATH ถูกตั้ง ไม่แตะเส้นทางปกติ
 */
function capturingTransaction(method: (...args: unknown[]) => unknown) {
  return (first: unknown, ...rest: unknown[]) => {
    if (typeof first !== "function") return method(first, ...rest);
    const callback = first as (tx: object) => unknown;
    return method((tx: object) => callback(capturingClient(tx)), ...rest);
  };
}

function capturingClient<T extends object>(tx: T): T {
  return new Proxy(tx, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function" || typeof property !== "string" || !RAW_METHODS.has(property)) return value;
      const method = value.bind(target) as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        recordSql(property, args);
        return method(...args);
      };
    },
  });
}

/**
 * Schema ที่ client ตัวนี้ทำงานอยู่
 *
 * Prisma แปลชื่อตารางให้เองเฉพาะคิวรีที่ผ่าน query builder
 * แต่ $queryRaw ส่ง SQL ดิบไปตรง ๆ จึงไม่ได้ schema ติดไปด้วย
 * ถ้าไม่ระบุ ตารางจะถูกมองหาใน search_path ซึ่งชี้ไป public
 * ทำให้ integration test ที่รันใน schema แยกไปอ่านฐาน development แทนโดยเงียบ ๆ
 */
export function databaseSchema(): string {
  // D1/SQLite: "main" คือชื่อฐานหลักของ SQLite "main"."bills" จึงใช้ได้ ตัวช่วย table() ทุกตัวไม่ต้องแก้
  if (SQL_DIALECT === "sqlite") return "main";
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return "public";
  return new URL(connectionString).searchParams.get("schema") ?? "public";
}
