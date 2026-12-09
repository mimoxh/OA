-- 迁移 0026：Orca 研发协同第三期 Wave 2（实例 Orca 应用版本号、会话尾部截断标记，纯增量）
-- 仅新增可空/带常量默认值的列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaInstance" ADD COLUMN "orcaVersion" TEXT;

-- AlterTable
ALTER TABLE "OrcaSession" ADD COLUMN "isPartialTail" BOOLEAN NOT NULL DEFAULT false;
