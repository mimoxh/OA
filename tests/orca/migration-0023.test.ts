// 本测试不走 prisma runtime：直接用 better-sqlite3 建旧库再跑迁移，验证 0023 纯增量升级与结构一致性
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
const idx = files.findIndex((f) => /^0023_/.test(f));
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

const EXPECTED_TABLES = [
  "OrcaBridgeNode",
  "OrcaBridgePairToken",
  "OrcaHost",
  "OrcaRepo",
  "OrcaBot",
  "OrcaSession",
  "OrcaSessionEntry",
  "ProjectOrcaBinding",
  "ProjectOrcaBot",
];

describe("迁移 0023：Orca 研发协同可插拔插件（plugin:orca）", () => {
  it("迁移文件 0001..0023 连续编号、排在 0022 之后、UTF-8 有效且文件头有中文说明", () => {
    assert.ok(idx > 0);
    assert.equal(files[idx], "0023_orca_plugin.sql");
    assert.match(files[idx - 1], /^0022_/);
    assert.deepEqual(
      files.slice(0, 23).map((f) => f.slice(0, 4)),
      Array.from({ length: 23 }, (_, i) => String(i + 1).padStart(4, "0")),
    );
    new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx])));
    assert.match(SQL().split(/\r?\n/, 3).join("\n"), /^--.*[一-龥]/m);
    for (const line of SQL().split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
  });

  it("纯增量：仅 CREATE TABLE 与 CREATE [UNIQUE] INDEX，不改写或重建任何旧表", () => {
    const st = statements();
    const created = st.filter((s) => s.startsWith("CREATE TABLE")).map((s) => /^CREATE TABLE "(\w+)"/.exec(s)?.[1]);
    assert.deepEqual(created, EXPECTED_TABLES);
    for (const s of st) {
      assert.match(s, /^(CREATE TABLE "\w+"|CREATE (UNIQUE )?INDEX ")/, `仅允许纯增量建表与建索引：${s.slice(0, 80)}`);
    }
    assert.doesNotMatch(SQL(), /^\s*(DROP|DELETE|UPDATE|INSERT|RENAME|PRAGMA|ALTER)\b/im);
    assert.doesNotMatch(SQL(), /RedefineTables|"new_/);
  });

  it("存量 0001..0022 库平滑升级零丢数；项目删除时会话 sharedProjectId 置空、绑定与 Bot 级联删除", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig23-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, copyOld(dir, idx), path.join(dir, "backups"));
      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      try {
        seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'admin', '管理员', '["admin"]', 2, 1)`).run();
        seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'a@x.test', '张伟', 'h', 'r1', ?)`).run(now);
        seed.prepare(`INSERT INTO "Project" (id, code, name, ownerId, updatedAt) VALUES ('p1', 'PRJ001', '存量项目', 'u1', ?)`).run(now);
      } finally {
        seed.close();
      }

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        // 存量数据零丢失
        assert.deepEqual(db.prepare(`SELECT id, code, name FROM "Project" WHERE id = 'p1'`).get(), { id: "p1", code: "PRJ001", name: "存量项目" });

        // 写入 Orca 关联链并验证外键约束
        db.prepare(`INSERT INTO "OrcaBridgeNode" (id, name, tokenHash, tokenPrefix, createdById, updatedAt) VALUES ('n1', 'MacBook', 'hash1', 'oa_orca_11', 'u1', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaHost" (id, hostKey, nodeId, orcaHostId, name, updatedAt) VALUES ('h1', 'n1:local', 'n1', 'local', 'MacBook', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaRepo" (id, repoKey, hostId, orcaRepoId, displayName, updatedAt) VALUES ('repo1', 'n1:local:r1', 'h1', 'r1', 'OA', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaBot" (id, botKey, hostId, orcaBotId, name, updatedAt) VALUES ('bot1', 'n1:local:b1', 'h1', 'b1', 'Mimo', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaSession" (id, sessionKey, orcaSessionId, hostId, botId, repoId, title, sharedProjectId, updatedAt) VALUES ('s1', 'n1:local:s1', 'os1', 'h1', 'bot1', 'repo1', '设计讨论', 'p1', ?)`).run(now);
        db.prepare(`INSERT INTO "OrcaSessionEntry" (id, sessionId, seq, fingerprint, kind, role, content) VALUES ('e1', 's1', 0, 'fp0', 'message', 'user', 'hello')`).run();
        db.prepare(`INSERT INTO "ProjectOrcaBinding" (id, projectId, repoId, isPrimary, updatedAt) VALUES ('pb1', 'p1', 'repo1', 1, ?)`).run(now);
        db.prepare(`INSERT INTO "ProjectOrcaBot" (id, projectId, botId, isPrimary, updatedAt) VALUES ('pbot1', 'p1', 'bot1', 1, ?)`).run(now);

        // 删除 Project：OrcaSession 保留且 sharedProjectId 变为 NULL；绑定与项目 Bot 级联删除
        db.prepare(`DELETE FROM "Project" WHERE id = 'p1'`).run();
        assert.deepEqual(db.prepare(`SELECT id, sharedProjectId FROM "OrcaSession" WHERE id = 's1'`).get(), { id: "s1", sharedProjectId: null });
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "ProjectOrcaBinding"`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM "ProjectOrcaBot"`).get() as { n: number }).n, 0);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("全新安装幂等且与 prisma/schema.prisma 完全一致，migration --check 退出码为 0", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig23b-"));
    try {
      const dbFile = path.join(dir, "oa.db");
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files);
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), []);
      const out = execFileSync(
        process.execPath,
        ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"],
        {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
          encoding: "utf8",
        },
      );
      const sql = out
        .split("\n")
        .filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
      assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";'], "只差迁移登记表");

      const check = execFileSync(process.execPath, ["scripts/desktop/migration.mjs", "--check"], { cwd: process.cwd(), encoding: "utf8" });
      assert.match(check, /已是最新/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
