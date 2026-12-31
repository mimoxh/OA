// 验证 0045_nav_more.sql 纯增量迁移：User 只多一个可空列 railMore，存量用户为 NULL（从未设置）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.indexOf("0045_nav_more.sql");

describe("迁移 0045：导航「更多」", () => {
  it("紧跟 0044，首行有中文说明，只有一条加列语句", () => {
    assert.equal(files[idx - 1], "0044_ai_workflow_triggers.sql");
    const sql = fs.readFileSync(path.join(DIR, files[idx]), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    assert.deepEqual(sql.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("--")), ['ALTER TABLE "User" ADD COLUMN "railMore" TEXT;']);
  });

  it("两份 schema 都有可空列 railMore，没有默认值", () => {
    for (const f of ["prisma/schema.prisma", "desktop/migrations/schema.prisma"]) assert.match(fs.readFileSync(f, "utf8"), /^ {2}railMore +String\?\s*$/m, f);
  });

  it("存量库升级：用户数据不变，railMore 为 NULL，能分别存 NULL 与空数组，再次执行幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig45-"));
    try {
      const old = path.join(dir, "old");
      fs.mkdirSync(old);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
      const file = path.join(dir, "oa.db");
      const backups = path.join(dir, "backups");
      migrate(file, old, backups);
      const open = <T>(fn: (db: Database.Database) => T): T => {
        const db = new Database(file);
        try {
          return fn(db);
        } finally {
          db.close();
        }
      };
      const user = (db: Database.Database) => db.prepare(`SELECT * FROM "User" WHERE id = 'u1'`).get() as Record<string, unknown>;
      const before = open((db) => {
        db.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        db.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, railOrder, updatedAt) VALUES ('u1', 'u1@x.test', '张伟', 'h', 'r1', '["@work"]', ?)`).run(new Date().toISOString());
        return user(db);
      });
      assert.deepEqual(migrate(file, DIR, backups), files.slice(idx));
      assert.deepEqual(migrate(file, DIR, backups), []);
      open((db) => {
        assert.deepEqual(user(db), { ...before, railMore: null });
        db.prepare(`UPDATE "User" SET railMore = '[]'`).run();
        assert.equal(user(db).railMore, "[]");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
