// 验证 0050_workflow_subflow.sql 纯增量迁移：只给 WorkflowRun 加三个可空列与索引
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const NAME = "0050_workflow_subflow.sql";
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const before0050 = files.slice(0, files.indexOf(NAME));
const now = new Date().toISOString();

function withDb<T>(file: string, fn: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
/** 先装 0050 之前的，写入 seed，再升到最新 */
function upgraded(seed: (db: Database.Database) => void, check: (file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig50-"));
  try {
    const old = path.join(dir, "old");
    fs.mkdirSync(old);
    for (const f of before0050) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
    const file = path.join(dir, "oa.db");
    migrate(file, old, path.join(dir, "backups"));
    withDb(file, seed);
    assert.deepEqual(migrate(file, DIR, path.join(dir, "backups")), files.slice(before0050.length));
    assert.deepEqual(migrate(file, DIR, path.join(dir, "backups")), [], "再次执行幂等");
    check(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("迁移 0050：子流程运行", () => {
  it("首行有中文说明；只加可空列与索引", () => {
    assert.equal(before0050.at(-1), "0049_workflow_webhook.sql");
    const sql = fs.readFileSync(path.join(DIR, NAME), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const list = sql.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
    assert.equal(list.length, 6);
    for (const s of list) assert.match(s, /^(ALTER TABLE "WorkflowRun" ADD COLUMN "\w+" TEXT|CREATE (UNIQUE )?INDEX "\w+" ON "WorkflowRun"\("\w+"\))$/, s);
  });

  it("从 0049 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    upgraded(() => {}, (file) => {
      const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], { env: { ...process.env, DATABASE_URL: `file:${file}` }, encoding: "utf8" });
      const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
      assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";']);
    });
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("已有运行无损、新列为空；父节点执行唯一，多个空值不冲突", () => {
    const old: Record<string, unknown>[] = [];
    const add = (db: Database.Database, id: string, parent?: string) =>
      db.prepare(`INSERT INTO "WorkflowRun" (id, workflowId, definitionJson, mode, triggerKind, runAsUserId${parent ? ", parentNodeRunId" : ""}) VALUES (?, 'w1', '{}', 'LIVE', 'MANUAL', 'u1'${parent ? ", ?" : ""})`).run(...(parent ? [id, parent] : [id]));
    upgraded(
      (db) => {
        db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, enabled, updatedAt) VALUES ('w1', '周报', 'u1', 1, ?)`).run(now);
        for (const id of ["a", "b"]) add(db, id);
        old.push(...(db.prepare(`SELECT * FROM "WorkflowRun" ORDER BY id`).all() as Record<string, unknown>[]));
      },
      (file) =>
        withDb(file, (db) => {
          assert.deepEqual(db.prepare(`SELECT * FROM "WorkflowRun" ORDER BY id`).all(), old.map((r) => ({ ...r, parentRunId: null, parentNodeRunId: null, rootRunId: null })));
          add(db, "c", "node-1");
          assert.throws(() => add(db, "d", "node-1"), /UNIQUE/);
        }),
    );
  });
});
