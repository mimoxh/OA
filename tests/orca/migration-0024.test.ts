// 验证 0024_orca_task_loop.sql 纯增量迁移、0023→0024 无损平滑升级、外键级联语义与 schema.prisma 一致性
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
const idx = files.findIndex((f) => /^0024_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

const EXPECTED_NEW_TABLES = [
  "OrcaBotVirtualUser",
  "TaskOrcaRun",
  "TaskOrcaEvent",
  "OrcaCommand",
  "OrcaImThreadBinding",
];

describe("迁移 0024：Orca 第二期（双向执行队列、任务自动研发闭环、受控虚拟执行者与项目群话题桥接）", () => {
  it("迁移文件 0001..0024 连续编号、紧跟 0023、UTF-8 合法且无行内注释", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0024_orca_task_loop.sql");
    assert.match(files[idx - 1], /^0023_/);
    assert.deepEqual(
      files.slice(0, 24).map((f) => f.slice(0, 4)),
      Array.from({ length: 24 }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
    for (const line of SQL().split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
  });

  it("严格纯增量：仅 ALTER TABLE ADD COLUMN / CREATE TABLE / CREATE [UNIQUE] INDEX，零 RedefineTables 与零破坏性语句", () => {
    const st = statements();
    const created = st.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]);
    assert.deepEqual(created, EXPECTED_NEW_TABLES);
    for (const s of st) {
      assert.match(
        s,
        /^(ALTER TABLE "\w+" ADD COLUMN "\w+"|CREATE TABLE "\w+"|CREATE (UNIQUE )?INDEX ")/,
        `仅允许纯增量 DDL：${s.slice(0, 90)}`,
      );
    }
    assert.doesNotMatch(SQL(), /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME|PRAGMA)\b/im);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_/);
  });

  it("存量 0001..0023 库无损升级：一期数据完整保留、默认值就绪、外键级联/置空语义正确", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig24-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('rbot', 'orca_bot', 'Orca Bot', '[]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, isBot, updatedAt) VALUES ('ubot1', 'orca.b1@orca.local', 'Orca · Mimo', '!', 'rbot', 1, ?)`).run(now);
        seed.prepare(`INSERT INTO "Project" (id, code, name, ownerId, updatedAt) VALUES ('p1', 'PRJ001', '核心研发', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Task" (id, no, projectId, title, reporterId, updatedAt) VALUES ('t1', 1, 'p1', '第一期存量任务', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaRepo" (id, repoKey, hostId, orcaRepoId, displayName, updatedAt) VALUES ('repo1', 'n1:local:r1', 'h1', 'r1', 'OA', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('bot1', 'n1:local:b1', 'h1', 'b1', 'Mimo', ?)`).run(now);
        seed.prepare(`INSERT INTO "ProjectOrcaBinding" (id, projectId, repoId, isPrimary, updatedAt) VALUES ('pb1', 'p1', 'repo1', 1, ?)`).run(now);
        seed.prepare(`INSERT INTO "Conversation" (id, type, name, bizType, bizId) VALUES ('c1', 'GROUP', '项目 · 核心研发', 'project', 'p1')`).run();
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        // 一期存量绑定完整保留且新增列默认值就位
        const pb = db
          .prepare(`SELECT id, defaultExecutionMode, syncDualRemotes, autoPostMergeBotId, wakeWebhookUrlEncrypted FROM "ProjectOrcaBinding" WHERE id = 'pb1'`)
          .get() as Record<string, unknown>;
        assert.deepEqual(pb, {
          id: "pb1",
          defaultExecutionMode: "PLAN_FIRST",
          syncDualRemotes: 0,
          autoPostMergeBotId: null,
          wakeWebhookUrlEncrypted: null,
        });

        // 写入二期 5 张新表并验证约束与级联
        db.prepare(`INSERT INTO "OrcaBotVirtualUser" (id, botId, userId) VALUES ('vu1', 'bot1', 'ubot1')`).run();
        db.prepare(
          `INSERT INTO "TaskOrcaRun" (id, taskId, projectId, targetRepoId, assignedBotId, baseBranch, status, updatedAt) VALUES ('run1', 't1', 'p1', 'repo1', 'bot1', 'main', 'PLANNING', ?)`,
        ).run(now);
        db.prepare(`INSERT INTO "TaskOrcaEvent" (id, runId, kind, title) VALUES ('ev1', 'run1', 'plan_revision', 'Plan v1')`).run();
        db.prepare(
          `INSERT INTO "OrcaCommand" (id, nodeId, projectId, taskId, commandType, payloadJson, requestedById, updatedAt) VALUES ('cmd1', 'n1', 'p1', 't1', 'task.plan_requested', '{}', 'u1', ?)`,
        ).run(now);
        db.prepare(
          `INSERT INTO "OrcaImThreadBinding" (id, conversationId, threadRootId, projectId, orcaBotId, updatedAt) VALUES ('tb1', 'c1', 'msg_root_1', 'p1', 'bot1', ?)`,
        ).run(now);

        // 删除 Task：TaskOrcaRun、TaskOrcaEvent 与绑定 taskId 的 OrcaCommand 级联删除
        db.prepare(`DELETE FROM "Task" WHERE id = 't1'`).run();
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "TaskOrcaRun"`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "TaskOrcaEvent"`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "OrcaCommand"`).get() as { n: number }).n, 0);

        // 删除 OrcaBot：虚拟用户映射表与项目群话题绑定级联删除
        db.prepare(`DELETE FROM "OrcaBot" WHERE id = 'bot1'`).run();
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "OrcaBotVirtualUser"`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "OrcaImThreadBinding"`).get() as { n: number }).n, 0);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0024 幂等且与 prisma/schema.prisma 完全一致，migration --check 通过", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig24b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const out = execFileSync(
        process.execPath,
        ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"],
        {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
          encoding: "utf8",
        },
      );
      const sql = out
        .split("\n")
        .filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
      assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "应仅相差迁移登记表");

      const check = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
        encoding: "utf8",
      });
      assert.match(check, /已是最新/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
