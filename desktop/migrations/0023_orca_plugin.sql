-- 迁移 0023：Orca 研发协同可插拔插件（plugin:orca）——多节点配对/主机/仓库/专职Bot/会话脱敏同步与项目绑定（纯增量）
-- CreateTable
CREATE TABLE "OrcaBridgeNode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "platform" TEXT,
    "bridgeVersion" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastSyncedAt" DATETIME,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaBridgeNode_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaBridgePairToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "nodeName" TEXT,
    "createdById" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "consumedAt" DATETIME,
    "consumedNodeId" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrcaBridgePairToken_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaHost" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "hostKey" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "orcaHostId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'local',
    "platform" TEXT,
    "online" BOOLEAN NOT NULL DEFAULT true,
    "agentsJson" TEXT NOT NULL DEFAULT '[]',
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaHost_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "OrcaBridgeNode" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaRepo" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoKey" TEXT NOT NULL,
    "hostId" TEXT NOT NULL,
    "orcaRepoId" TEXT NOT NULL,
    "orcaProjectId" TEXT,
    "displayName" TEXT NOT NULL,
    "localPath" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'git',
    "remotesJson" TEXT NOT NULL DEFAULT '[]',
    "currentBranch" TEXT,
    "defaultBranch" TEXT,
    "recentCommitsJson" TEXT NOT NULL DEFAULT '[]',
    "worktreesJson" TEXT NOT NULL DEFAULT '[]',
    "lastSyncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaRepo_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "OrcaHost" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaBot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botKey" TEXT NOT NULL,
    "hostId" TEXT NOT NULL,
    "orcaBotId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "agent" TEXT,
    "specialty" TEXT,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "chatCount" INTEGER NOT NULL DEFAULT 0,
    "activeItemsJson" TEXT NOT NULL DEFAULT '[]',
    "roleTag" TEXT NOT NULL DEFAULT 'general',
    "lastSyncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaBot_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "OrcaHost" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionKey" TEXT NOT NULL,
    "orcaSessionId" TEXT NOT NULL,
    "sessionKind" TEXT NOT NULL DEFAULT 'bot_chat',
    "hostId" TEXT NOT NULL,
    "botId" TEXT,
    "repoId" TEXT,
    "worktreeName" TEXT,
    "branch" TEXT,
    "agent" TEXT,
    "title" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'waiting',
    "isHomeChat" BOOLEAN NOT NULL DEFAULT false,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "lastAsked" TEXT,
    "lastSaid" TEXT,
    "lastActivityAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sharedProjectId" TEXT,
    "sharedAt" DATETIME,
    "sharedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "OrcaSession_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "OrcaHost" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaSession_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "OrcaSession_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "OrcaRepo" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "OrcaSession_sharedProjectId_fkey" FOREIGN KEY ("sharedProjectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrcaSessionEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'message',
    "role" TEXT NOT NULL DEFAULT 'assistant',
    "content" TEXT NOT NULL,
    "occurredAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrcaSessionEntry_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OrcaSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProjectOrcaBinding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "targetBranch" TEXT,
    "enableQaReview" BOOLEAN NOT NULL DEFAULT true,
    "triggerStatus" TEXT,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ProjectOrcaBinding_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectOrcaBinding_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "OrcaRepo" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProjectOrcaBot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "allowProjectIm" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ProjectOrcaBot_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ProjectOrcaBot_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBridgeNode_tokenHash_key" ON "OrcaBridgeNode"("tokenHash");

-- CreateIndex
CREATE INDEX "OrcaBridgeNode_enabled_idx" ON "OrcaBridgeNode"("enabled");

-- CreateIndex
CREATE INDEX "OrcaBridgeNode_createdById_idx" ON "OrcaBridgeNode"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBridgePairToken_tokenHash_key" ON "OrcaBridgePairToken"("tokenHash");

-- CreateIndex
CREATE INDEX "OrcaBridgePairToken_createdById_idx" ON "OrcaBridgePairToken"("createdById");

-- CreateIndex
CREATE INDEX "OrcaBridgePairToken_expiresAt_idx" ON "OrcaBridgePairToken"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaHost_hostKey_key" ON "OrcaHost"("hostKey");

-- CreateIndex
CREATE INDEX "OrcaHost_nodeId_idx" ON "OrcaHost"("nodeId");

-- CreateIndex
CREATE INDEX "OrcaHost_online_idx" ON "OrcaHost"("online");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaRepo_repoKey_key" ON "OrcaRepo"("repoKey");

-- CreateIndex
CREATE INDEX "OrcaRepo_hostId_idx" ON "OrcaRepo"("hostId");

-- CreateIndex
CREATE INDEX "OrcaRepo_displayName_idx" ON "OrcaRepo"("displayName");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBot_botKey_key" ON "OrcaBot"("botKey");

-- CreateIndex
CREATE INDEX "OrcaBot_hostId_idx" ON "OrcaBot"("hostId");

-- CreateIndex
CREATE INDEX "OrcaBot_name_idx" ON "OrcaBot"("name");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaSession_sessionKey_key" ON "OrcaSession"("sessionKey");

-- CreateIndex
CREATE INDEX "OrcaSession_hostId_idx" ON "OrcaSession"("hostId");

-- CreateIndex
CREATE INDEX "OrcaSession_botId_idx" ON "OrcaSession"("botId");

-- CreateIndex
CREATE INDEX "OrcaSession_repoId_idx" ON "OrcaSession"("repoId");

-- CreateIndex
CREATE INDEX "OrcaSession_sharedProjectId_idx" ON "OrcaSession"("sharedProjectId");

-- CreateIndex
CREATE INDEX "OrcaSession_sessionKind_idx" ON "OrcaSession"("sessionKind");

-- CreateIndex
CREATE INDEX "OrcaSession_lastActivityAt_idx" ON "OrcaSession"("lastActivityAt");

-- CreateIndex
CREATE INDEX "OrcaSessionEntry_sessionId_fingerprint_idx" ON "OrcaSessionEntry"("sessionId", "fingerprint");

-- CreateIndex
CREATE INDEX "OrcaSessionEntry_sessionId_kind_idx" ON "OrcaSessionEntry"("sessionId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaSessionEntry_sessionId_seq_key" ON "OrcaSessionEntry"("sessionId", "seq");

-- CreateIndex
CREATE INDEX "ProjectOrcaBinding_projectId_idx" ON "ProjectOrcaBinding"("projectId");

-- CreateIndex
CREATE INDEX "ProjectOrcaBinding_repoId_idx" ON "ProjectOrcaBinding"("repoId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectOrcaBinding_projectId_repoId_key" ON "ProjectOrcaBinding"("projectId", "repoId");

-- CreateIndex
CREATE INDEX "ProjectOrcaBot_projectId_idx" ON "ProjectOrcaBot"("projectId");

-- CreateIndex
CREATE INDEX "ProjectOrcaBot_botId_idx" ON "ProjectOrcaBot"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectOrcaBot_projectId_botId_key" ON "ProjectOrcaBot"("projectId", "botId");
