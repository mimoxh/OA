// OA 简化第一轮 #04「业务套件默认隐藏，已有实例升级后保持启用」（.scratch/oa-simplify-r1/issues/04-suite-default-off.md）：
// ERP / 财务 / WMS / TMS 与 Orca 一样默认停用，只对全新实例生效。升级前已有成员的实例，跑完桌面端和生产共用的 SQL 迁移后
// 这四个应用保持启用；管理员升级前的明确选择不变；升级只做一次，之后管理员停用的应用不会因为重启又被打开。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "@/generated/prisma/client";
import { getDisabledApps, getEnabledAppKeys } from "@/lib/apps-store";
import { db } from "@/lib/db";
import { migrate } from "../../server/desktop/migrate";
import { ROOT } from "./support";

const MIGRATIONS_DIR = path.join(ROOT, "desktop/migrations");
/** 本轮开工时 develop 上最新的迁移；「升级前的实例」就是只跑到这一个为止的库 */
const LAST_BEFORE_UPGRADE = "0037_orca_group_branch_companions.sql";
const SUITE = ["erp", "finance", "tms", "wms"] as const;
const DEFAULT_OFF = ["erp", "finance", "orca", "tms", "wms", "workflow"];

const workDirs: string[] = [];
after(() => {
  for (const dir of workDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function instance() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-sr1-suite-"));
  workDirs.push(dir);
  return { dir, dbFile: path.join(dir, "oa.db"), backups: path.join(dir, "backups") };
}

/** 只含升级前迁移的目录 */
function migrationsBeforeUpgrade(dir: string): string {
  const old = path.join(dir, "before-upgrade");
  fs.mkdirSync(old);
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f <= LAST_BEFORE_UPGRADE);
  assert.ok(files.includes(LAST_BEFORE_UPGRADE), `缺少 ${LAST_BEFORE_UPGRADE}`);
  for (const f of files) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(old, f));
  return old;
}

function withSqlite(dbFile: string, fn: (s: Database.Database) => void): void {
  const s = new Database(dbFile);
  try {
    fn(s);
  } finally {
    s.close();
  }
}

/** 已经在用的实例：有一个角色和一个成员 */
function seedMember(dbFile: string): void {
  withSqlite(dbFile, (s) => {
    s.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '超级管理员', '["admin"]', 2, 1)`).run();
    s.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'admin@x.test', '管理员', 'h', 'r1', ?)`).run(new Date().toISOString());
  });
}

/** 管理员在「设置 · 应用管理」里保存一个开关（与 setAppEnabled 一样是 upsert） */
function saveSwitch(dbFile: string, key: string, enabled: boolean): void {
  withSqlite(dbFile, (s) => {
    s.prepare(`INSERT INTO "AppSetting" (key, enabled, updatedAt) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, updatedAt = excluded.updatedAt`).run(
      key,
      enabled ? 1 : 0,
      new Date().toISOString(),
    );
  });
}

/** 用 Prisma 打开迁移后的库读应用开关；整行读出（含 updatedAt），迁移写入的记录 Prisma 必须读得懂 */
async function appsOf(dbFile: string): Promise<{ disabled: string[]; enabled: string[] }> {
  const client = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
  try {
    for (const row of await client.appSetting.findMany()) {
      assert.ok(row.updatedAt instanceof Date && !Number.isNaN(row.updatedAt.getTime()), `AppSetting ${row.key} 的 updatedAt 读不出来`);
    }
    return { disabled: [...(await getDisabledApps(client))].sort(), enabled: [...(await getEnabledAppKeys(client))].sort() };
  } finally {
    await client.$disconnect();
  }
}

describe("#04 业务套件默认隐藏，已有实例升级后保持启用", () => {
  it("没有任何开关记录时，ERP、财务、WMS、TMS 和 Orca、AI 工作流插件默认停用，文档、OA、CRM、PMS 默认启用", async () => {
    await db.appSetting.deleteMany();
    assert.deepEqual([...(await getDisabledApps(db))].sort(), DEFAULT_OFF);
    assert.deepEqual([...(await getEnabledAppKeys(db))].sort(), ["crm", "docs", "oa", "pms"]);
  });

  it("全新实例：空库跑完全部迁移后四个应用停用；之后有了成员，再次启动也不会把它们打开", async () => {
    const { dbFile, backups } = instance();
    migrate(dbFile, MIGRATIONS_DIR, backups);
    assert.deepEqual((await appsOf(dbFile)).disabled, DEFAULT_OFF);
    seedMember(dbFile);
    assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, backups), []);
    assert.deepEqual((await appsOf(dbFile)).disabled, DEFAULT_OFF);
  });

  it("已有实例：升级前有成员、从没保存过应用开关，升级后四个应用保持启用，Orca 与 AI 工作流仍停用", async () => {
    const { dir, dbFile, backups } = instance();
    migrate(dbFile, migrationsBeforeUpgrade(dir), backups);
    seedMember(dbFile);
    migrate(dbFile, MIGRATIONS_DIR, backups);
    const apps = await appsOf(dbFile);
    assert.deepEqual(apps.disabled, ["orca", "workflow"]);
    for (const key of SUITE) assert.ok(apps.enabled.includes(key), key);
  });

  it("已有实例：管理员升级前明确停用的应用升级后仍停用，明确启用的仍启用", async () => {
    const { dir, dbFile, backups } = instance();
    migrate(dbFile, migrationsBeforeUpgrade(dir), backups);
    seedMember(dbFile);
    saveSwitch(dbFile, "wms", false);
    saveSwitch(dbFile, "finance", true);
    migrate(dbFile, MIGRATIONS_DIR, backups);
    assert.deepEqual((await appsOf(dbFile)).disabled, ["orca", "wms", "workflow"]);
  });

  it("升级只做一次：升级后管理员停用 ERP，再次启动不会把它打开", async () => {
    const { dir, dbFile, backups } = instance();
    migrate(dbFile, migrationsBeforeUpgrade(dir), backups);
    seedMember(dbFile);
    migrate(dbFile, MIGRATIONS_DIR, backups);
    saveSwitch(dbFile, "erp", false);
    assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, backups), []);
    const apps = await appsOf(dbFile);
    assert.ok(apps.disabled.includes("erp"));
    for (const key of ["finance", "tms", "wms"]) assert.ok(apps.enabled.includes(key), key);
  });
});
