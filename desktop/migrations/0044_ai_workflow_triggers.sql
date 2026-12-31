-- 迁移 0044：AI 工作流的触发，纯增量
-- 新建 WorkflowTrigger（定时与事件触发器）、WorkflowEvent（业务事件 Outbox，与业务写入同一事务）。

-- CreateTable
CREATE TABLE "WorkflowTrigger" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "configJson" TEXT NOT NULL DEFAULT '{}',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" DATETIME,
    "lockedUntil" DATETIME,
    "lastStatus" TEXT,
    "lastError" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WorkflowTrigger_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "changeJson" TEXT NOT NULL DEFAULT '{}',
    "actorId" TEXT,
    "chainDepth" INTEGER NOT NULL DEFAULT 0,
    "originRunId" TEXT,
    "processedAt" DATETIME,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "WorkflowTrigger_workflowId_idx" ON "WorkflowTrigger"("workflowId");

-- CreateIndex
CREATE INDEX "WorkflowTrigger_kind_enabled_nextRunAt_idx" ON "WorkflowTrigger"("kind", "enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "WorkflowEvent_processedAt_createdAt_idx" ON "WorkflowEvent"("processedAt", "createdAt");
