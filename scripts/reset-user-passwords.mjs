import { writeFile } from "node:fs/promises";
import pg from "pg";
import { argon2Verify, argon2id } from "hash-wasm";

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

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await argon2id({
    password,
    salt,
    parallelism: 1,
    iterations: 2,
    memorySize: 19456,
    hashLength: 32,
    outputType: "encoded",
  });
  if (!(await argon2Verify({ password, hash }))) throw new Error("Password hash verification failed");
  return hash;
}

const hashed = [];
for (const [login, password] of Object.entries(resets)) {
  hashed.push({ login, hash: await hashPassword(password) });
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
