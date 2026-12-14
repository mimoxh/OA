// 验证 0030_orca_native_private_bots.sql 纯增量迁移：OrcaBot 两列 + OrcaBotGrant 表、存量回填正确、外键完整、与 prisma db push 结构等价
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
const idx = files.findIndex((f) => /^0030_/.test(f));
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

describe("迁移 0030：Orca v5 原生私有 Bot（ownerUserId / virtualUserId / OrcaBotGrant）", () => {
  it("迁移文件 0001..0030 连续编号、紧跟 0029、UTF-8 合法且首行有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0030_orca_native_private_bots.sql");
    assert.match(files[idx - 1], /^0029_/);
    assert.equal(files.length >= 30, true);
    assert.deepEqual(
      files.map((f) => f.slice(0, 4)),
      Array.from({ length: files.length }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 4).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 ADD COLUMN / CREATE TABLE OrcaBotGrant 及索引 / 回填 UPDATE，零 DROP/RedefineTables/PRAGMA", () => {
    const st = statements();
    assert.equal(st.length, 9);
    assert.match(st[0], /^ALTER TABLE "OrcaBot" ADD COLUMN "ownerUserId"/);
    assert.match(st[1], /^ALTER TABLE "OrcaBot" ADD COLUMN "virtualUserId"/);
    assert.match(st[2], /^CREATE TABLE "OrcaBotGrant"\s*\(/);
    for (const s of st.slice(3, 7)) {
      assert.match(s, /^CREATE (UNIQUE )?INDEX "OrcaBot(Grant)?_/);
    }
    assert.match(st[7], /^UPDATE "OrcaBot" SET "ownerUserId"/);
    assert.match(st[8], /^UPDATE "OrcaBot" SET "virtualUserId"/);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0029 库无损升级：ownerUserId / virtualUserId 回填正确，孤儿节点 Bot 保持 NULL，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig30-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u2', 'b@x.test', '李雷', 'h', 'r1', ?)`).run(now);
        // 节点 n1 有接入人 u1：两个 Bot，其中一个已有虚拟 User 映射
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('b1', 'n1:b1', 'h1', 'bot-1', 'Mimo', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('b2', 'n1:b2', 'h1', 'bot-2', '文档维护', ?)`).run(now);
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, isBot, updatedAt) VALUES ('vu1', 'orca-bot@x.test', 'Mimo', 'h', 'r1', 1, ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBotVirtualUser" (id, botId, userId) VALUES ('v1', 'b1', 'vu1')`).run();
        // 节点 n2 无接入人（孤儿）：其 Bot 回填后 ownerUserId 必须保持 NULL
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n2', ' orphan', 'hash2', 'oa_orca_22', NULL, ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h2', 'n2:local', 'n2', 'local', 'orphan', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('b3', 'n2:b3', 'h2', 'bot-3', '孤儿Bot', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      // 幂等：再次运行为无操作
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const b1 = db.prepare(`SELECT ownerUserId, virtualUserId, name FROM "OrcaBot" WHERE id = 'b1'`).get() as { ownerUserId: string; virtualUserId: string; name: string };
        assert.equal(b1.ownerUserId, "u1", "b1 回填为节点接入人");
        assert.equal(b1.virtualUserId, "vu1", "b1 回填已有虚拟 User 映射");
        assert.equal(b1.name, "Mimo");
        const b2 = db.prepare(`SELECT ownerUserId, virtualUserId FROM "OrcaBot" WHERE id = 'b2'`).get() as { ownerUserId: string; virtualUserId: string | null };
        assert.equal(b2.ownerUserId, "u1");
        assert.equal(b2.virtualUserId, null, "无映射时 virtualUserId 保持 NULL");
        const b3 = db.prepare(`SELECT ownerUserId FROM "OrcaBot" WHERE id = 'b3'`).get() as { ownerUserId: string | null };
        assert.equal(b3.ownerUserId, null, "孤儿节点的 Bot 保持无主");

        // OrcaBotGrant 可用：授权 / 唯一约束 / 级联
        db.prepare(`INSERT INTO "OrcaBotGrant" (id, botId, granteeUserId, grantedById) VALUES ('g1', 'b1', 'u2', 'u1')`).run();
        assert.throws(() => {
          db.prepare(`INSERT INTO "OrcaBotGrant" (id, botId, granteeUserId) VALUES ('g2', 'b1', 'u2')`).run();
        }, /UNIQUE/i);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), [], "升级与写入后 foreign_key_check 必须零异常");
        db.prepare(`DELETE FROM "OrcaBot" WHERE id = 'b1'`).run();
        assert.equal(db.prepare(`SELECT id FROM "OrcaBotGrant" WHERE id = 'g1'`).get(), undefined, "删除 Bot 级联删除授权");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空库安装 0001..0030 与当前 schema 经 prisma db push 建库逐表结构等价", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig30b-"));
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
        assert.deepEqual(tableIndexes(migrated, "OrcaBot"), tableIndexes(pushed, "OrcaBot"), "OrcaBot indexes");
        assert.deepEqual(tableIndexes(migrated, "OrcaBotGrant"), tableIndexes(pushed, "OrcaBotGrant"), "OrcaBotGrant indexes");
      } finally {
        migrated.close();
        pushed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
