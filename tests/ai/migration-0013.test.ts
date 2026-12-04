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
const idx = files.findIndex((f) => /^0013_/.test(f));
const FILE_0013 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0013：联系人备注（ContactRemark）与 Hermes 助手人设（AiAgent.personaPrompt）", () => {
  it("迁移文件存在且排在 0012 之后，UTF-8 有效、注释行独立成行、只新增可空列与新表", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0012_/);
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0013());
    const sql = FILE_0013().toString("utf8");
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
    assert.equal(statements.length, 3);
    assert.match(statements[0], /^ALTER TABLE "AiAgent" ADD COLUMN "personaPrompt" TEXT$/);
    assert.match(statements[1], /^CREATE TABLE "ContactRemark" \(/);
    assert.match(statements[2], /^CREATE INDEX "ContactRemark_targetId_idx" ON "ContactRemark"\("targetId"\)$/);
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT)\b/im, "不重建已有表、不改动已有数据");
    assert.doesNotMatch(sql, /"new_/, "不走 SQLite 重建表（RedefineTables）");
  });

  it("已有数据卷升级：已有助手保留且人设为空；备注表可用、按 (ownerId,targetId) 唯一、随用户级联删除；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig13-"));
    try {
      const oldDir = copyOld(dir, idx);
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      for (const u of ["u1", "u2", "u3"]) {
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES (?, ?, ?, 'h', 'r1', ?)`).run(u, `${u}@x.test`, `用户${u}`, now);
      }
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, isBot, updatedAt) VALUES ('bot1', 'bot1@x.test', 'Hermes', 'h', 'r1', 1, ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', '[]', 'hermes-agent', 'PERSONAL', 'u1', ?)`)
        .run(now);
      seed
        .prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, createdById, updatedAt) VALUES ('a1', 'bot1', 'p1', 'u1', ?)`)
        .run(now);
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.includes("before-0013")), "升级前自动备份");

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        const agentCols = db.prepare(`PRAGMA table_info("AiAgent")`).all() as { name: string; notnull: number; dflt_value: string | null }[];
        const persona = agentCols.find((c) => c.name === "personaPrompt");
        assert.ok(persona, "AiAgent 新增 personaPrompt 列");
        assert.equal(persona!.notnull, 0);
        assert.equal(persona!.dflt_value, null);
        assert.deepEqual(db.prepare(`SELECT id, botUserId, providerId, personaPrompt FROM "AiAgent"`).all(), [{ id: "a1", botUserId: "bot1", providerId: "p1", personaPrompt: null }], "已有助手原样保留，人设为空");

        const cols = (db.prepare(`PRAGMA table_info("ContactRemark")`).all() as { name: string; pk: number }[]).map((c) => `${c.name}:${c.pk}`);
        assert.deepEqual(cols.sort(), ["createdAt:0", "ownerId:1", "remark:0", "targetId:2", "updatedAt:0"]);
        const ins = db.prepare(`INSERT INTO "ContactRemark" (ownerId, targetId, remark, updatedAt) VALUES (?, ?, ?, ?)`);
        ins.run("u1", "u2", "老王", now);
        ins.run("u1", "bot1", "我的助手", now);
        ins.run("u3", "u2", "王总", now);
        assert.throws(() => ins.run("u1", "u2", "重复", now), /UNIQUE|PRIMARY/);
        assert.throws(() => ins.run("u1", "ghost", "不存在", now), /FOREIGN KEY/);
        const idxNames = (db.prepare(`PRAGMA index_list("ContactRemark")`).all() as { name: string }[]).map((i) => i.name);
        assert.ok(idxNames.includes("ContactRemark_targetId_idx"));

        db.prepare(`DELETE FROM "User" WHERE id = 'u3'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "ContactRemark" WHERE ownerId = 'u3'`).pluck().get(), 0, "备注人删除后其备注级联删除");
        db.prepare(`DELETE FROM "AiAgent" WHERE id = 'a1'`).run();
        db.prepare(`DELETE FROM "User" WHERE id = 'bot1'`).run();
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "ContactRemark" WHERE targetId = 'bot1'`).pluck().get(), 0, "被备注的联系人删除后备注级联删除");
        assert.equal(db.prepare(`SELECT remark FROM "ContactRemark" WHERE ownerId = 'u1' AND targetId = 'u2'`).pluck().get(), "老王");
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有迁移记录的已有库能按列名指纹识别基线：0012 结构只补跑 0013，0013 结构不重复执行", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig13b-"));
    try {
      const oldDir = copyOld(dir, idx);
      const at12 = path.join(dir, "at12.db");
      migrate(at12, oldDir, path.join(dir, "backups"));
      let db = new Database(at12);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at12, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx), "识别到 0012 基线，只执行 0013 起的迁移");

      const at13 = path.join(dir, "at13.db");
      migrate(at13, MIGRATIONS_DIR, path.join(dir, "backups"));
      db = new Database(at13);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at13, MIGRATIONS_DIR, path.join(dir, "backups")), [], "结构与 0013 吻合时只补登记、不重复执行");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
