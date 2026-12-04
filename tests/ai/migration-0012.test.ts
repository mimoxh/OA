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
const idx = files.findIndex((f) => /^0012_/.test(f));
const FILE_0012 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

describe("迁移 0012：一键同步可选自动建助手（AiHermesPairToken.autoCreateAgents / defaultAgentVisibility）", () => {
  it("迁移文件存在且排在 0011 之后，UTF-8 有效、注释行独立成行、只新增带默认值的列", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0011_/);
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0012());
    const sql = FILE_0012().toString("utf8");
    for (const line of sql.split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
    const statements = sql
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.equal(statements.length, 2);
    for (const s of statements) assert.match(s, /^ALTER TABLE "AiHermesPairToken" ADD COLUMN "\w+" \w+ NOT NULL DEFAULT /, `只允许新增带默认值的列：${s}`);
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT|CREATE TABLE)\b/im, "不重建表、不改动已有数据");
  });

  it("已有数据卷升级：已有令牌保留且新列取默认值（旧令牌不自动建助手、可见范围仅自己）；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig12-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      const exp = new Date(Date.now() + 15 * 60_000).toISOString();
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '员工', 'h', 'r1', ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', '[]', 'hermes-agent', 'PERSONAL', 'u1', ?)`)
        .run(now);
      seed
        .prepare(`INSERT INTO "AiHermesPairToken" (id, providerId, tokenHash, tokenHint, autoGenerateKeys, syncMcp, hermesDir, createdById, expiresAt, consumedAt, resultSummary) VALUES ('t1', 'p1', 'h1', 'aaaa', 0, 1, '/opt/data', 'u1', ?, ?, '{"ok":1}')`)
        .run(exp, now);
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const cols = db.prepare(`PRAGMA table_info("AiHermesPairToken")`).all() as { name: string; notnull: number; dflt_value: string | null }[];
        const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
        assert.equal(byName.autoCreateAgents.notnull, 1);
        assert.equal(byName.autoCreateAgents.dflt_value, "false");
        assert.equal(byName.defaultAgentVisibility.notnull, 1);
        assert.equal(byName.defaultAgentVisibility.dflt_value, "'PRIVATE'");
        const t1 = db.prepare(`SELECT tokenHint, autoGenerateKeys, syncMcp, hermesDir, resultSummary, autoCreateAgents, defaultAgentVisibility FROM "AiHermesPairToken" WHERE id = 't1'`).get();
        assert.deepEqual(t1, { tokenHint: "aaaa", autoGenerateKeys: 0, syncMcp: 1, hermesDir: "/opt/data", resultSummary: '{"ok":1}', autoCreateAgents: 0, defaultAgentVisibility: "PRIVATE" }, "已有令牌原样保留，新列取默认值");

        db.prepare(`INSERT INTO "AiHermesPairToken" (id, providerId, tokenHash, tokenHint, createdById, expiresAt, autoCreateAgents, defaultAgentVisibility) VALUES ('t2', 'p1', 'h2', 'bbbb', 'u1', ?, 1, 'ALL')`).run(exp);
        assert.deepEqual(db.prepare(`SELECT autoCreateAgents, defaultAgentVisibility FROM "AiHermesPairToken" WHERE id = 't2'`).get(), { autoCreateAgents: 1, defaultAgentVisibility: "ALL" });
        const idxNames = (db.prepare(`PRAGMA index_list("AiHermesPairToken")`).all() as { name: string }[]).map((i) => i.name);
        for (const n of ["AiHermesPairToken_tokenHash_key", "AiHermesPairToken_providerId_createdAt_idx", "AiHermesPairToken_createdById_idx", "AiHermesPairToken_expiresAt_idx"]) {
          assert.ok(idxNames.includes(n), `缺少索引 ${n}`);
        }
        db.prepare(`DELETE FROM "AiProvider" WHERE id = 'p1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiHermesPairToken"`).pluck().get(), 0, "外键级联删除仍然有效");
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有迁移记录的已有库（如 prisma db push 建的）能按列名指纹识别到 0012 基线", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-ai-mig12b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups"));
      const db = new Database(dbFile);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "结构与 0012 吻合时只补登记、不重复执行");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
