-- 迁移 0032：Orca 指令离线排队 24 小时通知标记，纯增量
-- 仅给 OrcaCommand 新增一列 staleNotifiedAt（已通知设置人的时刻），不重建或改写任何已有表与历史数据。

-- AlterTable
ALTER TABLE "OrcaCommand" ADD COLUMN "staleNotifiedAt" DATETIME;
