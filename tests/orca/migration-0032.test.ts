// 验证 0032_orca_command_stale_notice.sql 纯增量迁移：OrcaCommand 新增 staleNotifiedAt 一列、存量指令无损、外键完整
// （空库全链路与 prisma db push 的结构等价由 migration-0031.test.ts 覆盖到最新编号）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0032_/.test(f));
const SQL = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]), "utf8");
const statements = () =>
  SQL()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("迁移 0032：Orca 指令离线排队 24 小时通知标记（OrcaCommand.staleNotifiedAt）", () => {
  it("文件名紧跟 0031、首行有中文说明", () => {
    assert.equal(files[idx], "0032_orca_command_stale_notice.sql");
    assert.match(files[idx - 1], /^0031_/);
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
  });

  it("严格纯增量：仅 1 条 ADD COLUMN，零 DROP / 重建 / PRAGMA", () => {
    assert.deepEqual(statements(), ['ALTER TABLE "OrcaCommand" ADD COLUMN "staleNotifiedAt" DATETIME']);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_|^\s*DROP\b|PRAGMA/im);
  });

  it("存量 0001..0031 库无损升级：既有指令保留、新列默认 NULL，foreign_key_check 零异常", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig32-"));
    try {
      const oldDir = path.join(dir, "old");
      fs.mkdirSync(oldDir);
      for (const f of files.slice(0, idx)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        seed.prepare(`INSERT INTO "OrcaCommand" (id, nodeId, commandType, status, requestedById, updatedAt) VALUES ('c1', 'n1', 'session.send_message', 'QUEUED', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile, { readonly: true });
      try {
        db.pragma("foreign_keys = ON");
        const c1 = db.prepare(`SELECT status, requestedById, staleNotifiedAt FROM "OrcaCommand" WHERE id = 'c1'`).get() as Record<string, unknown>;
        assert.deepEqual(c1, { status: "QUEUED", requestedById: "u1", staleNotifiedAt: null });
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
