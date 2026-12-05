import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8").includes('CREATE TABLE "AiActionDraft"'));

describe("迁移 0008：AI 待确认卡片（AiActionDraft）", () => {
  it("迁移文件存在", () => {
    assert.ok(idx > 0);
    assert.match(files[idx], /^0008_/);
  });

  it("已有数据卷升级：建表、外键级联、再次执行幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig8-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '员工', 'h', 'r1', ?)`).run(now);
      seed.prepare(`INSERT INTO "Conversation" (id, type) VALUES ('c1', 'DIRECT')`).run();
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        db.prepare(`INSERT INTO "AiActionDraft" (id, kind, userId, conversationId, updatedAt) VALUES ('d1', 'create_task', 'u1', 'c1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT status, payload, result, error FROM "AiActionDraft"`).get(), { status: "PENDING", payload: "{}", result: null, error: null });
        const indexes = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'AiActionDraft' AND name NOT LIKE 'sqlite_%' ORDER BY name`).pluck().all();
        // 0008 建的两个索引；后续迁移（如 0017）可能继续加索引
        for (const name of ["AiActionDraft_messageId_idx", "AiActionDraft_userId_status_idx"]) assert.ok(indexes.includes(name), name);
        db.prepare(`DELETE FROM "Conversation" WHERE id = 'c1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiActionDraft"`).pluck().get(), 0, "会话删除后草稿随之删除");
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "User"`).pluck().get(), 1);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
