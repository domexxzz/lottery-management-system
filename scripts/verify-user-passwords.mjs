import pg from "pg";
import { verifyPassword } from "../src/lib/auth/password.ts";

const connectionString = process.env.RENDER_DATABASE_URL;
const resetJson = process.env.RESET_PASSWORDS_JSON;
if (!connectionString || !resetJson) throw new Error("RENDER_DATABASE_URL and RESET_PASSWORDS_JSON are required");

const resets = JSON.parse(resetJson);
const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 15_000,
  ssl: { rejectUnauthorized: false },
});

await client.connect();
try {
  for (const [login, password] of Object.entries(resets)) {
    const result = await client.query(`SELECT "passwordHash" FROM users WHERE login = $1`, [login]);
    if (result.rowCount !== 1 || !(await verifyPassword(result.rows[0].passwordHash, password))) {
      throw new Error(`Password verification failed for ${login}`);
    }
  }
} finally {
  await client.end();
}

console.log(`Verified ${Object.keys(resets).length} updated passwords.`);
