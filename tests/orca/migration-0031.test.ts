// 验证 0031_orca_bot_model_switch.sql 纯增量迁移：OrcaBot 四列 + OrcaInstance 一列、存量数据无损、外键完整、与 prisma db push 结构等价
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
const idx = files.findIndex((f) => /^0031_/.test(f));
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

describe("迁移 0031：Orca Bot 基座/模型/档位切换支撑列（model / effort / modelSwitch* / capabilitiesJson）", () => {
  it("迁移文件 0001..0031 连续编号、紧跟 0030、UTF-8 合法且首行有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0031_orca_bot_model_switch.sql");
    assert.match(files[idx - 1], /^0030_/);
    assert.equal(files.length >= 31, true);
    assert.deepEqual(
      files.map((f) => f.slice(0, 4)),
      Array.from({ length: files.length }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 6 条 ADD COLUMN，零 DROP/RedefineTables/PRAGMA/重建", () => {
    const st = statements();
    assert.equal(st.length, 6);
    const adds = [
      /^ALTER TABLE "OrcaBot" ADD COLUMN "model" TEXT/,
      /^ALTER TABLE "OrcaBot" ADD COLUMN "effort" TEXT/,
      /^ALTER TABLE "OrcaBot" ADD COLUMN "modelSwitchCommandId" TEXT/,
      /^ALTER TABLE "OrcaBot" ADD COLUMN "modelSwitchJson" TEXT/,
      /^ALTER TABLE "OrcaInstance" ADD COLUMN "capabilitiesJson" TEXT/,
      /^ALTER TABLE "TaskOrcaRun" ADD COLUMN "takeoverRole" TEXT/,
    ];
    for (const re of adds) {
      assert.ok(st.some((s) => re.test(s)), `缺少 ${re}`);
    }
    for (const s of st) assert.match(s, /^ALTER TABLE "(OrcaBot|OrcaInstance|TaskOrcaRun)" ADD COLUMN/);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0030 库无损升级：既有 OrcaBot / OrcaInstance 行数据保留、新列默认 NULL，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig31-"));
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
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, agent, updatedAt) VALUES ('b1', 'n1:b1', 'h1', 'bot-1', 'Mimo', 'claude', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaInstance" (id, installationId, name, nodeId, updatedAt) VALUES ('i1', 'inst-1', 'MacBook', 'n1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaRepo" (id, repoKey, hostId, orcaRepoId, displayName, updatedAt) VALUES ('r1', 'n1:r1', 'h1', 'repo-1', 'Repo1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Project" (id, code, name, ownerId, updatedAt) VALUES ('p1', 'PRJ31', '项目31', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Task" (id, projectId, no, title, reporterId, updatedAt) VALUES ('t1', 'p1', 1, '任务31', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "TaskOrcaRun" (id, taskId, projectId, targetRepoId, assignedBotId, baseBranch, updatedAt) VALUES ('run1', 't1', 'p1', 'r1', 'b1', 'main', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      // 幂等：再次运行为无操作
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const db = new Database(dbFile, { readonly: true });
      try {
        db.pragma("foreign_keys = ON");
        const b1 = db.prepare(`SELECT name, agent, model, effort, modelSwitchCommandId, modelSwitchJson FROM "OrcaBot" WHERE id = 'b1'`).get() as Record<string, unknown>;
        assert.equal(b1.name, "Mimo", "既有数据保留");
        assert.equal(b1.agent, "claude", "既有 agent 保留");
        assert.equal(b1.model, null);
        assert.equal(b1.effort, null);
        assert.equal(b1.modelSwitchCommandId, null);
        assert.equal(b1.modelSwitchJson, null);
        const i1 = db.prepare(`SELECT name, capabilitiesJson FROM "OrcaInstance" WHERE id = 'i1'`).get() as Record<string, unknown>;
        assert.equal(i1.name, "MacBook", "既有实例数据保留");
        assert.equal(i1.capabilitiesJson, null);
        const run1 = db.prepare(`SELECT id, status, takeoverRole FROM "TaskOrcaRun" WHERE id = 'run1'`).get() as Record<string, unknown> | undefined;
        assert.ok(run1, "既有 TaskOrcaRun 行保留");
        assert.equal(run1.takeoverRole, null, "存量行 takeoverRole 默认 NULL");
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), [], "升级后 foreign_key_check 必须零异常");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0031：foreign_key_check 零异常，且与当前 schema 经 prisma db push 建库逐表结构等价", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig31b-"));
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

      const migrated = new Database(migratedFile);
      const pushed = new Database(pushedFile, { readonly: true });
      try {
        migrated.pragma("foreign_keys = ON");
        assert.deepEqual(migrated.prepare(`PRAGMA foreign_key_check`).all(), [], "空库全新安装 foreign_key_check 必须零异常");
        assert.ok(tableColumns(migrated, "TaskOrcaRun").some((c) => c.name === "takeoverRole" && c.type === "TEXT"), "空库 TaskOrcaRun.takeoverRole 存在");
        assert.ok(tableColumns(migrated, "OrcaBot").some((c) => c.name === "modelSwitchJson"), "空库 OrcaBot.modelSwitchJson 存在");
        assert.ok(tableColumns(migrated, "OrcaInstance").some((c) => c.name === "capabilitiesJson"), "空库 OrcaInstance.capabilitiesJson 存在");
        migrated.close();
        const migratedRo = new Database(migratedFile, { readonly: true });
        try {
          const tableNames = (db: Database.Database) =>
            (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_oa_migrations' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
          const aTables = tableNames(migratedRo);
          const bTables = tableNames(pushed);
          assert.deepEqual(aTables, bTables);
          for (const table of aTables) {
            assert.deepEqual(tableColumns(migratedRo, table), tableColumns(pushed, table), `${table} columns`);
          }
          assert.deepEqual(tableIndexes(migratedRo, "OrcaBot"), tableIndexes(pushed, "OrcaBot"), "OrcaBot indexes");
          assert.deepEqual(tableIndexes(migratedRo, "OrcaInstance"), tableIndexes(pushed, "OrcaInstance"), "OrcaInstance indexes");
        } finally {
          migratedRo.close();
        }
      } finally {
        pushed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
