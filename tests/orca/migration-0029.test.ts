// 验证 0029_orca_task_links.sql 纯增量迁移：仅新建 OrcaTaskLink 表及索引、存量库无损升级、外键完整、与 prisma db push 结构等价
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
const idx = files.findIndex((f) => /^0029_/.test(f));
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

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null };
function tableColumns(db: Database.Database, table: string): ColumnInfo[] {
  return (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Record<string, unknown>[])
    .map((r) => ({
      name: String(r.name),
      type: String(r.type).toUpperCase(),
      notnull: Number(r.notnull),
      dflt_value: r.dflt_value == null ? null : String(r.dflt_value),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function tableIndexes(db: Database.Database, table: string): string[] {
  return (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name`).all(table) as { name: string; sql: string }[])
    .map((r) => `${r.name}:${r.sql.replace(/\s+/g, " ").trim()}`);
}

describe("迁移 0029：Orca v4 任务-会话轻量关联表（OrcaTaskLink）", () => {
  it("迁移文件 0001..0029 连续编号、紧跟 0028、UTF-8 合法且首行有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0029_orca_task_links.sql");
    assert.match(files[idx - 1], /^0028_/);
    assert.equal(files.length >= 29, true);
    assert.deepEqual(
      files.map((f) => f.slice(0, 4)),
      Array.from({ length: files.length }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 CREATE TABLE \"OrcaTaskLink\" 及其索引，零 DROP/ALTER/RedefineTables/PRAGMA", () => {
    const st = statements();
    assert.equal(st.length, 6);
    assert.match(st[0], /^CREATE TABLE "OrcaTaskLink"\s*\(/);
    for (const s of st.slice(1)) {
      assert.match(s, /^CREATE (UNIQUE )?INDEX "OrcaTaskLink_/);
    }
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|ALTER TABLE|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0028 库无损升级：已有 Task/OrcaBot/OrcaSession 完整保留，写入关联后 foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig29-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Project" (id, code, name, ownerId, updatedAt) VALUES ('p1', 'PRJ1', '主项目', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Task" (id, projectId, no, title, reporterId, updatedAt) VALUES ('t1', 'p1', 1, '已有任务', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaInstance" (id, installationId, name, platform, runtimeId, authority, updatedAt) VALUES ('i1', 'inst-1', 'MacBook', 'darwin', 'rt-1', 'bridge', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, instanceId, orcaBotId, name, updatedAt) VALUES ('b1', 'n1:b1', 'h1', 'i1', 'bot-1', 'Mimo', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaSession" (id, sessionKey, hostId, instanceId, botId, orcaSessionId, title, updatedAt) VALUES ('s1', 'n1:s1', 'h1', 'i1', 'b1', 'sess-1', '主会话', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.equal((db.prepare(`SELECT title FROM "Task" WHERE id = 't1'`).get() as { title: string }).title, "已有任务");
        assert.equal((db.prepare(`SELECT name FROM "OrcaBot" WHERE id = 'b1'`).get() as { name: string }).name, "Mimo");
        assert.equal((db.prepare(`SELECT title FROM "OrcaSession" WHERE id = 's1'`).get() as { title: string }).title, "主会话");

        db.prepare(`INSERT INTO "OrcaTaskLink" (id, taskId, projectId, botId, sessionId, botItemUid, commandId, source, createdById) VALUES ('l1', 't1', 'p1', 'b1', 's1', 'item-1', 'cmd-1', 'handoff', 'u1')`).run();
        // 同一 commandId 可关联多个不同任务（批量交办），但同一 (commandId, taskId) 唯一
        assert.throws(() => {
          db.prepare(`INSERT INTO "OrcaTaskLink" (id, taskId, projectId, botId, sessionId, commandId, source) VALUES ('l2', 't1', 'p1', 'b1', 's1', 'cmd-1', 'handoff')`).run();
        }, /UNIQUE/i);

        const fkViolations = db.prepare(`PRAGMA foreign_key_check`).all();
        assert.deepEqual(fkViolations, [], "升级与写入后 foreign_key_check 必须零异常");

        // 删除 session 时 sessionId SET NULL，记录保留
        db.prepare(`DELETE FROM "OrcaSession" WHERE id = 's1'`).run();
        assert.equal((db.prepare(`SELECT sessionId FROM "OrcaTaskLink" WHERE id = 'l1'`).get() as { sessionId: string | null }).sessionId, null);

        // 删除 task 时关联级联删除
        db.prepare(`DELETE FROM "Task" WHERE id = 't1'`).run();
        assert.equal(db.prepare(`SELECT id FROM "OrcaTaskLink" WHERE id = 'l1'`).get(), undefined);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0029 与当前 schema 经 prisma db push 建库逐表结构等价", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig29b-"));
    try {
      const migratedFile = path.join(dir, "migrated.db");
      const pushedFile = path.join(dir, "pushed.db");
      assert.deepEqual(migrate(migratedFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(migratedFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      execFileSync(
        process.execPath,
        ["node_modules/prisma/build/index.js", "db", "push", "--schema=prisma/schema.prisma", `--url=file:${pushedFile}`],
        {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: `file:${pushedFile}` },
          encoding: "utf8",
          stdio: "pipe",
        },
      );

      const migrated = new Database(migratedFile, { readonly: true });
      const pushed = new Database(pushedFile, { readonly: true });
      try {
        const tableNames = (db: Database.Database) =>
          (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_oa_migrations' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
        const aTables = tableNames(migrated);
        const bTables = tableNames(pushed);
        assert.deepEqual(aTables, bTables);
        for (const table of aTables) {
          assert.deepEqual(tableColumns(migrated, table), tableColumns(pushed, table), `${table} columns`);
        }
        assert.deepEqual(tableIndexes(migrated, "OrcaTaskLink"), tableIndexes(pushed, "OrcaTaskLink"), "OrcaTaskLink indexes");
      } finally {
        migrated.close();
        pushed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
