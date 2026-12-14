-- 迁移 0035：私有 Orca Bot 进普通 OA 群（v5 #14），纯增量
-- 新建 OrcaGroupBotMember（会话 + Bot 唯一，记录拉入人与私密支线对应的 Orca 话题），不改写任何已有表。

-- CreateTable
CREATE TABLE "OrcaGroupBotMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "addedById" TEXT,
    "orcaSessionId" TEXT,
    "sessionId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaGroupBotMember_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaGroupBotMember_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "OrcaGroupBotMember_botId_idx" ON "OrcaGroupBotMember"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaGroupBotMember_conversationId_botId_key" ON "OrcaGroupBotMember"("conversationId", "botId");
