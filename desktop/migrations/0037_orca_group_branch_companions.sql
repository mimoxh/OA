-- 迁移 0037：普通群私密支线的独立编号（v5 Phase 3），纯增量
-- 新建 OrcaGroupBranch（群 × Bot 的隐藏伴生会话）与 OrcaGroupBranchRead（个人支线已读位置），Message 新增可空列 orcaBranchAnchorSeq 及索引；不改写任何已有数据，存量支线消息留在原群。
-- AlterTable
ALTER TABLE "Message" ADD COLUMN "orcaBranchAnchorSeq" INTEGER;

-- CreateTable
CREATE TABLE "OrcaGroupBranch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "branchConversationId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaGroupBranch_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaGroupBranch_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaGroupBranch_branchConversationId_fkey" FOREIGN KEY ("branchConversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaGroupBranchRead" (
    "branchId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "lastReadSeq" INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY ("branchId", "userId"),
    CONSTRAINT "OrcaGroupBranchRead_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "OrcaGroupBranch" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaGroupBranchRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "OrcaGroupBranch_branchConversationId_key" ON "OrcaGroupBranch"("branchConversationId");

-- CreateIndex
CREATE INDEX "OrcaGroupBranch_botId_idx" ON "OrcaGroupBranch"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaGroupBranch_conversationId_botId_key" ON "OrcaGroupBranch"("conversationId", "botId");

-- CreateIndex
CREATE INDEX "OrcaGroupBranchRead_userId_idx" ON "OrcaGroupBranchRead"("userId");

-- CreateIndex
CREATE INDEX "Message_conversationId_orcaBranchAnchorSeq_idx" ON "Message"("conversationId", "orcaBranchAnchorSeq");
