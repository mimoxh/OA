// 验证 0034_orca_native_groups.sql 纯增量迁移：只新建 OrcaNativeGroup / OrcaNativeGroupMember 两张表与其索引，存量数据无损、外键完整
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
const idx = files.findIndex((f) => /^0034_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("迁移 0034：Orca 原生群组 → OA 群聊", () => {
  it("文件名紧跟 0033、首行有中文说明", () => {
    assert.equal(files[idx], "0034_orca_native_groups.sql");
    assert.match(files[idx - 1], /^0033_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：只有 CREATE TABLE / CREATE INDEX，零 ALTER / DROP / 重建 / PRAGMA", () => {
    const stmts = statements();
    assert.equal(stmts.filter((s) => s.startsWith("CREATE TABLE")).length, 2);
    for (const s of stmts) assert.match(s, /^CREATE (TABLE|UNIQUE INDEX|INDEX) "OrcaNativeGroup(Member)?/);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*(DROP|ALTER)\b|PRAGMA/im);
  });

  it("存量 0001..0033 库无损升级：既有会话保留，可建原生群组与成员，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig34-"));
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
        seed.prepare(`INSERT INTO "OrcaSession" (id, sessionKey, orcaSessionId, hostId, botId, title, chatKind, updatedAt) VALUES ('s1', 'n1:local:bot-group-member-0', 'bot-group-member-0', 'h1', 'b1', '开发组', 'group', ?)`).run(now);
        seed.prepare(`INSERT INTO "Conversation" (id, type, name, ownerId) VALUES ('c1', 'GROUP', '既有群', 'u1')`).run();
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.equal((db.prepare(`SELECT name FROM "Conversation" WHERE id = 'c1'`).get() as { name: string }).name, "既有群");
        db.prepare(`INSERT INTO "Conversation" (id, type, name, ownerId) VALUES ('c2', 'GROUP', '开发组', 'u1')`).run();
        db.prepare(`INSERT INTO "OrcaNativeGroup" (id, ownerUserId, groupKey, name, conversationId, updatedAt) VALUES ('g1', 'u1', 'ws:group-dev', '开发组', 'c2', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaNativeGroupMember" (id, groupId, botId, sessionId, updatedAt) VALUES ('m1', 'g1', 'b1', 's1', ?)`).run(now);
        assert.throws(() => db.prepare(`INSERT INTO "OrcaNativeGroup" (id, ownerUserId, groupKey, name, conversationId, updatedAt) VALUES ('g2', 'u1', 'ws:group-dev', '重复', 'c1', ?)`).run(now), /UNIQUE/);
        // 会话删除级联删除群组与成员
        db.prepare(`DELETE FROM "Conversation" WHERE id = 'c2'`).run();
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "OrcaNativeGroupMember"`).get() as { n: number }).n, 0);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
