import { moneyDecimal } from "@/lib/money";
import { rawRows } from "@/lib/raw-rows";
import { Prisma } from "@prisma/client";
import { slipKeySql } from "@/lib/bills/slip-sql";
import { orgScope, requirePermission, type Actor } from "@/lib/auth/context";
import { databaseSchema, prisma } from "@/lib/db";
import { drawFilterIds } from "@/lib/draws/family";
import { NotFoundError } from "@/lib/errors";
import { drawFilterSql, type DrawFilter } from "@/lib/draws/range";

type CustomerQueryRow = {
  agentId: string;
  agentCode: string;
  agentName: string;
  key: string;
  name: string;
  billCount: number;
  /** จำนวนเต็มสตางค์ SQL ไม่หารให้ เพราะ SQLite ไม่มีทศนิยมแบบ exact */
  gross: bigint | null;
  payout: bigint | null;
  lastBillAt: Date;
};

function table(name: "agents" | "bills") {
  const schema = databaseSchema().replaceAll('"', '""');
  return Prisma.raw(`"${schema}"."${name}"`);
}

async function queryCustomers(actor: Actor, agentId?: string, draws?: DrawFilter) {
  const rows = await rawRows<CustomerQueryRow>(Prisma.sql`
    WITH normalized AS (
      SELECT b."agentId",
             CASE WHEN TRIM(b.title) = '' THEN 'ไม่ระบุชื่อ' ELSE LOWER(TRIM(b.title)) END AS key,
             CASE WHEN TRIM(b.title) = '' THEN 'ไม่ระบุชื่อ' ELSE TRIM(b.title) END AS name,
             ${slipKeySql} AS slip,
             b."totalStake" AS "totalStake", b."totalPayout" AS "totalPayout", b."createdAt"
      FROM ${table("bills")} b
      WHERE b."organizationId" = ${actor.organizationId}
        AND b."status" IN ('CONFIRMED', 'LOCKED', 'SETTLED')
        ${agentId ? Prisma.sql`AND b."agentId" = ${agentId}` : Prisma.empty}
        ${drawFilterSql(Prisma.sql`b."drawId"`, draws)}
    )
    SELECT n."agentId", a.code AS "agentCode", a.name AS "agentName",
           n.key, MIN(n.name) AS name,
           CAST(COUNT(DISTINCT n.slip) AS INTEGER) AS "billCount",
           COALESCE(CAST(SUM(n."totalStake") AS BIGINT), 0) AS gross,
           COALESCE(CAST(SUM(n."totalPayout") AS BIGINT), 0) AS payout,
           MAX(n."createdAt") AS "lastBillAt"
    FROM normalized n
    JOIN ${table("agents")} a ON a.id = n."agentId"
    GROUP BY n."agentId", a.code, a.name, n.key
    ORDER BY a.code, gross DESC, "billCount" DESC, name
  `, { gross: "bigint", payout: "bigint", lastBillAt: "date" });

  return rows.map((row) => ({
    agentId: row.agentId,
    agentCode: row.agentCode,
    agentName: row.agentName,
    key: row.key,
    name: row.name,
    billCount: row.billCount,
    gross: moneyDecimal(row.gross).toNumber(),
    payout: moneyDecimal(row.payout).toNumber(),
    lastBillAt: row.lastBillAt,
  }));
}

export async function listAgentCustomers(actor: Actor, agentId: string, drawId?: string) {
  requirePermission(actor, "report.viewAllAgents");
  const scope = orgScope(actor);
  const agent = await prisma.agent.findFirst({
    where: { ...scope, id: agentId },
    select: { id: true, code: true, name: true },
  });
  if (!agent) throw new NotFoundError("ไม่พบ Agent");

  const rows = await queryCustomers(actor, agent.id, drawId ? await drawFilterIds(actor, drawId) : undefined);

  return {
    agent,
    customers: rows.map((row) => ({
      key: row.key,
      name: row.name,
      billCount: row.billCount,
      gross: row.gross,
      payout: row.payout,
      lastBillAt: row.lastBillAt,
    })),
  };
}

/** ใช้ตอนผู้ใช้กดส่งออกเท่านั้น จึงไม่เพิ่ม payload ให้หน้าแผนผัง */
export async function listOrganizationCustomers(actor: Actor, draws?: DrawFilter) {
  requirePermission(actor, "report.viewAllAgents");
  return queryCustomers(actor, undefined, draws);
}
