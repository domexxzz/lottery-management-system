import { createHash } from "node:crypto";
import pg from "pg";

/**
 * เทียบข้อมูลสองฐานว่าตรงกันทุกแถว (Phase 4: production data parity)
 *
 * ใช้ตอนย้ายข้อมูลจริง: ต้นทาง (Postgres production) กับปลายทาง (ฐานที่ย้ายไป) ต้องมีแถว
 * เดียวกันทุกตาราง ค่าเดียวกันทุกคอลัมน์ และยอดเงินรวมเท่ากันทุกงวดทุก Agent ก่อนจะสลับ
 * ให้ผู้ใช้ไปใช้ฐานใหม่ "นับแถวได้เท่ากัน" ไม่พอ เพราะสตางค์ที่หายหนึ่งแถวไม่ทำให้จำนวน
 * แถวเปลี่ยน
 *
 * อ่านอย่างเดียวโดยโครงสร้าง: ทุก connection ตั้ง default_transaction_read_only=on
 * Postgres จึงปฏิเสธคำสั่งเขียนทุกชนิดแม้โค้ดนี้จะมีบัค ชี้ production ได้
 *
 * ตัวอ่านทุกตัวคืนค่าในรูปกลางเดียวกันก่อนเข้า normalizeValue ไม่งั้นสองฐานที่ข้อมูลตรงกันจะ "ไม่ตรง"
 * เพราะชนิดที่ไดรเวอร์คืนต่างกัน
 *   - เวลา: ISO ของ UTC ลงท้าย Z (Postgres: อ่าน timestamp/date เป็นข้อความเอง เพราะ node-pg แปลง
 *     timestamp ไม่มีโซนเป็นเวลาเครื่อง เครื่อง UTC+7 จะเพี้ยน 7 ชั่วโมง · D1: ข้อความของ Prisma +00:00)
 *   - จำนวนเต็ม 64 บิต (เงินสตางค์): ข้อความ (node-pg คืน int8 เป็นข้อความ D1 คืนเป็น number)
 *   - boolean: true/false (D1 เก็บ 0/1) · JSON: object (D1 เก็บข้อความ) · Result.values: อาร์เรย์
 *     (Postgres เป็น text[] D1 เป็นข้อความ JSON ดู scripts/d1/build-schema.ts)
 */

export type TableShape = { name: string; columns: string[]; primaryKey: string[] };

export interface RowSource {
  readonly label: string;
  tables(): Promise<TableShape[]>;
  /** แถวทั้งหมดของตาราง เรียงตาม primary key คืนเป็นหน้า ๆ */
  rows(table: TableShape, pageSize: number): AsyncIterable<Record<string, unknown>[]>;
  /** ผลรวมเชิงความหมาย (ยอดเงินต่องวด ต่อ Agent ฯลฯ) ในรูป key → ค่าข้อความ */
  aggregates(): Promise<Map<string, string>>;
  close(): Promise<void>;
}

/** ค่าในรูปที่เทียบกันได้ข้ามฐาน JSON เรียง key ก่อน จึงไม่ฟ้องเพราะลำดับ key ต่างกัน */
export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, normalizeValue((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function rowText(row: Record<string, unknown>, columns: readonly string[]): string {
  return JSON.stringify(columns.map((column) => normalizeValue(row[column])));
}

export type TableDiff = {
  table: string;
  sourceCount: number;
  targetCount: number;
  /** primary key ของแถวที่มีแค่ฝั่งต้นทาง / ปลายทาง / ค่าไม่ตรง (เก็บไม่เกิน limit) */
  onlyInSource: string[];
  onlyInTarget: string[];
  changed: { key: string; columns: string[] }[];
};

export type ParityReport = {
  tables: { table: string; rows: number; hash: string; equal: boolean }[];
  diffs: TableDiff[];
  aggregateDiffs: { key: string; source: string | undefined; target: string | undefined }[];
  missingTables: { table: string; side: "source" | "target" }[];
  ok: boolean;
};

const EXAMPLE_LIMIT = 20;

/**
 * เทียบทุกตาราง ตารางที่ hash ตรงกันไม่ต้องดูรายแถว ตารางที่ไม่ตรงหาแถวที่ต่างให้ด้วย
 * เก็บแถวของตารางที่ไม่ตรงไว้ในหน่วยความจำ ซึ่งพอสำหรับขนาดข้อมูลของระบบนี้
 */
export async function compareSources(
  source: RowSource,
  target: RowSource,
  options: { exclude?: readonly string[]; pageSize?: number } = {},
): Promise<ParityReport> {
  const exclude = new Set(options.exclude ?? []);
  const pageSize = options.pageSize ?? 5_000;
  const [sourceTables, targetTables] = await Promise.all([source.tables(), target.tables()]);
  const targetByName = new Map(targetTables.map((table) => [table.name, table]));
  const report: ParityReport = { tables: [], diffs: [], aggregateDiffs: [], missingTables: [], ok: true };

  for (const table of sourceTables) {
    if (exclude.has(table.name)) continue;
    const other = targetByName.get(table.name);
    if (!other) {
      report.missingTables.push({ table: table.name, side: "target" });
      continue;
    }
    const columns = table.columns.filter((column) => other.columns.includes(column));
    /* ใช้ primary key ของต้นทางทั้งสองฝั่ง ทั้งการเรียงและการจับคู่แถว ปลายทางอาจไม่มี
       หรือรายงาน key ต่างไป (เช่น D1) ถ้าใช้ key ของแต่ละฝั่ง แถวที่ต่างกันหนึ่งสตางค์จะ
       กลายเป็น "แถวหาย + แถวเกิน" แทนที่จะบอกว่าคอลัมน์ไหนไม่ตรง */
    const keyed = { ...other, primaryKey: table.primaryKey.filter((column) => other.columns.includes(column)) };
    const missingColumns = table.columns.filter((column) => !other.columns.includes(column));
    const [left, right] = await Promise.all([digest(source, table, columns, pageSize), digest(target, keyed, columns, pageSize)]);
    const equal = left.hash === right.hash && missingColumns.length === 0;
    report.tables.push({ table: table.name, rows: left.count, hash: left.hash, equal });
    if (!equal) report.diffs.push(diffRows(table, columns, missingColumns, left, right));
  }
  for (const table of targetTables) {
    if (!exclude.has(table.name) && !sourceTables.some((candidate) => candidate.name === table.name)) {
      report.missingTables.push({ table: table.name, side: "source" });
    }
  }

  const [sourceAggregates, targetAggregates] = await Promise.all([source.aggregates(), target.aggregates()]);
  for (const key of new Set([...sourceAggregates.keys(), ...targetAggregates.keys()])) {
    if (sourceAggregates.get(key) !== targetAggregates.get(key)) {
      report.aggregateDiffs.push({ key, source: sourceAggregates.get(key), target: targetAggregates.get(key) });
    }
  }

  report.ok = report.diffs.length === 0 && report.aggregateDiffs.length === 0 && report.missingTables.length === 0;
  return report;
}

type Digest = { count: number; hash: string; rows: Map<string, string> };

async function digest(source: RowSource, table: TableShape, columns: readonly string[], pageSize: number): Promise<Digest> {
  const hash = createHash("sha256");
  const rows = new Map<string, string>();
  let count = 0;
  for await (const page of source.rows(table, pageSize)) {
    for (const row of page) {
      const text = rowText(row, columns);
      hash.update(text).update("\n");
      rows.set(rowText(row, table.primaryKey), text);
      count += 1;
    }
  }
  return { count, hash: hash.digest("hex"), rows };
}

function diffRows(table: TableShape, columns: readonly string[], missingColumns: readonly string[], left: Digest, right: Digest): TableDiff {
  const diff: TableDiff = { table: table.name, sourceCount: left.count, targetCount: right.count, onlyInSource: [], onlyInTarget: [], changed: [] };
  if (missingColumns.length > 0) diff.changed.push({ key: "(ทั้งตาราง)", columns: missingColumns.map((column) => `${column} (ไม่มีฝั่งปลายทาง)`) });
  for (const [key, text] of left.rows) {
    const other = right.rows.get(key);
    if (other === undefined) {
      if (diff.onlyInSource.length < EXAMPLE_LIMIT) diff.onlyInSource.push(key);
    } else if (other !== text && diff.changed.length < EXAMPLE_LIMIT) {
      const a = JSON.parse(text) as unknown[];
      const b = JSON.parse(other) as unknown[];
      diff.changed.push({ key, columns: columns.filter((_, index) => JSON.stringify(a[index]) !== JSON.stringify(b[index])) });
    }
  }
  for (const key of right.rows.keys()) {
    if (!left.rows.has(key) && diff.onlyInTarget.length < EXAMPLE_LIMIT) diff.onlyInTarget.push(key);
  }
  return diff;
}

/**
 * เปิด connection ที่ Postgres บังคับให้อ่านอย่างเดียว และตรวจว่าบังคับจริงก่อนคืนให้ใช้
 * ชื่อ schema มาจาก ?schema= ของ URL เหมือนที่ Prisma ใช้
 */
/** OID ของชนิดเวลาใน Postgres อ่านเป็นข้อความดิบแล้วแปลงเอง (ดูหัวไฟล์) */
const PG_DATE = 1082;
const PG_TIMESTAMP = 1114;
const PG_TIMESTAMPTZ = 1184;

/**
 * ข้อความเวลาของ Postgres เป็น ISO ของ UTC
 * timestamp ไม่มีโซน: Prisma เขียนเป็น UTC จึงถือเป็น UTC · date: เที่ยงคืน UTC แบบเดียวกับที่ Prisma อ่าน @db.Date
 */
export function canonicalPostgresTime(text: string, oid: number): string {
  if (oid === PG_DATE) return `${text}T00:00:00.000Z`;
  const iso = text.replace(" ", "T");
  if (oid === PG_TIMESTAMP) return new Date(`${iso}Z`).toISOString();
  // timestamptz: "+07" หรือ "+07:00" ต่อท้าย ทำให้เป็นรูปที่ Date อ่านได้แน่นอน
  return new Date(iso.replace(/([+-]\d{2})$/, "$1:00")).toISOString();
}

const pgTypes = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === PG_DATE || oid === PG_TIMESTAMP || oid === PG_TIMESTAMPTZ) return (value: string) => canonicalPostgresTime(value, oid);
    return format === "binary" ? pg.types.getTypeParser(oid, "binary") : pg.types.getTypeParser(oid, "text");
  },
};

export async function openReadOnly(label: string, url: string): Promise<{ client: pg.Client; schema: string }> {
  const parsed = new URL(url);
  const schema = (parsed.searchParams.get("schema") ?? "public").replace(/[^A-Za-z0-9_]/g, "");
  parsed.searchParams.delete("schema");
  const client = new pg.Client({ connectionString: parsed.toString(), options: "-c default_transaction_read_only=on", types: pgTypes as never });
  await client.connect();
  const { rows: [mode] } = await client.query<{ transaction_read_only: string }>("SHOW transaction_read_only");
  if (mode?.transaction_read_only !== "on") {
    await client.end();
    throw new Error(`${label}: เปิด connection แบบอ่านอย่างเดียวไม่สำเร็จ หยุดเพื่อความปลอดภัย`);
  }
  return { client, schema };
}

/** ตัวอ่าน Postgres แบบอ่านอย่างเดียว */
export async function postgresSource(label: string, url: string): Promise<RowSource> {
  const { client, schema } = await openReadOnly(label, url);
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const qualified = (name: string) => `${quoted(schema)}.${quoted(name)}`;

  return {
    label,
    async tables() {
      const { rows } = await client.query<{ table: string; columns: string[]; primary_key: string[] | null }>(`
        SELECT c.relname AS "table",
               ARRAY(SELECT a.attname::text FROM pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns,
               (SELECT array_agg(a.attname::text ORDER BY k.ord)
                  FROM pg_index i
                  JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
                  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                 WHERE i.indrelid = c.oid AND i.indisprimary) AS primary_key
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
         ORDER BY c.relname`, [schema]);
      return rows.map((row) => ({ name: row.table, columns: row.columns, primaryKey: row.primary_key ?? row.columns }));
    },
    async *rows(table, pageSize) {
      // เรียงทุกคอลัมน์ของ primary key เป็นข้อความ ให้สองฐานเรียงเหมือนกันไม่ขึ้นกับ collation
      const order = table.primaryKey.map((column) => `${quoted(column)}::text COLLATE "C"`).join(", ");
      // แปลงเงินและตัวเลขขนาดใหญ่เป็นข้อความใน SQL เพื่อไม่ให้ pg แปลงเป็น number แล้วเสียความแม่นยำ
      const select = table.columns.map((column) => quoted(column)).join(", ");
      for (let offset = 0; ; offset += pageSize) {
        const { rows } = await client.query<Record<string, unknown>>(
          `SELECT ${select} FROM ${qualified(table.name)} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${offset}`,
        );
        if (rows.length === 0) return;
        yield rows;
        if (rows.length < pageSize) return;
      }
    },
    async aggregates() {
      const result = new Map<string, string>();
      // ตารางที่หายไปฝั่งหนึ่งต้องถูกรายงานเป็นความต่าง ไม่ใช่ทำให้การเทียบทั้งหมดล้ม
      const add = async (prefix: string, sql: string) => {
        try {
          const { rows } = await client.query<{ key: string; value: string }>(sql);
          for (const row of rows) result.set(`${prefix}:${row.key}`, row.value);
        } catch (error) {
          result.set(`${prefix}:(อ่านไม่ได้)`, error instanceof Error ? error.message : String(error));
        }
      };
      // ยอดต่องวดของบิลที่มีผลผูกพัน ตรงกับนิยามที่รายงานใช้
      await add("draw-bills", `
        SELECT b."drawId" AS key, COUNT(*)::text || ' bills · stake ' || COALESCE(SUM(b."totalStake"), 0)::text
               || ' · payout ' || COALESCE(SUM(b."totalPayout"), 0)::text AS value
          FROM ${qualified("bills")} b WHERE b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED') GROUP BY b."drawId"`);
      await add("draw-items", `
        SELECT b."drawId" AS key, COUNT(*)::text || ' items · stake ' || COALESCE(SUM(i."stake"), 0)::text
               || ' · payout ' || COALESCE(SUM(i."payout"), 0)::text AS value
          FROM ${qualified("bill_items")} i JOIN ${qualified("bills")} b ON b."id" = i."billId"
         WHERE b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED') GROUP BY b."drawId"`);
      await add("settlement", `
        SELECT s."drawId" || '/' || s."agentId" AS key,
               s."gross"::text || ' · ' || s."payout"::text || ' · ' || s."commission"::text || ' · ' || s."net"::text || ' · ' || s."status"::text AS value
          FROM ${qualified("settlements")} s`);
      await add("audit", `SELECT "action"::text AS key, COUNT(*)::text AS value FROM ${qualified("audit_events")} GROUP BY "action"`);
      return result;
    },
    close: () => client.end(),
  };
}

/**
 * ส่วนของ D1Database ที่ตัวอ่านใช้ ตรงกับ binding ของ Workers และ getD1Database ของ Miniflare
 */
export type D1Readable = {
  prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<{ results: Record<string, unknown>[] }> }; all(): Promise<{ results: Record<string, unknown>[] }> };
};

/** คอลัมน์ที่ D1 เก็บเป็นข้อความ JSON แทนชนิดของ Postgres (scripts/d1/build-schema.ts แปลง String[]) */
const D1_JSON_TEXT_COLUMNS: Record<string, readonly string[]> = { results: ["values"] };

/** ตารางของ D1/Prisma เองที่ไม่ใช่ข้อมูลของระบบ */
const D1_INTERNAL_TABLES = new Set(["_cf_KV", "_cf_METADATA", "d1_migrations", "_prisma_migrations"]);

/**
 * เวลาที่ D1 เก็บ: Prisma เขียน ISO ลงท้าย +00:00 ส่วน DEFAULT CURRENT_TIMESTAMP ของ SQLite เขียน
 * "YYYY-MM-DD HH:MM:SS" ซึ่งเป็น UTC เช่นกัน ทั้งสองแบบเป็น ISO ของ UTC ลงท้าย Z
 */
export function canonicalD1Time(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return new Date(value).toISOString();
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return new Date(`${text.replace(" ", "T")}Z`).toISOString();
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`อ่านเวลาจาก D1 ไม่ได้: ${text}`);
  return date.toISOString();
}

/** ตัวอ่าน D1 ส่งได้เฉพาะ SELECT หรือ PRAGMA ที่อ่านอย่างเดียวคำสั่งเดียว (D1 ไม่มีโหมดอ่านอย่างเดียวให้บังคับที่ฐาน) */
export function assertD1ReadOnly(label: string, sql: string): void {
  if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql) || /;\s*\S/.test(sql) || /^\s*PRAGMA\s+\w+\s*=/i.test(sql)) {
    throw new Error(`${label}: ตัวอ่าน D1 รับเฉพาะ SELECT/PRAGMA ที่อ่านอย่างเดียวคำสั่งเดียว`);
  }
}

/**
 * ตัวอ่าน D1 สำหรับเทียบกับ Postgres (Phase 5)
 *
 * D1 ไม่มีโหมดอ่านอย่างเดียวแบบ Postgres ตัวอ่านนี้จึงปฏิเสธทุกคำสั่งที่ไม่ใช่ SELECT/PRAGMA เอง
 * ก่อนส่งไป D1 ชี้ D1 production ได้โดยไม่มีทางเขียน
 */
export function d1Source(label: string, db: D1Readable): RowSource {
  const readOnly = async (sql: string, ...values: unknown[]) => {
    assertD1ReadOnly(label, sql);
    const statement = db.prepare(sql);
    return (await (values.length > 0 ? statement.bind(...values) : statement).all()).results;
  };
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const declared = new Map<string, Map<string, string>>();

  const canonicalRow = (table: string, row: Record<string, unknown>) => {
    const types = declared.get(table) ?? new Map<string, string>();
    const jsonText = new Set(D1_JSON_TEXT_COLUMNS[table] ?? []);
    const out: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row)) {
      const type = (types.get(column) ?? "").toUpperCase();
      if (value === null || value === undefined) out[column] = null;
      else if (jsonText.has(column) || type === "JSONB" || type === "JSON") out[column] = JSON.parse(String(value));
      else if (type === "DATETIME") out[column] = canonicalD1Time(value);
      else if (type === "BOOLEAN") out[column] = value === 1 || value === true || value === "1" || value === "true";
      else if (type === "BIGINT") out[column] = String(value);
      else out[column] = value;
    }
    return out;
  };

  return {
    label,
    async tables() {
      const tables = await readOnly(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' ORDER BY "name"`);
      const shapes: TableShape[] = [];
      for (const { name } of tables) {
        const table = String(name);
        if (D1_INTERNAL_TABLES.has(table)) continue;
        const info = await readOnly(`PRAGMA table_info(${quoted(table)})`);
        declared.set(table, new Map(info.map((column) => [String(column.name), String(column.type)])));
        const primaryKey = info.filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((column) => String(column.name));
        const columns = info.map((column) => String(column.name));
        shapes.push({ name: table, columns, primaryKey: primaryKey.length > 0 ? primaryKey : columns });
      }
      return shapes;
    },
    async *rows(table, pageSize) {
      if (!declared.has(table.name)) await this.tables();
      // BINARY ของ SQLite คือเรียงตามไบต์ ตรงกับ COLLATE "C" ของฝั่ง Postgres
      const order = table.primaryKey.map((column) => `CAST(${quoted(column)} AS TEXT)`).join(", ");
      const select = table.columns.map((column) => quoted(column)).join(", ");
      for (let offset = 0; ; offset += pageSize) {
        const rows = await readOnly(`SELECT ${select} FROM ${quoted(table.name)} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${offset}`);
        if (rows.length === 0) return;
        yield rows.map((row) => canonicalRow(table.name, row));
        if (rows.length < pageSize) return;
      }
    },
    async aggregates() {
      const result = new Map<string, string>();
      const add = async (prefix: string, sql: string) => {
        try {
          for (const row of await readOnly(sql)) result.set(`${prefix}:${String(row.key)}`, String(row.value));
        } catch (error) {
          result.set(`${prefix}:(อ่านไม่ได้)`, error instanceof Error ? error.message : String(error));
        }
      };
      // นิยามเดียวกับ postgresSource ทุกตัวอักษรของผลลัพธ์ ต่างแค่ไวยากรณ์ของ SQLite
      await add("draw-bills", `
        SELECT b."drawId" AS key, CAST(COUNT(*) AS TEXT) || ' bills · stake ' || CAST(COALESCE(SUM(b."totalStake"), 0) AS TEXT)
               || ' · payout ' || CAST(COALESCE(SUM(b."totalPayout"), 0) AS TEXT) AS value
          FROM "bills" b WHERE b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED') GROUP BY b."drawId"`);
      await add("draw-items", `
        SELECT b."drawId" AS key, CAST(COUNT(*) AS TEXT) || ' items · stake ' || CAST(COALESCE(SUM(i."stake"), 0) AS TEXT)
               || ' · payout ' || CAST(COALESCE(SUM(i."payout"), 0) AS TEXT) AS value
          FROM "bill_items" i JOIN "bills" b ON b."id" = i."billId"
         WHERE b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED') GROUP BY b."drawId"`);
      await add("settlement", `
        SELECT s."drawId" || '/' || s."agentId" AS key,
               CAST(s."gross" AS TEXT) || ' · ' || CAST(s."payout" AS TEXT) || ' · ' || CAST(s."commission" AS TEXT) || ' · ' || CAST(s."net" AS TEXT) || ' · ' || s."status" AS value
          FROM "settlements" s`);
      await add("audit", `SELECT "action" AS key, CAST(COUNT(*) AS TEXT) AS value FROM "audit_events" GROUP BY "action"`);
      return result;
    },
    close: async () => {},
  };
}
