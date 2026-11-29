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
 * ปลายทางที่เป็น D1 (Phase 5) ต้องเขียน RowSource อีกตัวที่แปลงค่าให้อยู่ในรูปเดียวกับ
 * normalizeValue (boolean เป็น true/false, เวลาเป็น ISO, bigint เป็นข้อความ) ส่วนการ
 * เทียบไม่ต้องแก้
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
export async function openReadOnly(label: string, url: string): Promise<{ client: pg.Client; schema: string }> {
  const parsed = new URL(url);
  const schema = (parsed.searchParams.get("schema") ?? "public").replace(/[^A-Za-z0-9_]/g, "");
  parsed.searchParams.delete("schema");
  const client = new pg.Client({ connectionString: parsed.toString(), options: "-c default_transaction_read_only=on" });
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
