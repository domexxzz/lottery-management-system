import { PrismaD1 } from "@prisma/adapter-d1";

/**
 * PrismaD1 ที่รับรายการยาวใน IN (...) ได้ไม่จำกัด
 *
 * D1 รับ 100 พารามิเตอร์ต่อคำสั่ง Prisma 7.10 รับมือกับ IN ที่ยาวเกิน (id ของทุกรายการในบิล
 * ทุกบิลในงวด ฯลฯ) ได้ไม่ครบ มีสองอาการที่เจอจริง:
 *   1. คำสั่งที่มี orderBy/take แบ่งก้อนไม่ได้ ล้มด้วย P2029 ทั้งหน้า
 *      (17 ธ.ค. 2569 บิล 99 รายการขึ้นไปบันทึกได้แต่เปิดดูไม่ได้)
 *   2. คำสั่งที่แบ่งก้อนได้ Prisma ใช้ชื่อคอลัมน์จากก้อนแรก แต่ adapter คืนชื่อคอลัมน์ว่าง
 *      เมื่อก้อนนั้นไม่มีแถว แถวของก้อนถัดไปจึงหายเงียบ ๆ ไม่มี error
 *
 * วิธีแก้: บอก Prisma ว่าไม่จำกัดพารามิเตอร์ (จึงไม่แบ่งก้อนเลย) แล้วยุบ IN (?, ?, ...) ที่ยาว
 * เป็น IN (SELECT value FROM json_each(?)) ซึ่งใช้พารามิเตอร์เดียว แบบเดียวกับที่ batch.ts ใช้อยู่
 * คำสั่งที่ไม่เกินเพดานส่งต่อตามเดิมทุกตัวอักษร
 *
 * คำสั่งที่ยุบแล้วยังเกิน (เช่น createMany หลายแถว) D1 ปฏิเสธพร้อม error ไม่มีการเขียนบางส่วน
 * โค้ดแอปเขียนหลายแถวผ่าน runBatch + chunked อยู่แล้ว
 */
type D1Adapter = Awaited<ReturnType<PrismaD1["connect"]>>;
type Queryable = Pick<D1Adapter, "queryRaw" | "executeRaw">;
type SqlQuery = Parameters<D1Adapter["queryRaw"]>[0];

/** เพดานที่ส่งต่อโดยไม่แตะ ต่ำกว่า 100 ของ D1 เล็กน้อย เท่ากับที่ adapter เดิมใช้ */
const MAX_UNTOUCHED_PARAMS = 98;
/** ค่าสูงสุดที่ Prisma รับได้ (u32) = ไม่ต้องแบ่งก้อน */
const UNLIMITED_PARAMS = 0xffff_ffff;
/** IN สั้นกว่านี้ไม่ยุบ ประหยัดพารามิเตอร์ได้ไม่คุ้ม */
const MIN_COLLAPSED_LIST = 5;

/** ส่วนที่ข้ามทั้งก้อน: ข้อความ ชื่อในเครื่องหมายคำพูด และคอมเมนต์ (มี ? ข้างในได้โดยไม่ใช่พารามิเตอร์) */
const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|\bIN\s*\(\s*\?\d*(?:\s*,\s*\?\d*)*\s*\)|\?\d*/gi;

const TEXT_TYPES = new Set(["string", "enum", "uuid"]);

/** ค่าที่ json_each คืนกลับมาเป็นค่าเดิมทุกประการ ชนิดอื่น (วันที่ ทศนิยม bytes null) ไม่ยุบ */
function jsonSafe(value: unknown, scalarType: string | undefined): string | number | null {
  if (typeof value === "string") return TEXT_TYPES.has(scalarType ?? "") ? value : null;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  return null;
}

/** ยุบ IN ที่ยาวให้เหลือพารามิเตอร์เดียว คืน query เดิมเมื่อไม่จำเป็น */
export function collapseLongInLists(query: SqlQuery): SqlQuery {
  if (query.args.length <= MAX_UNTOUCHED_PARAMS) return query;
  const args: unknown[] = [];
  const argTypes: SqlQuery["argTypes"] = [];
  let next = 0;
  /** ลำดับใน args ของ ? หนึ่งตัว "?" นับต่อจากตัวก่อน "?3" คือตัวที่ 3 (กติกาของ SQLite) */
  const indexOf = (placeholder: string) => {
    const index = placeholder.length > 1 ? Number(placeholder.slice(1)) - 1 : next;
    next = Math.max(next, index + 1);
    return index;
  };
  const push = (index: number) => {
    args.push(query.args[index]);
    argTypes.push(query.argTypes[index]!);
    return "?";
  };
  const sql = query.sql.replace(TOKEN, (token) => {
    if (token.startsWith("?")) return push(indexOf(token));
    if (!/^IN\b/i.test(token)) return token;
    const indexes = (token.match(/\?\d*/g) ?? []).map(indexOf);
    const values = indexes.map((index) => jsonSafe(query.args[index], query.argTypes[index]?.scalarType));
    if (indexes.length < MIN_COLLAPSED_LIST || values.includes(null)) return `IN (${indexes.map(push).join(",")})`;
    args.push(JSON.stringify(values));
    argTypes.push({ scalarType: "string", arity: "scalar" });
    return "IN (SELECT \"value\" FROM json_each(?))";
  });
  return { sql, args, argTypes };
}

function collapsing<T extends Queryable>(target: T): T {
  const queryRaw = target.queryRaw.bind(target);
  const executeRaw = target.executeRaw.bind(target);
  target.queryRaw = (query) => queryRaw(collapseLongInLists(query));
  target.executeRaw = (query) => executeRaw(collapseLongInLists(query));
  return target;
}

export function createD1Adapter(binding: object): PrismaD1 {
  const factory = new PrismaD1(binding as never);
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter = collapsing(await connect());
    const startTransaction = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (isolationLevel) => collapsing(await startTransaction(isolationLevel));
    adapter.getConnectionInfo = () => ({ maxBindValues: UNLIMITED_PARAMS, supportsRelationJoins: false });
    return adapter;
  };
  return factory;
}
