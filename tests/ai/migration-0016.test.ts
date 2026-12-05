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
const idx = files.findIndex((f) => /^0016_/.test(f));
const FILE_0016 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0016：语音识别 / 嵌入 / 重排序模型（AiModelCapability、AiModelDefault、AiDocEmbedding）", () => {
  it("迁移文件存在且排在 0015 之后，UTF-8 有效、注释行独立成行、只新增表与索引", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0015_/);
    assert.equal(files[idx], "0016_ai_multimodal_models.sql");
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0016());
    const sql = FILE_0016().toString("utf8");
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
    assert.equal(statements.length, 9);
    assert.deepEqual(
      statements.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]),
      ["AiModelCapability", "AiModelDefault", "AiDocEmbedding"],
    );
    for (const s of statements) assert.match(s, /^CREATE (TABLE|INDEX|UNIQUE INDEX) "/, `只允许新建表与索引：${s.slice(0, 60)}`);
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT|ALTER)\b/im, "不改动已有表与数据");
    assert.doesNotMatch(sql, /"new_/, "不走 SQLite 重建表（RedefineTables）");
  });

  it("已有数据卷从 0015 升级：存量服务、助手与文档原样保留；新表约束与级联生效；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig16-"));
    try {
      const oldDir = copyOld(dir, idx);
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户1', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, isBot, updatedAt) VALUES ('bot1', 'bot1@x.test', '助手', 'h', 'r1', 1, ?)`).run(now);
        seed
          .prepare(
            `INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', '硅基流动', 'OPENAI_COMPATIBLE', 'https://api.siliconflow.cn', '["Qwen/Qwen3-8B","deepseek-ai/DeepSeek-V3"]', 'Qwen/Qwen3-8B', 'SYSTEM', 'u1', ?)`,
          )
          .run(now);
        seed.prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, modelOverride, createdById, updatedAt) VALUES ('a1', 'bot1', 'p1', 'Qwen/Qwen3-8B', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Space" (id, name, createdById) VALUES ('s1', '知识库', 'u1')`).run();
        seed.prepare(`INSERT INTO "Document" (id, spaceId, title, text, createdById, updatedAt) VALUES ('d1', 's1', '请假制度', '请假需提前提交审批', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.includes("before-0016")), "升级前自动备份");

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(
          db.prepare(`SELECT id, models, defaultModel FROM "AiProvider"`).all(),
          [{ id: "p1", models: '["Qwen/Qwen3-8B","deepseek-ai/DeepSeek-V3"]', defaultModel: "Qwen/Qwen3-8B" }],
          "存量模型全部保留为对话模型",
        );
        assert.deepEqual(db.prepare(`SELECT id, modelOverride FROM "AiAgent"`).all(), [{ id: "a1", modelOverride: "Qwen/Qwen3-8B" }]);
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiModelCapability"`).pluck().get(), 0, "升级后没有自动生成的非对话模型");
        assert.equal(db.prepare(`SELECT title FROM "Document" WHERE id = 'd1'`).pluck().get(), "请假制度");

        const insCap = db.prepare(`INSERT INTO "AiModelCapability" (id, providerId, model, capability, updatedAt) VALUES (?, 'p1', ?, ?, ?)`);
        insCap.run("m1", "FunAudioLLM/SenseVoiceSmall", "STT", now);
        insCap.run("m2", "BAAI/bge-m3", "EMBEDDING", now);
        insCap.run("m3", "BAAI/bge-reranker-v2-m3", "RERANK", now);
        assert.throws(() => insCap.run("m4", "BAAI/bge-m3", "EMBEDDING", now), /UNIQUE/, "同一服务下模型 ID 唯一");
        assert.throws(() => db.prepare(`INSERT INTO "AiModelCapability" (id, providerId, model, capability, updatedAt) VALUES ('m5', 'ghost', 'x', 'STT', ?)`).run(now), /FOREIGN KEY/);
        const cap = db.prepare(`SELECT enabled, dimensions, lastTestOk FROM "AiModelCapability" WHERE id = 'm2'`).get();
        assert.deepEqual(cap, { enabled: 1, dimensions: null, lastTestOk: null }, "默认启用、维度与测试结果为空");

        const insDef = db.prepare(`INSERT INTO "AiModelDefault" (id, capability, scope, ownerKey, modelId, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`);
        insDef.run("df1", "STT", "SYSTEM", "SYSTEM", "m1", now);
        insDef.run("df2", "STT", "PERSONAL", "u1", "m1", now);
        insDef.run("df3", "EMBEDDING", "SYSTEM", "SYSTEM", "m2", now);
        assert.throws(() => insDef.run("df4", "STT", "SYSTEM", "SYSTEM", "m1", now), /UNIQUE/, "每个所有者每种能力只有一个默认模型");

        const insEmb = db.prepare(`INSERT INTO "AiDocEmbedding" (id, documentId, modelKey, dimensions, chunkIndex, contentHash, content, vector) VALUES (?, 'd1', 'm2:BAAI/bge-m3', 3, ?, 'h', '请假需提前提交审批', ?)`);
        insEmb.run("e1", 0, Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer));
        assert.throws(() => insEmb.run("e2", 0, Buffer.alloc(12)), /UNIQUE/);

        const idxNames = (t: string) => (db.prepare(`PRAGMA index_list("${t}")`).all() as { name: string }[]).map((i) => i.name);
        assert.ok(idxNames("AiModelCapability").includes("AiModelCapability_capability_idx"));
        assert.ok(idxNames("AiModelDefault").includes("AiModelDefault_modelId_idx"));
        assert.ok(idxNames("AiDocEmbedding").includes("AiDocEmbedding_modelKey_documentId_idx"));

        db.prepare(`DELETE FROM "AiModelCapability" WHERE id = 'm1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiModelDefault" WHERE modelId = 'm1'`).pluck().get(), 0, "模型删除后引用它的默认设置级联删除");
        db.prepare(`DELETE FROM "Document" WHERE id = 'd1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiDocEmbedding"`).pluck().get(), 0, "文档删除后向量缓存级联删除");
        db.prepare(`DELETE FROM "AiAgent" WHERE id = 'a1'`).run();
        db.prepare(`DELETE FROM "AiProvider" WHERE id = 'p1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiModelCapability"`).pluck().get(), 0, "模型服务删除后其模型级联删除");
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiModelDefault"`).pluck().get(), 0);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有迁移记录的已有库能按指纹识别基线：0015 结构只补跑 0016，0016 结构不重复执行", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig16b-"));
    try {
      const oldDir = copyOld(dir, idx);
      const at15 = path.join(dir, "at15.db");
      migrate(at15, oldDir, path.join(dir, "backups"));
      let db = new Database(at15);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at15, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx), "识别到 0015 基线，只执行 0016 起的迁移");

      const at16 = path.join(dir, "at16.db");
      migrate(at16, MIGRATIONS_DIR, path.join(dir, "backups"));
      db = new Database(at16);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at16, MIGRATIONS_DIR, path.join(dir, "backups")), [], "结构与 0016 吻合时只补登记、不重复执行");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
