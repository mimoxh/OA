-- 迁移 0042：AI 工作流（扩展插件 workflow，默认停用）核心表，纯增量
-- 新建 Workflow（流程与草稿）、WorkflowMember（流程成员）、WorkflowVersion（发布版本）、WorkflowRun（运行）、WorkflowNodeRun（节点执行）及索引，不改写任何已有表。

-- CreateTable
CREATE TABLE "Workflow" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "ownerId" TEXT NOT NULL,
    "visibility" TEXT NOT NULL DEFAULT 'PRIVATE',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "draftJson" TEXT NOT NULL DEFAULT '{}',
    "draftRevision" INTEGER NOT NULL DEFAULT 0,
    "publishedVersionId" TEXT,
    "archivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Workflow_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'VIEWER',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WorkflowMember_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WorkflowMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "definitionJson" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "dependenciesJson" TEXT NOT NULL DEFAULT '[]',
    "runAsUserId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "approvalInstanceId" TEXT,
    "submittedById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowVersion_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowId" TEXT NOT NULL,
    "versionId" TEXT,
    "definitionJson" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "triggerKind" TEXT NOT NULL,
    "dedupKey" TEXT,
    "runAsUserId" TEXT NOT NULL,
    "startedById" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "lockedUntil" DATETIME,
    "leaseToken" TEXT,
    "chainDepth" INTEGER NOT NULL DEFAULT 0,
    "retryOfId" TEXT,
    "aiCallCount" INTEGER NOT NULL DEFAULT 0,
    "nodeExecCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowRun_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WorkflowRun_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "WorkflowVersion" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowNodeRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "iterationKey" TEXT NOT NULL DEFAULT '',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "inputJson" TEXT,
    "outputJson" TEXT,
    "payloadExpiresAt" DATETIME,
    "waitKind" TEXT,
    "waitRefId" TEXT,
    "resumeAt" DATETIME,
    "durationMs" INTEGER,
    "error" TEXT,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    CONSTRAINT "WorkflowNodeRun_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "Workflow_ownerId_archivedAt_idx" ON "Workflow"("ownerId", "archivedAt");

-- CreateIndex
CREATE INDEX "Workflow_archivedAt_updatedAt_idx" ON "Workflow"("archivedAt", "updatedAt");

-- CreateIndex
CREATE INDEX "WorkflowMember_userId_idx" ON "WorkflowMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowMember_workflowId_userId_key" ON "WorkflowMember"("workflowId", "userId");

-- CreateIndex
CREATE INDEX "WorkflowVersion_approvalInstanceId_idx" ON "WorkflowVersion"("approvalInstanceId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowVersion_workflowId_version_key" ON "WorkflowVersion"("workflowId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_dedupKey_key" ON "WorkflowRun"("dedupKey");

-- CreateIndex
CREATE INDEX "WorkflowRun_workflowId_createdAt_idx" ON "WorkflowRun"("workflowId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowRun_versionId_idx" ON "WorkflowRun"("versionId");

-- CreateIndex
CREATE INDEX "WorkflowRun_status_lockedUntil_idx" ON "WorkflowRun"("status", "lockedUntil");

-- CreateIndex
CREATE INDEX "WorkflowRun_startedById_createdAt_idx" ON "WorkflowRun"("startedById", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowNodeRun_status_resumeAt_idx" ON "WorkflowNodeRun"("status", "resumeAt");

-- CreateIndex
CREATE INDEX "WorkflowNodeRun_waitKind_waitRefId_idx" ON "WorkflowNodeRun"("waitKind", "waitRefId");

-- CreateIndex
CREATE INDEX "WorkflowNodeRun_payloadExpiresAt_idx" ON "WorkflowNodeRun"("payloadExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowNodeRun_runId_nodeId_iterationKey_attempt_key" ON "WorkflowNodeRun"("runId", "nodeId", "iterationKey", "attempt");
