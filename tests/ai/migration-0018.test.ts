// 本测试不走 prisma：直接用 better-sqlite3 建旧库再跑迁移
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0018_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0018：AI Studio 情境会话与多步复合计划（AiActionPlan）", () => {
  it("迁移文件 0001..0018 连续编号、排在 0017 之后、UTF-8 有效、文件头有中文说明且注释独立成行", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0018_ai_studio_copilot_plan.sql");
    assert.match(files[idx - 1], /^0017_/);
    assert.deepEqual(files.slice(0, 18).map((f) => f.slice(0, 4)), Array.from({ length: 18 }, (_, i) => String(i + 1).padStart(4, "0")));
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
    for (const line of SQL().split(/\r?\n/)) if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
  });

  it("纯增量：只有 ADD COLUMN / 新建 AiActionPlan 表 / CREATE INDEX，不重建、不改写旧数据", () => {
    const st = statements();
    assert.deepEqual(
      st.filter((s) => s.startsWith("ALTER TABLE")).map((s) => /^ALTER TABLE "(\w+)" ADD COLUMN "(\w+)"/.exec(s)?.slice(1, 3).join(".")),
      ["Conversation.studio", "Message.pageContext", "AiActionDraft.planId", "AiActionDraft.planStep"],
    );
    assert.deepEqual(st.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]), ["AiActionPlan"]);
    for (const s of st) assert.match(s, /^(ALTER TABLE "\w+" ADD COLUMN|CREATE TABLE "AiActionPlan"|CREATE INDEX ")/, `只允许增量语句：${s.slice(0, 60)}`);
    assert.doesNotMatch(SQL(), /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME|PRAGMA)\b/im);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_/);
  });

  it("已有数据卷从 0017 升级：存量会话 / 消息 / 动作草稿取得默认值，新表与索引、外键级联生效", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig18-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户1', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Conversation" (id, type, directKey) VALUES ('c1', 'DIRECT', 'u1:u2')`).run();
        seed.prepare(`INSERT INTO "Message" (id, conversationId, seq, type, content) VALUES ('m1', 'c1', 1, 'TEXT', '{}')`).run();
        seed.prepare(`INSERT INTO "AiActionDraft" (id, kind, userId, updatedAt) VALUES ('d1', 'create_doc', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.equal((db.prepare(`SELECT studio FROM "Conversation" WHERE id = 'c1'`).get() as { studio: number }).studio, 0);
        assert.equal((db.prepare(`SELECT pageContext FROM "Message" WHERE id = 'm1'`).get() as { pageContext: unknown }).pageContext, null);
        assert.deepEqual(db.prepare(`SELECT planId, planStep, riskLevel FROM "AiActionDraft" WHERE id = 'd1'`).get(), { planId: null, planStep: null, riskLevel: "L2" });
        db.prepare(`INSERT INTO "AiActionPlan" (id, title, userId, conversationId, updatedAt) VALUES ('p1', '计划', 'u1', 'c1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT status, steps, source FROM "AiActionPlan" WHERE id = 'p1'`).get(), { status: "PENDING", steps: "[]", source: "im" });
        const planIdx = (db.prepare(`PRAGMA index_list("AiActionPlan")`).all() as { name: string }[]).map((i) => i.name);
        for (const n of ["AiActionPlan_userId_status_createdAt_idx", "AiActionPlan_conversationId_idx", "AiActionPlan_messageId_idx"]) assert.ok(planIdx.includes(n), n);
        assert.ok((db.prepare(`PRAGMA index_list("AiActionDraft")`).all() as { name: string }[]).some((i) => i.name === "AiActionDraft_planId_idx"));
        db.prepare(`DELETE FROM "Conversation" WHERE id = 'c1'`).run();
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "AiActionPlan"`).get() as { n: number }).n, 0, "会话删除时计划级联删除");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("全新安装与再次执行幂等；全量迁移得到的库与 prisma/schema.prisma 完全一致", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig18b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
        encoding: "utf8",
      });
      const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()));
      assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "只差迁移登记表");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migration --check 退出码为 0：快照与 prisma/schema.prisma 一致", () => {
    const out = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
    assert.match(out, /已是最新/);
  });
});
