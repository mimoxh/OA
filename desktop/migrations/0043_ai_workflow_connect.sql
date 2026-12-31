-- 迁移 0043：AI 工作流的外部连接，纯增量
-- 新建 WorkflowConnection（HTTP 连接）、WorkflowMcpServer / WorkflowMcpTool（MCP）、WorkflowSkill / WorkflowSkillRevision（Skill）；AiActionDraft 加可空唯一列 workflowNodeRunId，用于工作流节点防重复执行。

-- AlterTable
ALTER TABLE "AiActionDraft" ADD COLUMN "workflowNodeRunId" TEXT;

-- CreateTable
CREATE TABLE "WorkflowConnection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "baseUrl" TEXT NOT NULL,
    "authKind" TEXT NOT NULL DEFAULT 'NONE',
    "authName" TEXT,
    "secretEncrypted" TEXT,
    "allowPrivateNetwork" BOOLEAN NOT NULL DEFAULT false,
    "allowedMethodsJson" TEXT NOT NULL DEFAULT '[]',
    "allowedPathPrefixesJson" TEXT NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "WorkflowMcpServer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "authKind" TEXT NOT NULL DEFAULT 'NONE',
    "authName" TEXT,
    "secretEncrypted" TEXT,
    "allowPrivateNetwork" BOOLEAN NOT NULL DEFAULT false,
    "protocolVersion" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastTestAt" DATETIME,
    "lastTestOk" BOOLEAN,
    "lastError" TEXT,
    "authFailedAt" DATETIME,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "WorkflowMcpTool" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "serverId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "inputSchemaJson" TEXT NOT NULL DEFAULT '{}',
    "schemaHash" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "effect" TEXT NOT NULL DEFAULT 'WRITE',
    "missingAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WorkflowMcpTool_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "WorkflowMcpServer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "WorkflowSkill" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "WorkflowSkillRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "skillId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "inputSchemaJson" TEXT NOT NULL DEFAULT '{}',
    "outputSchemaJson" TEXT NOT NULL DEFAULT '{}',
    "configJson" TEXT NOT NULL DEFAULT '{}',
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowSkillRevision_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "WorkflowSkill" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "WorkflowConnection_enabled_name_idx" ON "WorkflowConnection"("enabled", "name");

-- CreateIndex
CREATE INDEX "WorkflowMcpServer_enabled_name_idx" ON "WorkflowMcpServer"("enabled", "name");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowMcpTool_serverId_name_key" ON "WorkflowMcpTool"("serverId", "name");

-- CreateIndex
CREATE INDEX "WorkflowSkill_enabled_name_idx" ON "WorkflowSkill"("enabled", "name");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowSkillRevision_skillId_revision_key" ON "WorkflowSkillRevision"("skillId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AiActionDraft_workflowNodeRunId_key" ON "AiActionDraft"("workflowNodeRunId");
