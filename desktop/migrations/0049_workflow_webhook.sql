-- 迁移 0049：工作流入站 Webhook，纯增量
-- 新建 WorkflowWebhook（地址、加密的签名密钥、启停）。触发结果写进已有的 WorkflowTriggerHistory，不改其他表。

-- CreateTable
CREATE TABLE "WorkflowWebhook" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "secretEncrypted" TEXT NOT NULL,
    "pathToken" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "allowReplayWindowSec" INTEGER NOT NULL DEFAULT 300,
    "lastTriggeredAt" DATETIME,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WorkflowWebhook_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowWebhook_pathToken_key" ON "WorkflowWebhook"("pathToken");

-- CreateIndex
CREATE INDEX "WorkflowWebhook_workflowId_createdAt_idx" ON "WorkflowWebhook"("workflowId", "createdAt");

