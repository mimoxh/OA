-- AlterTable
-- Hermes 一键同步：可选自动建默认助手与私聊会话。只新增带默认值的列，不重建表、不改动已有数据；
-- 旧令牌 autoCreateAgents 默认 false，保持升级前的同步行为。
ALTER TABLE "AiHermesPairToken" ADD COLUMN "autoCreateAgents" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AiHermesPairToken" ADD COLUMN "defaultAgentVisibility" TEXT NOT NULL DEFAULT 'PRIVATE';
