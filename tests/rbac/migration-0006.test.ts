import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const rbacIdx = files.findIndex((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8").includes('CREATE TABLE "UserRole"'));

function prepareOldVolume() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-rbac-mig-"));
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, rbacIdx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  const dbFile = path.join(dir, "oa.db");
  migrate(dbFile, oldDir, path.join(dir, "backups"));
  const seed = new Database(dbFile);
  const now = new Date().toISOString();
  seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, system) VALUES (?, ?, ?, ?, ?)`).run("role_admin", "admin", "超级管理员", '["admin"]', 1);
  seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, system) VALUES (?, ?, ?, ?, ?)`).run("role_sales", "sales", "销售", '["crm:edit","oa:view"]', 0);
  const user = seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`);
  user.run("u_admin", "admin@x.test", "管理员", "h", "role_admin", now);
  user.run("u_sales", "sales@x.test", "销售", "h", "role_sales", now);
  seed.prepare(`INSERT INTO "Space" (id, name, visibility, createdById) VALUES (?, ?, ?, ?)`).run("sp_pub", "公开空间", "PUBLIC", "u_admin");
  seed.prepare(`INSERT INTO "Space" (id, name, visibility, createdById) VALUES (?, ?, ?, ?)`).run("sp_priv", "私有空间", "PRIVATE", "u_sales");
  seed.prepare(`INSERT INTO "Project" (id, code, name, ownerId, budget, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`).run("p1", "PRJ-1", "老项目", "u_sales", 12.5, now);
  seed.close();
  return { dir, dbFile };
}

describe("迁移 0006：一人多角色 / 数据范围 / 项目可见性 / 空间公开只读", () => {
  it("迁移文件存在", () => {
    assert.ok(rbacIdx > 0);
  });

  it("已有数据卷升级：无损保留业务数据，回填 UserRole，主角色保持不变，再次执行幂等", () => {
    const { dir, dbFile } = prepareOldVolume();
    try {
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(rbacIdx));
      assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.includes(files[rbacIdx].replace(/\.sql$/, ""))));
      const db = new Database(dbFile, { readonly: true });
      try {
        const roles = db.prepare(`SELECT id, key, permissions, permVersion, dataScopes, system FROM "Role" ORDER BY id`).all();
        assert.deepEqual(roles, [
          { id: "role_admin", key: "admin", permissions: '["admin"]', permVersion: 1, dataScopes: "{}", system: 1 },
          { id: "role_sales", key: "sales", permissions: '["crm:edit","oa:view"]', permVersion: 1, dataScopes: "{}", system: 0 },
        ]);
        assert.deepEqual(db.prepare(`SELECT id, roleId FROM "User" ORDER BY id`).all(), [
          { id: "u_admin", roleId: "role_admin" },
          { id: "u_sales", roleId: "role_sales" },
        ]);
        assert.deepEqual(db.prepare(`SELECT userId, roleId FROM "UserRole" ORDER BY userId`).all(), [
          { userId: "u_admin", roleId: "role_admin" },
          { userId: "u_sales", roleId: "role_sales" },
        ]);
        assert.deepEqual(db.prepare(`SELECT id, visibility, publicReadOnly FROM "Space" ORDER BY id`).all(), [
          { id: "sp_priv", visibility: "PRIVATE", publicReadOnly: 0 },
          { id: "sp_pub", visibility: "PUBLIC", publicReadOnly: 0 },
        ]);
        assert.deepEqual(db.prepare(`SELECT id, code, ownerId, budget, visibility FROM "Project"`).all(), [
          { id: "p1", code: "PRJ-1", ownerId: "u_sales", budget: 12.5, visibility: "PRIVATE" },
        ]);
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("回填语句可重复执行，不会产生重复的 UserRole", () => {
    const { dir, dbFile } = prepareOldVolume();
    try {
      migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups"));
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, files[rbacIdx]), "utf8");
      const backfill = sql.slice(sql.indexOf('INSERT OR IGNORE INTO "UserRole"'));
      const db = new Database(dbFile);
      try {
        db.exec(backfill);
        db.exec(backfill);
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "UserRole"`).pluck().get(), 2);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
