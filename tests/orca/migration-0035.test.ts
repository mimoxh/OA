// 验证 0035_orca_group_bot_members.sql 纯增量迁移：只新建 OrcaGroupBotMember 一张表与其索引，存量数据无损、外键完整
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0035_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("迁移 0035：私有 Orca Bot 进普通 OA 群", () => {
  it("文件名紧跟 0034、首行有中文说明", () => {
    assert.equal(files[idx], "0035_orca_group_bot_members.sql");
    assert.match(files[idx - 1], /^0034_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：只有 CREATE TABLE / CREATE INDEX，零 ALTER / DROP / 重建 / PRAGMA", () => {
    const stmts = statements();
    assert.equal(stmts.filter((s) => s.startsWith("CREATE TABLE")).length, 1);
    for (const s of stmts) assert.match(s, /^CREATE (TABLE|UNIQUE INDEX|INDEX) "OrcaGroupBotMember/);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*(DROP|ALTER)\b|PRAGMA/im);
  });

  it("存量 0001..0034 库无损升级：既有群保留，可登记 Bot 成员，同群同 Bot 唯一，删群 / 删 Bot 级联，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig35-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));
      const now = new Date().toISOString();
      const seed = new Database(dbFile);
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, agent, ownerUserId, updatedAt) VALUES ('b1', 'n1:b1', 'h1', 'bot-1', 'Mimo', 'claude', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Conversation" (id, type, name, ownerId) VALUES ('c1', 'GROUP', '既有群', 'u1')`).run();
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.equal((db.prepare(`SELECT name FROM "Conversation" WHERE id = 'c1'`).get() as { name: string }).name, "既有群");
        db.prepare(`INSERT INTO "OrcaGroupBotMember" (id, conversationId, botId, addedById, updatedAt) VALUES ('m1', 'c1', 'b1', 'u1', ?)`).run(now);
        assert.throws(() => db.prepare(`INSERT INTO "OrcaGroupBotMember" (id, conversationId, botId, updatedAt) VALUES ('m2', 'c1', 'b1', ?)`).run(now), /UNIQUE/);
        db.prepare(`DELETE FROM "OrcaBot" WHERE id = 'b1'`).run();
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "OrcaGroupBotMember"`).get() as { n: number }).n, 0);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
