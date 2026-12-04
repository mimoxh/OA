-- CreateTable
CREATE TABLE "AiHermesPushConfig" (
    "profileId" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "pushAgentId" TEXT,
    "ratePerMinute" INTEGER NOT NULL DEFAULT 20,
    "ratePerHour" INTEGER NOT NULL DEFAULT 120,
    "updatedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiHermesPushConfig_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AiHermesProfile" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiHermesPushTarget" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "profileId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiHermesPushTarget_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AiHermesPushConfig" ("profileId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiHermesPushLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "profileId" TEXT NOT NULL,
    "targetId" TEXT,
    "dedupSlot" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiHermesPushLog_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AiHermesPushConfig" ("profileId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AiHermesPushTarget_profileId_kind_refId_key" ON "AiHermesPushTarget"("profileId", "kind", "refId");

-- CreateIndex
CREATE INDEX "AiHermesPushLog_profileId_createdAt_idx" ON "AiHermesPushLog"("profileId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AiHermesPushLog_profileId_dedupSlot_key" ON "AiHermesPushLog"("profileId", "dedupSlot");
