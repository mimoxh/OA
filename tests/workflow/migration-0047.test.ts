// 验证 0047_workflow_trigger_history.sql 纯增量迁移：WorkflowTrigger 加三个可空列，新建 WorkflowTriggerHistory；
// 从 0045 的空库 / 存量库升级后与 prisma/schema.prisma 一致，旧触发器原样保留
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const NAME = "0047_workflow_trigger_history.sql";
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
/** 0046 由另一个工单加入，这里不假定它在不在 */
const later = files.slice(files.indexOf("0045_nav_more.sql") + 1);
const now = new Date().toISOString();

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig47-"));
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
function upgradeFrom0045(dir: string, seed?: (db: Database.Database) => void): string {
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

describe("迁移 0047：触发历史", () => {
  it("首行有中文说明；只加三个可空列、一张表和它的索引", () => {
    assert.ok(files.includes(NAME));
    const sql = fs.readFileSync(path.join(DIR, NAME), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const list = sql.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
    assert.deepEqual(list.filter((s) => s.startsWith("ALTER")).sort(), ["conditionsJson", "eventType", "fixedInputJson"].map((c) => `ALTER TABLE "WorkflowTrigger" ADD COLUMN "${c}" TEXT`));
    for (const s of list) assert.match(s, /^(ALTER TABLE "WorkflowTrigger" ADD COLUMN|CREATE TABLE "WorkflowTriggerHistory"|CREATE INDEX "\w+" ON "WorkflowTriggerHistory")/, s);
  });

  it("空库从 0045 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0045(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库无损升级：旧触发器的 configJson 不变，新列为 NULL；历史随流程删除，运行删除后保留", () => {
    withDir((dir) => {
      let before: Record<string, unknown>[] = [];
      const triggers = (db: Database.Database) => db.prepare(`SELECT * FROM "WorkflowTrigger" ORDER BY id`).all() as Record<string, unknown>[];
      const file = upgradeFrom0045(dir, (db) => {
        db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, enabled, updatedAt) VALUES ('w1', '周报', 'u1', 1, ?)`).run(now);
        db.prepare(`INSERT INTO "WorkflowRun" (id, workflowId, definitionJson, mode, triggerKind, runAsUserId) VALUES ('run1', 'w1', '{}', 'LIVE', 'EVENT', 'u1')`).run();
        const add = db.prepare(`INSERT INTO "WorkflowTrigger" (id, workflowId, kind, configJson, createdById, updatedAt) VALUES (?, 'w1', ?, ?, 'u1', ?)`);
        add.run("t1", "EVENT", '{"event":"task.created"}', now);
        add.run("t2", "SCHEDULE", '{"schedule":"DAILY","timeOfDay":"09:00","timezone":"Asia/Shanghai"}', now);
        before = triggers(db);
      });
      assertMatchesSchema(file);
      withDb(file, (db) => {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(triggers(db), before.map((t) => ({ ...t, eventType: null, conditionsJson: null, fixedInputJson: null })));
        db.prepare(`INSERT INTO "WorkflowTriggerHistory" (id, workflowId, triggerId, kind, status, runId) VALUES ('h1', 'w1', 't1', 'EVENT', 'fired', 'run1')`).run();
        db.prepare(`DELETE FROM "WorkflowRun"`).run();
        assert.deepEqual(db.prepare(`SELECT status, runId FROM "WorkflowTriggerHistory"`).all(), [{ status: "fired", runId: null }]);
        db.prepare(`DELETE FROM "Workflow"`).run();
        assert.deepEqual(db.prepare(`SELECT * FROM "WorkflowTriggerHistory"`).all(), []);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      });
    });
  });
});
