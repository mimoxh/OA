-- 迁移 0034：Orca 原生群组 → OA 群聊（v5 #12），纯增量
-- 新建 OrcaNativeGroup（所有者 + 群工作区 key / 群名去重，一对一指向 OA 群聊会话）与 OrcaNativeGroupMember（成员 Bot 与其群会话），不改写任何已有表。

-- CreateTable
CREATE TABLE "OrcaNativeGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerUserId" TEXT NOT NULL,
    "groupKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "lastSyncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaNativeGroup_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaNativeGroupMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "groupId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaNativeGroupMember_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "OrcaNativeGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaNativeGroupMember_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaNativeGroupMember_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OrcaSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "OrcaNativeGroup_conversationId_key" ON "OrcaNativeGroup"("conversationId");

-- CreateIndex
CREATE INDEX "OrcaNativeGroup_ownerUserId_idx" ON "OrcaNativeGroup"("ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaNativeGroup_ownerUserId_groupKey_key" ON "OrcaNativeGroup"("ownerUserId", "groupKey");

-- CreateIndex
CREATE INDEX "OrcaNativeGroupMember_botId_idx" ON "OrcaNativeGroupMember"("botId");

-- CreateIndex
CREATE INDEX "OrcaNativeGroupMember_sessionId_idx" ON "OrcaNativeGroupMember"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaNativeGroupMember_groupId_sessionId_key" ON "OrcaNativeGroupMember"("groupId", "sessionId");
