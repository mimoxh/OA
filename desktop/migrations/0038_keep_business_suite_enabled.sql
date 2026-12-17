-- 迁移 0038：ERP / 财务 / WMS / TMS 改为默认停用（permissions.ts 的 defaultEnabled: false），只含数据语句，不改表结构。
-- User 表不为空，说明这是升级前已经在用的实例：给这四个应用中还没有 AppSetting 记录的写入「启用」，升级后照旧可见。
-- 已有的 AppSetting 记录是管理员的明确选择，不动；全新实例跑到这里时还没有成员，什么都不写，按新默认值停用。
-- _oa_migrations 保证只执行一次，之后管理员停用的应用不会因为重启又被打开。
WITH "suite"("key") AS (VALUES ('erp'), ('finance'), ('wms'), ('tms'))
INSERT INTO "AppSetting" ("key", "enabled", "updatedAt")
SELECT "suite"."key", 1, CURRENT_TIMESTAMP
FROM "suite"
WHERE EXISTS (SELECT 1 FROM "User")
  AND NOT EXISTS (SELECT 1 FROM "AppSetting" WHERE "AppSetting"."key" = "suite"."key");
