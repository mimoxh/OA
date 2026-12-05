-- 0018：AI Studio 情境协作侧栏与多步复合执行计划（AiActionPlan）。
-- 纯增量：新建 AiActionPlan 表；Conversation / Message / AiActionDraft 只加可空或带默认值的列与索引，不重建、不改写旧数据。
-- 存量会话 studio = false（照常出现在 IM 列表），存量消息 pageContext 与存量动作草稿 planId / planStep 为 NULL；回滚旧版本应用无需回滚数据库。
ALTER TABLE "Conversation" ADD COLUMN "studio" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Message" ADD COLUMN "pageContext" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "planId" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "planStep" INTEGER;
CREATE TABLE "AiActionPlan" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "steps" TEXT NOT NULL DEFAULT '[]',
    "currentStep" INTEGER,
    "source" TEXT NOT NULL DEFAULT 'im',
    "agentId" TEXT,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT,
    "botUserId" TEXT,
    "messageId" TEXT,
    "auditJson" TEXT,
    "error" TEXT,
    "approvedAt" DATETIME,
    "finishedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiActionPlan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiActionPlan_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AiActionPlan_userId_status_createdAt_idx" ON "AiActionPlan"("userId", "status", "createdAt");
CREATE INDEX "AiActionPlan_conversationId_idx" ON "AiActionPlan"("conversationId");
CREATE INDEX "AiActionPlan_messageId_idx" ON "AiActionPlan"("messageId");
CREATE INDEX "AiActionDraft_planId_idx" ON "AiActionDraft"("planId");
