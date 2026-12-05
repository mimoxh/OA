-- 0017：Unified Action Gateway 扩展 AI 动作草稿字段。
-- 纯增量：只给 AiActionDraft 增加列与复合索引；旧草稿默认 L2 / im / confirm。
-- 回滚旧版本应用无需回滚数据库（旧版本会忽略这些新列）。
ALTER TABLE "AiActionDraft" ADD COLUMN "actionName" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "riskLevel" TEXT NOT NULL DEFAULT 'L2';
ALTER TABLE "AiActionDraft" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'im';
ALTER TABLE "AiActionDraft" ADD COLUMN "executionMode" TEXT NOT NULL DEFAULT 'confirm';
ALTER TABLE "AiActionDraft" ADD COLUMN "diffJson" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "undoJson" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "undoneAt" DATETIME;
ALTER TABLE "AiActionDraft" ADD COLUMN "agentId" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "contextEntityType" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "contextEntityId" TEXT;
CREATE INDEX "AiActionDraft_userId_status_createdAt_idx" ON "AiActionDraft"("userId", "status", "createdAt");
