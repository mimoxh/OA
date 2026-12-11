-- 迁移 0030：Orca v5 原生私有 Bot（严格按用户隔离）基础表结构，纯增量
-- 仅新增 OrcaBot 两列、OrcaBotGrant 表及索引、并做一次存量回填，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaBot" ADD COLUMN "ownerUserId" TEXT;

-- AlterTable
ALTER TABLE "OrcaBot" ADD COLUMN "virtualUserId" TEXT;

-- CreateTable
CREATE TABLE "OrcaBotGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "botId" TEXT NOT NULL,
    "granteeUserId" TEXT NOT NULL,
    "grantedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrcaBotGrant_botId_fkey" FOREIGN KEY ("botId") REFERENCES "OrcaBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaBotGrant_granteeUserId_fkey" FOREIGN KEY ("granteeUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrcaBotGrant_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "OrcaBot_ownerUserId_idx" ON "OrcaBot"("ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBot_virtualUserId_key" ON "OrcaBot"("virtualUserId");

-- CreateIndex
CREATE INDEX "OrcaBotGrant_granteeUserId_idx" ON "OrcaBotGrant"("granteeUserId");

-- CreateIndex
CREATE UNIQUE INDEX "OrcaBotGrant_botId_granteeUserId_key" ON "OrcaBotGrant"("botId", "granteeUserId");

-- 存量回填：Bot 所有者 = 所在桥节点的接入人；节点无接入人则保持 NULL（无主，任何人不可见）
UPDATE "OrcaBot" SET "ownerUserId" = (SELECT n."createdById" FROM "OrcaHost" h JOIN "OrcaBridgeNode" n ON n."id" = h."nodeId" WHERE h."id" = "OrcaBot"."hostId") WHERE "ownerUserId" IS NULL;

-- 存量回填：已有的受控虚拟 User 映射
UPDATE "OrcaBot" SET "virtualUserId" = (SELECT v."userId" FROM "OrcaBotVirtualUser" v WHERE v."botId" = "OrcaBot"."id") WHERE "virtualUserId" IS NULL;
