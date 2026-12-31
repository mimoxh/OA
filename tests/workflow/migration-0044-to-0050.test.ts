// 从 0044 带存量数据一次升到 0050：流程、草稿、触发器、运行、待审版本与 AI 记录都不变，升级后能照常读取、触发与运行
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";
import { ai, def, end, raw, set, start } from "./core/helpers";

const DIR = path.resolve(process.cwd(), "desktop/migrations");
const files = fs.readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const upTo = files.findIndex((f) => f.startsWith("0044_")) + 1;
const ADDED = ["0045_nav_more.sql", "0046_workflow_ai_usage.sql", "0047_workflow_trigger_history.sql", "0048_workflow_database.sql", "0049_workflow_webhook.sql", "0050_workflow_subflow.sql"];
const TABLES = ["User", "Workflow", "WorkflowMember", "WorkflowVersion", "WorkflowTrigger", "WorkflowEvent", "WorkflowRun", "WorkflowNodeRun", "AiProvider", "AiAgent", "Conversation", "Message", "AiActionDraft"];

type Row = Record<string, unknown>;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig4450-"));
const file = path.join(dir, "oa.db");
const backups = path.join(dir, "backups");
const old = path.join(dir, "old");
const at = "2026-09-01T02:00:00.000+00:00";
let saved: Record<string, Row[]> = {};
// 程序的模块都在这之后动态加载；数据库在第一次查询时才连接，那时已经升级完
process.env.DATABASE_URL = `file:${file}`;

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    db.pragma("foreign_keys = ON");
    return fn(db);
  } finally {
    db.close();
  }
}

/** 填上没有默认值的必填列，免得每张表都写一遍 */
function insert(db: Database.Database, table: string, row: Row) {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string; notnull: number; dflt_value: string | null }[];
  for (const c of columns) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type === "DATETIME" ? at : c.type === "TEXT" ? "x" : 0;
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
}
const dump = (db: Database.Database) => Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY id`).all() as Row[]]));

const draft = def([start(), ai("write", "写周报：{{ nodes.start.topic }}"), end("nodes.write.text")], ["start>write", "write>end"]);
const published = def([start([]), set("sum", "1 + 1"), raw("ask", "approval", { flowKey: "f", title: "确认", args: [] }), end("nodes.sum.v")], ["start>sum", "sum>ask", "ask>end"]);

function seed(db: Database.Database, hash: (definition: unknown) => string) {
  insert(db, "Role", { id: "r1", key: "admin", name: "管理员", permissions: '["admin"]', permVersion: 2 });
  for (const id of ["u1", "u2", "bot"]) insert(db, "User", { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: "r1" });
  insert(db, "Workflow", { id: "w1", name: "周报", ownerId: "u1", enabled: 1, draftJson: JSON.stringify(draft), draftRevision: 7, publishedVersionId: "v1" });
  insert(db, "Workflow", { id: "w2", name: "归档的", ownerId: "u2", enabled: 0, draftJson: "{}", archivedAt: at });
  insert(db, "WorkflowMember", { id: "m1", workflowId: "w1", userId: "u2", role: "EDITOR" });
  insert(db, "WorkflowVersion", { id: "v1", workflowId: "w1", version: 1, status: "APPROVED", definitionJson: JSON.stringify(published), contentHash: hash(published), dependenciesJson: "[]", runAsUserId: "u1", submittedById: "u1" });
  insert(db, "WorkflowVersion", { id: "v2", workflowId: "w1", version: 2, status: "PENDING", definitionJson: JSON.stringify(draft), contentHash: hash(draft), dependenciesJson: "[]", runAsUserId: "u1", submittedById: "u1" });
  insert(db, "WorkflowTrigger", { id: "t1", workflowId: "w1", kind: "SCHEDULE", configJson: JSON.stringify({ schedule: "DAILY", timeOfDay: "09:00", timezone: "Asia/Shanghai" }), enabled: 1, nextRunAt: at, createdById: "u1" });
  insert(db, "WorkflowTrigger", { id: "t2", workflowId: "w1", kind: "EVENT", configJson: JSON.stringify({ event: "task.created" }), enabled: 1, createdById: "u1" });
  insert(db, "WorkflowEvent", { id: "e1", type: "task.created", entityId: "task1" });
  insert(db, "WorkflowRun", { id: "done", workflowId: "w1", versionId: "v1", definitionJson: JSON.stringify(published), mode: "LIVE", triggerKind: "SCHEDULE", runAsUserId: "u1", status: "SUCCEEDED", aiCallCount: 2, nodeExecCount: 4 });
  insert(db, "WorkflowRun", { id: "waiting", workflowId: "w1", versionId: "v1", definitionJson: JSON.stringify(published), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "u1", startedById: "u1", status: "WAITING" });
  insert(db, "WorkflowNodeRun", { id: "n1", runId: "waiting", nodeId: "sum", status: "SUCCEEDED", outputJson: '{"v":2}' });
  insert(db, "WorkflowNodeRun", { id: "n2", runId: "waiting", nodeId: "ask", status: "WAITING", waitKind: "approval", waitRefId: "ap1" });
  insert(db, "AiProvider", { id: "p1", name: "服务", kind: "OPENAI_COMPATIBLE", baseUrl: "https://ai.test/v1", models: '["m"]', defaultModel: "m", scope: "SYSTEM", createdById: "u1" });
  insert(db, "AiAgent", { id: "a1", botUserId: "bot", providerId: "p1", createdById: "u1", visibility: "ALL", systemPrompt: "你是助手" });
  insert(db, "Conversation", { id: "c1", type: "DIRECT", ownerId: "u1", directKey: "bot:u1", lastSeq: 1 });
  insert(db, "Message", { id: "msg1", conversationId: "c1", seq: 1, senderId: "u1", type: "TEXT", content: '{"type":"doc"}', text: "帮我写周报" });
  insert(db, "AiActionDraft", { id: "d1", kind: "create_task", userId: "u1", agentId: "a1", conversationId: "c1", payload: '{"title":"周报"}' });
}

before(async () => {
  const { definitionHash } = await import("@/lib/workflow/server/publish-approval");
  fs.mkdirSync(old);
  for (const f of files.slice(0, upTo)) fs.copyFileSync(path.join(DIR, f), path.join(old, f));
  migrate(file, old, backups);
  withDb((db) => {
    seed(db, definitionHash);
    saved = dump(db);
  });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("0044 带存量数据升到 0050", () => {
  it("一次执行 0045–0050 六个迁移，升级前自动备份，再次执行什么也不做", () => {
    assert.deepEqual(files.slice(upTo, upTo + 6), ADDED);
    assert.deepEqual(migrate(file, DIR, backups), files.slice(upTo));
    assert.ok(fs.readdirSync(backups).length, "有备份");
    assert.deepEqual(migrate(file, DIR, backups), []);
  });

  it("每张表的存量数据逐列不变，新列为空或默认值，外键完整", () => {
    withDb((db) => {
      const now = dump(db);
      for (const table of TABLES) {
        assert.ok(saved[table].length, `${table} 有存量数据`);
        assert.deepEqual(now[table].map((r, i) => Object.fromEntries(Object.keys(saved[table][i]).map((k) => [k, r[k]]))), saved[table], table);
      }
      for (const r of now.WorkflowRun) assert.deepEqual([r.parentRunId, r.parentNodeRunId, r.rootRunId], [null, null, null]);
      for (const t of now.WorkflowTrigger) assert.equal(t.eventType, null, "旧触发器仍按 configJson 匹配");
      for (const t of ["WorkflowAiUsage", "WorkflowTriggerHistory", "WorkflowDatabase", "WorkflowWebhook"]) assert.equal((db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n, 0, t);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    });
  });

  it("结构与 schema.prisma 一致", () => {
    const out = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--script"], { env: { ...process.env, DATABASE_URL: `file:${file}` }, encoding: "utf8" });
    const sql = out.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--") && !/^PRAGMA foreign_keys/i.test(l.trim()) && !/^Loaded Prisma config/.test(l.trim()));
    assert.deepEqual(sql, ['DROP TABLE "_oa_migrations";']);
  });

  it("升级后的程序能读旧草稿、旧触发器与旧运行，定时触发照常排出运行", async () => {
    const { db } = await import("@/lib/db");
    const { getWorkflow } = await import("@/lib/workflow/server/definitions");
    const { fireDueSchedules, listWorkflowTriggers } = await import("@/lib/workflow/server/triggers");
    try {
      const w = await getWorkflow(db, "u1", "w1");
      assert.deepEqual([w.draft, w.draftRevision, w.publishedVersion, w.pendingVersion?.version], [draft, 7, 1, 2]);
      assert.deepEqual((await listWorkflowTriggers(db, "u1", "w1")).map((t) => [t.id, t.kind, t.enabled]).sort(), [["t1", "SCHEDULE", true], ["t2", "EVENT", true]]);
      const now = new Date(Date.parse(at) + 30_000);
      await fireDueSchedules(db, now);
      const run = await db.workflowRun.findFirstOrThrow({ where: { workflowId: "w1", id: { notIn: ["done", "waiting"] } } });
      assert.deepEqual([run.triggerKind, run.status, run.versionId, run.parentRunId], ["SCHEDULE", "QUEUED", "v1", null]);
      assert.deepEqual((await db.workflowTriggerHistory.findMany()).map((h) => [h.triggerId, h.status, h.runId]), [["t1", "fired", run.id]]);
    } finally {
      await db.$disconnect();
    }
  });
});
