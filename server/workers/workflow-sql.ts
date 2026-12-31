/**
 * 沙箱子进程：执行一条只读查询，最多取 maxRows 行。
 *
 * - memory：把传入的表放进内存 SQLite 再查。查询 OA 自身库走这里，传入前已按白名单与数据范围过滤（src/lib/workflow/server/nodes/sql.ts）。
 * - sqlite / postgres / mysql：连接外部数据库，只读打开或在只读事务里执行。
 *   文件路径、地址是否允许访问由调用方先检查，这里不判断；数据库账号本身也应只有读权限。
 */
import type SqliteDatabase from "better-sqlite3";
import { TaskError, serve } from "./io.mjs";

type Query = { sql: string; params: unknown[]; maxRows: number };
/** SQLite 也可以按名称绑定 :参数 */
type SqliteQuery = Omit<Query, "params"> & { params: unknown[] | Record<string, unknown> };
type Table = { name: string; columns: string[]; rows: unknown[][] };
type Connection = { host: string; port: number; user: string; password: string; database: string; ssl: boolean };
type Task = (SqliteQuery & ({ kind: "memory"; tables: Table[] } | { kind: "sqlite"; file: string })) | (Query & { kind: "postgres" | "mysql"; connection: Connection });
type Limits = { timeoutMs: number; memoryMb: number };
type Rows = { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean };

/** 内存表的行数上限。超出就报错：截断后算出的合计是错的 */
const MAX_TABLE_ROWS = 100_000;

const page = (columns: string[], rows: Record<string, unknown>[], maxRows: number): Rows => ({
  columns,
  rows: rows.slice(0, maxRows).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, toJson(v)]))),
  truncated: rows.length > maxRows,
});

function toJson(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  return v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v;
}

/** SQLite 只能绑定数字、文本与空值 */
function toSqlite(v: unknown): unknown {
  if (typeof v === "boolean") return Number(v);
  return v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null);
}

/** 去掉注释后须以查询开头。真正的只读由数据库保证，这里挡住 ATTACH、PRAGMA、SET 这类不算写入的语句 */
function readOnlySql(sql: string): string {
  const bare = sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " ").trim();
  if (!/^(select|with|values)\b/i.test(bare)) throw new TaskError("只能执行 SELECT 查询");
  return sql.trim().replace(/;$/, "");
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function querySqlite(task: Extract<Task, { kind: "memory" | "sqlite" }>): Promise<Rows> {
  for (const t of task.kind === "memory" ? task.tables : []) {
    if (t.rows.length > MAX_TABLE_ROWS) throw new TaskError(`表 ${t.name} 超过 ${MAX_TABLE_ROWS.toLocaleString("en-US")} 行，无法查询`);
  }
  const { default: Database } = await import("better-sqlite3");
  let db: SqliteDatabase.Database | undefined;
  try {
    db = task.kind === "sqlite" ? new Database(task.file, { readonly: true, fileMustExist: true }) : new Database(":memory:");
    for (const t of task.kind === "memory" ? task.tables : []) {
      db.exec(`CREATE TABLE ${quote(t.name)} (${t.columns.map(quote).join(", ")})`);
      const insert = db.prepare(`INSERT INTO ${quote(t.name)} VALUES (${t.columns.map(() => "?").join(", ")})`);
      db.transaction(() => t.rows.forEach((row) => insert.run(row.map(toSqlite))))();
    }
    db.pragma("query_only = ON");
    const statement = db.prepare(readOnlySql(task.sql));
    if (!statement.reader || !statement.readonly) throw new TaskError("只能执行 SELECT 查询");
    const columns = statement.columns().map((c) => c.name);
    // 每行按列名存放，重名的列会互相覆盖
    const repeated = columns.find((c, i) => columns.indexOf(c) !== i);
    if (repeated !== undefined) throw new TaskError(`结果里有重名的列「${repeated}」，请用 AS 改名`);
    const params = Array.isArray(task.params) ? task.params.map(toSqlite) : [Object.fromEntries(Object.entries(task.params).map(([k, v]) => [k, toSqlite(v)]))];
    const rows: Record<string, unknown>[] = [];
    for (const row of statement.iterate(...params)) {
      rows.push(row as Record<string, unknown>);
      if (rows.length > task.maxRows) break;
    }
    return page(columns, rows, task.maxRows);
  } finally {
    db?.close();
  }
}

async function queryPostgres({ connection: c, sql, params, maxRows }: Query & { connection: Connection }, { timeoutMs }: Limits): Promise<Rows> {
  const { default: pg } = await import("pg");
  // 日期与不带时区的时间保持原样，不按本进程的时区换算
  for (const oid of [1082, 1114]) pg.types.setTypeParser(oid, (v) => v);
  const client = new pg.Client({ ...c, ssl: c.ssl ? { rejectUnauthorized: true } : false, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    // extended 协议一次只接受一条语句，不能用分号提前结束事务；游标避免把整个结果读进内存
    await client.query({ text: `DECLARE oa_query NO SCROLL CURSOR FOR ${readOnlySql(sql)}`, values: params, queryMode: "extended" });
    const { fields, rows } = await client.query(`FETCH FORWARD ${maxRows + 1} FROM oa_query`);
    return page(fields.map((f) => f.name), rows, maxRows);
  } finally {
    await client.end().catch(() => {});
  }
}

async function queryMysql({ connection: c, sql, params, maxRows }: Query & { connection: Connection }, { timeoutMs }: Limits): Promise<Rows> {
  const text = readOnlySql(sql);
  // 只读事务不拦写服务器文件；/*! … */ 在 MySQL 里会执行，不是注释
  if (/\/\*[!M]|\binto\b[\s\S]*\b(outfile|dumpfile)\b/i.test(text)) throw new TaskError("查询里不能使用 INTO OUTFILE 或可执行注释");
  // 只能取 default：esbuild 拆分代码后，动态引入的 CommonJS 模块没有具名导出
  const { default: mysql } = await import("mysql2/promise");
  const { ssl, ...address } = c;
  const connection = await mysql.createConnection({ ...address, ...(ssl ? { ssl: { rejectUnauthorized: true } } : {}), connectTimeout: timeoutMs, dateStrings: true, supportBigNumbers: true, multipleStatements: false });
  try {
    await connection.query(`SET SESSION sql_select_limit = ${maxRows + 1}`);
    await connection.query("START TRANSACTION READ ONLY");
    const [rows, fields] = await connection.execute(text, params as string[]);
    return page((fields ?? []).map((f) => f.name), rows as Record<string, unknown>[], maxRows);
  } finally {
    connection.destroy();
  }
}

await serve(async (task: Task, limits: Limits) => {
  if (!Number.isSafeInteger(task.maxRows) || task.maxRows < 1) throw new TaskError("行数上限不正确");
  try {
    if (task.kind === "memory" || task.kind === "sqlite") return await querySqlite(task);
    return await (task.kind === "postgres" ? queryPostgres(task, limits) : queryMysql(task, limits));
  } catch (e) {
    if (e instanceof TaskError) throw e;
    const { code, message } = e as { code?: string; message?: string };
    if (code === "SQLITE_NOMEM" || /out of memory/i.test(message ?? "")) throw new TaskError("内存超过上限", "memory");
    throw new TaskError(`查询失败：${message || code || "未知错误"}`);
  }
});
