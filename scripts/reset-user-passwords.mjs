import { writeFile } from "node:fs/promises";
import pg from "pg";
import { hashPassword, verifyPassword } from "../src/lib/auth/password.ts";

const connectionString = process.env.RENDER_DATABASE_URL;
const resetJson = process.env.RESET_PASSWORDS_JSON;
if (!connectionString || !resetJson) throw new Error("RENDER_DATABASE_URL and RESET_PASSWORDS_JSON are required");

const resets = JSON.parse(resetJson);
const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 15_000,
  ssl: { rejectUnauthorized: false },
});

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

const hashed = [];
for (const [login, password] of Object.entries(resets)) {
  const hash = await hashPassword(password);
  if (!(await verifyPassword(hash, password))) throw new Error("Password hash verification failed");
  hashed.push({ login, hash });
}

await client.connect();
try {
  await client.query("BEGIN");
  for (const item of hashed) {
    const result = await client.query(
      `UPDATE users SET "passwordHash" = $1, "mustChangePassword" = false, "updatedAt" = NOW() WHERE login = $2 RETURNING id`,
      [item.hash, item.login],
    );
    if (result.rowCount !== 1) throw new Error(`Expected one active user for ${item.login}; found ${result.rowCount}`);
    await client.query(`UPDATE sessions SET "revokedAt" = NOW() WHERE "userId" = $1 AND "revokedAt" IS NULL`, [result.rows[0].id]);
  }
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}

const d1Sql = hashed.flatMap((item) => [
  `UPDATE "users" SET "passwordHash" = ${sqlString(item.hash)}, "mustChangePassword" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "login" = ${sqlString(item.login)};`,
  `UPDATE "sessions" SET "revokedAt" = CURRENT_TIMESTAMP WHERE "userId" = (SELECT "id" FROM "users" WHERE "login" = ${sqlString(item.login)}) AND "revokedAt" IS NULL;`,
]);
await writeFile(".migration-data/reset-passwords.sql", `${d1Sql.join("\n")}\n`, "utf8");
console.log(`Reset ${hashed.length} users in Render and prepared the matching D1 update.`);
