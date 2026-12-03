import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const aiIdx = files.findIndex((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8").includes('CREATE TABLE "AiProvider"'));

function prepareOldVolume() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig-"));
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, aiIdx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  const dbFile = path.join(dir, "oa.db");
  migrate(dbFile, oldDir, path.join(dir, "backups"));
  const seed = new Database(dbFile);
  const now = new Date().toISOString();
  const role = seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES (?, ?, ?, ?, ?, ?)`);
  role.run("r_admin", "admin", "超级管理员", '["admin"]', 2, 1);
  role.run("r_sales", "sales", "销售", '["crm:view","crm:write"]', 2, 0);
  role.run("r_has", "has_ai", "已有", '["docs:view","ai:use"]', 2, 0);
  role.run("r_empty", "empty", "空角色", "[]", 2, 0);
  role.run("r_legacy", "legacy", "旧版", '["crm:view"]', 1, 0);
  role.run("r_bot", "webhook_bot", "Webhook 机器人", "[]", 2, 1);
  const user = seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`);
  user.run("u_admin", "admin@x.test", "管理员", "h", "r_admin", now);
  user.run("u_sales", "sales@x.test", "销售", "h", "r_sales", now);
  seed.prepare(`INSERT INTO "Conversation" (id, type) VALUES (?, ?)`).run("c1", "DIRECT");
  seed.close();
  return { dir, dbFile };
}

function rolePerms(db: Database.Database) {
  return Object.fromEntries(
    (db.prepare(`SELECT id, permissions FROM "Role" ORDER BY id`).all() as { id: string; permissions: string }[]).map((r) => [r.id, JSON.parse(r.permissions)]),
  );
}

describe("迁移 0007：内置 AI Agent（AiProvider / AiAgent / AiConversationState + ai:use 回填）", () => {
  it("迁移文件存在", () => {
    assert.ok(aiIdx > 0);
    assert.match(files[aiIdx], /^0007_/);
  });

  it("已有数据卷升级：建表、无损保留数据、给细粒度非空角色回填 ai:use，再次执行幂等", () => {
    const { dir, dbFile } = prepareOldVolume();
    try {
      // 只放本迁移（含）之前的文件：这里只断言 0007 建出的表，之后的迁移在各自的用例里验证
      const nextDir = path.join(dir, "next");
      fs.mkdirSync(nextDir);
      for (const f of files.slice(0, aiIdx + 1)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(nextDir, f));
      assert.deepEqual(migrate(dbFile, nextDir, path.join(dir, "backups")), [files[aiIdx]]);
      assert.ok(fs.readdirSync(path.join(dir, "backups")).length > 0, "升级前应自动备份");
      const db = new Database(dbFile);
      try {
        const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'Ai%' ORDER BY name`).pluck().all() as string[]);
        assert.deepEqual(tables, ["AiAgent", "AiConversationState", "AiProvider"]);
        assert.deepEqual(rolePerms(db), {
          r_admin: ["admin"],
          r_bot: [],
          r_empty: [],
          r_has: ["docs:view", "ai:use"],
          r_legacy: ["crm:view"],
          r_sales: ["crm:view", "crm:write", "ai:use"],
        });
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "User"`).pluck().get(), 2);

        // 新表可写入：默认值与外键
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, updatedAt, createdById) VALUES ('p1', 'H', 'HERMES', 'http://127.0.0.1:8642', ?, 'u_sales')`).run(now);
        const p = db.prepare(`SELECT scope, models, allowPrivateNetwork, enabled, apiKeyEncrypted FROM "AiProvider"`).get();
        assert.deepEqual(p, { scope: "PERSONAL", models: "[]", allowPrivateNetwork: 0, enabled: 1, apiKeyEncrypted: null });
        db.prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, updatedAt, createdById) VALUES ('a1', 'u_admin', 'p1', ?, 'u_sales')`).run(now);
        const a = db.prepare(`SELECT visibility, visibleRoleIds, enabledTools, enabled FROM "AiAgent"`).get();
        assert.deepEqual(a, { visibility: "PRIVATE", visibleRoleIds: "[]", enabledTools: "[]", enabled: 1 });
        db.prepare(`INSERT INTO "AiConversationState" (id, conversationId, botUserId, updatedAt) VALUES ('s1', 'c1', 'u_admin', ?)`).run(now);
        assert.equal(db.prepare(`SELECT sessionEpoch FROM "AiConversationState"`).pluck().get(), 1);
        assert.throws(() => db.prepare(`INSERT INTO "AiConversationState" (id, conversationId, botUserId, updatedAt) VALUES ('s2', 'c1', 'u_admin', ?)`).run(now), /UNIQUE/);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, nextDir, path.join(dir, "backups")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ai:use 回填语句可重复执行，不会重复追加", () => {
    const { dir, dbFile } = prepareOldVolume();
    try {
      migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups"));
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, files[aiIdx]), "utf8");
      const backfill = sql.slice(sql.indexOf('UPDATE "Role"'));
      const db = new Database(dbFile);
      try {
        db.exec(backfill);
        db.exec(backfill);
        assert.deepEqual(rolePerms(db).r_sales, ["crm:view", "crm:write", "ai:use"]);
        assert.deepEqual(rolePerms(db).r_admin, ["admin"]);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
