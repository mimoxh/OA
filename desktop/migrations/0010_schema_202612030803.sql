-- AlterTable
ALTER TABLE "AiProvider" ADD COLUMN "hermesDashboardUrl" TEXT;

-- CreateTable
CREATE TABLE "AiHermesProfile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "apiKeyEncrypted" TEXT,
    "baseUrlOverride" TEXT,
    "modelName" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastTestedAt" DATETIME,
    "lastTestOk" BOOLEAN,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiHermesProfile_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_AiAgent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botUserId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "hermesProfileId" TEXT,
    "modelOverride" TEXT,
    "systemPrompt" TEXT,
    "temperature" REAL,
    "enabledTools" TEXT NOT NULL DEFAULT '[]',
    "visibility" TEXT NOT NULL DEFAULT 'PRIVATE',
    "visibleRoleIds" TEXT NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiAgent_botUserId_fkey" FOREIGN KEY ("botUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiAgent_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiAgent_hermesProfileId_fkey" FOREIGN KEY ("hermesProfileId") REFERENCES "AiHermesProfile" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AiAgent_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_AiAgent" ("botUserId", "createdAt", "createdById", "enabled", "enabledTools", "id", "modelOverride", "providerId", "systemPrompt", "temperature", "updatedAt", "visibility", "visibleRoleIds") SELECT "botUserId", "createdAt", "createdById", "enabled", "enabledTools", "id", "modelOverride", "providerId", "systemPrompt", "temperature", "updatedAt", "visibility", "visibleRoleIds" FROM "AiAgent";
DROP TABLE "AiAgent";
ALTER TABLE "new_AiAgent" RENAME TO "AiAgent";
CREATE UNIQUE INDEX "AiAgent_botUserId_key" ON "AiAgent"("botUserId");
CREATE INDEX "AiAgent_providerId_idx" ON "AiAgent"("providerId");
CREATE INDEX "AiAgent_hermesProfileId_idx" ON "AiAgent"("hermesProfileId");
CREATE INDEX "AiAgent_createdById_idx" ON "AiAgent"("createdById");
CREATE TABLE "new_AiMcpCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "profileId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "tokenHint" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiMcpCredential_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiMcpCredential_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AiHermesProfile" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_AiMcpCredential" ("createdAt", "createdById", "enabled", "id", "lastUsedAt", "providerId", "tokenHash", "tokenHint", "updatedAt") SELECT "createdAt", "createdById", "enabled", "id", "lastUsedAt", "providerId", "tokenHash", "tokenHint", "updatedAt" FROM "AiMcpCredential";
DROP TABLE "AiMcpCredential";
ALTER TABLE "new_AiMcpCredential" RENAME TO "AiMcpCredential";
CREATE UNIQUE INDEX "AiMcpCredential_profileId_key" ON "AiMcpCredential"("profileId");
CREATE UNIQUE INDEX "AiMcpCredential_tokenHash_key" ON "AiMcpCredential"("tokenHash");
CREATE INDEX "AiMcpCredential_providerId_idx" ON "AiMcpCredential"("providerId");
CREATE TABLE "new_AiMcpGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "profileId" TEXT,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "botUserId" TEXT NOT NULL,
    "replyToId" TEXT,
    "threadRootId" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiMcpGrant_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiMcpGrant_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AiHermesProfile" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiMcpGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiMcpGrant_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_AiMcpGrant" ("botUserId", "conversationId", "createdAt", "expiresAt", "id", "lastUsedAt", "providerId", "replyToId", "revokedAt", "threadRootId", "tokenHash", "userId") SELECT "botUserId", "conversationId", "createdAt", "expiresAt", "id", "lastUsedAt", "providerId", "replyToId", "revokedAt", "threadRootId", "tokenHash", "userId" FROM "AiMcpGrant";
DROP TABLE "AiMcpGrant";
ALTER TABLE "new_AiMcpGrant" RENAME TO "AiMcpGrant";
CREATE UNIQUE INDEX "AiMcpGrant_tokenHash_key" ON "AiMcpGrant"("tokenHash");
CREATE INDEX "AiMcpGrant_providerId_revokedAt_idx" ON "AiMcpGrant"("providerId", "revokedAt");
CREATE INDEX "AiMcpGrant_profileId_revokedAt_idx" ON "AiMcpGrant"("profileId", "revokedAt");
CREATE INDEX "AiMcpGrant_userId_idx" ON "AiMcpGrant"("userId");
CREATE INDEX "AiMcpGrant_expiresAt_idx" ON "AiMcpGrant"("expiresAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "AiHermesProfile_providerId_name_key" ON "AiHermesProfile"("providerId", "name");

-- ── 数据迁移（手工维护）：把已有的 Hermes 模型服务升级为「Hermes 连接 + 默认 profile」 ──
-- 1) 每个 kind = HERMES 的模型服务生成一个 profile：名称 default（模型 hermes-agent）；
--    若原服务使用的模型不是 hermes-agent，则按该模型名推断 profile 名，并把原地址写进 baseUrlOverride，
--    这样即使它其实是旧式「每个 profile 一个独立端口」的网关，请求地址也与升级前完全一致。
-- 2) 原服务上的 API_SERVER_KEY 搬到 profile（连接级不再保存 Key），升级前后解密结果相同，旧 Agent 继续可用。
-- 3) 已有 Agent 绑定该 profile；已有的 MCP 连接密钥同样绑定过去，因此旧密钥继续有效，无需重新生成。
WITH "src" AS (
  SELECT
    "p"."id" AS "providerId",
    "p"."apiKeyEncrypted" AS "apiKeyEncrypted",
    "p"."baseUrl" AS "baseUrl",
    "p"."enabled" AS "enabled",
    "p"."createdAt" AS "createdAt",
    "p"."updatedAt" AS "updatedAt",
    COALESCE(
      NULLIF("p"."defaultModel", ''),
      CASE WHEN json_valid("p"."models") AND json_type("p"."models", '$[0]') = 'text' THEN json_extract("p"."models", '$[0]') END,
      'hermes-agent'
    ) AS "modelName"
  FROM "AiProvider" "p"
  WHERE "p"."kind" = 'HERMES'
)
INSERT INTO "AiHermesProfile" ("id", "providerId", "name", "apiKeyEncrypted", "baseUrlOverride", "modelName", "enabled", "createdAt", "updatedAt")
SELECT
  'hp_' || "providerId",
  "providerId",
  CASE WHEN lower("modelName") = 'hermes-agent' THEN 'default' ELSE lower("modelName") END,
  "apiKeyEncrypted",
  CASE WHEN lower("modelName") = 'hermes-agent' THEN NULL ELSE "baseUrl" END,
  "modelName",
  "enabled",
  "createdAt",
  "updatedAt"
FROM "src";

UPDATE "AiAgent"
SET "hermesProfileId" = (SELECT "hp"."id" FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiAgent"."providerId" LIMIT 1)
WHERE EXISTS (SELECT 1 FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiAgent"."providerId");

UPDATE "AiMcpCredential"
SET "profileId" = (SELECT "hp"."id" FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiMcpCredential"."providerId" LIMIT 1)
WHERE EXISTS (SELECT 1 FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiMcpCredential"."providerId");

UPDATE "AiMcpGrant"
SET "profileId" = (SELECT "hp"."id" FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiMcpGrant"."providerId" LIMIT 1)
WHERE EXISTS (SELECT 1 FROM "AiHermesProfile" "hp" WHERE "hp"."providerId" = "AiMcpGrant"."providerId");

-- 连接级不再保存密钥：唯一来源是 profile（密文原样搬移，NOT NULL 的 updatedAt 不动）
UPDATE "AiProvider" SET "apiKeyEncrypted" = NULL WHERE "kind" = 'HERMES';
