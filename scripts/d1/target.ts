/**
 * เปิด D1 ปลายทางสำหรับสคริปต์ย้ายข้อมูลและเทียบข้อมูล (Phase 5)
 *
 *   local  — D1 ในเครื่องของ env "d1" ใน wrangler.jsonc (.wrangler/state) ตัวเดียวกับที่ npm run cf:preview:d1 ใช้
 *   remote — D1 จริงตาม database_id ของ env "d1" ผ่าน remote binding ของ wrangler (ต้อง wrangler login ก่อน)
 *            ใช้ config ชั่วคราวที่มีเฉพาะ binding DB แบบ remote ไม่แก้ wrangler.jsonc
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";
import type { D1Writable } from "../../src/lib/d1/copy";

export type D1TargetMode = "local" | "remote";

const ROOT = join(__dirname, "..", "..");

/** อ่าน wrangler.jsonc (มีคอมเมนต์) เพื่อเอา binding ของ env "d1" */
function d1Binding(): { database_id: string; migrations_dir?: string } {
  const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(text) as { compatibility_date: string; env: { d1: { d1_databases: { binding: string; database_id: string }[] } } };
  const binding = config.env.d1.d1_databases.find((candidate) => candidate.binding === "DB");
  if (!binding) throw new Error("wrangler.jsonc ไม่มี binding DB ใน env d1");
  return binding;
}

export function d1DatabaseId(): string {
  return d1Binding().database_id;
}

export async function openD1Target(mode: D1TargetMode): Promise<{ db: D1Writable; label: string; dispose: () => Promise<void> }> {
  if (mode === "local") {
    const proxy = await getPlatformProxy<{ DB: D1Writable }>({ configPath: join(ROOT, "wrangler.jsonc"), environment: "d1", remoteBindings: false });
    return { db: proxy.env.DB, label: "D1 ในเครื่อง (.wrangler/state)", dispose: () => proxy.dispose() };
  }
  const id = d1DatabaseId();
  const dir = join(ROOT, ".wrangler", "tmp");
  mkdirSync(dir, { recursive: true });
  const configPath = join(dir, "wrangler.d1-remote.json");
  writeFileSync(configPath, JSON.stringify({
    name: "lottery789-d1-scripts",
    compatibility_date: "2026-11-29",
    compatibility_flags: ["nodejs_compat"],
    d1_databases: [{ binding: "DB", database_id: id, remote: true }],
  }, null, 2));
  const proxy = await getPlatformProxy<{ DB: D1Writable }>({ configPath, remoteBindings: true, persist: false });
  return { db: proxy.env.DB, label: `D1 จริง ${id}`, dispose: () => proxy.dispose() };
}

export function targetMode(raw: string | undefined): D1TargetMode | null {
  if (raw === undefined || raw === "") return null;
  if (raw === "local" || raw === "remote") return raw;
  throw new Error(`ต้องเป็น local หรือ remote (ได้ ${raw})`);
}
