-- 个性化背景：User 加三个可空列（预设键 / 图片文件键 / 图片类型），存量账号为空即默认白底
-- AlterTable
ALTER TABLE "User" ADD COLUMN "profileBgMime" TEXT;
ALTER TABLE "User" ADD COLUMN "profileBgType" TEXT;
ALTER TABLE "User" ADD COLUMN "profileBgValue" TEXT;
