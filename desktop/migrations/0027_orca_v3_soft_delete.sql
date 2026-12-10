-- 迁移 0027：Orca 研发协同第三期资产软删除（Worktree 与 Automation 的 removedAt，纯增量）
-- 仅新增可空列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaWorktree" ADD COLUMN "removedAt" DATETIME;

-- AlterTable
ALTER TABLE "OrcaAutomation" ADD COLUMN "removedAt" DATETIME;
