// 验证 0046_workflow_ai_usage.sql 纯增量迁移：只新建 WorkflowAiUsage；从 0044 的空库 / 存量库升级后与 prisma/schema.prisma 一致
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const NAME = "0046_workflow_ai_usage.sql";
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const now = new Date().toISOString();

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig46-"));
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

/** 0045 属于另一项改动，合入前后都要能从 0044 升上来 */
function upgradeFrom0044(dir: string, seed?: (db: Database.Database) => void): string {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.filter((f) => f < "0045")) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  const dbFile = path.join(dir, "oa.db");
  migrate(dbFile, oldDir, path.join(dir, "backups"));
  if (seed) withDb(dbFile, seed);
  const applied = migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups"));
  assert.deepEqual(applied, files.filter((f) => f >= "0045"));
  assert.ok(applied.includes(NAME));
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

describe("迁移 0046：AI 用量", () => {
  it("首行有中文说明；只有 1 个 CREATE TABLE 与它的索引", () => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, NAME), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const list = sql
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    assert.equal(list.filter((s) => s.startsWith("CREATE TABLE")).length, 1);
    for (const s of list) assert.match(s, /^(CREATE TABLE|CREATE INDEX "\w+" ON) ?"WorkflowAiUsage"/, s);
  });

  it("空库从 0044 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0044(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库无损升级；可空列默认为空，没有存放提示词或回答的列，流程删除后用量仍在", () => {
    withDir((dir) => {
      const rows = (db: Database.Database) => [db.prepare(`SELECT * FROM "Workflow"`).all(), db.prepare(`SELECT * FROM "WorkflowRun"`).all()] as Record<string, unknown>[][];
      let before: Record<string, unknown>[][] = [];
      const dbFile = upgradeFrom0044(dir, (db) => {
        db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, enabled, updatedAt) VALUES ('w1', '周报', 'u1', 1, ?)`).run(now);
        db.prepare(`INSERT INTO "WorkflowRun" (id, workflowId, definitionJson, mode, triggerKind, runAsUserId) VALUES ('run1', 'w1', '{}', 'TRIAL', 'MANUAL', 'u1')`).run();
        before = rows(db);
      });
      assertMatchesSchema(dbFile);
      withDb(dbFile, (db) => {
        db.pragma("foreign_keys = ON");
        // 之后的迁移会加列，只比原有的列
        assert.deepEqual(rows(db).map((t, i) => t.map((r, j) => Object.fromEntries(Object.keys(before[i][j]).map((k) => [k, r[k]])))), before);
        assert.deepEqual(
          (db.pragma(`table_info("WorkflowAiUsage")`) as { name: string }[]).map((c) => c.name),
          ["id", "workflowId", "runId", "nodeRunId", "userId", "providerId", "model", "purpose", "status", "inputTokens", "outputTokens", "durationMs", "createdAt"],
        );
        db.prepare(`INSERT INTO "WorkflowAiUsage" (id, workflowId, userId, providerId, model, purpose, status, durationMs) VALUES ('a1', 'w1', 'u1', 'p1', 'm', 'generate', 'TIMEOUT', 5)`).run();
        assert.deepEqual(db.prepare(`SELECT runId, nodeRunId, inputTokens, outputTokens FROM "WorkflowAiUsage"`).get(), { runId: null, nodeRunId: null, inputTokens: null, outputTokens: null });
        db.prepare(`DELETE FROM "Workflow"`).run();
        assert.deepEqual(db.prepare(`SELECT workflowId FROM "WorkflowAiUsage"`).get(), { workflowId: "w1" });
      });
    });
  });
});
