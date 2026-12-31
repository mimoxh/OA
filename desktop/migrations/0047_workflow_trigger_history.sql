-- 迁移 0047：工作流触发器升级，纯增量
-- WorkflowTrigger 加事件类型、条件与固定输入（均可空，旧触发器仍按 configJson 触发）；新建 WorkflowTriggerHistory（触发历史）。

-- AlterTable
ALTER TABLE "WorkflowTrigger" ADD COLUMN "conditionsJson" TEXT;
ALTER TABLE "WorkflowTrigger" ADD COLUMN "eventType" TEXT;
ALTER TABLE "WorkflowTrigger" ADD COLUMN "fixedInputJson" TEXT;

-- CreateTable
CREATE TABLE "WorkflowTriggerHistory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "triggerId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "runId" TEXT,
    "scheduledAt" DATETIME,
    "eventType" TEXT,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowTriggerHistory_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WorkflowTriggerHistory_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "WorkflowTriggerHistory_workflowId_createdAt_idx" ON "WorkflowTriggerHistory"("workflowId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowTriggerHistory_status_createdAt_idx" ON "WorkflowTriggerHistory"("status", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowTriggerHistory_runId_idx" ON "WorkflowTriggerHistory"("runId");

