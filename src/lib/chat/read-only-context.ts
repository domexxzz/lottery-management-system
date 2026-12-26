import type { Actor } from "@/lib/auth/context";
import { equalsText } from "@/lib/text-search";
import { orgScope } from "@/lib/auth/context";
import { Prisma } from "@prisma/client";
import { drawDisplayName } from "@/lib/bills/betting";
import { slipTallies } from "@/lib/bills/slip-sql";
import { databaseSchema, prisma } from "@/lib/db";
import { groupReportDraws } from "@/lib/reports/draw-groups";
import { visibleBillNumber } from "@/lib/bills/numbering";
import { sanitizeLabel } from "./sanitize";
import { moneyDecimal, moneyDecimalOrNull, moneyText, rateDecimal, rateDecimalOrNull } from "@/lib/money";

// จำกัดข้อมูลรายละเอียดต่อหมวดเพื่อไม่ให้ prompt ล้น context window
// ข้อมูลสรุปและจำนวนรวมยังครอบคลุมทั้งฐานข้อมูลเสมอ ผู้ใช้ถามเจาะจงต่อได้
const DETAIL_LIMIT = 20;

function includesAny(query: string, words: string[]): boolean {
  return words.some((word) => query.includes(word));
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

/** ย้อนหลังเท่านี้เมื่อค้นชื่อลูกค้าจากคำถาม */
const CUSTOMER_LOOKBACK_DAYS = 365;

/**
 * ชื่อลูกค้าที่ถูกเอ่ยถึงในคำถาม
 *
 * ของเดิมโหลดชื่อลูกค้าที่ไม่ซ้ำกันทั้งองค์กรขึ้นมาแล้วค่อยกรองใน JS ซึ่งทำงาน
 * ทุกครั้งที่มีคนพิมพ์ถาม บนข้อมูลพัฒนามันเร็วเพราะมีบิลไม่กี่ใบ แต่โตตาม
 * จำนวนบิลทั้งหมดแบบไม่มีเพดาน ระบบที่ใช้งานมาหลายปีจะดึงชื่อหลายหมื่นแถว
 * มาไว้ในหน่วยความจำของ Worker ทุกข้อความ ซึ่งเป็นจุดที่จะล้มก่อนอย่างอื่น
 *
 * ย้ายการเทียบลงไปให้ Postgres ทำ และคืนเฉพาะชื่อที่ตรงจริง ซึ่งมีไม่กี่แถว
 * เสมอ พร้อมจำกัดช่วงเวลาให้ใช้ index (organizationId, createdAt) ได้ แทนที่
 * จะไล่ทั้งตาราง
 *
 * ผลข้างเคียงที่ยอมรับ: ถามถึงลูกค้าที่ไม่ได้ซื้อเกินหนึ่งปีจะไม่ถูกจับชื่อ
 * อัตโนมัติ ผู้ช่วยยังค้นผ่านเครื่องมืออื่นได้ และคำถามจริงเกือบทั้งหมดถามถึง
 * ลูกค้าที่ยังซื้ออยู่
 */
function matchedCustomerTitles(organizationId: string, query: string): Promise<{ title: string }[]> {
  const since = new Date(Date.now() - CUSTOMER_LOOKBACK_DAYS * 86_400_000);
  /*
   * LIKE กลับทาง: ถามฐานข้อมูลว่าชื่อไหน "อยู่ข้างใน" คำถาม ไม่ใช่ขอชื่อทั้งหมดมาเทียบเอง
   *
   * LOWER ทั้งสองข้างแทน ILIKE ที่ SQLite ไม่มี (ภาษาไทยไม่มีตัวพิมพ์เล็กใหญ่อยู่แล้ว)
   * ชื่อลูกค้าเป็นแพตเทิร์น จึงต้อง escape % และ _ ไม่งั้นชื่อที่มีอักขระพวกนี้จะ
   * กลายเป็น wildcard ใช้ ! เป็นอักขระ escape เพราะ backslash ใน tagged template
   * ถูก JS กินก่อนถึง SQL (ของเดิมเขียน '\%' แต่ SQL ที่ส่งจริงคือ '%' จึงไม่ได้ escape)
   */
  return prisma.$queryRaw<{ title: string }[]>`
    SELECT DISTINCT b."title"
    FROM ${billsTable()} b
    WHERE b."organizationId" = ${organizationId}
      AND b."createdAt" >= ${since}
      AND length(trim(b."title")) >= 2
      AND LOWER(${query}) LIKE '%' || replace(replace(replace(LOWER(trim(b."title")), '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'
    LIMIT ${DETAIL_LIMIT}
  `;
}

/*
 * $queryRaw ไม่ได้ schema จาก Prisma adapter ติดไปด้วย ถ้าปล่อยชื่อตารางเปล่า ๆ
 * Postgres จะหาใน search_path ซึ่งคือ public ทำให้ integration test ที่รันใน
 * schema แยกไปอ่านฐาน development แทนโดยไม่มี error
 * ชื่อ schema มาจาก DATABASE_URL ไม่ได้มาจากผู้ใช้ และกรองอักขระก่อนใส่
 */
function billsTable(): Prisma.Sql {
  return Prisma.raw(`"${databaseSchema().replace(/[^A-Za-z0-9_]/g, "")}"."bills"`);
}

/**
 * ชั้นอ่านข้อมูลสำหรับ Owner AI
 *
 * ไฟล์นี้จงใจใช้เฉพาะ Prisma read operations เท่านั้น ไม่มี create/update/delete/upsert
 * และไม่คืน passwordHash, session token/hash, storageKey, checksum, idempotency key,
 * transaction reference, requestId, IP address หรือเนื้อหาแชทเก่าออกไปยังโมเดล
 */
export async function buildReadOnlyBusinessContext(actor: Actor, rawQuery: string) {
  const scope = orgScope(actor);
  const query = rawQuery.trim().toLocaleLowerCase("th-TH");
  const wantsAll = includesAny(query, ["ทั้งหมด", "ทั้งระบบ", "ฐานข้อมูล", "ทุกอย่าง", "ข้อมูลในระบบ"]);
  const wantsUsers = wantsAll || includesAny(query, ["ผู้ใช้", "user", "บัญชี", "ล็อกอิน", "role", "สิทธิ์"]);
  const wantsBills = wantsAll || includesAny(query, ["บิล", "โพย", "ลูกค้า", "รายการแทง", "เลขที่ซื้อ"]);
  const wantsResults = wantsAll || includesAny(query, ["ผลรางวัล", "เลขออก", "ออกรางวัล", "ผลหวย", "ลงผล"]);
  const wantsSettlement = wantsAll || includesAny(query, ["settlement", "ตรวจสอบยอด", "ปิดบัญชี", "คอมมิช", "ยอดสุทธิ"]);
  const wantsEvidence = wantsAll || includesAny(query, ["หลักฐาน", "สลิป", "ไฟล์แนบ", "payment", "ชำระ", "โอน"]);
  const wantsAudit = wantsAll || includesAny(query, ["audit", "ประวัติการตรวจ", "ประวัติการตรวจผลรางวัล", "ใครกรอก", "ใครแก้", "กิจกรรม"]);

  const [
    userGroups,
    agentGroups,
    billTallies,
    attachmentGroups,
    paymentGroups,
    resultGroups,
    settlementGroups,
    auditGroups,
    conversationCount,
    messageCount,
    prizeTypes,
    agents,
    physicalDraws,
    customerTitles,
  ] = await Promise.all([
    prisma.user.groupBy({ by: ["role", "status"], where: scope, _count: { _all: true } }),
    prisma.agent.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    slipTallies({ organizationId: actor.organizationId }),
    prisma.billAttachment.groupBy({ by: ["type", "status"], where: scope, _count: { _all: true } }),
    prisma.billPayment.groupBy({
      by: ["verificationStatus"],
      where: scope,
      _count: { _all: true },
      _sum: { amount: true },
    }),
    prisma.result.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    prisma.settlement.groupBy({
      by: ["status"],
      where: scope,
      _count: { _all: true },
      _sum: { gross: true, payout: true, commission: true, net: true },
    }),
    prisma.auditEvent.groupBy({ by: ["action"], where: scope, _count: { _all: true } }),
    prisma.ownerChatConversation.count({ where: scope }),
    prisma.ownerChatMessage.count({ where: { conversation: scope } }),
    prisma.prizeType.findMany({
      where: scope,
      orderBy: { code: "asc" },
      select: {
        code: true,
        name: true,
        digits: true,
        resultDigits: true,
        matchRule: true,
        payoutRate: true,
        maxStakePerItem: true,
        isActive: true,
      },
    }),
    prisma.agent.findMany({
      where: scope,
      orderBy: { code: "asc" },
      select: {
        id: true, code: true, name: true, status: true, commissionRate: true, laoCommissionRate: true,
        creditLimit: true, perNumberLimit: true,
        commissionPromotionStartsOn: true,
        commissionPromotionEndsOn: true,
        commissionPromotionThaiMinGross: true,
        commissionPromotionLaoMinGross: true,
        commissionPromotionThaiRate: true,
        commissionPromotionLaoRate: true,
      },
    }),
    prisma.draw.findMany({
      where: scope,
      orderBy: { cutoffAt: "desc" },
      select: { id: true, name: true, status: true, drawDate: true, lotteryType: true, laoFamilyId: true, opensAt: true, cutoffAt: true, lockedAt: true, closedAt: true },
    }),
    wantsBills
      ? matchedCustomerTitles(actor.organizationId, query)
      : Promise.resolve([]),
  ]);

  // งวดหวยลาวเก็บเป็นสองแถว ผู้ช่วยต้องเห็นเป็นงวดเดียวเหมือนหน้าจอ
  const physicalById = new Map(physicalDraws.map((draw) => [draw.id, draw]));
  const draws = groupReportDraws(physicalDraws).map((draw) => ({ ...physicalById.get(draw.id)!, ...draw }));
  const countByStatus = <S extends string>(rows: readonly { status: S; count: number }[]) =>
    [...new Set(rows.map((row) => row.status))].map((status) => ({ status, count: rows.reduce((sum, row) => sum + (row.status === status ? row.count : 0), 0) }));

  const mentionedAgents = agents.filter((agent) => {
    const code = agent.code.toLocaleLowerCase("th-TH");
    const name = agent.name.toLocaleLowerCase("th-TH");
    return query.includes(code) || (name.length >= 2 && query.includes(name));
  });
  const mentionedDraws = draws.filter((draw) => {
    const name = draw.name.toLocaleLowerCase("th-TH");
    return name.length >= 1 && query.includes(name);
  });
  // ไม่กรองซ้ำใน JS แล้ว เพราะคิวรีคืนเฉพาะชื่อที่อยู่ในคำถามอยู่แล้ว
  // กรองสองที่ด้วยกฎที่เขียนต่างกันคือทางที่ทำให้สองฝั่งเพี้ยนจากกันเงียบ ๆ
  const mentionedCustomers = customerTitles;
  const billNumbers = [...new Set(query.match(/\b\d{8}\b/g) ?? [])];
  const hasSpecificBillFilter = billNumbers.length > 0 || mentionedCustomers.length > 0 || mentionedAgents.length > 0 || mentionedDraws.length > 0;

  const [users, bills, results, settlements, evidence, payments, audits] = await Promise.all([
    wantsUsers
      ? prisma.user.findMany({
          where: scope,
          orderBy: { createdAt: "desc" },
          take: DETAIL_LIMIT,
          select: { login: true, displayName: true, role: true, status: true, mustChangePassword: true, lastLoginAt: true, createdAt: true },
        })
      : Promise.resolve([]),
    wantsBills
      ? prisma.bill.findMany({
          where: {
            ...scope,
            ...(hasSpecificBillFilter
              ? {
                  OR: [
                    ...(billNumbers.length ? [{ billNumber: { in: billNumbers } }] : []),
                    ...mentionedCustomers.map((row) => ({ title: equalsText(row.title) })),
                    ...(mentionedAgents.length ? [{ agentId: { in: mentionedAgents.map((agent) => agent.id) } }] : []),
                    ...(mentionedDraws.length ? [{ drawId: { in: mentionedDraws.flatMap((draw) => draw.memberIds) } }] : []),
                  ],
                }
              : {}),
          },
          orderBy: { createdAt: "desc" },
          take: DETAIL_LIMIT,
          select: {
            drawSequence: true,
            title: true,
            status: true,
            totalStake: true,
            totalPayout: true,
            confirmedAt: true,
            cancelledAt: true,
            cancelReason: true,
            cancelRequestedAt: true,
            cancelRequestReason: true,
            createdAt: true,
            draw: { select: { name: true } },
            agent: { select: { code: true, name: true } },
            createdBy: { select: { displayName: true } },
            items: {
              orderBy: { createdAt: "asc" },
              select: { number: true, stake: true, payoutRateSnapshot: true, isWinner: true, payout: true, prizeType: { select: { name: true } } },
            },
          },
        })
      : Promise.resolve([]),
    wantsResults
      ? prisma.result.findMany({
          where: { ...scope, ...(mentionedDraws.length ? { drawId: { in: mentionedDraws.flatMap((draw) => draw.memberIds) } } : {}) },
          orderBy: { enteredAt: "desc" },
          take: DETAIL_LIMIT,
          select: { value: true, version: true, status: true, enteredAt: true, checkedAt: true, rejectReason: true, draw: { select: { name: true } }, prizeType: { select: { name: true } }, maker: { select: { displayName: true } }, checker: { select: { displayName: true } } },
        })
      : Promise.resolve([]),
    wantsSettlement
      ? prisma.settlement.findMany({
          where: { ...scope, ...(mentionedDraws.length ? { drawId: { in: mentionedDraws.flatMap((draw) => draw.memberIds) } } : {}), ...(mentionedAgents.length ? { agentId: { in: mentionedAgents.map((agent) => agent.id) } } : {}) },
          orderBy: { calculatedAt: "desc" },
          take: DETAIL_LIMIT,
          select: { gross: true, payout: true, commission: true, net: true, commissionRateSnapshot: true, commissionBaseRateSnapshot: true, commissionPromotionApplied: true, status: true, calculatedAt: true, reconciledAt: true, approvedAt: true, draw: { select: { name: true } }, agent: { select: { code: true, name: true } }, reconciledBy: { select: { displayName: true } }, approvedBy: { select: { displayName: true } } },
        })
      : Promise.resolve([]),
    wantsEvidence
      ? prisma.billAttachment.findMany({
          where: scope,
          orderBy: { createdAt: "desc" },
          take: DETAIL_LIMIT,
          select: { type: true, originalName: true, mimeType: true, fileSize: true, status: true, verifiedAt: true, rejectionReason: true, createdAt: true, bill: { select: { drawSequence: true, title: true } }, uploadedBy: { select: { displayName: true } }, verifiedBy: { select: { displayName: true } } },
        })
      : Promise.resolve([]),
    wantsEvidence
      ? prisma.billPayment.findMany({
          where: scope,
          orderBy: { createdAt: "desc" },
          take: DETAIL_LIMIT,
          select: { amount: true, paidAt: true, paymentMethod: true, bankName: true, verificationStatus: true, verifiedAt: true, rejectionReason: true, createdAt: true, bill: { select: { drawSequence: true, title: true } }, verifiedBy: { select: { displayName: true } } },
        })
      : Promise.resolve([]),
    wantsAudit
      ? prisma.auditEvent.findMany({
          where: scope,
          orderBy: { createdAt: "desc" },
          take: DETAIL_LIMIT,
          select: { action: true, entityType: true, entityId: true, reason: true, createdAt: true, actor: { select: { displayName: true, role: true } } },
        })
      : Promise.resolve([]),
  ]);

  return {
    accessMode: "READ_ONLY" as const,
    organizationScope: actor.organizationId,
    queryIntent: {
      wantsAll,
      includedDetailModules: [
        wantsUsers && "users",
        wantsBills && "bills_and_items",
        wantsResults && "results",
        wantsSettlement && "settlements",
        wantsEvidence && "evidence_and_payments",
        wantsAudit && "audit",
      ].filter(Boolean),
    },
    safety: {
      mutationToolsAvailable: false,
      excludedSensitiveFields: [
        "passwordHash",
        "session/tokenHash",
        "storageKey/checksum/idempotencyKey",
        "transactionReference",
        "requestId/ipAddress/userAgent",
        "chat message content",
        "raw audit before/after JSON",
      ],
      detailLimitPerModule: DETAIL_LIMIT,
    },
    catalog: {
      users: userGroups.map((row) => ({ role: row.role, status: row.status, count: row._count._all })),
      agents: agentGroups.map((row) => ({ status: row.status, count: row._count._all })),
      prizeTypes: prizeTypes.length,
      draws: countByStatus(draws.map((draw) => ({ status: draw.status, count: 1 }))),
      bills: countByStatus(billTallies),
      attachments: attachmentGroups.map((row) => ({ type: row.type, status: row.status, count: row._count._all })),
      payments: paymentGroups.map((row) => ({ status: row.verificationStatus, count: row._count._all, amount: moneyText(row._sum.amount) })),
      results: resultGroups.map((row) => ({ status: row.status, count: row._count._all })),
      settlements: settlementGroups.map((row) => ({ status: row.status, count: row._count._all, gross: moneyText(row._sum.gross), payout: moneyText(row._sum.payout), commission: moneyText(row._sum.commission), net: moneyText(row._sum.net) })),
      audit: auditGroups.map((row) => ({ action: row.action, count: row._count._all })),
      ownerChat: { conversations: conversationCount, messages: messageCount },
    },
    rulebook: prizeTypes.map((row) => ({ code: row.code, name: sanitizeLabel(row.name), digits: row.digits, resultDigits: row.resultDigits ?? row.digits, matchRule: row.matchRule, payoutRate: rateDecimal(row.payoutRate).toFixed(4), maxStakePerItem: moneyDecimalOrNull(row.maxStakePerItem)?.toFixed(2) ?? null, isActive: row.isActive })),
    directory: {
      /*
       * ส่งเงื่อนไขโปรโมชั่นไปด้วย ไม่ใช่แค่เรตปกติ
       *
       * ถ้าผู้ช่วยเห็นแต่เรตปกติ มันจะตอบว่าค่าคอมคือ 30% ทั้งที่งวดนั้นได้ 32%
       * แล้วคำตอบในแชทจะขัดกับตัวเลขบนหน้าจอ ซึ่งทำให้คนไม่เชื่อทั้งสองที่
       */
      agents: agents.map((row) => ({
        code: row.code,
        name: sanitizeLabel(row.name),
        status: row.status,
        commissionRate: rateDecimal(row.commissionRate).toFixed(4),
        laoCommissionRate: rateDecimal(row.laoCommissionRate).toFixed(4),
        creditLimit: moneyDecimalOrNull(row.creditLimit)?.toFixed(2) ?? null,
        perNumberLimit: moneyDecimalOrNull(row.perNumberLimit)?.toFixed(2) ?? null,
        commissionPromotion: row.commissionPromotionStartsOn && row.commissionPromotionEndsOn ? {
          startsOn: row.commissionPromotionStartsOn.toISOString().slice(0, 10),
          endsOn: row.commissionPromotionEndsOn.toISOString().slice(0, 10),
          thaiMinGross: moneyDecimalOrNull(row.commissionPromotionThaiMinGross)?.toFixed(2) ?? null,
          thaiRate: rateDecimalOrNull(row.commissionPromotionThaiRate)?.toFixed(4) ?? null,
          laoMinGross: moneyDecimalOrNull(row.commissionPromotionLaoMinGross)?.toFixed(2) ?? null,
          laoRate: rateDecimalOrNull(row.commissionPromotionLaoRate)?.toFixed(4) ?? null,
          note: "ค่าคอมที่คำนวณแล้วเทียบเกณฑ์จากยอดสะสมทุกงวดที่คำนวณแล้วในช่วงโปรโมชั่น หวยลาวรวมแบบชุด ไม่รวมไทยกับลาว ส่วนค่าประมาณของงวดที่ยังไม่คำนวณดูจากยอดของงวดนั้นงวดเดียว",
        } : null,
      })),
      draws: draws.slice(0, DETAIL_LIMIT).map((row) => ({ name: sanitizeLabel(row.name), status: row.status, opensAt: row.opensAt.toISOString(), cutoffAt: row.cutoffAt.toISOString(), lockedAt: iso(row.lockedAt), closedAt: iso(row.closedAt) })),
      drawsTruncated: draws.length > DETAIL_LIMIT,
    },
    details: {
      users: users.map((row) => ({ login: row.login, displayName: sanitizeLabel(row.displayName), role: row.role, status: row.status, mustChangePassword: row.mustChangePassword, lastLoginAt: iso(row.lastLoginAt), createdAt: row.createdAt.toISOString() })),
      bills: bills.map((bill) => ({ billNumber: visibleBillNumber(bill.drawSequence), customerReference: sanitizeLabel(bill.title), status: bill.status, draw: sanitizeLabel(drawDisplayName(bill.draw.name)), agent: `${bill.agent.code} · ${sanitizeLabel(bill.agent.name)}`, createdBy: sanitizeLabel(bill.createdBy.displayName), totalStake: moneyDecimal(bill.totalStake).toFixed(2), totalPayout: moneyDecimal(bill.totalPayout).toFixed(2), confirmedAt: iso(bill.confirmedAt), cancelledAt: iso(bill.cancelledAt), cancelReason: sanitizeLabel(bill.cancelReason), cancelRequestedAt: iso(bill.cancelRequestedAt), cancelRequestReason: sanitizeLabel(bill.cancelRequestReason), createdAt: bill.createdAt.toISOString(), items: bill.items.map((item) => ({ prizeType: sanitizeLabel(item.prizeType.name), number: item.number, stake: moneyDecimal(item.stake).toFixed(2), payoutRate: rateDecimal(item.payoutRateSnapshot).toFixed(4), isWinner: item.isWinner, payout: moneyDecimal(item.payout).toFixed(2) })) })),
      results: results.map((row) => ({ draw: sanitizeLabel(drawDisplayName(row.draw.name)), prizeType: sanitizeLabel(row.prizeType.name), value: row.value, version: row.version, status: row.status, maker: sanitizeLabel(row.maker.displayName), checker: sanitizeLabel(row.checker?.displayName), enteredAt: row.enteredAt.toISOString(), checkedAt: iso(row.checkedAt), rejectReason: sanitizeLabel(row.rejectReason) })),
      settlements: settlements.map((row) => ({ draw: sanitizeLabel(drawDisplayName(row.draw.name)), agent: `${row.agent.code} · ${sanitizeLabel(row.agent.name)}`, gross: moneyDecimal(row.gross).toFixed(2), payout: moneyDecimal(row.payout).toFixed(2), commission: moneyDecimal(row.commission).toFixed(2), net: moneyDecimal(row.net).toFixed(2), commissionRate: rateDecimal(row.commissionRateSnapshot).toFixed(4), baseCommissionRate: rateDecimalOrNull(row.commissionBaseRateSnapshot)?.toFixed(4) ?? null, promotionApplied: row.commissionPromotionApplied, status: row.status, calculatedAt: row.calculatedAt.toISOString(), reconciledBy: sanitizeLabel(row.reconciledBy?.displayName), reconciledAt: iso(row.reconciledAt), approvedBy: sanitizeLabel(row.approvedBy?.displayName), approvedAt: iso(row.approvedAt) })),
      evidence: evidence.map((row) => ({ billNumber: visibleBillNumber(row.bill.drawSequence), customerReference: sanitizeLabel(row.bill.title), type: row.type, originalName: sanitizeLabel(row.originalName), mimeType: row.mimeType, fileSize: row.fileSize, status: row.status, uploadedBy: sanitizeLabel(row.uploadedBy.displayName), verifiedBy: sanitizeLabel(row.verifiedBy?.displayName), verifiedAt: iso(row.verifiedAt), rejectionReason: sanitizeLabel(row.rejectionReason), createdAt: row.createdAt.toISOString() })),
      payments: payments.map((row) => ({ billNumber: visibleBillNumber(row.bill.drawSequence), customerReference: sanitizeLabel(row.bill.title), amount: moneyDecimal(row.amount).toFixed(2), paidAt: row.paidAt.toISOString(), paymentMethod: sanitizeLabel(row.paymentMethod), bankName: sanitizeLabel(row.bankName), status: row.verificationStatus, verifiedBy: sanitizeLabel(row.verifiedBy?.displayName), verifiedAt: iso(row.verifiedAt), rejectionReason: sanitizeLabel(row.rejectionReason), createdAt: row.createdAt.toISOString() })),
      audit: audits.map((row) => ({ action: row.action, entityType: sanitizeLabel(row.entityType), entityId: row.entityId, actor: sanitizeLabel(row.actor?.displayName), actorRole: row.actor?.role ?? null, reason: sanitizeLabel(row.reason), createdAt: row.createdAt.toISOString() })),
    },
  };
}
