-- 迁移 0045：左侧导航「更多」里收起的入口，纯增量。NULL 为从未设置（取默认），'[]' 为全部移出
-- AlterTable
ALTER TABLE "User" ADD COLUMN "railMore" TEXT;
