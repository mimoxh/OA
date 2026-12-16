// 桌面安装包按 desktop/migrations 升级用户已有的数据库；pnpm desktop:migration 生成的文件以时间戳命名，提交前要改成说明改动的名字
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const TIMESTAMP_NAME = /^(\d{4})_schema_\d{12}\.sql$/;
// 0002–0013 在约定之前就已发布，改名会让已安装的数据库重复执行
const LAST_GRANDFATHERED = 13;

test("桌面迁移文件名说明改动内容", () => {
  const unnamed = fs.readdirSync("desktop/migrations").filter((f) => Number(TIMESTAMP_NAME.exec(f)?.[1]) > LAST_GRANDFATHERED);
  assert.deepEqual(unnamed, [], "把文件改名为 <编号>_<改了什么>.sql，例如 0037_orca_group_branch_companions.sql");
});
