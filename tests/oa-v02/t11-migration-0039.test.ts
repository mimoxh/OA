// 验证 0039：User 只加三个可空列，存量用户原样保留
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0039_/.test(f));

describe("迁移 0039：个性化背景", () => {
  it("只有三条可空的 ADD COLUMN，首行有中文说明", () => {
    assert.equal(files[idx], "0039_user_profile_background.sql");
    const sql = fs.readFileSync(path.join(DIR, files[idx]), "utf8");
    assert.match(sql.split(/\r?\n/, 1)[0], /^--.*[一-龥]/);
    const statements = sql.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
    assert.deepEqual(statements, ["profileBgMime", "profileBgType", "profileBgValue"].map((c) => `ALTER TABLE "User" ADD COLUMN "${c}" TEXT`));
  });

  it("老库升级后用户数据不变，新列为空", () => {
    assert.ok(idx > 0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig39-"));
    try {
      const old = path.join(dir, "old");
      fs.mkdirSync(old);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
      const file = path.join(dir, "oa.db");
      migrate(file, old, path.join(dir, "backups"));
      const seed = new Database(file);
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(new Date().toISOString());
      seed.close();
      assert.deepEqual(migrate(file, DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(file);
      try {
        assert.deepEqual(db.prepare(`SELECT name, email, profileBgType, profileBgValue, profileBgMime FROM "User"`).all(), [{ name: "张伟", email: "a@x.test", profileBgType: null, profileBgValue: null, profileBgMime: null }]);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
