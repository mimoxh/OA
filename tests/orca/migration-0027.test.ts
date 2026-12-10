// 验证 0027_orca_v3_soft_delete.sql 纯增量迁移：仅两条 ALTER ADD COLUMN、存量行无损升级、与 prisma db push 结构等价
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
const idx = files.findIndex((f) => /^0027_/.test(f));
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
    .map((r) => ({ name: String(r.name), type: String(r.type).toUpperCase(), notnull: Number(r.notnull), dflt_value: r.dflt_value == null ? null : String(r.dflt_value) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe("迁移 0027：Orca v3 资产软删除（Worktree/Automation removedAt 纯增量列）", () => {
  it("迁移文件 0001..0027 连续编号、紧跟 0026、UTF-8 合法且首行有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0027_orca_v3_soft_delete.sql");
    assert.match(files[idx - 1], /^0026_/);
    assert.equal(files.length >= 27, true);
    assert.deepEqual(
      files.map((f) => f.slice(0, 4)),
      Array.from({ length: files.length }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅两条 ALTER ADD COLUMN，零 CREATE/DROP/RedefineTables/PRAGMA", () => {
    const st = statements();
    assert.equal(st.length, 2);
    for (const s of st) {
      assert.match(s, /^ALTER TABLE "\w+" ADD COLUMN "\w+"/, `仅允许 ALTER ADD COLUMN：${s.slice(0, 90)}`);
    }
    assert.ok(st.some((s) => s.includes('"OrcaWorktree"') && s.includes('"removedAt"')));
    assert.ok(st.some((s) => s.includes('"OrcaAutomation"') && s.includes('"removedAt"')));
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|CREATE TABLE|CREATE INDEX|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0026 库无损升级：已有 OrcaWorktree/OrcaAutomation 行保留且新列默认 NULL", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig27-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaInstance" (id, installationId, name, platform, runtimeId, authority, updatedAt) VALUES ('i1', 'inst-1', 'MacBook', 'darwin', 'rt-1', 'bridge', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaWorktree" (id, instanceId, workspaceKey, kind, name, isMain, isArchived, lastSeenAt, updatedAt) VALUES ('w1', 'i1', 'wt-1', 'repo', '旧工作区', 0, 0, ?, ?)`).run(now, now);
        seed.prepare(`INSERT INTO "OrcaAutomation" (id, instanceId, orcaAutomationId, name, enabled, updatedAt) VALUES ('a1', 'i1', 'auto-1', '旧自动化', 1, ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        const wt = db.prepare(`SELECT name, removedAt FROM "OrcaWorktree" WHERE id = 'w1'`).get() as Record<string, unknown>;
        assert.equal(wt.name, "旧工作区");
        assert.equal(wt.removedAt, null, "存量 Worktree removedAt 应为 NULL");
        const auto = db.prepare(`SELECT name, removedAt FROM "OrcaAutomation" WHERE id = 'a1'`).get() as Record<string, unknown>;
        assert.equal(auto.name, "旧自动化");
        assert.equal(auto.removedAt, null, "存量 Automation removedAt 应为 NULL");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0027 与当前 schema 经 prisma db push 建库逐表结构等价", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig27b-"));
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
      } finally {
        migrated.close();
        pushed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
