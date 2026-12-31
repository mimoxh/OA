-- 迁移 0046：AI 工作流的模型用量，纯增量
-- 新建 WorkflowAiUsage：每次调用模型记一行，不含提示词与回答。各 id 不设外键，流程、运行或模型服务删除后仍保留。

-- CreateTable
CREATE TABLE "WorkflowAiUsage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT,
    "runId" TEXT,
    "nodeRunId" TEXT,
    "userId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "durationMs" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "WorkflowAiUsage_workflowId_createdAt_idx" ON "WorkflowAiUsage"("workflowId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowAiUsage_runId_idx" ON "WorkflowAiUsage"("runId");

-- CreateIndex
CREATE INDEX "WorkflowAiUsage_userId_createdAt_idx" ON "WorkflowAiUsage"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowAiUsage_createdAt_idx" ON "WorkflowAiUsage"("createdAt");
