-- CreateTable
CREATE TABLE "AiHermesPairToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenHint" TEXT NOT NULL,
    "autoGenerateKeys" BOOLEAN NOT NULL DEFAULT true,
    "syncMcp" BOOLEAN NOT NULL DEFAULT true,
    "hermesDir" TEXT,
    "createdById" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "consumedAt" DATETIME,
    "revokedAt" DATETIME,
    "resultSummary" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiHermesPairToken_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AiProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AiHermesPairToken_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AiHermesPairToken_tokenHash_key" ON "AiHermesPairToken"("tokenHash");

-- CreateIndex
CREATE INDEX "AiHermesPairToken_providerId_createdAt_idx" ON "AiHermesPairToken"("providerId", "createdAt");

-- CreateIndex
CREATE INDEX "AiHermesPairToken_createdById_idx" ON "AiHermesPairToken"("createdById");

-- CreateIndex
CREATE INDEX "AiHermesPairToken_expiresAt_idx" ON "AiHermesPairToken"("expiresAt");
