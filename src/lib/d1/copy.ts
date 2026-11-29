/**
 * คัดลอกข้อมูลจาก Postgres ไป D1 (แกนของขั้นย้ายข้อมูลใน Phase 5)
 *
 * อ่านต้นทางผ่าน RowSource (postgresSource เปิดแบบอ่านอย่างเดียวที่ Postgres บังคับ ชี้ production ได้)
 * เขียนเฉพาะปลายทาง D1 ซึ่งต้องว่าง (สร้างจาก prisma/d1/migrations แล้วยังไม่มีข้อมูล)
 * หลังคัดลอกต้องรัน compareSources(postgresSource, d1Source) ให้ผ่านทุกครั้ง ก่อนสลับไปใช้ D1
 *
 * ค่าแปลงจากรูปกลางของ RowSource (ดูหัว src/lib/parity.ts) เป็นรูปที่ Prisma บน D1 เขียน
 * ตามชนิดที่ประกาศใน D1 (PRAGMA table_info) ไม่เดาจากค่า:
 *   DATETIME → ISO ลงท้าย +00:00 (encodeD1Date) · BIGINT → number (ตรวจไม่เกิน 2^53)
 *   BOOLEAN → 1/0 · JSONB และคอลัมน์ JSON-text → JSON.stringify
 *
 * ลำดับ: D1 บังคับ foreign key ทุกคำสั่ง จึงคัดลอกตารางตามลำดับการอ้างอิง (แม่ก่อนลูก) และในตารางที่อ้าง
 * ตัวเอง (เช่น bill_attachments.replacesId) ใส่แถวที่ถูกอ้างก่อน
 */
import type { RowSource, TableShape } from "@/lib/parity";
import { encodeD1Date, encodeD1Value, MAX_D1_PARAMS } from "./batch";

export type D1Writable = {
  prepare(sql: string): {
    bind(...values: unknown[]): { all(): Promise<{ results: Record<string, unknown>[] }>; run(): Promise<unknown> };
    all(): Promise<{ results: Record<string, unknown>[] }>;
  };
  batch(statements: unknown[]): Promise<unknown[]>;
};

type ColumnInfo = { name: string; type: string };
type ForeignKey = { table: string; from: string; to: string };

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** ลง migration ของ D1 ทั้งไฟล์ในก้อนเดียว (D1 exec ต้องการคำสั่งละบรรทัด จึงแยกเอง) */
export async function applyD1Migration(db: D1Writable, sqlText: string): Promise<void> {
  const statements = sqlText.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n")
    .split(/;\s*\n/).map((statement) => statement.trim()).filter(Boolean);
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

async function all(db: D1Writable, sql: string): Promise<Record<string, unknown>[]> {
  return (await db.prepare(sql).all()).results;
}

/** ค่าจากรูปกลางเป็นค่าที่ bind ให้ D1 ตามชนิดที่ D1 ประกาศ */
export function toD1Value(value: unknown, declaredType: string, jsonText: boolean): unknown {
  if (value === null || value === undefined) return null;
  const type = declaredType.toUpperCase();
  // ค่าจาก RowSource เป็นค่าที่ parse แล้วเสมอ (ข้อความ JSON "abc" มาเป็น "abc") จึง stringify ทุกครั้ง
  if (jsonText || type === "JSONB" || type === "JSON") return JSON.stringify(value);
  if (type === "DATETIME") return encodeD1Date(value instanceof Date ? value : new Date(String(value)));
  if (type === "BIGINT") return encodeD1Value(BigInt(String(value)));
  if (type === "BOOLEAN") return value === true || value === "t" || value === "true" || value === 1 ? 1 : 0;
  return encodeD1Value(value);
}

/** เรียงตารางให้ตารางที่ถูกอ้างมาก่อน (ไม่นับการอ้างตัวเอง) */
export function orderByForeignKeys(tables: readonly string[], foreignKeys: ReadonlyMap<string, readonly ForeignKey[]>): string[] {
  const ordered: string[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (table: string) => {
    if (done.has(table)) return;
    if (visiting.has(table)) throw new Error(`foreign key วนกันที่ตาราง ${table} คัดลอกตามลำดับไม่ได้`);
    visiting.add(table);
    for (const fk of foreignKeys.get(table) ?? []) if (fk.table !== table && tables.includes(fk.table)) visit(fk.table);
    visiting.delete(table);
    done.add(table);
    ordered.push(table);
  };
  for (const table of [...tables].sort()) visit(table);
  return ordered;
}

/** แถวของตารางที่อ้างตัวเอง เรียงให้แถวที่ถูกอ้างมาก่อน */
function orderSelfReferences(rows: Record<string, unknown>[], selfKeys: readonly ForeignKey[], primaryKey: readonly string[]): Record<string, unknown>[] {
  if (selfKeys.length === 0 || primaryKey.length !== 1) return rows;
  const pk = primaryKey[0]!;
  const placed = new Set<unknown>();
  const out: Record<string, unknown>[] = [];
  let pending = rows;
  while (pending.length > 0) {
    const next: Record<string, unknown>[] = [];
    for (const row of pending) {
      const ready = selfKeys.every((fk) => row[fk.from] === null || row[fk.from] === undefined || placed.has(row[fk.from]) || row[fk.from] === row[pk]);
      if (ready) { out.push(row); placed.add(row[pk]); } else next.push(row);
    }
    if (next.length === pending.length) throw new Error("แถวอ้างตัวเองเป็นวง หรืออ้างแถวที่ไม่มี");
    pending = next;
  }
  return out;
}

export type CopyReport = { tables: { table: string; rows: number }[] };

/**
 * คัดลอกทุกตารางที่มีทั้งสองฝั่ง ตารางที่ไม่มีฝั่ง D1 ข้าม (compareSources จะรายงานเอง)
 * jsonTextColumns: คอลัมน์ที่ D1 เก็บ JSON เป็น TEXT แทนชนิดของ Postgres (ค่าเริ่มต้น results.values)
 */
export async function copyToD1(
  source: RowSource,
  db: D1Writable,
  options: { exclude?: readonly string[]; pageSize?: number; jsonTextColumns?: Record<string, readonly string[]> } = {},
): Promise<CopyReport> {
  const exclude = new Set(options.exclude ?? []);
  const jsonTextColumns = options.jsonTextColumns ?? { results: ["values"] };
  const sourceTables = new Map((await source.tables()).map((table) => [table.name, table]));
  const targetNames = (await all(db, `SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" NOT LIKE '_cf_%'`)).map((row) => String(row.name));
  const names = targetNames.filter((name) => sourceTables.has(name) && !exclude.has(name));

  const columns = new Map<string, ColumnInfo[]>();
  const foreignKeys = new Map<string, ForeignKey[]>();
  for (const name of names) {
    columns.set(name, (await all(db, `PRAGMA table_info(${quoted(name)})`)).map((row) => ({ name: String(row.name), type: String(row.type) })));
    foreignKeys.set(name, (await all(db, `PRAGMA foreign_key_list(${quoted(name)})`)).map((row) => ({ table: String(row.table), from: String(row.from), to: String(row.to) })));
    const existing = await all(db, `SELECT COUNT(*) AS n FROM ${quoted(name)}`);
    if (Number(existing[0]?.n) > 0) throw new Error(`ตาราง ${name} ใน D1 มีข้อมูลอยู่แล้ว คัดลอกได้เฉพาะลง D1 ที่ว่าง`);
  }

  const report: CopyReport = { tables: [] };
  for (const name of orderByForeignKeys(names, foreignKeys)) {
    const shape = sourceTables.get(name)!;
    const targetColumns = columns.get(name)!.filter((column) => shape.columns.includes(column.name));
    const sourceShape: TableShape = { ...shape, columns: targetColumns.map((column) => column.name) };
    const rows: Record<string, unknown>[] = [];
    for await (const page of source.rows(sourceShape, options.pageSize ?? 5_000)) rows.push(...page);
    const selfKeys = (foreignKeys.get(name) ?? []).filter((fk) => fk.table === name);
    const ordered = orderSelfReferences(rows, selfKeys, shape.primaryKey);

    const jsonText = new Set(jsonTextColumns[name] ?? []);
    const perRow = targetColumns.length;
    const rowsPerStatement = Math.max(1, Math.floor(MAX_D1_PARAMS / perRow));
    const insertHead = `INSERT INTO ${quoted(name)} (${targetColumns.map((column) => quoted(column.name)).join(", ")}) VALUES `;
    const statements: unknown[] = [];
    for (let start = 0; start < ordered.length; start += rowsPerStatement) {
      const chunk = ordered.slice(start, start + rowsPerStatement);
      const placeholders = chunk.map(() => `(${targetColumns.map(() => "?").join(", ")})`).join(", ");
      const values = chunk.flatMap((row) => targetColumns.map((column) => toD1Value(row[column.name], column.type, jsonText.has(column.name))));
      statements.push(db.prepare(insertHead + placeholders).bind(...values));
    }
    // ก้อนละไม่เกิน 50 คำสั่ง แต่ละก้อนอะตอม ถ้าล้มกลางทาง D1 ปลายทางไม่ว่าง ต้องสร้างใหม่แล้วคัดลอกซ้ำ
    for (let start = 0; start < statements.length; start += 50) await db.batch(statements.slice(start, start + 50));
    report.tables.push({ table: name, rows: ordered.length });
  }
  return report;
}
