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
const idx = files.findIndex((f) => /^0019_/.test(f));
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

describe("迁移 0019：个人 L2 信任策略（AiTrustPolicy）与待拍板卡来源追溯", () => {
  it("迁移文件 0001..0019 连续编号、排在 0018 之后、UTF-8 有效、文件头有中文说明且注释独立成行", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0019_ai_trust_policy.sql");
    assert.match(files[idx - 1], /^0018_/);
    assert.deepEqual(files.slice(0, 19).map((f) => f.slice(0, 4)), Array.from({ length: 19 }, (_, i) => String(i + 1).padStart(4, "0")));
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
    for (const line of SQL().split(/\r?\n/)) if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
  });

  it("纯增量：只有 ADD COLUMN / 新建 AiTrustPolicy 表 / CREATE INDEX，不重建、不改写旧数据", () => {
    const st = statements();
    assert.deepEqual(
      st.filter((s) => s.startsWith("ALTER TABLE")).map((s) => /^ALTER TABLE "(\w+)" ADD COLUMN "(\w+)"/.exec(s)?.slice(1, 3).join(".")),
      ["AiActionDraft.reminderId", "AiActionDraft.autoApproved", "AiActionPlan.reminderId"],
    );
    assert.deepEqual(st.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]), ["AiTrustPolicy"]);
    for (const s of st) assert.match(s, /^(ALTER TABLE "\w+" ADD COLUMN|CREATE TABLE "AiTrustPolicy"|CREATE (UNIQUE )?INDEX ")/, `只允许增量语句：${s.slice(0, 60)}`);
    assert.doesNotMatch(SQL(), /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME|PRAGMA)\b/im);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_/);
    assert.match(SQL(), /"maxPerMinute" INTEGER NOT NULL DEFAULT 10/);
    assert.match(SQL(), /CREATE UNIQUE INDEX "AiTrustPolicy_userId_actionName_key" ON "AiTrustPolicy"\("userId", "actionName"\)/);
  });

  it("已有数据卷从 0018 升级：存量草稿 / 计划取得默认值；(userId, actionName) 唯一、默认 10 次 / 分钟，用户删除时级联", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig19-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户1', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "AiActionDraft" (id, kind, userId, source, updatedAt) VALUES ('d1', 'crm_change_opportunity_stage', 'u1', 'im', ?)`).run(now);
        seed.prepare(`INSERT INTO "AiActionPlan" (id, title, userId, updatedAt) VALUES ('p1', '计划', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(db.prepare(`SELECT reminderId, autoApproved, source, riskLevel FROM "AiActionDraft" WHERE id = 'd1'`).get(), { reminderId: null, autoApproved: 0, source: "im", riskLevel: "L2" });
        assert.deepEqual(db.prepare(`SELECT reminderId, source FROM "AiActionPlan" WHERE id = 'p1'`).get(), { reminderId: null, source: "im" });
        db.prepare(`INSERT INTO "AiTrustPolicy" (id, userId, actionName, updatedAt) VALUES ('t1', 'u1', 'crm_change_opportunity_stage', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT autoApprove, maxPerMinute FROM "AiTrustPolicy" WHERE id = 't1'`).get(), { autoApprove: 0, maxPerMinute: 10 });
        assert.throws(() => db.prepare(`INSERT INTO "AiTrustPolicy" (id, userId, actionName, updatedAt) VALUES ('t2', 'u1', 'crm_change_opportunity_stage', ?)`).run(now), /UNIQUE/);
        const draftIdx = (db.prepare(`PRAGMA index_list("AiActionDraft")`).all() as { name: string }[]).map((i) => i.name);
        for (const n of ["AiActionDraft_userId_actionName_createdAt_idx", "AiActionDraft_reminderId_idx"]) assert.ok(draftIdx.includes(n), n);
        assert.ok((db.prepare(`PRAGMA index_list("AiActionPlan")`).all() as { name: string }[]).some((i) => i.name === "AiActionPlan_reminderId_idx"));
        db.prepare(`DELETE FROM "User" WHERE id = 'u1'`).run();
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "AiTrustPolicy"`).get() as { n: number }).n, 0, "用户删除时信任策略级联删除");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("全新安装与再次执行幂等；全量迁移得到的库与 prisma/schema.prisma 完全一致", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig19b-"));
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

  it("migration --check 退出码为 0，桌面快照包含 AiTrustPolicy 与新增列", () => {
    const out = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
    assert.match(out, /已是最新/);
    const snap = fs.readFileSync(path.join(MIGRATIONS_DIR, "schema.prisma"), "utf8");
    assert.match(snap, /model AiTrustPolicy \{/);
    assert.match(snap, /@@unique\(\[userId, actionName\]\)/);
    assert.match(snap, /autoApproved\s+Boolean\s+@default\(false\)/);
    assert.match(snap, /maxPerMinute Int\s+@default\(10\)/);
  });
});
