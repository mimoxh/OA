-- AlterTable
ALTER TABLE "AiAgent" ADD COLUMN "personaPrompt" TEXT;

-- CreateTable
CREATE TABLE "ContactRemark" (
    "ownerId" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "remark" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("ownerId", "targetId"),
    CONSTRAINT "ContactRemark_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ContactRemark_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "ContactRemark_targetId_idx" ON "ContactRemark"("targetId");
