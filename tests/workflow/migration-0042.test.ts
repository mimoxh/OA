// 验证 0042_ai_workflow_core.sql 纯增量迁移：只新建 AI 工作流 5 张核心表与索引；
// 从 0041 的空库 / 存量库升级后，表结构、唯一约束、外键与索引都和 prisma/schema.prisma 一致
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
const idx = files.findIndex((f) => /^0042_/.test(f));
const TABLES = ["Workflow", "WorkflowMember", "WorkflowNodeRun", "WorkflowRun", "WorkflowVersion"];
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig42-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 只跑到 0041 的库；seed 写入升级前的存量数据 */
function upgradeFrom0041(dir: string, seed?: (db: Database.Database) => void): string {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  const dbFile = path.join(dir, "oa.db");
  migrate(dbFile, oldDir, path.join(dir, "backups"));
  if (seed) {
    const db = new Database(dbFile);
    try {
      seed(db);
    } finally {
      db.close();
    }
  }
  assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
  assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
  return dbFile;
}

/** 与 schema.prisma 的差异只能是迁移登记表 */
function assertMatchesSchema(dbFile: string) {
  const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    encoding: "utf8",
  });
  const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
  assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "只差迁移登记表");
}

function seedMembers(db: Database.Database) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
  for (const id of ["u1", "u2"]) db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES (?, ?, '张伟', 'h', 'r1', ?)`).run(id, `${id}@x.test`, now);
}

describe("迁移 0042：AI 工作流核心表", () => {
  it("文件名紧跟 0041、首行有中文说明", () => {
    assert.equal(files[idx], "0042_ai_workflow_core.sql");
    assert.match(files[idx - 1], /^0041_/);
    assert.match(SQL().split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
  });

  it("严格纯增量：只有 5 个 CREATE TABLE 与这些表上的索引", () => {
    const list = SQL()
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    assert.deepEqual(list.flatMap((s) => s.match(/^CREATE TABLE "(\w+)"/)?.[1] ?? []).sort(), TABLES);
    for (const s of list) assert.match(s, /^(CREATE TABLE "Workflow\w*"|CREATE (UNIQUE )?INDEX "\w+" ON "Workflow\w*"\()/, s);
  });

  it("空库从 0041 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0041(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库从 0041 无损升级：既有数据不变、插件仍停用，唯一约束与外键生效", () => {
    withDir((dir) => {
      const dbFile = upgradeFrom0041(dir, seedMembers);
      assertMatchesSchema(dbFile);
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const now = new Date().toISOString();
        const count = (t: string) => (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
        assert.equal(count("User"), 2);
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "AppSetting" WHERE key = 'workflow'`).get() as { n: number }).n, 0);

        const wf = db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, updatedAt) VALUES (?, '周报', ?, ?)`);
        wf.run("w1", "u1", now);
        assert.throws(() => wf.run("w2", "ghost", now), /FOREIGN KEY/);
        assert.deepEqual(db.prepare(`SELECT visibility, enabled, draftJson, draftRevision, publishedVersionId, archivedAt FROM "Workflow"`).get(), {
          visibility: "PRIVATE",
          enabled: 0,
          draftJson: "{}",
          draftRevision: 0,
          publishedVersionId: null,
          archivedAt: null,
        });

        const member = db.prepare(`INSERT INTO "WorkflowMember" (id, workflowId, userId, role, updatedAt) VALUES (?, 'w1', 'u2', 'VIEWER', ?)`);
        member.run("m1", now);
        assert.throws(() => member.run("m2", now), /UNIQUE/);

        const version = db.prepare(`INSERT INTO "WorkflowVersion" (id, workflowId, version, definitionJson, contentHash, runAsUserId, status, submittedById) VALUES (?, 'w1', ?, '{}', 'hash', 'u1', 'PENDING', 'u1')`);
        version.run("v1", 1);
        assert.throws(() => version.run("v2", 1), /UNIQUE/);

        const run = db.prepare(`INSERT INTO "WorkflowRun" (id, workflowId, versionId, definitionJson, mode, triggerKind, dedupKey, runAsUserId) VALUES (?, 'w1', ?, '{}', ?, 'MANUAL', ?, 'u1')`);
        run.run("run1", "v1", "LIVE", "k1");
        assert.throws(() => run.run("run2", "v1", "LIVE", "k1"), /UNIQUE/);
        // 试运行没有版本；dedupKey 为空不参与去重
        run.run("run3", null, "TRIAL", null);
        run.run("run4", null, "TRIAL", null);

        const node = db.prepare(`INSERT INTO "WorkflowNodeRun" (id, runId, nodeId, iterationKey, attempt) VALUES (?, 'run1', 'n1', ?, ?)`);
        node.run("nr1", "", 1);
        node.run("nr2", "", 2);
        node.run("nr3", "loop:0", 1);
        assert.throws(() => node.run("nr4", "", 1), /UNIQUE/);
        db.prepare(`INSERT INTO "WorkflowNodeRun" (id, runId, nodeId) VALUES ('nr5', 'run1', 'n2')`).run();
        assert.throws(() => db.prepare(`INSERT INTO "WorkflowNodeRun" (id, runId, nodeId) VALUES ('nr6', 'run1', 'n2')`).run(), /UNIQUE/);

        // 删除版本保留运行历史（definitionJson 是快照）；删除流程级联清空其余 4 张表，不碰成员
        db.prepare(`DELETE FROM "WorkflowVersion" WHERE id = 'v1'`).run();
        assert.deepEqual(db.prepare(`SELECT versionId FROM "WorkflowRun" WHERE id = 'run1'`).get(), { versionId: null });
        db.prepare(`DELETE FROM "Workflow" WHERE id = 'w1'`).run();
        for (const t of TABLES) assert.equal(count(t), 0, t);
        assert.equal(count("User"), 2);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    });
  });
});
