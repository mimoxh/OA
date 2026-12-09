// 验证 0025_orca_v3_domain.sql 纯增量迁移、0024→0025 无损升级、重复 orcaSessionId 数据保留，以及与 prisma db push 结构等价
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
const idx = files.findIndex((f) => /^0025_/.test(f));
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
  "OrcaInstance",
  "OrcaPeerLink",
  "OrcaProject",
  "OrcaProjectMergeOverride",
  "OrcaProjectMergeSuggestion",
  "OrcaHostSetup",
  "OrcaWorktree",
  "OrcaBotItem",
  "OrcaBotItemLink",
  "OrcaAutomation",
  "OrcaRun",
  "OrcaWorker",
];

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null };
type IndexInfo = { name: string; unique: number; columns: string[] };
type FkInfo = { table: string; from: string; to: string; on_update: string; on_delete: string };

function tableColumns(db: Database.Database, table: string): ColumnInfo[] {
  return (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Record<string, unknown>[])
    .map((r) => ({ name: String(r.name), type: String(r.type).toUpperCase(), notnull: Number(r.notnull), dflt_value: r.dflt_value == null ? null : String(r.dflt_value) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function tableIndexes(db: Database.Database, table: string): IndexInfo[] {
  return (db.prepare(`PRAGMA index_list(${JSON.stringify(table)})`).all() as Record<string, unknown>[])
    .map((r) => {
      const name = String(r.name);
      const columns = (db.prepare(`PRAGMA index_info(${JSON.stringify(name)})`).all() as Record<string, unknown>[]).map((c) => String(c.name));
      return { name, unique: Number(r.unique), columns };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function tableFks(db: Database.Database, table: string): FkInfo[] {
  return (db.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all() as Record<string, unknown>[])
    .map((r) => ({ table: String(r.table), from: String(r.from), to: String(r.to), on_update: String(r.on_update), on_delete: String(r.on_delete) }))
    .sort((a, b) => `${a.from}|${a.table}`.localeCompare(`${b.from}|${b.table}`));
}

describe("迁移 0025：Orca 第三期领域模型（实例身份、跨机项目归并与协同 Worker 视图）", () => {
  it("迁移文件 0001..0025 连续编号、紧跟 0024、UTF-8 合法且首行有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0025_orca_v3_domain.sql");
    assert.match(files[idx - 1], /^0024_/);
    assert.deepEqual(
      files.slice(0, 25).map((f) => f.slice(0, 4)),
      Array.from({ length: 25 }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 ALTER ADD COLUMN / CREATE TABLE / CREATE INDEX，零 RedefineTables、DROP 与 foreign_keys 开关", () => {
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
    assert.doesNotMatch(SQL(), /RedefineTables|"new_/);
    assert.doesNotMatch(SQL(), /^\s*DROP\b/im);
    assert.doesNotMatch(SQL(), /PRAGMA\s+foreign_keys/i);
  });

  it("存量 0001..0024 库无损升级：v2 行、重复 orcaSessionId 与新增列默认值全部正确", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig25-"));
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
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, kind, updatedAt) VALUES ('h2', 'n1:env', 'n1', 'env', 'Peer', 'environment', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaRepo" (id, repoKey, hostId, orcaRepoId, displayName, updatedAt) VALUES ('repo1', 'n1:local:r1', 'h1', 'r1', 'OA', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('bot1', 'n1:local:b1', 'h1', 'b1', 'Mimo', ?)`).run(now);
        for (const [id, hostId] of [["s1", "h1"], ["s2", "h2"]] as const) {
          seed.prepare(
            `INSERT INTO "OrcaSession" (id, sessionKey, orcaSessionId, hostId, title, updatedAt) VALUES (?, ?, 'shared-orca-session', ?, '重复会话', ?)`,
          ).run(id, `${hostId}:shared-orca-session`, hostId, now);
          seed.prepare(`INSERT INTO "OrcaSessionEntry" (id, sessionId, seq, fingerprint, kind, role, content) VALUES (?, ?, 0, 'fp', 'message', 'user', 'hello')`).run(`e-${id}`, id);
        }
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "OrcaSession" WHERE orcaSessionId = 'shared-orca-session'`).get() as { n: number }).n, 2);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "OrcaSessionEntry"`).get() as { n: number }).n, 2);
        const node = db.prepare(`SELECT protocolVersion, installationId, lastHeartbeatAt FROM "OrcaBridgeNode" WHERE id = 'n1'`).get() as Record<string, unknown>;
        assert.deepEqual(node, { protocolVersion: 2, installationId: null, lastHeartbeatAt: null });
        const bindingCols = db.prepare(`PRAGMA table_info("ProjectOrcaBinding")`).all() as Record<string, unknown>[];
        assert.equal(bindingCols.find((c) => c.name === "hostPolicy")?.dflt_value, "'AUTO'");
        assert.equal(bindingCols.find((c) => c.name === "defaultWorkMode")?.dflt_value, "'WORKER_DIRECT'");
        const runCols = db.prepare(`PRAGMA table_info("TaskOrcaRun")`).all() as Record<string, unknown>[];
        assert.equal(runCols.find((c) => c.name === "qaRound")?.dflt_value, "0");
        const commandCols = db.prepare(`PRAGMA table_info("OrcaCommand")`).all() as Record<string, unknown>[];
        assert.equal(commandCols.find((c) => c.name === "phase")?.dflt_value, "'INITIATE'");
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (${EXPECTED_NEW_TABLES.map(() => "?").join(",")})`).get(...EXPECTED_NEW_TABLES) as { n: number }).n, EXPECTED_NEW_TABLES.length);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0025 与当前 schema 经 prisma db push 建库逐表结构等价", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig25b-"));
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
          assert.deepEqual(tableIndexes(migrated, table), tableIndexes(pushed, table), `${table} indexes`);
        }
        for (const table of EXPECTED_NEW_TABLES) {
          assert.deepEqual(tableFks(migrated, table), tableFks(pushed, table), `${table} foreign keys`);
        }
      } finally {
        migrated.close();
        pushed.close();
      }

      const check = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${migratedFile}` },
        encoding: "utf8",
      });
      assert.match(check, /已是最新/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
