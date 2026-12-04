// 本测试不走 prisma：直接用 better-sqlite3 建旧库再跑迁移
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0011_/.test(f));
const FILE_0011 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

describe("迁移 0011：Hermes 一键配对令牌（AiHermesPairToken）", () => {
  it("迁移文件存在且排在 0010 之后，UTF-8 有效、注释行独立成行、只做新增", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0010_/);
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0011());
    const sql = FILE_0011().toString("utf8");
    for (const line of sql.split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
    assert.doesNotMatch(sql, /^\s*(DROP|ALTER|DELETE|UPDATE|INSERT)\b/im, "只新增表和索引，不改动已有数据");
  });

  it("已有数据卷升级：建表与索引，已有数据不变；外键随连接 / 用户级联删除；令牌哈希唯一；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig11-"));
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
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u2', 'u2@x.test', '员工二', 'h', 'r1', ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', '[]', 'hermes-agent', 'PERSONAL', 'u1', ?)`)
        .run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, updatedAt) VALUES ('p2', 'Hermes 公司', 'HERMES', 'http://127.0.0.1:8642', '[]', 'hermes-agent', 'SYSTEM', ?)`)
        .run(now);
      seed.prepare(`INSERT INTO "AiHermesProfile" (id, providerId, name, updatedAt) VALUES ('hp1', 'p1', 'default', ?)`).run(now);
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const cols = (db.prepare(`PRAGMA table_info("AiHermesPairToken")`).all() as { name: string }[]).map((c) => c.name);
        // 后续迁移（如 0012）会继续给该表加列：这里只断言 0011 建立的列都在
        for (const c of ["autoGenerateKeys", "consumedAt", "createdAt", "createdById", "expiresAt", "hermesDir", "id", "providerId", "resultSummary", "revokedAt", "syncMcp", "tokenHash", "tokenHint"]) {
          assert.ok(cols.includes(c), `缺少列 ${c}`);
        }
        const idxNames = (db.prepare(`PRAGMA index_list("AiHermesPairToken")`).all() as { name: string }[]).map((i) => i.name);
        for (const n of ["AiHermesPairToken_tokenHash_key", "AiHermesPairToken_providerId_createdAt_idx", "AiHermesPairToken_createdById_idx", "AiHermesPairToken_expiresAt_idx"]) {
          assert.ok(idxNames.includes(n), `缺少索引 ${n}`);
        }
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiHermesProfile"`).pluck().get(), 1, "已有 profile 不受影响");

        const exp = new Date(Date.now() + 15 * 60_000).toISOString();
        const ins = db.prepare(`INSERT INTO "AiHermesPairToken" (id, providerId, tokenHash, tokenHint, createdById, expiresAt) VALUES (?, ?, ?, ?, ?, ?)`);
        ins.run("t1", "p1", "h1", "aaaa", "u1", exp);
        ins.run("t2", "p2", "h2", "bbbb", "u2", exp);
        ins.run("t3", "p2", "h3", "cccc", "u1", exp);
        const t1 = db.prepare(`SELECT autoGenerateKeys, syncMcp, hermesDir, consumedAt, revokedAt FROM "AiHermesPairToken" WHERE id = 't1'`).get();
        assert.deepEqual(t1, { autoGenerateKeys: 1, syncMcp: 1, hermesDir: null, consumedAt: null, revokedAt: null }, "默认开启自动补全 Key 与 MCP");
        assert.throws(() => ins.run("t4", "p1", "h1", "dddd", "u1", exp), /UNIQUE/, "令牌哈希唯一");
        assert.throws(() => ins.run("t5", "nope", "h5", "eeee", "u1", exp), /FOREIGN KEY/);

        db.prepare(`DELETE FROM "AiProvider" WHERE id = 'p1'`).run();
        assert.deepEqual(db.prepare(`SELECT id FROM "AiHermesPairToken" ORDER BY id`).pluck().all(), ["t2", "t3"], "删除连接时令牌随之删除");
        db.prepare(`DELETE FROM "User" WHERE id = 'u2'`).run();
        assert.deepEqual(db.prepare(`SELECT id FROM "AiHermesPairToken" ORDER BY id`).pluck().all(), ["t3"], "删除签发人时令牌随之删除");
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
