-- CreateTable
CREATE TABLE "AiAgentProactiveConfig" (
    "agentId" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "allowPersonalReminders" BOOLEAN NOT NULL DEFAULT true,
    "ratePerMinute" INTEGER NOT NULL DEFAULT 20,
    "ratePerHour" INTEGER NOT NULL DEFAULT 120,
    "updatedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AiAgentProactiveTarget" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiAgentProactiveTarget_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "AiAgentProactiveConfig" ("agentId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiAgentProactiveTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scheduleKind" TEXT NOT NULL,
    "runAt" DATETIME,
    "timeOfDay" TEXT,
    "weekdays" TEXT NOT NULL DEFAULT '[]',
    "intervalMinutes" INTEGER,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    "targetKind" TEXT NOT NULL DEFAULT 'SELF',
    "targetRefId" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'PROMPT',
    "prompt" TEXT NOT NULL,
    "title" TEXT,
    "skipIfEmpty" BOOLEAN NOT NULL DEFAULT false,
    "followUpOfId" TEXT,
    "followUpDepth" INTEGER NOT NULL DEFAULT 0,
    "ownerConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "nextRunAt" DATETIME,
    "lastRunAt" DATETIME,
    "lastStatus" TEXT,
    "lastError" TEXT,
    "lastMessageId" TEXT,
    "lastConversationId" TEXT,
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiAgentProactiveTask_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "AiAgentProactiveConfig" ("agentId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiAgentProactiveLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "taskId" TEXT,
    "dedupSlot" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiAgentProactiveLog_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "AiAgentProactiveConfig" ("agentId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AiAgentProactiveTarget_agentId_kind_refId_key" ON "AiAgentProactiveTarget"("agentId", "kind", "refId");

-- CreateIndex
CREATE INDEX "AiAgentProactiveTask_enabled_nextRunAt_idx" ON "AiAgentProactiveTask"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "AiAgentProactiveTask_agentId_idx" ON "AiAgentProactiveTask"("agentId");

-- CreateIndex
CREATE INDEX "AiAgentProactiveTask_ownerId_idx" ON "AiAgentProactiveTask"("ownerId");

-- CreateIndex
CREATE INDEX "AiAgentProactiveLog_agentId_createdAt_idx" ON "AiAgentProactiveLog"("agentId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AiAgentProactiveLog_agentId_dedupSlot_key" ON "AiAgentProactiveLog"("agentId", "dedupSlot");
