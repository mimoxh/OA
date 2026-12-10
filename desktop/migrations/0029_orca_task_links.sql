-- 迁移 0029：Orca v4 任务与 Bot 会话 / 事项轻量关联表（OrcaTaskLink，纯增量）
-- 仅新增 OrcaTaskLink 表及索引，不重建或改写任何已有表与历史数据。

-- CreateTable
CREATE TABLE "OrcaTaskLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "projectId" TEXT,
    "botId" TEXT,
    "sessionId" TEXT,
    "botItemUid" TEXT,
    "commandId" TEXT,
    "source" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrcaTaskLink_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaTaskLink_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "OrcaTaskLink_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OrcaSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "OrcaTaskLink_taskId_createdAt_idx" ON "OrcaTaskLink"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "OrcaTaskLink_sessionId_idx" ON "OrcaTaskLink"("sessionId");

-- CreateIndex
CREATE INDEX "OrcaTaskLink_botId_botItemUid_idx" ON "OrcaTaskLink"("botId", "botItemUid");

-- CreateIndex
CREATE INDEX "OrcaTaskLink_projectId_idx" ON "OrcaTaskLink"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaTaskLink_commandId_taskId_key" ON "OrcaTaskLink"("commandId", "taskId");
