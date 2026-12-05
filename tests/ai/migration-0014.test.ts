// 本测试不走 prisma：直接用 better-sqlite3 建旧库再跑迁移
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const idx = files.findIndex((f) => /^0014_/.test(f));
const FILE_0014 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0014：Hermes 主动推送（AiHermesPushConfig / AiHermesPushTarget / AiHermesPushLog）", () => {
  it("迁移文件存在且排在 0013 之后，UTF-8 有效、注释行独立成行、只新增表与索引", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0013_/);
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0014());
    const sql = FILE_0014().toString("utf8");
    for (const line of sql.split(/\r?\n/)) {
      if (line.includes("--")) assert.ok(line.trimStart().startsWith("--"), `行内注释混入 SQL：${line}`);
    }
    const statements = sql
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.equal(statements.length, 6);
    assert.deepEqual(
      statements.map((s) => s.match(/^CREATE (?:UNIQUE )?(?:TABLE|INDEX) "(\w+)"/)?.[1]),
      ["AiHermesPushConfig", "AiHermesPushTarget", "AiHermesPushLog", "AiHermesPushTarget_profileId_kind_refId_key", "AiHermesPushLog_profileId_createdAt_idx", "AiHermesPushLog_profileId_dedupSlot_key"],
    );
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT|ALTER)\b/im, "不改动已有表与数据");
    assert.doesNotMatch(sql, /"new_/, "不走 SQLite 重建表（RedefineTables）");
  });

  it("已有数据卷升级：已有 Hermes profile 原样保留、推送默认关闭；约束与级联生效；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig14-"));
    try {
      const oldDir = copyOld(dir, idx);
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户', 'h', 'r1', ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'Hermes', 'HERMES', 'http://127.0.0.1:8642', '[]', 'hermes-agent', 'SYSTEM', 'u1', ?)`)
        .run(now);
      seed.prepare(`INSERT INTO "AiHermesProfile" (id, providerId, name, updatedAt) VALUES ('hp1', 'p1', 'default', ?)`).run(now);
      seed.prepare(`INSERT INTO "AiHermesProfile" (id, providerId, name, updatedAt) VALUES ('hp2', 'p1', 'research', ?)`).run(now);
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.includes("before-0014")), "升级前自动备份");

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(db.prepare(`SELECT id, name, enabled FROM "AiHermesProfile" ORDER BY id`).all(), [
          { id: "hp1", name: "default", enabled: 1 },
          { id: "hp2", name: "research", enabled: 1 },
        ]);
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiHermesPushConfig"`).pluck().get(), 0, "升级后没有任何 profile 被自动开启推送");

        const cfgCols = db.prepare(`PRAGMA table_info("AiHermesPushConfig")`).all() as { name: string; dflt_value: string | null; pk: number }[];
        const dflt = Object.fromEntries(cfgCols.map((c) => [c.name, c.dflt_value]));
        assert.equal(dflt.enabled, "false", "默认关闭");
        assert.equal(dflt.ratePerMinute, "20");
        assert.equal(dflt.ratePerHour, "120");
        assert.equal(cfgCols.find((c) => c.pk === 1)?.name, "profileId", "每个 profile 一份配置");

        db.prepare(`INSERT INTO "AiHermesPushConfig" (profileId, updatedAt) VALUES ('hp1', ?)`).run(now);
        const row = db.prepare(`SELECT enabled, ratePerMinute, ratePerHour, pushAgentId FROM "AiHermesPushConfig" WHERE profileId = 'hp1'`).get();
        assert.deepEqual(row, { enabled: 0, ratePerMinute: 20, ratePerHour: 120, pushAgentId: null });
        assert.throws(() => db.prepare(`INSERT INTO "AiHermesPushConfig" (profileId, updatedAt) VALUES ('ghost', ?)`).run(now), /FOREIGN KEY/);

        const tgt = db.prepare(`INSERT INTO "AiHermesPushTarget" (id, profileId, kind, refId) VALUES (?, 'hp1', ?, ?)`);
        tgt.run("t1", "DM", "u1");
        tgt.run("t2", "GROUP", "c1");
        assert.throws(() => tgt.run("t3", "DM", "u1"), /UNIQUE/, "同一 profile 的同一目标只能出现一次");
        assert.throws(() => db.prepare(`INSERT INTO "AiHermesPushTarget" (id, profileId, kind, refId) VALUES ('t4', 'hp2', 'DM', 'u1')`).run(), /FOREIGN KEY/, "目标必须挂在已存在的推送配置下");

        const log = db.prepare(`INSERT INTO "AiHermesPushLog" (id, profileId, dedupSlot) VALUES (?, 'hp1', ?)`);
        log.run("l1", "t1|rss-1");
        log.run("l2", null);
        log.run("l3", null);
        assert.throws(() => log.run("l4", "t1|rss-1"), /UNIQUE/, "dedupKey 唯一兜底并发重复");
        const idxNames = (db.prepare(`PRAGMA index_list("AiHermesPushLog")`).all() as { name: string }[]).map((i) => i.name);
        assert.ok(idxNames.includes("AiHermesPushLog_profileId_createdAt_idx"), "限流计数走索引");

        db.prepare(`DELETE FROM "AiHermesProfile" WHERE id = 'hp1'`).run();
        for (const t of ["AiHermesPushConfig", "AiHermesPushTarget", "AiHermesPushLog"]) {
          assert.equal(db.prepare(`SELECT COUNT(*) FROM "${t}"`).pluck().get(), 0, `${t} 随 profile 级联删除`);
        }
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有迁移记录的已有库能按列名指纹识别基线：0013 结构只补跑 0014，0014 结构不重复执行", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig14b-"));
    try {
      const oldDir = copyOld(dir, idx);
      const at13 = path.join(dir, "at13.db");
      migrate(at13, oldDir, path.join(dir, "backups"));
      let db = new Database(at13);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at13, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx), "识别到 0013 基线，只执行 0014 起的迁移");

      const at14 = path.join(dir, "at14.db");
      migrate(at14, MIGRATIONS_DIR, path.join(dir, "backups"));
      db = new Database(at14);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at14, MIGRATIONS_DIR, path.join(dir, "backups")), [], "结构与 0014 吻合时只补登记、不重复执行");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
