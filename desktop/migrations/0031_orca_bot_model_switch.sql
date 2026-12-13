-- 迁移 0031：Orca Bot 基座/模型/档位切换（bot.set_model）支撑列，纯增量
-- 仅新增 OrcaBot 四列、OrcaInstance 一列与 TaskOrcaRun 一列，不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaBot" ADD COLUMN "effort" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "model" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "modelSwitchCommandId" TEXT;
ALTER TABLE "OrcaBot" ADD COLUMN "modelSwitchJson" TEXT;

-- AlterTable
ALTER TABLE "OrcaInstance" ADD COLUMN "capabilitiesJson" TEXT;

-- AlterTable
ALTER TABLE "TaskOrcaRun" ADD COLUMN "takeoverRole" TEXT;
