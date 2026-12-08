-- 迁移 0024：Orca 研发协同第二期（跨端续聊、受控虚拟执行者、任务自动研发闭环、多 Bot 会诊、Outbox 指令队列与项目群话题映射，纯增量）
-- 仅新增表、索引与可空/带默认值的增量列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaBridgeNode" ADD COLUMN "wakeWebhookUrlEncrypted" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "defaultExecutionMode" TEXT NOT NULL DEFAULT 'PLAN_FIRST';
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "autoPostMergeBotId" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "syncDualRemotes" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "wakeWebhookUrlEncrypted" TEXT;

-- CreateTable
CREATE TABLE "OrcaBotVirtualUser" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrcaBotVirtualUser_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaBotVirtualUser_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskOrcaRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "targetRepoId" TEXT NOT NULL,
    "assignedBotId" TEXT NOT NULL,
    "baseBranch" TEXT NOT NULL,
    "workBranch" TEXT,
    "executionMode" TEXT NOT NULL DEFAULT 'PLAN_FIRST',
    "acceptanceNotes" TEXT,
    "includeDocsAndAttachments" BOOLEAN NOT NULL DEFAULT true,
    "sourceSessionId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "statusText" TEXT,
    "statusUpdatedAt" DATETIME,
    "currentPlanVersion" INTEGER NOT NULL DEFAULT 0,
    "refinedSpecMarkdown" TEXT,
    "planMarkdown" TEXT,
    "questionsJson" TEXT NOT NULL DEFAULT '[]',
    "answersJson" TEXT,
    "commitShasJson" TEXT NOT NULL DEFAULT '[]',
    "prNumber" INTEGER,
    "prUrl" TEXT,
    "prState" TEXT,
    "testSummary" TEXT,
    "qaVerdict" TEXT,
    "qaSummary" TEXT,
    "mergeStrategy" TEXT,
    "mergeCommitSha" TEXT,
    "worktreeCleaned" BOOLEAN NOT NULL DEFAULT false,
    "lastError" TEXT,
    "planSessionId" TEXT,
    "devSessionId" TEXT,
    "qaSessionId" TEXT,
    "remoteDispatchId" TEXT,
    "remoteWorktreeRef" TEXT,
    "triggeredById" TEXT,
    "approvedById" TEXT,
    "approvedAt" DATETIME,
    "mergedById" TEXT,
    "mergedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TaskOrcaRun_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskOrcaRun_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskOrcaRun_targetRepoId_fkey" FOREIGN KEY ("targetRepoId") REFERENCES "OrcaRepo" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskOrcaRun_assignedBotId_fkey" FOREIGN KEY ("assignedBotId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskOrcaRun_sourceSessionId_fkey" FOREIGN KEY ("sourceSessionId") REFERENCES "OrcaSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskOrcaEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "planVersion" INTEGER,
    "title" TEXT NOT NULL,
    "bodyMarkdown" TEXT,
    "payloadJson" TEXT,
    "actorUserId" TEXT,
    "actorBotId" TEXT,
    "actorBotName" TEXT,
    "relatedSessionId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskOrcaEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "TaskOrcaRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaCommand" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "nodeId" TEXT NOT NULL,
    "hostId" TEXT,
    "projectId" TEXT,
    "taskId" TEXT,
    "sessionId" TEXT,
    "commandType" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "idempotencyKey" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "claimLeaseUntil" DATETIME,
    "resultJson" TEXT,
    "errorMessage" TEXT,
    "requestedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "completedAt" DATETIME,
    CONSTRAINT "OrcaCommand_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "OrcaBridgeNode" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaCommand_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "OrcaHost" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "OrcaCommand_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaCommand_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaCommand_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaImThreadBinding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "threadRootId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "orcaBotId" TEXT NOT NULL,
    "orcaSessionId" TEXT,
    "sessionId" TEXT,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaImThreadBinding_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaImThreadBinding_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaImThreadBinding_orcaBotId_fkey" FOREIGN KEY ("orcaBotId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaImThreadBinding_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OrcaSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBotVirtualUser_botId_key" ON "OrcaBotVirtualUser"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBotVirtualUser_userId_key" ON "OrcaBotVirtualUser"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "TaskOrcaRun_taskId_key" ON "TaskOrcaRun"("taskId");

-- CreateIndex
CREATE INDEX "TaskOrcaRun_projectId_status_idx" ON "TaskOrcaRun"("projectId", "status");

-- CreateIndex
CREATE INDEX "TaskOrcaRun_targetRepoId_idx" ON "TaskOrcaRun"("targetRepoId");

-- CreateIndex
CREATE INDEX "TaskOrcaRun_assignedBotId_idx" ON "TaskOrcaRun"("assignedBotId");

-- CreateIndex
CREATE INDEX "TaskOrcaRun_sourceSessionId_idx" ON "TaskOrcaRun"("sourceSessionId");

-- CreateIndex
CREATE INDEX "TaskOrcaEvent_runId_createdAt_idx" ON "TaskOrcaEvent"("runId", "createdAt");

-- CreateIndex
CREATE INDEX "TaskOrcaEvent_runId_kind_idx" ON "TaskOrcaEvent"("runId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaCommand_idempotencyKey_key" ON "OrcaCommand"("idempotencyKey");

-- CreateIndex
CREATE INDEX "OrcaCommand_nodeId_status_createdAt_idx" ON "OrcaCommand"("nodeId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "OrcaCommand_nodeId_status_claimLeaseUntil_idx" ON "OrcaCommand"("nodeId", "status", "claimLeaseUntil");

-- CreateIndex
CREATE INDEX "OrcaCommand_taskId_createdAt_idx" ON "OrcaCommand"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "OrcaCommand_sessionId_createdAt_idx" ON "OrcaCommand"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX "OrcaImThreadBinding_projectId_idx" ON "OrcaImThreadBinding"("projectId");

-- CreateIndex
CREATE INDEX "OrcaImThreadBinding_orcaBotId_idx" ON "OrcaImThreadBinding"("orcaBotId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaImThreadBinding_conversationId_threadRootId_orcaBotId_key" ON "OrcaImThreadBinding"("conversationId", "threadRootId", "orcaBotId");
