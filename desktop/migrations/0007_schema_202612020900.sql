-- CreateTable
CREATE TABLE "AiProvider" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "baseUrl" TEXT NOT NULL,
    "apiKeyEncrypted" TEXT,
    "models" TEXT NOT NULL DEFAULT '[]',
    "defaultModel" TEXT,
    "allowPrivateNetwork" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scope" TEXT NOT NULL DEFAULT 'PERSONAL',
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiProvider_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiAgent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botUserId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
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
    CONSTRAINT "AiAgent_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiConversationState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "botUserId" TEXT NOT NULL,
    "modelOverride" TEXT,
    "sessionEpoch" INTEGER NOT NULL DEFAULT 1,
    "contextResetAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiConversationState_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiConversationState_botUserId_fkey" FOREIGN KEY ("botUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "AiProvider_scope_idx" ON "AiProvider"("scope");

-- CreateIndex
CREATE INDEX "AiProvider_createdById_idx" ON "AiProvider"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "AiAgent_botUserId_key" ON "AiAgent"("botUserId");

-- CreateIndex
CREATE INDEX "AiAgent_providerId_idx" ON "AiAgent"("providerId");

-- CreateIndex
CREATE INDEX "AiAgent_createdById_idx" ON "AiAgent"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "AiConversationState_conversationId_botUserId_key" ON "AiConversationState"("conversationId", "botUserId");

-- Backfill: 细粒度权限（permVersion = 2）的非空角色补上「个人工具 · 内置 AI 助手」(ai:use)；
-- 超级管理员与已含 ai:use 的角色跳过，可重复执行。旧版（permVersion = 1）角色在运行时自动附带 ai:use。
UPDATE "Role" SET "permissions" = json_insert("permissions", '$[#]', 'ai:use')
WHERE "permVersion" >= 2
  AND json_valid("permissions")
  AND json_array_length("permissions") > 0
  AND NOT EXISTS (SELECT 1 FROM json_each("Role"."permissions") WHERE "value" IN ('ai:use', 'admin'));
