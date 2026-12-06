-- 0020：多维表格引擎 v2（Base）——应用 / 表 / 视图登记（BaseApp、BaseTable、BaseView）、多版本交付物（BaseDeliverableVersion、BaseDeliverableEmbedding）与任务协作人（TaskCollaborator）。
-- 纯增量：只新建表，给 Task 加可空或带默认值的列与索引，不重建、不改写旧数据；新增的来源会话 / 消息列只存 id，不建外键。
-- 存量任务 ext = '{}'、sourceConversationId / sourceMessageId 为 NULL、sourceVisible = true；Task.projectId 的可空化在 0021 单独进行。
-- 回滚旧版本应用无需回滚数据库（旧版本会忽略这些新列与新表）。
ALTER TABLE "Task" ADD COLUMN "ext" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "Task" ADD COLUMN "sourceConversationId" TEXT;
ALTER TABLE "Task" ADD COLUMN "sourceMessageId" TEXT;
ALTER TABLE "Task" ADD COLUMN "sourceVisible" BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE "TaskCollaborator" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskCollaborator_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TaskCollaborator_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "BaseApp" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT NOT NULL DEFAULT '🧩',
    "color" TEXT NOT NULL DEFAULT '#2383e2',
    "description" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'custom',
    "moduleKey" TEXT,
    "templateKey" TEXT,
    "templateVersion" INTEGER NOT NULL DEFAULT 1,
    "config" TEXT NOT NULL DEFAULT '{}',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE TABLE "BaseTable" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "appId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "source" TEXT NOT NULL DEFAULT 'entity',
    "entityKey" TEXT,
    "fields" TEXT NOT NULL DEFAULT '[]',
    "rowAcl" TEXT NOT NULL DEFAULT '{}',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "BaseTable_appId_fkey" FOREIGN KEY ("appId") REFERENCES "BaseApp" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "BaseView" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tableKind" TEXT NOT NULL DEFAULT 'base',
    "tableRef" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'table',
    "scope" TEXT NOT NULL DEFAULT 'personal',
    "ownerId" TEXT,
    "config" TEXT NOT NULL DEFAULT '{}',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE TABLE "BaseDeliverableVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tableKind" TEXT NOT NULL,
    "tableRef" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "note" TEXT,
    "fileName" TEXT NOT NULL,
    "ext" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "mediaType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "text" TEXT NOT NULL DEFAULT '',
    "textStatus" TEXT NOT NULL DEFAULT 'empty',
    "isLatest" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" DATETIME
);
CREATE TABLE "BaseDeliverableEmbedding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "versionId" TEXT NOT NULL,
    "modelKey" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "vector" BLOB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BaseDeliverableEmbedding_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "BaseDeliverableVersion" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "Task_assigneeId_status_idx" ON "Task"("assigneeId", "status");
CREATE INDEX "Task_reporterId_idx" ON "Task"("reporterId");
CREATE INDEX "Task_dueDate_idx" ON "Task"("dueDate");
CREATE INDEX "Task_sourceConversationId_idx" ON "Task"("sourceConversationId");
CREATE INDEX "TaskCollaborator_userId_idx" ON "TaskCollaborator"("userId");
CREATE UNIQUE INDEX "TaskCollaborator_taskId_userId_key" ON "TaskCollaborator"("taskId", "userId");
CREATE UNIQUE INDEX "BaseApp_key_key" ON "BaseApp"("key");
CREATE UNIQUE INDEX "BaseTable_appId_key_key" ON "BaseTable"("appId", "key");
CREATE INDEX "BaseView_tableKind_tableRef_scope_ownerId_idx" ON "BaseView"("tableKind", "tableRef", "scope", "ownerId");
CREATE INDEX "BaseDeliverableVersion_tableKind_tableRef_rowId_fieldId_isLatest_idx" ON "BaseDeliverableVersion"("tableKind", "tableRef", "rowId", "fieldId", "isLatest");
CREATE INDEX "BaseDeliverableVersion_isLatest_deletedAt_createdAt_idx" ON "BaseDeliverableVersion"("isLatest", "deletedAt", "createdAt");
CREATE UNIQUE INDEX "BaseDeliverableVersion_tableKind_tableRef_rowId_fieldId_version_key" ON "BaseDeliverableVersion"("tableKind", "tableRef", "rowId", "fieldId", "version");
CREATE INDEX "BaseDeliverableEmbedding_modelKey_versionId_idx" ON "BaseDeliverableEmbedding"("modelKey", "versionId");
CREATE UNIQUE INDEX "BaseDeliverableEmbedding_versionId_modelKey_chunkIndex_key" ON "BaseDeliverableEmbedding"("versionId", "modelKey", "chunkIndex");
