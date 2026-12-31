// 验证 0049_workflow_webhook.sql 纯增量迁移：只新建 WorkflowWebhook。0048 由另一个工单加入，在不在都要能从 0047 升上来
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const NAME = "0049_workflow_webhook.sql";
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const base = files.slice(0, files.indexOf("0047_workflow_trigger_history.sql") + 1);
const now = new Date().toISOString();

function withDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig49-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function withDb<T>(file: string, fn: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
/** 先只装到 0047，再用 target 目录升级 */
function upgradeFrom0047(dir: string, target: string, seed?: (db: Database.Database) => void): string {
  const old = path.join(dir, "old");
  fs.mkdirSync(old);
  for (const f of base) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
  const file = path.join(dir, "oa.db");
  migrate(file, old, path.join(dir, "backups"));
  if (seed) withDb(file, seed);
  const later = fs.readdirSync(target).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort().slice(base.length);
  assert.ok(later.includes(NAME));
  assert.deepEqual(migrate(file, target, path.join(dir, "backups")), later);
  assert.deepEqual(migrate(file, target, path.join(dir, "backups")), [], "再次执行幂等");
  return file;
}
/** 与 schema.prisma 的差异只能是迁移登记表 */
function assertMatchesSchema(file: string) {
  const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], { env: { ...process.env, DATABASE_URL: `file:${file}` }, encoding: "utf8" });
  const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
  assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";']);
}
const webhookSql = (file: string) => withDb(file, (db) => db.prepare(`SELECT name, sql FROM sqlite_master WHERE tbl_name = 'WorkflowWebhook' ORDER BY name`).all());

describe("迁移 0049：入站 Webhook", () => {
  it("首行有中文说明；只新建一张表和它的索引", () => {
    assert.ok(files.includes(NAME));
    const sql = fs.readFileSync(path.join(DIR, NAME), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const list = sql.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
    assert.equal(list.length, 3);
    for (const s of list) assert.match(s, /^(CREATE TABLE "WorkflowWebhook"|CREATE (UNIQUE )?INDEX "\w+" ON "WorkflowWebhook")/, s);
  });

  it("空库从 0047 升级后与 schema.prisma 完全一致，migration --check 通过", () => {
    withDir((dir) => assertMatchesSchema(upgradeFrom0047(dir, DIR)));
    assert.match(execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { encoding: "utf8" }), /已是最新/);
  });

  it("0048 在不在、先装后装，得到的表都一样", () => {
    const results = (["没有 0048", "有 0048", "0049 之后才来 0048"] as const).map((kind) => {
      let result: unknown;
      withDir((dir) => {
        const target = path.join(dir, "target");
        fs.mkdirSync(target);
        for (const f of [...base, NAME]) fs.copyFileSync(path.join(DIR, f), path.join(target, f));
        const add0048 = () => fs.writeFileSync(path.join(target, "0048_other.sql"), `-- 别的工单\nCREATE TABLE "Other0048" ("id" TEXT NOT NULL PRIMARY KEY);\n`);
        if (kind === "有 0048") add0048();
        const file = upgradeFrom0047(dir, target);
        if (kind === "0049 之后才来 0048") {
          add0048();
          assert.deepEqual(migrate(file, target, path.join(dir, "backups")), ["0048_other.sql"]);
        }
        result = webhookSql(file);
      });
      return result;
    });
    assert.ok((results[0] as unknown[]).length >= 3);
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
  });

  it("存量库无损升级；默认值正确，地址唯一，随流程删除", () => {
    withDir((dir) => {
      const read = (db: Database.Database) => ["Workflow", "WorkflowTrigger", "WorkflowTriggerHistory"].map((t) => db.prepare(`SELECT * FROM "${t}"`).all());
      let before: unknown;
      const file = upgradeFrom0047(dir, DIR, (db) => {
        db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        db.prepare(`INSERT INTO "Workflow" (id, name, ownerId, enabled, updatedAt) VALUES ('w1', '周报', 'u1', 1, ?)`).run(now);
        db.prepare(`INSERT INTO "WorkflowTrigger" (id, workflowId, kind, createdById, updatedAt) VALUES ('t1', 'w1', 'EVENT', 'u1', ?)`).run(now);
        db.prepare(`INSERT INTO "WorkflowTriggerHistory" (id, workflowId, triggerId, kind, status) VALUES ('h1', 'w1', 't1', 'EVENT', 'fired')`).run();
        before = read(db);
      });
      withDb(file, (db) => {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(read(db), before);
        const add = (id: string) => db.prepare(`INSERT INTO "WorkflowWebhook" (id, workflowId, name, secretEncrypted, pathToken, createdById, updatedAt) VALUES (?, 'w1', '工单', 'x', 'tok', 'u1', ?)`).run(id, now);
        add("k1");
        assert.throws(() => add("k2"), /UNIQUE/);
        assert.deepEqual(db.prepare(`SELECT enabled, allowReplayWindowSec, lastTriggeredAt FROM "WorkflowWebhook"`).get(), { enabled: 1, allowReplayWindowSec: 300, lastTriggeredAt: null });
        db.prepare(`DELETE FROM "Workflow"`).run();
        assert.deepEqual(db.prepare(`SELECT * FROM "WorkflowWebhook"`).all(), []);
      });
    });
  });
});
