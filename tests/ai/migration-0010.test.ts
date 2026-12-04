// 本测试不走 prisma：直接用 better-sqlite3 建旧库再跑迁移；AUTH_SECRET 供 encryptApiKey 派生密钥
process.env.AUTH_SECRET ??= "test-secret-for-ai-agent-tests-0123456789abcdef";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";
import { decryptApiKey, encryptApiKey } from "../../src/lib/ai/secret";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0010_/.test(f));
const FILE_0010 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

describe("迁移 0010：Hermes 连接 → 多 profile（AiHermesProfile + 绑定旧数据）", () => {
  it("迁移文件存在且排在 0009 之后，UTF-8 有效且注释行独立成行", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0009_/);
    // 无效 UTF-8 会抛异常（手工维护的 SQL 文件曾被编辑器写成 GBK）
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0010());
    // `--` 注释必须独占一行，不能把 SQL 吞进注释里
    for (const line of FILE_0010().toString("utf8").split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
  });

  it("已有数据卷升级：Hermes 服务生成 profile、密钥搬到 profile、Agent / MCP 凭据补绑；其他模型服务不动；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig10-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      const cipherDefault = encryptApiKey("k-default");
      const cipherResearch = encryptApiKey("k-research");
      const cipherClaude = encryptApiKey("k-claude");
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '员工', 'h', 'r1', ?)`).run(now);
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('ub1', 'b1@x.test', '助手一', 'h', 'r1', ?)`).run(now);
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('ub2', 'b2@x.test', '助手二', 'h', 'r1', ?)`).run(now);
      seed.prepare(`INSERT INTO "Conversation" (id, type) VALUES ('c1', 'DIRECT')`).run();
      // p1：默认模型 hermes-agent → profile 名 default，baseUrlOverride 为 NULL（请求地址不变）
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, apiKeyEncrypted, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', ?, '["hermes-agent"]', 'hermes-agent', 'PERSONAL', 'u1', ?)`)
        .run(cipherDefault, now);
      // p2：模型 research → profile 名 research，原地址写进 baseUrlOverride（旧式独立端口网关，升级后请求逐字节一致）
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, apiKeyEncrypted, models, defaultModel, scope, createdById, updatedAt) VALUES ('p2', 'Hermes 研究', 'HERMES', 'http://127.0.0.1:8642', ?, '["research"]', 'research', 'PERSONAL', 'u1', ?)`)
        .run(cipherResearch, now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, apiKeyEncrypted, models, defaultModel, scope, updatedAt) VALUES ('p3', 'Claude', 'ANTHROPIC', 'https://api.anthropic.com', ?, '["claude-x"]', 'claude-x', 'SYSTEM', ?)`)
        .run(cipherClaude, now);
      seed.prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, systemPrompt, temperature, updatedAt) VALUES ('a1', 'ub1', 'p1', '旧人设', 0.5, ?)`).run(now);
      seed.prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, updatedAt) VALUES ('a2', 'ub2', 'p2', ?)`).run(now);
      seed.prepare(`INSERT INTO "AiMcpCredential" (id, providerId, tokenHash, tokenHint, updatedAt) VALUES ('k1', 'p1', 'hash-1', 'abcd', ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiMcpGrant" (id, tokenHash, providerId, userId, conversationId, botUserId, expiresAt) VALUES ('g1', 'gh-1', 'p1', 'u1', 'c1', 'ub1', ?)`)
        .run(new Date(Date.now() + 3600_000).toISOString());
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const p1 = db.prepare(`SELECT * FROM "AiHermesProfile" WHERE providerId = 'p1'`).get() as Record<string, unknown>;
        assert.equal(p1.id, "hp_p1");
        assert.equal(p1.name, "default");
        assert.equal(p1.baseUrlOverride, null);
        assert.equal(p1.modelName, "hermes-agent");
        assert.equal(p1.apiKeyEncrypted, cipherDefault, "密文原样搬到 profile");
        assert.equal(decryptApiKey(p1.apiKeyEncrypted as string), "k-default", "升级前后解密结果相同");

        const p2 = db.prepare(`SELECT * FROM "AiHermesProfile" WHERE providerId = 'p2'`).get() as Record<string, unknown>;
        assert.equal(p2.id, "hp_p2");
        assert.equal(p2.name, "research");
        assert.equal(p2.baseUrlOverride, "http://127.0.0.1:8642", "非默认 profile 保留原地址，请求逐字节一致");
        assert.equal(p2.modelName, "research");
        assert.equal(decryptApiKey(p2.apiKeyEncrypted as string), "k-research");

        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiHermesProfile" WHERE providerId = 'p3'`).pluck().get(), 0, "非 Hermes 服务不生成 profile");

        const keys = db.prepare(`SELECT id, apiKeyEncrypted FROM "AiProvider" ORDER BY id`).all() as { id: string; apiKeyEncrypted: string | null }[];
        assert.deepEqual(keys, [
          { id: "p1", apiKeyEncrypted: null },
          { id: "p2", apiKeyEncrypted: null },
          { id: "p3", apiKeyEncrypted: cipherClaude },
        ]);

        assert.equal((db.prepare(`SELECT hermesProfileId FROM "AiAgent" WHERE id = 'a1'`).pluck().get()), "hp_p1");
        assert.equal((db.prepare(`SELECT hermesProfileId FROM "AiAgent" WHERE id = 'a2'`).pluck().get()), "hp_p2");
        assert.equal((db.prepare(`SELECT profileId FROM "AiMcpCredential" WHERE id = 'k1'`).pluck().get()), "hp_p1", "旧连接密钥绑定到 profile，继续有效");
        assert.equal((db.prepare(`SELECT profileId FROM "AiMcpGrant" WHERE id = 'g1'`).pluck().get()), "hp_p1");

        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
