-- CreateTable
CREATE TABLE "AiMcpCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenHint" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiMcpCredential_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AiMcpGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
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
    CONSTRAINT "AiMcpGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiMcpGrant_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AiMcpCredential_providerId_key" ON "AiMcpCredential"("providerId");

-- CreateIndex
CREATE UNIQUE INDEX "AiMcpCredential_tokenHash_key" ON "AiMcpCredential"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "AiMcpGrant_tokenHash_key" ON "AiMcpGrant"("tokenHash");

-- CreateIndex
CREATE INDEX "AiMcpGrant_providerId_revokedAt_idx" ON "AiMcpGrant"("providerId", "revokedAt");

-- CreateIndex
CREATE INDEX "AiMcpGrant_userId_idx" ON "AiMcpGrant"("userId");

-- CreateIndex
CREATE INDEX "AiMcpGrant_expiresAt_idx" ON "AiMcpGrant"("expiresAt");
