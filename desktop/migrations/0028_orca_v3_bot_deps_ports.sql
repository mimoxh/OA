-- 迁移 0028：Orca 研发协同 Wave 2 补齐（Bot 依赖有无状态、工作区端口与终端数，纯增量）
-- 仅新增可空列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaBot" ADD COLUMN "dependenciesJson" TEXT;

-- AlterTable
ALTER TABLE "OrcaWorktree" ADD COLUMN "portsJson" TEXT;
ALTER TABLE "OrcaWorktree" ADD COLUMN "terminalCount" INTEGER;
