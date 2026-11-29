-- สร้างโดย scripts/d1/build-schema.ts ห้ามแก้ด้วยมือ
-- CHECK constraint ชื่อเดียวกับ Postgres (batch.ts แยกชนิด error ด้วยชื่อ)
-- CreateTable
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Bangkok',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "billSequence" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "telegramUserId" TEXT,
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" DATETIME,
    "avatarKey" TEXT,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "writeToken" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "users_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" DATETIME,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    CONSTRAINT "sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "agents" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "commissionRate" BIGINT NOT NULL,
    "laoCommissionRate" BIGINT NOT NULL DEFAULT 280000,
    "commissionRateUpdatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commissionPromotionStartsOn" DATETIME,
    "commissionPromotionEndsOn" DATETIME,
    "commissionPromotionThaiMinGross" BIGINT,
    "commissionPromotionLaoMinGross" BIGINT,
    "commissionPromotionThaiRate" BIGINT,
    "commissionPromotionLaoRate" BIGINT,
    "creditLimit" BIGINT,
    "perNumberLimit" BIGINT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "userId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "writeToken" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "agents_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "agents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "agents_commission_promotion_all_or_none" CHECK (("commissionPromotionStartsOn" IS NULL
    AND "commissionPromotionEndsOn" IS NULL
    AND "commissionPromotionThaiMinGross" IS NULL
    AND "commissionPromotionLaoMinGross" IS NULL
    AND "commissionPromotionThaiRate" IS NULL
    AND "commissionPromotionLaoRate" IS NULL)
  OR
  ("commissionPromotionStartsOn" IS NOT NULL
    AND "commissionPromotionEndsOn" IS NOT NULL
    AND ("commissionPromotionThaiMinGross" IS NOT NULL OR "commissionPromotionLaoMinGross" IS NOT NULL)
    AND ("commissionPromotionThaiMinGross" IS NULL) = ("commissionPromotionThaiRate" IS NULL)
    AND ("commissionPromotionLaoMinGross" IS NULL) = ("commissionPromotionLaoRate" IS NULL))),
    CONSTRAINT "agents_commission_promotion_valid" CHECK ("commissionPromotionStartsOn" IS NULL
  OR (
    "commissionPromotionStartsOn" <= "commissionPromotionEndsOn"
    AND ("commissionPromotionThaiMinGross" IS NULL OR "commissionPromotionThaiMinGross" > 0)
    AND ("commissionPromotionLaoMinGross" IS NULL OR "commissionPromotionLaoMinGross" > 0)
    AND ("commissionPromotionThaiRate" IS NULL OR ("commissionPromotionThaiRate" >= 0 AND "commissionPromotionThaiRate" <= 1000000))
    AND ("commissionPromotionLaoRate" IS NULL OR ("commissionPromotionLaoRate" >= 0 AND "commissionPromotionLaoRate" <= 1000000))
  ))
);

-- CreateTable
CREATE TABLE "prize_types" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "code" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "digits" INTEGER NOT NULL,
    "resultDigits" INTEGER,
    "matchRule" TEXT NOT NULL DEFAULT 'EXACT',
    "lotteryType" TEXT NOT NULL DEFAULT 'THAI_GOVERNMENT',
    "payoutRate" BIGINT NOT NULL,
    "maxStakePerItem" BIGINT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "writeToken" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "prize_types_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "draws" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "lotteryType" TEXT NOT NULL DEFAULT 'THAI_GOVERNMENT',
    "drawDate" DATETIME,
    "laoFamilyId" TEXT,
    "opensAt" DATETIME NOT NULL,
    "cutoffAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "writeToken" TEXT,
    "numberCap" BIGINT DEFAULT 200000,
    "officialNumber" TEXT,
    "resultAt" DATETIME,
    "billSequence" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" DATETIME,
    "closedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "draws_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "number_usage" (
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "usedStake" BIGINT NOT NULL DEFAULT 0,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "capStake" BIGINT,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("drawId", "prizeTypeId", "number"),
    CONSTRAINT "number_usage_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "number_usage_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "number_usage_within_cap" CHECK ("capStake" IS NULL OR "usedStake" <= "capStake")
);

-- CreateTable
CREATE TABLE "number_cap_overrides" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "cap" BIGINT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "writeToken" TEXT,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "number_cap_overrides_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "number_cap_overrides_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "restricted_numbers" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payoutRate" BIGINT,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "restricted_numbers_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "restricted_numbers_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "restricted_numbers_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "restricted_numbers_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bills" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "billNumber" TEXT,
    "drawSequence" INTEGER,
    "sequencePeriod" TEXT,
    "title" TEXT NOT NULL,
    "submissionKey" TEXT,
    "slipId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "writeToken" TEXT,
    "totalStake" BIGINT NOT NULL DEFAULT 0,
    "totalPayout" BIGINT NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "confirmedAt" DATETIME,
    "cancelledById" TEXT,
    "cancelledAt" DATETIME,
    "cancelReason" TEXT,
    "cancelRequestedById" TEXT,
    "cancelRequestedAt" DATETIME,
    "cancelRequestReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "bills_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bills_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bills_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bills_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bills_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "bills_cancelRequestedById_fkey" FOREIGN KEY ("cancelRequestedById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "agent_bill_counters" (
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "lastSequence" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("agentId", "period"),
    CONSTRAINT "agent_bill_counters_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "agent_bill_counters_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bill_items" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "numberKey" TEXT NOT NULL,
    "stake" BIGINT NOT NULL,
    "packagePrice" BIGINT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "payoutRateSnapshot" BIGINT NOT NULL,
    "isWinner" BOOLEAN NOT NULL DEFAULT false,
    "payout" BIGINT NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bill_items_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_items_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bills" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_items_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bill_items_quantity_positive" CHECK ("quantity" > 0)
);

-- CreateTable
CREATE TABLE "bill_item_winning_prizes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "billItemId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "prizeKey" TEXT NOT NULL,
    "prizeLabelSnapshot" TEXT NOT NULL,
    "payoutRateSnapshot" BIGINT NOT NULL,
    "payout" BIGINT NOT NULL,
    "resultValue" TEXT NOT NULL,
    "isPaid" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "bill_item_winning_prizes_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_item_winning_prizes_billItemId_fkey" FOREIGN KEY ("billItemId") REFERENCES "bill_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_item_winning_prizes_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bill_attachments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "paymentId" TEXT,
    "type" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "uploadedById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "verifiedById" TEXT,
    "verifiedAt" DATETIME,
    "rejectionReason" TEXT,
    "replacesId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "bill_attachments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_attachments_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bills" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_attachments_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "bill_payments" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "bill_attachments_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "bill_attachments_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "bill_attachments_replacesId_fkey" FOREIGN KEY ("replacesId") REFERENCES "bill_attachments" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bill_payments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "paidAt" DATETIME NOT NULL,
    "paymentMethod" TEXT NOT NULL,
    "bankName" TEXT,
    "transactionReference" TEXT,
    "note" TEXT,
    "verificationStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "verifiedById" TEXT,
    "verifiedAt" DATETIME,
    "rejectionReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "bill_payments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_payments_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bills" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bill_payments_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "results" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "prizeTypeId" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "values" JSONB NOT NULL DEFAULT '[]',
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "writeToken" TEXT,
    "makerId" TEXT NOT NULL,
    "enteredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkerId" TEXT,
    "checkedAt" DATETIME,
    "rejectReason" TEXT,
    CONSTRAINT "results_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "results_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "results_prizeTypeId_fkey" FOREIGN KEY ("prizeTypeId") REFERENCES "prize_types" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "results_makerId_fkey" FOREIGN KEY ("makerId") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "results_checkerId_fkey" FOREIGN KEY ("checkerId") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "settlements" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "gross" BIGINT NOT NULL,
    "payout" BIGINT NOT NULL,
    "commission" BIGINT NOT NULL,
    "net" BIGINT NOT NULL,
    "commissionRateSnapshot" BIGINT NOT NULL,
    "commissionBaseRateSnapshot" BIGINT,
    "commissionPromotionApplied" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "writeToken" TEXT,
    "calculatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reconciledById" TEXT,
    "reconciledAt" DATETIME,
    "approvedById" TEXT,
    "approvedAt" DATETIME,
    CONSTRAINT "settlements_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "settlements_drawId_fkey" FOREIGN KEY ("drawId") REFERENCES "draws" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "settlements_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "settlements_reconciledById_fkey" FOREIGN KEY ("reconciledById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "settlements_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "agent_commission_payments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "periodMonth" DATETIME NOT NULL,
    "thaiCommissionSnapshot" BIGINT NOT NULL,
    "laoCommissionSnapshot" BIGINT NOT NULL,
    "totalCommissionSnapshot" BIGINT NOT NULL,
    "settlementCountSnapshot" INTEGER NOT NULL,
    "paidAt" DATETIME NOT NULL,
    "paidById" TEXT,
    "note" TEXT,
    "voidedAt" DATETIME,
    "voidedById" TEXT,
    "writeToken" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "agent_commission_payments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "agent_commission_payments_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "agent_commission_payments_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "agent_commission_payments_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "requestId" TEXT,
    "ipAddress" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "audit_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "owner_chat_conversations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "owner_chat_conversations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "owner_chat_conversations_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "owner_chat_messages" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "owner_chat_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "owner_chat_conversations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "batch_guards" (
    "name" TEXT NOT NULL PRIMARY KEY,
    CONSTRAINT "batch_guards_never" CHECK (0)
);

-- CreateIndex
CREATE UNIQUE INDEX "users_telegramUserId_key" ON "users"("telegramUserId");

-- CreateIndex
CREATE INDEX "users_organizationId_role_idx" ON "users"("organizationId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "users_organizationId_login_key" ON "users"("organizationId", "login");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_tokenHash_key" ON "sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "sessions_userId_idx" ON "sessions"("userId");

-- CreateIndex
CREATE INDEX "sessions_expiresAt_idx" ON "sessions"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "agents_userId_key" ON "agents"("userId");

-- CreateIndex
CREATE INDEX "agents_organizationId_status_idx" ON "agents"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "agents_organizationId_code_key" ON "agents"("organizationId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "prize_types_organizationId_code_key" ON "prize_types"("organizationId", "code");

-- CreateIndex
CREATE INDEX "draws_organizationId_name_idx" ON "draws"("organizationId", "name");

-- CreateIndex
CREATE INDEX "draws_organizationId_status_idx" ON "draws"("organizationId", "status");

-- CreateIndex
CREATE INDEX "draws_organizationId_laoFamilyId_idx" ON "draws"("organizationId", "laoFamilyId");

-- CreateIndex
CREATE INDEX "draws_organizationId_cutoffAt_idx" ON "draws"("organizationId", "cutoffAt");

-- CreateIndex
CREATE INDEX "draws_organizationId_lotteryType_cutoffAt_idx" ON "draws"("organizationId", "lotteryType", "cutoffAt");

-- CreateIndex
CREATE INDEX "draws_status_cutoffAt_idx" ON "draws"("status", "cutoffAt");

-- CreateIndex
CREATE INDEX "number_usage_organizationId_drawId_idx" ON "number_usage"("organizationId", "drawId");

-- CreateIndex
CREATE INDEX "number_cap_overrides_organizationId_drawId_idx" ON "number_cap_overrides"("organizationId", "drawId");

-- CreateIndex
CREATE UNIQUE INDEX "number_cap_overrides_drawId_prizeTypeId_number_key" ON "number_cap_overrides"("drawId", "prizeTypeId", "number");

-- CreateIndex
CREATE INDEX "restricted_numbers_organizationId_drawId_idx" ON "restricted_numbers"("organizationId", "drawId");

-- CreateIndex
CREATE UNIQUE INDEX "restricted_numbers_drawId_prizeTypeId_number_key" ON "restricted_numbers"("drawId", "prizeTypeId", "number");

-- CreateIndex
CREATE INDEX "bills_organizationId_slipId_idx" ON "bills"("organizationId", "slipId");

-- CreateIndex
CREATE INDEX "bills_organizationId_createdAt_idx" ON "bills"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "bills_organizationId_drawId_status_idx" ON "bills"("organizationId", "drawId", "status");

-- CreateIndex
CREATE INDEX "bills_organizationId_agentId_drawId_idx" ON "bills"("organizationId", "agentId", "drawId");

-- CreateIndex
CREATE INDEX "bills_organizationId_agentId_createdAt_idx" ON "bills"("organizationId", "agentId", "createdAt");

-- CreateIndex
CREATE INDEX "bills_organizationId_status_createdAt_idx" ON "bills"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "bills_organizationId_agentId_status_createdAt_idx" ON "bills"("organizationId", "agentId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "bills_organizationId_drawId_agentId_status_idx" ON "bills"("organizationId", "drawId", "agentId", "status");

-- CreateIndex
CREATE INDEX "bills_organizationId_agentId_status_title_idx" ON "bills"("organizationId", "agentId", "status", "title");

-- CreateIndex
CREATE UNIQUE INDEX "bills_organizationId_billNumber_key" ON "bills"("organizationId", "billNumber");

-- CreateIndex
CREATE UNIQUE INDEX "bills_agentId_sequencePeriod_drawSequence_drawId_key" ON "bills"("agentId", "sequencePeriod", "drawSequence", "drawId");

-- CreateIndex
CREATE UNIQUE INDEX "bills_organizationId_submissionKey_drawId_key" ON "bills"("organizationId", "submissionKey", "drawId");

-- CreateIndex
CREATE INDEX "agent_bill_counters_organizationId_period_idx" ON "agent_bill_counters"("organizationId", "period");

-- CreateIndex
CREATE INDEX "bill_items_billId_idx" ON "bill_items"("billId");

-- CreateIndex
CREATE INDEX "bill_items_organizationId_prizeTypeId_number_idx" ON "bill_items"("organizationId", "prizeTypeId", "number");

-- CreateIndex
CREATE INDEX "bill_item_winning_prizes_organizationId_prizeTypeId_idx" ON "bill_item_winning_prizes"("organizationId", "prizeTypeId");

-- CreateIndex
CREATE INDEX "bill_item_winning_prizes_billItemId_isPaid_idx" ON "bill_item_winning_prizes"("billItemId", "isPaid");

-- CreateIndex
CREATE INDEX "bill_item_winning_prizes_organizationId_createdAt_idx" ON "bill_item_winning_prizes"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "bill_item_winning_prizes_billItemId_prizeKey_key" ON "bill_item_winning_prizes"("billItemId", "prizeKey");

-- CreateIndex
CREATE UNIQUE INDEX "bill_attachments_storageKey_key" ON "bill_attachments"("storageKey");

-- CreateIndex
CREATE UNIQUE INDEX "bill_attachments_idempotencyKey_key" ON "bill_attachments"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "bill_attachments_replacesId_key" ON "bill_attachments"("replacesId");

-- CreateIndex
CREATE INDEX "bill_attachments_organizationId_checksum_idx" ON "bill_attachments"("organizationId", "checksum");

-- CreateIndex
CREATE INDEX "bill_attachments_billId_status_idx" ON "bill_attachments"("billId", "status");

-- CreateIndex
CREATE INDEX "bill_attachments_organizationId_status_createdAt_idx" ON "bill_attachments"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "bill_payments_billId_key" ON "bill_payments"("billId");

-- CreateIndex
CREATE INDEX "bill_payments_organizationId_verificationStatus_createdAt_idx" ON "bill_payments"("organizationId", "verificationStatus", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "bill_payments_organizationId_transactionReference_key" ON "bill_payments"("organizationId", "transactionReference");

-- CreateIndex
CREATE INDEX "results_organizationId_drawId_status_idx" ON "results"("organizationId", "drawId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "results_drawId_prizeTypeId_version_key" ON "results"("drawId", "prizeTypeId", "version");

-- CreateIndex
CREATE INDEX "settlements_organizationId_drawId_idx" ON "settlements"("organizationId", "drawId");

-- CreateIndex
CREATE INDEX "settlements_organizationId_agentId_drawId_idx" ON "settlements"("organizationId", "agentId", "drawId");

-- CreateIndex
CREATE UNIQUE INDEX "settlements_drawId_agentId_key" ON "settlements"("drawId", "agentId");

-- CreateIndex
CREATE INDEX "agent_commission_payments_organizationId_periodMonth_voidedAt_idx" ON "agent_commission_payments"("organizationId", "periodMonth", "voidedAt");

-- CreateIndex
CREATE INDEX "agent_commission_payments_agentId_periodMonth_idx" ON "agent_commission_payments"("agentId", "periodMonth");

-- CreateIndex
CREATE UNIQUE INDEX "agent_commission_payments_organizationId_agentId_periodMonth_key" ON "agent_commission_payments"("organizationId", "agentId", "periodMonth");

-- CreateIndex
CREATE INDEX "audit_events_organizationId_entityType_entityId_idx" ON "audit_events"("organizationId", "entityType", "entityId");

-- CreateIndex
CREATE INDEX "audit_events_organizationId_actorId_createdAt_idx" ON "audit_events"("organizationId", "actorId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_events_organizationId_createdAt_idx" ON "audit_events"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "owner_chat_conversations_organizationId_ownerId_updatedAt_idx" ON "owner_chat_conversations"("organizationId", "ownerId", "updatedAt");

-- CreateIndex
CREATE INDEX "owner_chat_messages_conversationId_createdAt_idx" ON "owner_chat_messages"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "owner_chat_messages_conversationId_sequence_key" ON "owner_chat_messages"("conversationId", "sequence");

