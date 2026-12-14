// 验证 0036_orca_group_branch_messages.sql 纯增量迁移：Message 只加一个可空列与一个索引，存量消息无损且默认是公开消息
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0036_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("迁移 0036：普通群私密支线消息", () => {
  it("文件名紧跟 0035、首行有中文说明", () => {
    assert.equal(files[idx], "0036_orca_group_branch_messages.sql");
    assert.match(files[idx - 1], /^0035_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：只有 ADD COLUMN 与 CREATE INDEX，零 DROP / 重建 / PRAGMA", () => {
    assert.deepEqual(statements(), [
      `ALTER TABLE "Message" ADD COLUMN "orcaBranchBotId" TEXT`,
      `CREATE INDEX "Message_conversationId_orcaBranchBotId_idx" ON "Message"("conversationId", "orcaBranchBotId")`,
    ]);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0035 库无损升级：既有消息保留且为公开消息（NULL），可写支线消息，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig36-"));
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
        seed.prepare(`INSERT INTO "Conversation" (id, type, name, ownerId, lastSeq) VALUES ('c1', 'GROUP', '既有群', 'u1', 1)`).run();
        seed.prepare(`INSERT INTO "Message" (id, conversationId, seq, senderId, type, content, text) VALUES ('m1', 'c1', 1, 'u1', 'TEXT', '{}', '老消息')`).run();
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const old = db.prepare(`SELECT text, orcaBranchBotId FROM "Message" WHERE id = 'm1'`).get() as { text: string; orcaBranchBotId: string | null };
        assert.deepEqual(old, { text: "老消息", orcaBranchBotId: null });
        db.prepare(`INSERT INTO "Message" (id, conversationId, seq, senderId, type, content, text, orcaBranchBotId) VALUES ('m2', 'c1', 2, 'u1', 'TEXT', '{}', '支线', 'b1')`).run();
        assert.equal((db.prepare(`SELECT count(*) AS n FROM "Message" WHERE orcaBranchBotId IS NOT NULL`).get() as { n: number }).n, 1);
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
