import pg from "pg";

const connectionString = process.env.RENDER_DATABASE_URL;
if (!connectionString) throw new Error("RENDER_DATABASE_URL is required");

const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 15_000,
  ssl: { rejectUnauthorized: false },
});

try {
  await client.connect();
  const tables = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);

  let total = 0;
  for (const { table_name: table } of tables.rows) {
    const escaped = `"${table.replaceAll('"', '""')}"`;
    const result = await client.query(`SELECT count(*)::int AS count FROM ${escaped}`);
    const count = result.rows[0].count;
    total += count;
    console.log(`${table}\t${count}`);
  }
  console.log(`TOTAL\t${total}`);
} finally {
  await client.end();
}
