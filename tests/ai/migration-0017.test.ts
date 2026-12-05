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
const idx = files.findIndex((f) => /^0017_/.test(f));
const FILE_0017 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0017：Unified Action Gateway 动作草稿字段", () => {
  it("迁移文件 0001..0017 连续编号、UTF-8 有效、文件头有中文说明", () => {
    // 之后的迁移（0018 起）接在后面，这里只校验 0001..0017 这一段连续
    assert.ok(files.length >= 17);
    assert.deepEqual(files.slice(0, 17).map((f) => f.slice(0, 4)), Array.from({ length: 17 }, (_, i) => String(i + 1).padStart(4, "0")));
    assert.equal(files[idx], "0017_ai_action_gateway.sql");
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0017());
    const head = FILE_0017().toString("utf8").split(/\r?\n/, 3).join("\n");
    assert.match(head, /^--.*[一-龥]/m);
  });

  it("0017 只含 ADD COLUMN / CREATE INDEX，不重建或改写旧数据", () => {
    const sql = FILE_0017().toString("utf8");
    const statements = sql
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.equal(statements.length, 11);
    assert.equal(statements.filter((s) => s.startsWith('ALTER TABLE "AiActionDraft" ADD COLUMN')).length, 10);
    assert.equal(statements.filter((s) => s.startsWith('CREATE INDEX "AiActionDraft_userId_status_createdAt_idx"')).length, 1);
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME)\b/im);
    assert.doesNotMatch(sql, /RedefineTables|"new_/);
  });

  it("旧草稿升级后取得默认值，其余新列为 NULL，复合索引存在", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig17-"));
    try {
      const oldDir = copyOld(dir, idx);
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户1', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "AiActionDraft" (id, kind, userId, updatedAt) VALUES ('d1', 'create_doc', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      const db = new Database(dbFile);
      try {
        const row = db
          .prepare(
            `SELECT actionName, riskLevel, source, executionMode, diffJson, undoJson, undoneAt, agentId, contextEntityType, contextEntityId
             FROM "AiActionDraft" WHERE id = 'd1'`,
          )
          .get() as Record<string, unknown>;
        assert.deepEqual(row, {
          actionName: null,
          riskLevel: "L2",
          source: "im",
          executionMode: "confirm",
          diffJson: null,
          undoJson: null,
          undoneAt: null,
          agentId: null,
          contextEntityType: null,
          contextEntityId: null,
        });
        const names = (db.prepare(`PRAGMA index_list("AiActionDraft")`).all() as { name: string }[]).map((i) => i.name);
        assert.ok(names.includes("AiActionDraft_userId_status_createdAt_idx"));
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("再次执行幂等：不报错、不重复", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig17b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migration --check 退出码为 0：快照与 prisma/schema.prisma 一致", () => {
    const out = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
    assert.match(out, /已是最新/);
  });
});
