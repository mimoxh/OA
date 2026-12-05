-- 0019：AI 协作中心（/studio）——个人 L2 信任策略（AiTrustPolicy）与待拍板卡 / 复合计划的来源追溯。
-- 纯增量：新建 AiTrustPolicy 表；AiActionDraft / AiActionPlan 只加可空或带默认值的列与索引，不重建、不改写旧数据。
-- 存量草稿 reminderId 为 NULL、autoApproved = false，存量计划 reminderId 为 NULL；来源沿用原 source 列（新增 studio / schedule 取值）。
-- 回滚旧版本应用无需回滚数据库（旧版本会忽略这些新列与新表）。
ALTER TABLE "AiActionDraft" ADD COLUMN "reminderId" TEXT;
ALTER TABLE "AiActionDraft" ADD COLUMN "autoApproved" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AiActionPlan" ADD COLUMN "reminderId" TEXT;
CREATE TABLE "AiTrustPolicy" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "actionName" TEXT NOT NULL,
    "autoApprove" BOOLEAN NOT NULL DEFAULT false,
    "maxPerMinute" INTEGER NOT NULL DEFAULT 10,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AiTrustPolicy_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AiTrustPolicy_userId_actionName_key" ON "AiTrustPolicy"("userId", "actionName");
CREATE INDEX "AiActionDraft_userId_actionName_createdAt_idx" ON "AiActionDraft"("userId", "actionName", "createdAt");
CREATE INDEX "AiActionDraft_reminderId_idx" ON "AiActionDraft"("reminderId");
CREATE INDEX "AiActionPlan_reminderId_idx" ON "AiActionPlan"("reminderId");
