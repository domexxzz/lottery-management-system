import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const connectionString = process.env.RENDER_DATABASE_URL;
if (!connectionString) throw new Error("RENDER_DATABASE_URL is required");

const outputDirectory = path.resolve(".migration-data");
const migrationSql = await readFile("prisma/d1-migrations/0001_initial.sql", "utf8");
const tableOrder = [...migrationSql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)? "([^"]+)"/g)].map((match) => match[1]);

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function sqlValue(value, column) {
  if (value === null || value === undefined) return "NULL";
  if (Buffer.isBuffer(value)) return `X'${value.toString("hex")}'`;
  if (value instanceof Date) return `'${value.toISOString()}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number" || typeof value === "bigint") return String(value);

  let normalized = value;
  // PostgreSQL stores Result.values as text[], while the D1 schema stores JSON.
  if (column === "values" && Array.isArray(value)) normalized = JSON.stringify(value);
  else if (typeof value === "object") normalized = JSON.stringify(value);

  return `'${String(normalized).replaceAll("'", "''")}'`;
}

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 15_000,
  ssl: { rejectUnauthorized: false },
});

const manifest = [];

try {
  await client.connect();

  for (const table of tableOrder) {
    const result = await client.query(`SELECT * FROM ${quoteIdentifier(table)}`);
    if (result.rows.length === 0) {
      manifest.push({ table, rows: 0, files: [] });
      continue;
    }

    const columns = result.fields.map((field) => field.name);
    const prefix = `INSERT INTO ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(", ")}) VALUES `;
    const files = [];
    let statements = [];
    let bytes = 0;
    let part = 1;

    const flush = async () => {
      if (statements.length === 0) return;
      const filename = `${String(manifest.length + 1).padStart(2, "0")}-${table}-${String(part).padStart(3, "0")}.sql`;
      await writeFile(path.join(outputDirectory, filename), `${statements.join("\n")}\n`, "utf8");
      files.push(filename);
      statements = [];
      bytes = 0;
      part += 1;
    };

    for (const row of result.rows) {
      const values = columns.map((column) => sqlValue(row[column], column));
      const statement = `${prefix}(${values.join(", ")});`;
      const statementBytes = Buffer.byteLength(statement, "utf8");
      if (statements.length >= 200 || bytes + statementBytes > 450_000) await flush();
      statements.push(statement);
      bytes += statementBytes;
    }
    await flush();
    manifest.push({ table, rows: result.rows.length, files });
  }
} finally {
  await client.end();
}

await writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Exported ${manifest.reduce((sum, item) => sum + item.rows, 0)} rows across ${manifest.length} D1 tables.`);
