-- 迁移 0025：Orca 研发协同第三期领域模型（实例身份、跨机项目归并、Setup/Worktree/Bot 工作项/自动化/Worker 协同视图，纯增量）
-- 仅新增表、索引与可空/带默认值的增量列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaBridgeNode" ADD COLUMN "protocolVersion" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "OrcaBridgeNode" ADD COLUMN "installationId" TEXT;
ALTER TABLE "OrcaBridgeNode" ADD COLUMN "lastHeartbeatAt" DATETIME;

-- AlterTable
ALTER TABLE "OrcaBot" ADD COLUMN "instanceId" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "toolsJson" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "itemCountsJson" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "itemsSyncedAt" DATETIME;

-- AlterTable
ALTER TABLE "OrcaSession" ADD COLUMN "instanceId" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "hostSetupId" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "orcaProjectRefId" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "worktreeKey" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "chatKind" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "groupKey" TEXT;
ALTER TABLE "OrcaSession" ADD COLUMN "dispatchId" TEXT;

-- AlterTable
ALTER TABLE "OrcaSessionEntry" ADD COLUMN "contentHash" TEXT;
ALTER TABLE "OrcaSessionEntry" ADD COLUMN "toolName" TEXT;

-- AlterTable
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "orcaProjectRefId" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "defaultHostSetupId" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "hostPolicy" TEXT NOT NULL DEFAULT 'AUTO';
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "defaultWorkMode" TEXT NOT NULL DEFAULT 'WORKER_DIRECT';
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "leadBotId" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "pushRemoteName" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "qaAgent" TEXT;
ALTER TABLE "ProjectOrcaBinding" ADD COLUMN "qaModel" TEXT;

-- AlterTable
ALTER TABLE "TaskOrcaRun" ADD COLUMN "workMode" TEXT NOT NULL DEFAULT 'WORKER_DIRECT';
ALTER TABLE "TaskOrcaRun" ADD COLUMN "orcaProjectRefId" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "targetHostSetupId" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "targetInstanceId" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "pushRemoteName" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "botItemUid" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "botItemNumber" INTEGER;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "botChatOrcaId" TEXT;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "qaRound" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "TaskOrcaRun" ADD COLUMN "checkpointJson" TEXT;

-- AlterTable
ALTER TABLE "OrcaCommand" ADD COLUMN "targetInstanceId" TEXT;
ALTER TABLE "OrcaCommand" ADD COLUMN "phase" TEXT NOT NULL DEFAULT 'INITIATE';
ALTER TABLE "OrcaCommand" ADD COLUMN "checkpointJson" TEXT;
ALTER TABLE "OrcaCommand" ADD COLUMN "lastProgressAt" DATETIME;

-- CreateTable
CREATE TABLE "OrcaInstance" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "installationId" TEXT NOT NULL,
    "nodeId" TEXT,
    "legacyHostId" TEXT,
    "name" TEXT NOT NULL,
    "platform" TEXT,
    "runtimeId" TEXT,
    "runtimeChangedAt" DATETIME,
    "protocolVersion" INTEGER NOT NULL DEFAULT 2,
    "bridgeVersion" TEXT,
    "authority" TEXT NOT NULL DEFAULT 'bridge',
    "agentsJson" TEXT NOT NULL DEFAULT '[]',
    "usageJson" TEXT,
    "portsJson" TEXT,
    "lastHeartbeatAt" DATETIME,
    "lastActivitySyncAt" DATETIME,
    "lastInventoryAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OrcaPeerLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "fromInstanceId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endpointHost" TEXT,
    "reachable" BOOLEAN NOT NULL DEFAULT false,
    "peerRuntimeId" TEXT,
    "peerInstallationId" TEXT,
    "peerInstanceId" TEXT,
    "lastProbeAt" DATETIME,
    "lastReachableAt" DATETIME,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaPeerLink_fromInstanceId_fkey" FOREIGN KEY ("fromInstanceId") REFERENCES "OrcaInstance" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaPeerLink_peerInstanceId_fkey" FOREIGN KEY ("peerInstanceId") REFERENCES "OrcaInstance" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaProject" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "customName" TEXT,
    "aliasesJson" TEXT NOT NULL DEFAULT '[]',
    "remoteKeysJson" TEXT NOT NULL DEFAULT '[]',
    "primaryRemoteKey" TEXT,
    "provider" TEXT,
    "webUrl" TEXT,
    "lastActivityAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OrcaProjectMergeOverride" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "setupRefA" TEXT NOT NULL,
    "setupRefB" TEXT,
    "customName" TEXT,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "OrcaProjectMergeSuggestion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "pairKey" TEXT NOT NULL,
    "setupRefA" TEXT NOT NULL,
    "setupRefB" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OrcaHostSetup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "instanceId" TEXT NOT NULL,
    "projectId" TEXT,
    "legacyRepoId" TEXT,
    "orcaRepoId" TEXT NOT NULL,
    "orcaProjectId" TEXT,
    "displayName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "localPath" TEXT,
    "dirExists" BOOLEAN NOT NULL DEFAULT true,
    "remotesJson" TEXT NOT NULL DEFAULT '[]',
    "canonicalKey" TEXT,
    "remoteKeysJson" TEXT NOT NULL DEFAULT '[]',
    "isFork" BOOLEAN NOT NULL DEFAULT false,
    "forkOfKey" TEXT,
    "pushRemoteName" TEXT,
    "pushRemoteKey" TEXT,
    "currentBranch" TEXT,
    "defaultBranch" TEXT,
    "headSha" TEXT,
    "branchesJson" TEXT NOT NULL DEFAULT '[]',
    "rootCommitsJson" TEXT NOT NULL DEFAULT '[]',
    "recentCommitsJson" TEXT NOT NULL DEFAULT '[]',
    "dirtyCount" INTEGER NOT NULL DEFAULT 0,
    "unpushedBranchesJson" TEXT NOT NULL DEFAULT '[]',
    "lastActivityAt" DATETIME,
    "lastInventoryAt" DATETIME,
    "removedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaHostSetup_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "OrcaInstance" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaHostSetup_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "OrcaProject" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaWorktree" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "instanceId" TEXT NOT NULL,
    "hostSetupId" TEXT,
    "workspaceKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "branch" TEXT,
    "headSha" TEXT,
    "isMain" BOOLEAN NOT NULL,
    "isArchived" BOOLEAN NOT NULL,
    "status" TEXT,
    "botOrcaId" TEXT,
    "parentInstallationId" TEXT,
    "parentWorkspaceKey" TEXT,
    "lineageOrigin" TEXT,
    "agentsJson" TEXT NOT NULL DEFAULT '[]',
    "linkedPrJson" TEXT,
    "linkedIssueJson" TEXT,
    "lastActivityAt" DATETIME,
    "orcaCreatedAt" DATETIME,
    "lastSeenAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaWorktree_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "OrcaInstance" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaWorktree_hostSetupId_fkey" FOREIGN KEY ("hostSetupId") REFERENCES "OrcaHostSetup" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaBotItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botId" TEXT NOT NULL,
    "uid" TEXT NOT NULL,
    "number" INTEGER,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "doneMeans" TEXT,
    "status" TEXT NOT NULL,
    "questionJson" TEXT,
    "waitNote" TEXT,
    "closeNote" TEXT,
    "chatOrcaId" TEXT,
    "chatTitle" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "lastActivityAt" DATETIME,
    "orcaCreatedAt" DATETIME,
    "orcaUpdatedAt" DATETIME,
    "closedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaBotItem_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaBotItemLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "itemId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "title" TEXT,
    "state" TEXT,
    "agent" TEXT,
    "executorHostLabel" TEXT,
    "executorInstanceId" TEXT,
    "prJson" TEXT,
    "startedAt" DATETIME,
    "settledAt" DATETIME,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaBotItemLink_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "OrcaBotItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaAutomation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "instanceId" TEXT NOT NULL,
    "orcaAutomationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "agent" TEXT,
    "rrule" TEXT,
    "timezone" TEXT,
    "enabled" BOOLEAN NOT NULL,
    "orcaProjectId" TEXT,
    "orcaRepoId" TEXT,
    "nextRunAt" DATETIME,
    "lastRunAt" DATETIME,
    "lastRunStatus" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaAutomation_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "OrcaInstance" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "instanceId" TEXT NOT NULL,
    "orcaRunId" TEXT NOT NULL,
    "objective" TEXT NOT NULL,
    "isContainer" BOOLEAN NOT NULL DEFAULT false,
    "isLegacy" BOOLEAN NOT NULL DEFAULT false,
    "lastSeenAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaRun_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "OrcaInstance" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaWorker" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dispatchId" TEXT NOT NULL,
    "orcaTaskId" TEXT,
    "orcaRunId" TEXT,
    "originInstanceId" TEXT,
    "executorInstanceId" TEXT,
    "executorHostLabel" TEXT,
    "coordinatedFrom" TEXT,
    "workspaceKey" TEXT,
    "hostSetupId" TEXT,
    "title" TEXT,
    "agent" TEXT,
    "state" TEXT NOT NULL,
    "dispatchStatus" TEXT,
    "stage" TEXT,
    "liveness" TEXT,
    "activity" TEXT,
    "waitingOnHuman" BOOLEAN NOT NULL DEFAULT false,
    "retryOfDispatchId" TEXT,
    "orcaSessionId" TEXT,
    "lastSaid" TEXT,
    "outputCursor" TEXT,
    "startedAt" DATETIME,
    "settledAt" DATETIME,
    "originSeenAt" DATETIME,
    "executorSeenAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "ProjectOrcaBinding_orcaProjectRefId_idx" ON "ProjectOrcaBinding"("orcaProjectRefId");

-- CreateIndex
CREATE INDEX "OrcaCommand_targetInstanceId_status_createdAt_idx" ON "OrcaCommand"("targetInstanceId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaInstance_installationId_key" ON "OrcaInstance"("installationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaInstance_nodeId_key" ON "OrcaInstance"("nodeId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaInstance_legacyHostId_key" ON "OrcaInstance"("legacyHostId");

-- CreateIndex
CREATE INDEX "OrcaPeerLink_peerInstanceId_idx" ON "OrcaPeerLink"("peerInstanceId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaPeerLink_fromInstanceId_environmentId_key" ON "OrcaPeerLink"("fromInstanceId", "environmentId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaProject_projectKey_key" ON "OrcaProject"("projectKey");

-- CreateIndex
CREATE INDEX "OrcaProjectMergeOverride_setupRefA_idx" ON "OrcaProjectMergeOverride"("setupRefA");

-- CreateIndex
CREATE INDEX "OrcaProjectMergeOverride_setupRefB_idx" ON "OrcaProjectMergeOverride"("setupRefB");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaProjectMergeSuggestion_pairKey_key" ON "OrcaProjectMergeSuggestion"("pairKey");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaHostSetup_legacyRepoId_key" ON "OrcaHostSetup"("legacyRepoId");

-- CreateIndex
CREATE INDEX "OrcaHostSetup_projectId_idx" ON "OrcaHostSetup"("projectId");

-- CreateIndex
CREATE INDEX "OrcaHostSetup_orcaRepoId_idx" ON "OrcaHostSetup"("orcaRepoId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaHostSetup_instanceId_orcaRepoId_key" ON "OrcaHostSetup"("instanceId", "orcaRepoId");

-- CreateIndex
CREATE INDEX "OrcaWorktree_parentInstallationId_parentWorkspaceKey_idx" ON "OrcaWorktree"("parentInstallationId", "parentWorkspaceKey");

-- CreateIndex
CREATE INDEX "OrcaWorktree_hostSetupId_idx" ON "OrcaWorktree"("hostSetupId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaWorktree_instanceId_workspaceKey_key" ON "OrcaWorktree"("instanceId", "workspaceKey");

-- CreateIndex
CREATE INDEX "OrcaBotItem_botId_status_idx" ON "OrcaBotItem"("botId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBotItem_botId_uid_key" ON "OrcaBotItem"("botId", "uid");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBotItemLink_itemId_kind_ref_key" ON "OrcaBotItemLink"("itemId", "kind", "ref");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaAutomation_instanceId_orcaAutomationId_key" ON "OrcaAutomation"("instanceId", "orcaAutomationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaRun_instanceId_orcaRunId_key" ON "OrcaRun"("instanceId", "orcaRunId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaWorker_dispatchId_key" ON "OrcaWorker"("dispatchId");

-- CreateIndex
CREATE INDEX "OrcaWorker_originInstanceId_idx" ON "OrcaWorker"("originInstanceId");

-- CreateIndex
CREATE INDEX "OrcaWorker_executorInstanceId_idx" ON "OrcaWorker"("executorInstanceId");

-- CreateIndex
CREATE INDEX "OrcaWorker_state_idx" ON "OrcaWorker"("state");

-- CreateIndex
CREATE INDEX "OrcaBot_instanceId_idx" ON "OrcaBot"("instanceId");

-- CreateIndex
CREATE INDEX "OrcaSession_instanceId_idx" ON "OrcaSession"("instanceId");

-- CreateIndex
CREATE INDEX "OrcaSession_orcaProjectRefId_idx" ON "OrcaSession"("orcaProjectRefId");

-- CreateIndex
CREATE INDEX "OrcaSession_groupKey_idx" ON "OrcaSession"("groupKey");

-- CreateIndex
CREATE INDEX "OrcaSession_orcaSessionId_idx" ON "OrcaSession"("orcaSessionId");

-- CreateIndex
CREATE INDEX "OrcaSessionEntry_sessionId_contentHash_idx" ON "OrcaSessionEntry"("sessionId", "contentHash");
