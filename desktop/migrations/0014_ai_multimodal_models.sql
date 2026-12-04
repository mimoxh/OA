-- AI 多模态与检索模型：语音识别（STT）/ 嵌入（EMBEDDING）/ 重排序（RERANK）模型、默认能力模型、云文档语义检索向量缓存。
-- 只新增表与索引，不重建、不改动已有表与数据；对话模型仍保存在 AiProvider.models，升级后存量模型均为对话模型。
-- 回滚到旧版本时无需回滚数据库：旧版本不读取这三张新表。
-- CreateTable
CREATE TABLE "AiModelCapability" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "capability" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "dimensions" INTEGER,
    "lastTestOk" BOOLEAN,
    "lastTestedAt" DATETIME,
    "lastTestMessage" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiModelCapability_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiModelDefault" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "capability" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "ownerKey" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "updatedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiModelDefault_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "AiModelCapability" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiDocEmbedding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "documentId" TEXT NOT NULL,
    "modelKey" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "vector" BLOB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiDocEmbedding_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "AiModelCapability_capability_idx" ON "AiModelCapability"("capability");

-- CreateIndex
CREATE UNIQUE INDEX "AiModelCapability_providerId_model_key" ON "AiModelCapability"("providerId", "model");

-- CreateIndex
CREATE INDEX "AiModelDefault_modelId_idx" ON "AiModelDefault"("modelId");

-- CreateIndex
CREATE UNIQUE INDEX "AiModelDefault_ownerKey_capability_key" ON "AiModelDefault"("ownerKey", "capability");

-- CreateIndex
CREATE INDEX "AiDocEmbedding_modelKey_documentId_idx" ON "AiDocEmbedding"("modelKey", "documentId");

-- CreateIndex
CREATE UNIQUE INDEX "AiDocEmbedding_documentId_modelKey_chunkIndex_key" ON "AiDocEmbedding"("documentId", "modelKey", "chunkIndex");
