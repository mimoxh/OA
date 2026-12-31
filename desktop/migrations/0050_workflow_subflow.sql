-- 迁移 0050：工作流子流程，纯增量
-- WorkflowRun 加父运行、发起它的节点执行（唯一，同一次节点执行至多一个子运行）与最外层运行，均可空；已有运行不受影响。

-- AlterTable
ALTER TABLE "WorkflowRun" ADD COLUMN "parentNodeRunId" TEXT;
ALTER TABLE "WorkflowRun" ADD COLUMN "parentRunId" TEXT;
ALTER TABLE "WorkflowRun" ADD COLUMN "rootRunId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_parentNodeRunId_key" ON "WorkflowRun"("parentNodeRunId");

-- CreateIndex
CREATE INDEX "WorkflowRun_parentRunId_idx" ON "WorkflowRun"("parentRunId");

-- CreateIndex
CREATE INDEX "WorkflowRun_rootRunId_idx" ON "WorkflowRun"("rootRunId");
