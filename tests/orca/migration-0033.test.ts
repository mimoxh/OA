// 验证 0033_orca_bot_grant_level.sql 纯增量迁移：OrcaBotGrant 新增 level 一列、存量授权一律迁为 MANAGE、外键完整
// （空库全链路与 prisma db push 的结构等价由 migration-0031.test.ts 覆盖到最新编号）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0033_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("迁移 0033：Orca Bot 两级授权（OrcaBotGrant.level）", () => {
  it("文件名紧跟 0032、首行有中文说明", () => {
    assert.equal(files[idx], "0033_orca_bot_grant_level.sql");
    assert.match(files[idx - 1], /^0032_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 1 条 ADD COLUMN，零 DROP / 重建 / PRAGMA", () => {
    assert.deepEqual(statements(), [`ALTER TABLE "OrcaBotGrant" ADD COLUMN "level" TEXT NOT NULL DEFAULT 'MANAGE'`]);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0032 库无损升级：既有授权保留且级别为 MANAGE，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig33-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u2', 'b@x.test', '李娜', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, agent, ownerUserId, updatedAt) VALUES ('b1', 'n1:b1', 'h1', 'bot-1', 'Mimo', 'claude', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBotGrant" (id, botId, granteeUserId, grantedById) VALUES ('g1', 'b1', 'u2', 'u1')`).run();
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile, { readonly: true });
      try {
        db.pragma("foreign_keys = ON");
        const g1 = db.prepare(`SELECT botId, granteeUserId, grantedById, level FROM "OrcaBotGrant" WHERE id = 'g1'`).get() as Record<string, unknown>;
        assert.deepEqual(g1, { botId: "b1", granteeUserId: "u2", grantedById: "u1", level: "MANAGE" }, "存量授权迁为 MANAGE");
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
