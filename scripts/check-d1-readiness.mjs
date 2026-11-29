import { existsSync } from "node:fs";
import process from "node:process";

const approvalFile = ".cloudflare-d1-ready";

if (!existsSync(approvalFile)) {
  console.error(
    [
      "Cloudflare D1 production deployment is locked.",
      "The PostgreSQL transaction and raw-SQL migration has not been verified yet.",
      `Create ${approvalFile} only after the D1 migration test suite and production-data rehearsal pass.`,
    ].join("\n"),
  );
  process.exit(1);
}
