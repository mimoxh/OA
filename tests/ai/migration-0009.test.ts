import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8").includes('CREATE TABLE "AiMcpCredential"'));

describe("迁移 0009：Hermes MCP 接入（AiMcpCredential / AiMcpGrant）", () => {
  it("迁移文件存在且排在 0008 之后", () => {
    assert.ok(idx > 0);
    assert.match(files[idx], /^0009_/);
    assert.match(files[idx - 1], /^0008_/);
  });

  it("已有数据卷升级：建表、唯一索引、外键级联；已有 Anthropic / Gemini 服务无需改表；再次执行幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig9-"));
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
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', 'PERSONAL', 'u1', ?)`)
        .run(now);
      seed.close();

      // 只放本迁移（含）之前的文件：UNIQUE(providerId) 等约束在 0010 中重建，这里只验证 0009 本身
      const nextDir = path.join(dir, "next");
      fs.mkdirSync(nextDir);
      for (const f of files.slice(0, idx + 1)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(nextDir, f));
      assert.deepEqual(migrate(dbFile, nextDir, path.join(dir, "backups")), [files[idx]]);
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        db.prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, scope, updatedAt) VALUES ('p2', 'Claude', 'ANTHROPIC', 'https://api.anthropic.com', 'SYSTEM', ?)`).run(now);
        db.prepare(`INSERT INTO "AiMcpCredential" (id, providerId, tokenHash, tokenHint, updatedAt) VALUES ('k1', 'p1', 'hash-1', 'abcd', ?)`).run(now);
        assert.throws(() => db.prepare(`INSERT INTO "AiMcpCredential" (id, providerId, tokenHash, tokenHint, updatedAt) VALUES ('k2', 'p1', 'hash-2', 'abcd', ?)`).run(now), /UNIQUE/);
        assert.deepEqual(db.prepare(`SELECT enabled, lastUsedAt FROM "AiMcpCredential"`).get(), { enabled: 1, lastUsedAt: null });
        db.prepare(`INSERT INTO "AiMcpGrant" (id, tokenHash, providerId, userId, conversationId, botUserId, expiresAt) VALUES ('g1', 'gh-1', 'p1', 'u1', 'c1', 'u1', ?)`).run(now);
        assert.throws(() => db.prepare(`INSERT INTO "AiMcpGrant" (id, tokenHash, providerId, userId, conversationId, botUserId, expiresAt) VALUES ('g2', 'gh-1', 'p1', 'u1', 'c1', 'u1', ?)`).run(now), /UNIQUE/);
        const indexes = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'AiMcpGrant' AND name NOT LIKE 'sqlite_%' ORDER BY name`).pluck().all();
        assert.deepEqual(indexes, ["AiMcpGrant_expiresAt_idx", "AiMcpGrant_providerId_revokedAt_idx", "AiMcpGrant_tokenHash_key", "AiMcpGrant_userId_idx"]);
        db.prepare(`DELETE FROM "Conversation" WHERE id = 'c1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiMcpGrant"`).pluck().get(), 0, "会话删除后凭据随之删除");
        db.prepare(`DELETE FROM "AiProvider" WHERE id = 'p1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiMcpCredential"`).pluck().get(), 0, "删除模型服务后连接密钥随之删除");
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, nextDir, path.join(dir, "backups")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
