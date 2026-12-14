-- 迁移 0036：普通群私密支线（v5 #15），纯增量
-- Message 新增可空列 orcaBranchBotId（支线所属私有 Orca Bot）与 (conversationId, orcaBranchBotId) 索引；存量消息为 NULL（公开消息），不改写任何已有数据。
-- AlterTable
ALTER TABLE "Message" ADD COLUMN "orcaBranchBotId" TEXT;

-- CreateIndex
CREATE INDEX "Message_conversationId_orcaBranchBotId_idx" ON "Message"("conversationId", "orcaBranchBotId");
