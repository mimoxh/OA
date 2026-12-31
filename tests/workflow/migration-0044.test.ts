// 验证 0044_ai_workflow_triggers.sql 纯增量迁移：新建 WorkflowTrigger 与 WorkflowEvent；
// 从 0043 的空库 / 存量库升级后，结构、默认值与外键都和 prisma/schema.prisma 一致
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0044_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const now = new Date().toISOString();

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig44-"));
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

/** 只跑到 0043 的库；seed 写入升级前的存量数据 */
function upgradeFrom0043(dir: string, seed?: (db: Database.Database) => void): string {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  const dbFile = path.join(dir, "oa.db");
  migrate(dbFile, oldDir, path.join(dir, "backups"));
  if (seed) withDb(dbFile, seed);
  assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
  assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
  return dbFile;
}

/** 与 schema.prisma 的差异只能是迁移登记表 */
function assertMatchesSchema(dbFile: string) {
  const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    encoding: "utf8",
  });
  const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
  assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "只差迁移登记表");
}

function seedWorkflow(db: Database.Database) {
  db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
  db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
  db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, enabled, updatedAt) VALUES ('w1', '周报', 'u1', 1, ?)`).run(now);
  db.prepare(`INSERT INTO "WorkflowRun" (id, workflowId, definitionJson, mode, triggerKind, runAsUserId) VALUES ('run1', 'w1', '{}', 'TRIAL', 'MANUAL', 'u1')`).run();
}

describe("迁移 0044：定时触发与事件 Outbox", () => {
  it("文件名紧跟 0043、首行有中文说明", () => {
    assert.equal(files[idx], "0044_ai_workflow_triggers.sql");
    assert.equal(files[idx - 1], "0043_ai_workflow_connect.sql");
    assert.match(SQL().split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
  });

  it("严格纯增量：只有 2 个 CREATE TABLE 与它们的索引", () => {
    const list = SQL()
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    assert.deepEqual(list.flatMap((s) => s.match(/^CREATE TABLE "(\w+)"/)?.[1] ?? []), ["WorkflowTrigger", "WorkflowEvent"]);
    for (const s of list) assert.match(s, /^(CREATE TABLE|CREATE INDEX "\w+" ON) ?"(WorkflowTrigger|WorkflowEvent)/, s);
  });

  it("空库从 0043 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0043(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库从 0043 无损升级：既有流程与运行不变，默认值与级联删除生效", () => {
    withDir((dir) => {
      const rows = (db: Database.Database) => [db.prepare(`SELECT * FROM "Workflow"`).all(), db.prepare(`SELECT * FROM "WorkflowRun"`).all()] as Record<string, unknown>[][];
      let before: Record<string, unknown>[][] = [];
      const dbFile = upgradeFrom0043(dir, (db) => {
        seedWorkflow(db);
        before = rows(db);
      });
      assertMatchesSchema(dbFile);
      withDb(dbFile, (db) => {
        db.pragma("foreign_keys = ON");
        // 之后的迁移会加列，只比原有的列
        assert.deepEqual(rows(db).map((t, i) => t.map((r, j) => Object.fromEntries(Object.keys(before[i][j]).map((k) => [k, r[k]])))), before);

        const trigger = db.prepare(`INSERT INTO "WorkflowTrigger" (id, workflowId, kind, createdById, updatedAt) VALUES (?, ?, 'SCHEDULE', 'u1', ?)`);
        trigger.run("t1", "w1", now);
        assert.throws(() => trigger.run("t2", "ghost", now), /FOREIGN KEY/);
        assert.deepEqual(db.prepare(`SELECT configJson, enabled, nextRunAt, lockedUntil, lastStatus, lastError FROM "WorkflowTrigger"`).get(), { configJson: "{}", enabled: 1, nextRunAt: null, lockedUntil: null, lastStatus: null, lastError: null });

        db.prepare(`INSERT INTO "WorkflowEvent" (id, type, entityId) VALUES ('e1', 'task.created', 'task1')`).run();
        assert.deepEqual(db.prepare(`SELECT changeJson, actorId, chainDepth, originRunId, processedAt, attempts FROM "WorkflowEvent"`).get(), { changeJson: "{}", actorId: null, chainDepth: 0, originRunId: null, processedAt: null, attempts: 0 });

        db.prepare(`DELETE FROM "Workflow"`).run();
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "WorkflowTrigger"`).get() as { n: number }).n, 0);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      });
    });
  });
});
