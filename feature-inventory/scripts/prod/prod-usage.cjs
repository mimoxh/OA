#!/usr/bin/env node
// OA 生产库只读使用证据采集（不写任何数据）。
// 以只读方式（better-sqlite3 { readonly: true, fileMustExist: true }）打开 SQLite，输出 JSON 到 stdout：
//   - 每张表行数、createdAt / updatedAt 等时间列的最早/最晚值、近 7/30/90 天新增行数
//   - 应用启停（AppSetting）、通知按类型、审计按动作、会话按类型、文档按 kind、用户活跃概况
// 不含任何业务正文、姓名、邮箱、密钥：只有计数与时间戳。
// 用法（容器内）：docker exec -i oa-suite node - < prod-usage.cjs > usage-raw.json
//       （本地对一份备份副本）：DB=/path/to/oa.db node prod-usage.cjs > usage-raw.json
"use strict";
const path = require("node:path");
const Database = require(require.resolve("better-sqlite3", { paths: [process.cwd(), "/app", path.join(__dirname || ".", "..", "..", "..")] }));

const dbPath = process.env.DB || "/data/db/oa.db";
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
db.pragma("query_only = ON");

const now = Date.now();
const DAY = 86400000;
const q = (sql, ...args) => db.prepare(sql).all(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** Prisma SQLite 的 DateTime 可能存成毫秒整数或 ISO 文本，两种都转成 ISO */
function toIso(v) {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : /^\d{10,}$/.test(String(v)) ? Number(v) : Date.parse(String(v));
  return Number.isFinite(n) ? new Date(n).toISOString() : String(v);
}
function sinceCount(table, col, days) {
  const ms = now - days * DAY;
  const iso = new Date(ms).toISOString();
  return one(
    `SELECT COUNT(*) AS n FROM ${ident(table)} WHERE (typeof(${ident(col)}) IN ('integer','real') AND ${ident(col)} >= ?) OR (typeof(${ident(col)}) = 'text' AND ${ident(col)} >= ?)`,
    ms,
    iso,
  ).n;
}

const TIME_COLS = ["createdAt", "updatedAt", "lastSeenAt", "lastSyncAt", "lastMessageAt", "readAt", "startedAt", "endedAt", "completedAt", "deliveredAt", "sentAt", "occurredAt", "at"];
const tables = q(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%' ORDER BY name`).map((r) => r.name);
const out = { collectedAt: new Date(now).toISOString(), db: dbPath, sqliteVersion: one("select sqlite_version() v").v, tables: {}, extras: {} };

for (const t of tables) {
  const cols = q(`PRAGMA table_info(${ident(t)})`).map((c) => c.name);
  const row = { rows: one(`SELECT COUNT(*) AS n FROM ${ident(t)}`).n, time: {} };
  for (const c of TIME_COLS.filter((c) => cols.includes(c))) {
    const r = one(`SELECT MIN(${ident(c)}) AS mn, MAX(${ident(c)}) AS mx FROM ${ident(t)}`);
    row.time[c] = { min: toIso(r.mn), max: toIso(r.mx) };
    if (c === "createdAt" || c === "updatedAt") {
      row.time[c].last7d = sinceCount(t, c, 7);
      row.time[c].last30d = sinceCount(t, c, 30);
      row.time[c].last90d = sinceCount(t, c, 90);
    }
  }
  out.tables[t] = row;
}

const has = (t) => tables.includes(t);
const safe = (name, fn) => {
  try {
    out.extras[name] = fn();
  } catch (e) {
    out.extras[name] = { error: String(e && e.message) };
  }
};
if (has("AppSetting")) safe("appSettings", () => q(`SELECT key, enabled FROM "AppSetting" ORDER BY key`));
if (has("Notification")) safe("notificationsByType", () => q(`SELECT type, COUNT(*) n FROM "Notification" GROUP BY type ORDER BY n DESC`));
if (has("AuditLog")) {
  const cols = q(`PRAGMA table_info("AuditLog")`).map((c) => c.name);
  const actionCol = ["action", "type", "event"].find((c) => cols.includes(c));
  const entityCol = ["entity", "entityType", "module", "target"].find((c) => cols.includes(c));
  if (actionCol) safe("auditByAction", () => q(`SELECT ${ident(actionCol)} AS action, COUNT(*) n, MAX(createdAt) last FROM "AuditLog" GROUP BY 1 ORDER BY n DESC LIMIT 200`).map((r) => ({ ...r, last: toIso(r.last) })));
  if (entityCol) safe("auditByEntity", () => q(`SELECT ${ident(entityCol)} AS entity, COUNT(*) n, MAX(createdAt) last FROM "AuditLog" GROUP BY 1 ORDER BY n DESC LIMIT 100`).map((r) => ({ ...r, last: toIso(r.last) })));
}
if (has("Conversation")) safe("conversationsByType", () => q(`SELECT type, COUNT(*) n FROM "Conversation" GROUP BY type`));
if (has("Message")) safe("messagesByType", () => q(`SELECT type, COUNT(*) n, MAX(createdAt) last FROM "Message" GROUP BY type`).map((r) => ({ ...r, last: toIso(r.last) })));
if (has("Document")) safe("documentsByKind", () => q(`SELECT kind, COUNT(*) n, MAX(updatedAt) last FROM "Document" GROUP BY kind`).map((r) => ({ ...r, last: toIso(r.last) })));
if (has("User")) safe("users", () => one(`SELECT COUNT(*) total, SUM(active) active, SUM(isBot) bots FROM "User"`));
if (has("BaseTable")) safe("baseTables", () => q(`SELECT COUNT(*) n FROM "BaseTable"`));
if (has("Task")) safe("tasksByStatus", () => q(`SELECT status, COUNT(*) n FROM "Task" GROUP BY status`));
if (has("AiAgent")) safe("aiAgents", () => one(`SELECT COUNT(*) n FROM "AiAgent"`));

db.close();
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
