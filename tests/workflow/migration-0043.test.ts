// 验证 0043_ai_workflow_connect.sql 纯增量迁移：新建连接 / MCP / Skill 5 张表，AiActionDraft 加可空唯一列 workflowNodeRunId；
// 从 0042 的空库 / 存量库升级后，结构、唯一约束与外键都和 prisma/schema.prisma 一致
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
const idx = files.findIndex((f) => /^0043_/.test(f));
const TABLES = ["WorkflowConnection", "WorkflowMcpServer", "WorkflowMcpTool", "WorkflowSkill", "WorkflowSkillRevision"];
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig43-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 只跑到 0042 的库；seed 写入升级前的存量数据 */
function upgradeFrom0042(dir: string, seed?: (db: Database.Database) => void): string {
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

const now = new Date().toISOString();

function seedDrafts(db: Database.Database) {
  db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
  db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
  for (const id of ["d1", "d2"]) db.prepare(`INSERT INTO "AiActionDraft" (id, kind, payload, userId, updatedAt) VALUES (?, 'create_task', '{"title":"周报"}', 'u1', ?)`).run(id, now);
}

describe("迁移 0043：HTTP 连接、MCP 与 Skill", () => {
  it("文件名紧跟 0042、首行有中文说明", () => {
    assert.equal(files[idx], "0043_ai_workflow_connect.sql");
    assert.equal(files[idx - 1], "0042_ai_workflow_core.sql");
    assert.match(SQL().split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
  });

  it("严格纯增量：5 个 CREATE TABLE、1 个 ADD COLUMN 与索引", () => {
    const list = SQL()
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    assert.deepEqual(list.flatMap((s) => s.match(/^CREATE TABLE "(\w+)"/)?.[1] ?? []).sort(), TABLES);
    assert.deepEqual(list.filter((s) => s.startsWith("ALTER")), ['ALTER TABLE "AiActionDraft" ADD COLUMN "workflowNodeRunId" TEXT']);
    assert.ok(list.includes('CREATE UNIQUE INDEX "AiActionDraft_workflowNodeRunId_key" ON "AiActionDraft"("workflowNodeRunId")'));
    for (const s of list) assert.match(s, /^(CREATE TABLE|ALTER TABLE "AiActionDraft" ADD COLUMN|CREATE (UNIQUE )?INDEX)/, s);
  });

  it("空库从 0042 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0042(dir)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("存量库从 0042 无损升级：既有草稿不变，默认值、唯一约束与外键生效", () => {
    withDir((dir) => {
      const dbFile = upgradeFrom0042(dir, seedDrafts);
      assertMatchesSchema(dbFile);
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const count = (t: string) => (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;

        // 同一个节点执行只能有一条动作草稿；其他来源的草稿为空，不受唯一约束影响
        assert.deepEqual(db.prepare(`SELECT id, payload, workflowNodeRunId FROM "AiActionDraft" ORDER BY id`).all(), ["d1", "d2"].map((id) => ({ id, payload: '{"title":"周报"}', workflowNodeRunId: null })));
        const link = db.prepare(`UPDATE "AiActionDraft" SET workflowNodeRunId = 'nr1' WHERE id = ?`);
        link.run("d1");
        assert.throws(() => link.run("d2"), /UNIQUE/);

        db.prepare(`INSERT INTO "WorkflowConnection" (id, name, baseUrl, createdById, updatedAt) VALUES ('c1', '工单系统', 'https://api.example.com', 'u1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT authKind, secretEncrypted, allowPrivateNetwork, allowedMethodsJson, allowedPathPrefixesJson, enabled FROM "WorkflowConnection"`).get(), {
          authKind: "NONE",
          secretEncrypted: null,
          allowPrivateNetwork: 0,
          allowedMethodsJson: "[]",
          allowedPathPrefixesJson: "[]",
          enabled: 1,
        });

        db.prepare(`INSERT INTO "WorkflowMcpServer" (id, name, url, createdById, updatedAt) VALUES ('s1', '知识库', 'https://mcp.example.com/mcp', 'u1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT authKind, allowPrivateNetwork, protocolVersion, lastTestOk, lastError, authFailedAt FROM "WorkflowMcpServer"`).get(), {
          authKind: "NONE",
          allowPrivateNetwork: 0,
          protocolVersion: null,
          lastTestOk: null,
          lastError: null,
          authFailedAt: null,
        });
        const tool = db.prepare(`INSERT INTO "WorkflowMcpTool" (id, serverId, name, schemaHash, updatedAt) VALUES (?, ?, 'search', 'hash', ?)`);
        tool.run("t1", "s1", now);
        assert.throws(() => tool.run("t2", "s1", now), /UNIQUE/);
        assert.throws(() => tool.run("t3", "ghost", now), /FOREIGN KEY/);
        // 新发现的工具默认停用，并按写操作对待，直到管理员确认
        assert.deepEqual(db.prepare(`SELECT enabled, effect, inputSchemaJson, missingAt FROM "WorkflowMcpTool"`).get(), { enabled: 0, effect: "WRITE", inputSchemaJson: "{}", missingAt: null });

        db.prepare(`INSERT INTO "WorkflowSkill" (id, name, kind, createdById, updatedAt) VALUES ('k1', '摘要', 'PROMPT', 'u1', ?)`).run(now);
        const revision = db.prepare(`INSERT INTO "WorkflowSkillRevision" (id, skillId, revision, createdById) VALUES (?, 'k1', ?, 'u1')`);
        revision.run("k1r1", 1);
        revision.run("k1r2", 2);
        assert.throws(() => revision.run("k1r3", 2), /UNIQUE/);

        db.prepare(`DELETE FROM "WorkflowMcpServer"`).run();
        db.prepare(`DELETE FROM "WorkflowSkill"`).run();
        for (const t of ["WorkflowMcpTool", "WorkflowSkillRevision"]) assert.equal(count(t), 0, t);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    });
  });
});
