-- 迁移 0033：Orca Bot 两级授权（使用 / 管理），纯增量
-- 仅给 OrcaBotGrant 新增 level 列（USE | MANAGE），存量授权经默认值一律迁为 MANAGE（保持现有行为不收紧），不重建或改写任何已有表。

-- AlterTable
ALTER TABLE "OrcaBotGrant" ADD COLUMN "level" TEXT NOT NULL DEFAULT 'MANAGE';
