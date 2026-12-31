// 验证 0048_workflow_database.sql 纯增量迁移：只新建 WorkflowDatabase；从 0047 的空库 / 存量库升级后与 prisma/schema.prisma 一致
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const NAME = "0048_workflow_database.sql";
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const later = files.slice(files.indexOf("0047_workflow_trigger_history.sql") + 1);
const now = new Date().toISOString();

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig48-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function withDb<T>(file: string, fn: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function upgradeFrom0047(dir: string, seed?: (db: Database.Database) => void): string {
  const old = path.join(dir, "old");
  fs.mkdirSync(old);
  for (const f of files.filter((f) => !later.includes(f))) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
  const file = path.join(dir, "oa.db");
  migrate(file, old, path.join(dir, "backups"));
  if (seed) withDb(file, seed);
  assert.deepEqual(migrate(file, DIR, path.join(dir, "backups")), later);
  assert.deepEqual(migrate(file, DIR, path.join(dir, "backups")), [], "再次执行幂等");
  return file;
}
/** 与 schema.prisma 的差异只能是迁移登记表 */
function assertMatchesSchema(file: string) {
  const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], { env: { ...process.env, DATABASE_URL: `file:${file}` }, encoding: "utf8" });
  const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
  assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";']);
}

describe("迁移 0048：外部数据库", () => {
  it("首行有中文说明；只新建一张表和它的索引", () => {
    assert.ok(files.includes(NAME));
    const sql = fs.readFileSync(path.join(DIR, NAME), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const list = sql.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
    assert.equal(list.filter((s) => s.startsWith("CREATE TABLE")).length, 1);
    for (const s of list) assert.match(s, /^(CREATE TABLE "WorkflowDatabase"|CREATE INDEX "\w+" ON "WorkflowDatabase")/, s);
  });

  it("空库从 0047 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0047(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库无损升级：已有连接不变；新表默认只读、不放行内网、校验 TLS", () => {
    withDir((dir) => {
      let before: unknown[] = [];
      const connections = (db: Database.Database) => db.prepare(`SELECT * FROM "WorkflowConnection"`).all();
      const file = upgradeFrom0047(dir, (db) => {
        db.prepare(`INSERT INTO "WorkflowConnection" (id, name, baseUrl, secretEncrypted, createdById, updatedAt) VALUES ('c1', '工单系统', 'https://api.test', 'cipher', 'u1', ?)`).run(now);
        before = connections(db);
      });
      assertMatchesSchema(file);
      withDb(file, (db) => {
        assert.deepEqual(connections(db), before);
        db.prepare(`INSERT INTO "WorkflowDatabase" (id, name, kind, database, createdById, updatedAt) VALUES ('d1', '报表库', 'postgres', 'reports', 'u1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT accessMode, allowPrivateNetwork, tlsMode, enabled, lastTestOk FROM "WorkflowDatabase"`).all(), [{ accessMode: "READ_ONLY", allowPrivateNetwork: 0, tlsMode: "VERIFY", enabled: 1, lastTestOk: null }]);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      });
    });
  });
});
