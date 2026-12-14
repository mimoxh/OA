// 验证 0037_orca_group_branch_companions.sql 纯增量迁移：新建私密支线伴生会话表与个人支线已读表，
// Message 只加一个可空列与一个索引；存量消息（含升级前写进公开群的支线消息）原地保留、不改写
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0037_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter(Boolean);

describe("迁移 0037：私密支线的独立编号（伴生会话）", () => {
  it("文件名紧跟 0036、首行有中文说明", () => {
    assert.equal(files[idx], "0037_orca_group_branch_companions.sql");
    assert.match(files[idx - 1], /^0036_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：只有 ADD COLUMN、CREATE TABLE 与 CREATE INDEX，零 DROP / 重建 / PRAGMA", () => {
    const list = statements();
    assert.equal(list[0], `ALTER TABLE "Message" ADD COLUMN "orcaBranchAnchorSeq" INTEGER`);
    for (const s of list) assert.match(s, /^(ALTER TABLE "Message" ADD COLUMN|CREATE TABLE "OrcaGroupBranch(Read)?"|CREATE (UNIQUE )?INDEX)/, s);
    assert.equal(list.filter((s) => s.startsWith("CREATE TABLE")).length, 2);
    assert.ok(list.includes(`CREATE UNIQUE INDEX "OrcaGroupBranch_conversationId_botId_key" ON "OrcaGroupBranch"("conversationId", "botId")`));
    assert.ok(list.includes(`CREATE UNIQUE INDEX "OrcaGroupBranch_branchConversationId_key" ON "OrcaGroupBranch"("branchConversationId")`));
    assert.ok(list.includes(`CREATE INDEX "Message_conversationId_orcaBranchAnchorSeq_idx" ON "Message"("conversationId", "orcaBranchAnchorSeq")`));
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0036 库无损升级：既有公开消息与存量支线消息原样保留，可建伴生会话与支线已读，删群级联，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig37-"));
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
        seed.prepare(`INSERT INTO "Conversation" (id, type, name, ownerId, lastSeq) VALUES ('c1', 'GROUP', '既有群', 'u1', 2)`).run();
        seed.prepare(`INSERT INTO "Message" (id, conversationId, seq, senderId, type, content, text) VALUES ('m1', 'c1', 1, 'u1', 'TEXT', '{}', '老消息')`).run();
        seed.prepare(`INSERT INTO "Message" (id, conversationId, seq, senderId, type, content, text, orcaBranchBotId) VALUES ('m2', 'c1', 2, 'u1', 'TEXT', '{}', '老支线', 'b1')`).run();
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const rows = db.prepare(`SELECT id, conversationId, seq, text, orcaBranchBotId, orcaBranchAnchorSeq FROM "Message" ORDER BY seq`).all();
        assert.deepEqual(rows, [
          { id: "m1", conversationId: "c1", seq: 1, text: "老消息", orcaBranchBotId: null, orcaBranchAnchorSeq: null },
          { id: "m2", conversationId: "c1", seq: 2, text: "老支线", orcaBranchBotId: "b1", orcaBranchAnchorSeq: null },
        ]);
        assert.equal((db.prepare(`SELECT lastSeq FROM "Conversation" WHERE id = 'c1'`).get() as { lastSeq: number }).lastSeq, 2);

        db.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, agent, ownerUserId, updatedAt) VALUES ('bot1', 'n1:b1', 'h1', 'bot-1', 'Mimo', 'claude', 'u1', ?)`).run(now);
        db.prepare(`INSERT INTO "Conversation" (id, type, lastSeq) VALUES ('cc1', 'GROUP', 1)`).run();
        db.prepare(`INSERT INTO "OrcaGroupBranch" (id, conversationId, botId, branchConversationId, updatedAt) VALUES ('gb1', 'c1', 'bot1', 'cc1', ?)`).run(now);
        db.prepare(`INSERT INTO "Message" (id, conversationId, seq, senderId, type, content, text, orcaBranchBotId, orcaBranchAnchorSeq) VALUES ('m3', 'cc1', 1, 'u1', 'TEXT', '{}', '新支线', 'bot1', 2)`).run();
        db.prepare(`INSERT INTO "OrcaGroupBranchRead" (branchId, userId, lastReadSeq) VALUES ('gb1', 'u1', 1)`).run();
        assert.throws(() => db.prepare(`INSERT INTO "OrcaGroupBranch" (id, conversationId, botId, branchConversationId, updatedAt) VALUES ('gb2', 'c1', 'bot1', 'cc2', ?)`).run(now));
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
        // 删群：支线行与已读行随之级联（伴生会话由删群逻辑一并删除）
        db.prepare(`DELETE FROM "Conversation" WHERE id = 'c1'`).run();
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "OrcaGroupBranch"`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "OrcaGroupBranchRead"`).get() as { n: number }).n, 0);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
