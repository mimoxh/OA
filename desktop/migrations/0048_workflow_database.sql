-- 迁移 0048：工作流外部数据库登记，纯增量
-- 新建 WorkflowDatabase：PostgreSQL / MySQL 的地址与加密后的密码，或 SQLite 文件路径。默认只读、不放行内网、校验 TLS 证书。

-- CreateTable
CREATE TABLE "WorkflowDatabase" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "host" TEXT,
    "port" INTEGER,
    "database" TEXT NOT NULL,
    "username" TEXT,
    "secretEncrypted" TEXT,
    "tlsMode" TEXT NOT NULL DEFAULT 'VERIFY',
    "accessMode" TEXT NOT NULL DEFAULT 'READ_ONLY',
    "allowPrivateNetwork" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastTestOk" BOOLEAN,
    "lastTestAt" DATETIME,
    "lastError" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "WorkflowDatabase_enabled_name_idx" ON "WorkflowDatabase"("enabled", "name");
