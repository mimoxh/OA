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
const idx = files.findIndex((f) => /^0015_/.test(f));
const FILE_0015 = () => fs.readFileSync(path.join(MIGRATIONS_DIR, files[idx]));
const TABLES = ["AiAgentProactiveConfig", "AiAgentProactiveTarget", "AiAgentProactiveTask", "AiAgentProactiveLog"];

function copyOld(dir: string, upTo: number) {
  const oldDir = path.join(dir, "old");
  fs.mkdirSync(oldDir);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(oldDir, f));
  return oldDir;
}

describe("迁移 0015：内置 AI 助手主动推送（AiAgentProactiveConfig / Target / Task / Log）", () => {
  it("迁移文件存在且排在 0014 之后，UTF-8 有效、注释行独立成行、只新增表与索引", () => {
    assert.ok(idx > 0);
    assert.match(files[idx - 1], /^0014_/);
    new TextDecoder("utf-8", { fatal: true }).decode(FILE_0015());
    const sql = FILE_0015().toString("utf8");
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
    assert.equal(statements.length, 10);
    assert.deepEqual(
      statements.map((s) => s.match(/^CREATE (?:UNIQUE )?(?:TABLE|INDEX) "(\w+)"/)?.[1]),
      [
        ...TABLES,
        "AiAgentProactiveTarget_agentId_kind_refId_key",
        "AiAgentProactiveTask_enabled_nextRunAt_idx",
        "AiAgentProactiveTask_agentId_idx",
        "AiAgentProactiveTask_ownerId_idx",
        "AiAgentProactiveLog_agentId_createdAt_idx",
        "AiAgentProactiveLog_agentId_dedupSlot_key",
      ],
    );
    assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|INSERT|ALTER)\b/im, "不改动已有表与数据");
    assert.doesNotMatch(sql, /"new_/, "不走 SQLite 重建表（RedefineTables）");
    assert.doesNotMatch(sql, /REFERENCES "(AiAgent|User|Conversation)"/, "不在已有表上加外键约束");
  });

  it("已有数据卷升级：已有助手原样保留、主动推送默认关闭；约束与级联生效；幂等", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig15-"));
    try {
      const oldDir = copyOld(dir, idx);
      const dbFile = path.join(dir, "oa.db");
      migrate(dbFile, oldDir, path.join(dir, "backups"));

      const seed = new Database(dbFile);
      const now = new Date().toISOString();
      seed.prepare(`INSERT INTO "Role" (id, key, name, permissions, permVersion, system) VALUES ('r1', 'staff', '员工', '["ai:use"]', 2, 0)`).run();
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, updatedAt) VALUES ('u1', 'u1@x.test', '用户', 'h', 'r1', ?)`).run(now);
      seed.prepare(`INSERT INTO "User" (id, email, name, passwordHash, roleId, isBot, updatedAt) VALUES ('b1', 'b1@x.test', '助手', 'h', 'r1', 1, ?)`).run(now);
      seed
        .prepare(`INSERT INTO "AiProvider" (id, name, kind, baseUrl, models, defaultModel, scope, createdById, updatedAt) VALUES ('p1', 'OpenAI', 'OPENAI_COMPATIBLE', 'http://127.0.0.1:9', '["gpt"]', 'gpt', 'SYSTEM', 'u1', ?)`)
        .run(now);
      seed.prepare(`INSERT INTO "AiAgent" (id, botUserId, providerId, enabledTools, visibility, createdById, updatedAt) VALUES ('a1', 'b1', 'p1', '[]', 'ALL', 'u1', ?)`).run(now);
      seed.close();

      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx));
      assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.includes("before-0015")), "升级前自动备份");

      const db = new Database(dbFile);
      try {
        db.pragma("foreign_keys = ON");
        assert.deepEqual(db.prepare(`SELECT id, botUserId, enabled FROM "AiAgent"`).all(), [{ id: "a1", botUserId: "b1", enabled: 1 }]);
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiAgentProactiveConfig"`).pluck().get(), 0, "升级后没有任何助手被自动开启主动推送");

        const cfgCols = db.prepare(`PRAGMA table_info("AiAgentProactiveConfig")`).all() as { name: string; dflt_value: string | null; pk: number }[];
        const dflt = Object.fromEntries(cfgCols.map((c) => [c.name, c.dflt_value]));
        assert.equal(dflt.enabled, "false", "默认关闭");
        assert.equal(dflt.allowPersonalReminders, "true");
        assert.equal(dflt.ratePerMinute, "20");
        assert.equal(dflt.ratePerHour, "120");
        assert.equal(cfgCols.find((c) => c.pk === 1)?.name, "agentId", "每个助手一份配置");

        db.prepare(`INSERT INTO "AiAgentProactiveConfig" (agentId, updatedAt) VALUES ('a1', ?)`).run(now);
        assert.deepEqual(db.prepare(`SELECT enabled, ratePerMinute, ratePerHour FROM "AiAgentProactiveConfig"`).get(), { enabled: 0, ratePerMinute: 20, ratePerHour: 120 });

        const tgt = db.prepare(`INSERT INTO "AiAgentProactiveTarget" (id, agentId, kind, refId) VALUES (?, 'a1', ?, ?)`);
        tgt.run("t1", "DM", "u1");
        tgt.run("t2", "GROUP", "c1");
        assert.throws(() => tgt.run("t3", "DM", "u1"), /UNIQUE/, "同一助手的同一目标只能出现一次");
        assert.throws(() => db.prepare(`INSERT INTO "AiAgentProactiveTarget" (id, agentId, kind, refId) VALUES ('t4', 'ghost', 'DM', 'u1')`).run(), /FOREIGN KEY/);

        const task = db.prepare(`INSERT INTO "AiAgentProactiveTask" (id, agentId, ownerId, name, scheduleKind, prompt, updatedAt) VALUES (?, 'a1', 'u1', '提醒', 'DAILY', '内容', ?)`);
        task.run("k1", now);
        const t = db.prepare(`SELECT enabled, targetKind, mode, timezone, weekdays, skipIfEmpty, followUpOfId, followUpDepth, ownerConfirmed, runCount, nextRunAt, lockedUntil FROM "AiAgentProactiveTask" WHERE id = 'k1'`).get();
        assert.deepEqual(t, { enabled: 1, targetKind: "SELF", mode: "PROMPT", timezone: "Asia/Shanghai", weekdays: "[]", skipIfEmpty: 0, followUpOfId: null, followUpDepth: 0, ownerConfirmed: 0, runCount: 0, nextRunAt: null, lockedUntil: null });
        const taskIdx = (db.prepare(`PRAGMA index_list("AiAgentProactiveTask")`).all() as { name: string }[]).map((i) => i.name);
        assert.ok(taskIdx.includes("AiAgentProactiveTask_enabled_nextRunAt_idx"), "调度查询走索引");

        const log = db.prepare(`INSERT INTO "AiAgentProactiveLog" (id, agentId, source, dedupSlot) VALUES (?, 'a1', 'task', ?)`);
        log.run("l1", "dm:u1|k1");
        log.run("l2", null);
        log.run("l3", null);
        assert.throws(() => log.run("l4", "dm:u1|k1"), /UNIQUE/, "dedupKey 唯一兜底并发重复");

        db.prepare(`DELETE FROM "AiAgentProactiveConfig" WHERE agentId = 'a1'`).run();
        for (const name of TABLES) assert.equal(db.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get(), 0, `${name} 随配置级联删除`);
        assert.equal(db.prepare(`SELECT COUNT(*) FROM "AiAgent"`).pluck().get(), 1, "不影响助手本身");
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally {
        db.close();
      }
      assert.deepEqual(migrate(dbFile, MIGRATIONS_DIR, path.join(dir, "backups")), [], "再次执行幂等");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有迁移记录的已有库能按列名指纹识别基线：0014 结构只补跑 0015，0015 结构不重复执行", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig15b-"));
    try {
      const oldDir = copyOld(dir, idx);
      const at14 = path.join(dir, "at14.db");
      migrate(at14, oldDir, path.join(dir, "backups"));
      let db = new Database(at14);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at14, MIGRATIONS_DIR, path.join(dir, "backups")), files.slice(idx), "识别到 0014 基线，只执行 0015 起的迁移");

      const at15 = path.join(dir, "at15.db");
      migrate(at15, MIGRATIONS_DIR, path.join(dir, "backups"));
      db = new Database(at15);
      db.exec(`DELETE FROM _oa_migrations`);
      db.close();
      assert.deepEqual(migrate(at15, MIGRATIONS_DIR, path.join(dir, "backups")), [], "结构与 0015 吻合时只补登记、不重复执行");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
