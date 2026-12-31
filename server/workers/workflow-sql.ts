/**
 * 沙箱子进程：执行一条语句，查询最多取 maxRows 行。
 *
 * - memory：把传入的表放进内存 SQLite 再查。查询 OA 自身库走这里，传入前已按白名单与数据范围过滤（src/lib/workflow/server/nodes/sql.ts）。
 * - sqlite / postgres / mysql：外部数据库（src/lib/workflow/server/nodes/sql-external.ts）。查询以只读打开或在只读事务里执行；
 *   write 为真时在事务里写入并提交。语句、文件路径与地址由调用方先检查，这里不判断；数据库账号本身也应是最小权限。
 *
 * 写入的报错分两类：failed 表示肯定没有写入（没发出，或数据库报错后回滚）；unknown 表示已经发出但没有结果。
 */
import type SqliteDatabase from "better-sqlite3";
import dns from "node:dns";
import { isIP } from "node:net";
import { TaskError, killAfter, serve } from "./io.mjs";

/** runMs：语句最长执行时间；maxBytes：写入返回的行超过这么大时不提交 */
type Query = { sql: string; params: unknown[]; maxRows: number; write?: boolean; runMs?: number; maxBytes?: number };
/** SQLite 也可以按名称绑定 :参数 */
type SqliteQuery = Omit<Query, "params"> & { params: unknown[] | Record<string, unknown> };
type Table = { name: string; columns: string[]; rows: unknown[][] };
/** addresses：检查过的地址，给出时只连它们；host 仍用来校验证书 */
type Connection = { host: string; addresses?: string[]; port: number; user: string; password: string; database: string; ssl: boolean; ca?: string };
type RemoteTask = Query & { kind: "postgres" | "mysql"; connection: Connection };
type SqliteTask = SqliteQuery & ({ kind: "memory"; tables: Table[] } | { kind: "sqlite"; file: string });
type Limits = { timeoutMs: number; memoryMb: number };
type Rows = { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; affectedRows?: number };

/** 内存表的行数上限。超出就报错：截断后算出的合计是错的 */
const MAX_TABLE_ROWS = 100_000;
/** 数据库到点会自己取消语句，再多等这么久才放弃 */
const CANCEL_GRACE_MS = 1_500;

function page(columns: string[], rows: Record<string, unknown>[], maxRows: number): Rows {
  // 每行按列名存放，重名的列会互相覆盖
  const repeated = columns.find((c, i) => columns.indexOf(c) !== i);
  if (repeated !== undefined) throw new TaskError(`结果里有重名的列「${repeated}」，请用 AS 改名`);
  return { columns, rows: rows.slice(0, maxRows).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, toJson(v)]))), truncated: rows.length > maxRows };
}

/** 写入返回的行必须完整：提交以后再报错，就分不清写没写进去 */
function writeResult(columns: string[], rows: Record<string, unknown>[], affectedRows: number, { maxRows, maxBytes }: Pick<Query, "maxRows" | "maxBytes">): Rows {
  const result = page(columns, rows, maxRows);
  if (result.truncated) throw new TaskError(`写入会返回超过 ${maxRows} 行，没有提交；请去掉 RETURNING 或缩小范围`);
  // 100：外层的 rowCount 等字段
  if (maxBytes !== undefined && Buffer.byteLength(JSON.stringify(result.rows)) + 100 > maxBytes) throw new TaskError("写入返回的内容过大，没有提交", "output_limit");
  return { ...result, affectedRows };
}

/** 整数能精确表示时是数字，否则是文本；三种数据库一致 */
const toInteger = (v: bigint) => (v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v.toString());

function toJson(v: unknown): unknown {
  if (typeof v === "bigint") return toInteger(v);
  if (typeof v === "number" && !Number.isFinite(v)) return String(v);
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

const TIMED_OUT = "执行超过时间上限";
const messageOf = (e: unknown) => {
  const { code, message } = (e ?? {}) as { code?: string; message?: string };
  return message || code || "未知错误";
};

/** 到点还没结果时抛 onTimeout() */
async function within<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(onTimeout()), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

// ───────────── SQLite ─────────────

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** OA 的数据库换了位置（备份、拷贝）也认得出来 */
function assertNotOa(db: SqliteDatabase.Database) {
  const n = db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('User', 'AuditLog', 'Notification', 'ApprovalInstance')").pluck().get();
  if (n === 4) throw new TaskError("不能连接 OA 自己的数据库或它的备份");
}

async function querySqlite(task: SqliteTask): Promise<Rows> {
  for (const t of task.kind === "memory" ? task.tables : []) {
    if (t.rows.length > MAX_TABLE_ROWS) throw new TaskError(`表 ${t.name} 超过 ${MAX_TABLE_ROWS.toLocaleString("en-US")} 行，无法查询`);
  }
  const { default: Database } = await import("better-sqlite3");
  const write = task.kind === "sqlite" && !!task.write;
  // SQLite 同步执行，超时只能靠看门狗结束整个进程；没提交的写入由 SQLite 下次打开时回滚
  if (task.runMs !== undefined) killAfter(task.runMs);
  let db: SqliteDatabase.Database | undefined;
  try {
    db = task.kind === "sqlite" ? new Database(task.file, { readonly: !write, fileMustExist: true, timeout: task.runMs ?? 5_000 }) : new Database(":memory:");
    if (task.kind === "sqlite") assertNotOa(db);
    for (const t of task.kind === "memory" ? task.tables : []) {
      db.exec(`CREATE TABLE ${quote(t.name)} (${t.columns.map(quote).join(", ")})`);
      const insert = db.prepare(`INSERT INTO ${quote(t.name)} VALUES (${t.columns.map(() => "?").join(", ")})`);
      db.transaction(() => t.rows.forEach((row) => insert.run(row.map(toSqlite))))();
    }
    const params = Array.isArray(task.params) ? task.params.map(toSqlite) : [Object.fromEntries(Object.entries(task.params).map(([k, v]) => [k, toSqlite(v)]))];
    if (write) return writeSqlite(db, task, params);

    db.pragma("query_only = ON");
    const statement = db.prepare(readOnlySql(task.sql));
    if (!statement.reader || !statement.readonly) throw new TaskError("只能执行 SELECT 查询");
    return page(statement.columns().map((c) => c.name), take(statement, params, task.maxRows), task.maxRows);
  } finally {
    db?.close();
  }
}

/** 多取一行，用来判断有没有截断 */
function take(statement: SqliteDatabase.Statement, params: unknown[], maxRows: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const row of statement.safeIntegers().iterate(...params)) {
    rows.push(row as Record<string, unknown>);
    if (rows.length > maxRows) break;
  }
  return rows;
}

function writeSqlite(db: SqliteDatabase.Database, task: SqliteTask, params: unknown[]): Rows {
  const statement = db.prepare(task.sql);
  return db
    .transaction(() => {
      if (!statement.reader) return writeResult([], [], statement.run(...params).changes, task);
      const rows = take(statement, params, task.maxRows);
      return writeResult(statement.columns().map((c) => c.name), rows, db.prepare("SELECT changes()").pluck().get() as number, task);
    })
    .immediate();
}

// ───────────── PostgreSQL 与 MySQL ─────────────

/** 只连检查过的地址。驱动仍拿到原主机名，用来校验证书。本进程只执行这一个任务，改全局的 lookup 不影响别处 */
function pinAddresses({ host, addresses }: Connection) {
  if (!addresses?.length) return;
  const found = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup = (name: string, options: unknown, callback?: unknown) => {
    const done = (callback ?? options) as (e: Error | null, address?: unknown, family?: number) => void;
    const { all, family } = (typeof options === "object" && options ? options : {}) as { all?: boolean; family?: number };
    const usable = name === host ? found.filter((a) => !family || a.family === family) : [];
    process.nextTick(() => {
      if (!usable.length) done(Object.assign(new Error("address not allowed"), { code: "ENOTFOUND" }));
      else if (all) done(null, usable);
      else done(null, usable[0].address, usable[0].family);
    });
  };
  dns.lookup = lookup as unknown as typeof dns.lookup;
}

/** 连接阶段的报错只留错误码：原文里有地址与账号 */
function connectError(e: unknown): TaskError {
  if (e instanceof TaskError) return e;
  const { code, message } = (e ?? {}) as { code?: unknown; message?: string };
  if (code === "ETIMEDOUT" || code === "PROTOCOL_SEQUENCE_TIMEOUT") return connectTimeout();
  // 不加密时向对方索取公钥，中间人就能换成自己的公钥骗走密码，所以不放开 allowPublicKeyRetrieval
  if (code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") return new TaskError("连接数据库失败：MySQL 8 默认的账号认证要求加密连接，请为这个数据库开启 TLS");
  const reason = typeof code === "string" && /^\w{1,64}$/.test(code) ? `（${code}）` : /\bssl|tls\b/i.test(message ?? "") ? "（对方不支持 TLS）" : "";
  return new TaskError(`连接数据库失败${reason}`);
}
const connectTimeout = () => new TaskError("连接数据库超过时间上限");

/** 语句阶段的报错。sent：写入是否已经发出；cancelled：数据库按时取消了语句 */
function statementError(e: unknown, { sent, fromServer, cancelled }: { sent: boolean; fromServer: boolean; cancelled: boolean }): TaskError {
  if (e instanceof TaskError) return e;
  if (cancelled) return new TaskError(sent ? `${TIMED_OUT}，已取消并回滚` : TIMED_OUT);
  if (fromServer) return new TaskError(`${sent ? "写入" : "查询"}失败：${messageOf(e)}`);
  return sent ? new TaskError("与数据库的连接中断", "unknown") : new TaskError("与数据库的连接中断");
}
const noAnswer = (sent: boolean) => () => new TaskError(TIMED_OUT, sent ? "unknown" : "failed");

const tlsOptions = ({ ssl, ca }: Connection) => (ssl ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : undefined);

async function runPostgres(task: RemoteTask, ms: number): Promise<Rows> {
  const { connection: c, sql, params, maxRows, write } = task;
  const { default: pg } = await import("pg");
  // 日期与不带时区的时间保持原样，不按本进程的时区换算
  for (const oid of [1082, 1114]) pg.types.setTypeParser(oid, (v) => v);
  pg.types.setTypeParser(20, (v) => toInteger(BigInt(v)));
  const client = new pg.Client({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database, ssl: tlsOptions(c) ?? false, statement_timeout: ms });
  client.on("error", () => {});
  await within(client.connect(), ms, connectTimeout).catch((e: unknown) => {
    throw connectError(e);
  });
  let sent = false;
  // extended 协议一次只接受一条语句，不能用分号提前结束事务
  const query = (text: string, values?: unknown[]) => within(client.query(values ? { text, values, queryMode: "extended" } : text), ms + CANCEL_GRACE_MS, noAnswer(sent));
  try {
    if (!write) {
      await query("BEGIN READ ONLY");
      // 游标避免把整个结果读进内存
      await query(`DECLARE oa_query NO SCROLL CURSOR FOR ${readOnlySql(sql)}`, params);
      const { fields, rows } = await query(`FETCH FORWARD ${maxRows + 1} FROM oa_query`);
      return page(fields.map((f) => f.name), rows, maxRows);
    }
    await query("BEGIN");
    sent = true;
    const { fields, rows, rowCount } = await query(sql, params);
    const result = writeResult((fields ?? []).map((f) => f.name), rows ?? [], rowCount ?? 0, task);
    await query("COMMIT");
    return result;
  } catch (e) {
    const { severity, code } = (e ?? {}) as { severity?: string; code?: string };
    // FATAL、PANIC 是连接被对方结束，不能说明写入的结果
    throw statementError(e, { sent, fromServer: severity === "ERROR", cancelled: severity === "ERROR" && code === "57014" });
  } finally {
    // 没提交的事务随连接结束回滚。不等对方答复，进程马上退出
    void client.end().catch(() => {});
  }
}

async function runMysql(task: RemoteTask, ms: number): Promise<Rows> {
  const { connection: c, params, maxRows, write } = task;
  const text = write ? task.sql : readOnlySql(task.sql);
  // 只读事务不拦写服务器文件；/*! … */ 在 MySQL 里会执行，不是注释
  if (/\/\*[!M]|\binto\b[\s\S]*\b(outfile|dumpfile)\b/i.test(text)) throw new TaskError("查询里不能使用 INTO OUTFILE 或可执行注释");
  // 只能取 default：esbuild 拆分代码后，动态引入的 CommonJS 模块没有具名导出
  const { default: mysql } = await import("mysql2/promise");
  const ssl = tlsOptions(c);
  // mysql2 默认不核对证书上的主机名，要另外打开 verifyIdentity
  const connect = () =>
    within(
      mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database, ...(ssl ? { ssl: { ...ssl, verifyIdentity: true } } : {}), connectTimeout: ms, dateStrings: true, supportBigNumbers: true, multipleStatements: false }),
      ms,
      connectTimeout,
    );
  const connection = await connect().catch((e: unknown) => {
    throw connectError(e);
  });
  connection.on("error", () => {});
  let sent = false;
  let cancelled = false;
  // MySQL 只有 SELECT 能设执行时间上限，所以到点另开一个连接取消
  const cancel = setTimeout(() => {
    cancelled = true;
    void connect()
      .then((other) => other.query(`KILL QUERY ${connection.threadId}`).finally(() => other.destroy()))
      .catch(() => {});
  }, ms);
  const step = <T>(work: Promise<T>) => within(work, ms + 2 * CANCEL_GRACE_MS, noAnswer(sent));
  // 被取消的语句有时不报错而是正常返回（如 SLEEP），结果不能用，写入也不能提交
  const assertInTime = () => {
    if (cancelled) throw new Error(TIMED_OUT);
  };
  try {
    if (!write) {
      await step(connection.query(`SET SESSION sql_select_limit = ${maxRows + 1}`));
      await step(connection.query("START TRANSACTION READ ONLY"));
      const [rows, fields] = await step(connection.execute(text, params as string[]));
      assertInTime();
      return page((fields ?? []).map((f) => f.name), rows as Record<string, unknown>[], maxRows);
    }
    await step(connection.query("START TRANSACTION"));
    sent = true;
    const [out, fields] = await step(connection.execute(text, params as string[]));
    assertInTime();
    const rows = Array.isArray(out) ? (out as Record<string, unknown>[]) : [];
    const result = writeResult((fields ?? []).map((f) => f.name), rows, Array.isArray(out) ? rows.length : out.affectedRows, task);
    clearTimeout(cancel);
    await step(connection.query("COMMIT"));
    return result;
  } catch (e) {
    const { sqlState, errno, message } = (e ?? {}) as { sqlState?: string; errno?: number; message?: string };
    // 1053、1927、3169：服务器关闭或连接被结束，不能说明写入的结果
    const fromServer = !!sqlState && ![1053, 1927, 3169].includes(errno ?? 0);
    throw statementError(e, { sent, fromServer, cancelled: (fromServer && (errno === 1317 || errno === 3024)) || message === TIMED_OUT });
  } finally {
    clearTimeout(cancel);
    connection.destroy();
  }
}

/** 数据库的报错可能带出账号、地址甚至密码 */
function withoutCredentials(message: string, { host, addresses = [], user, password }: Connection): string {
  if (password && message.includes(password)) return "数据库报错（内容含凭据，已隐藏）";
  return [host, user, ...addresses].filter((s) => s.length > 2).reduce((m, s) => m.replaceAll(s, "***"), message);
}

async function runRemote(task: RemoteTask, { timeoutMs }: Limits): Promise<Rows> {
  const ms = task.runMs ?? timeoutMs;
  // 驱动自己卡住时的兜底：连接、执行、提交各有上限，加起来不会超过这么久
  killAfter(3 * ms + 15_000);
  pinAddresses(task.connection);
  try {
    return await (task.kind === "postgres" ? runPostgres(task, ms) : runMysql(task, ms));
  } catch (e) {
    const { code } = e as { code?: "failed" };
    throw e instanceof TaskError ? new TaskError(withoutCredentials(e.message, task.connection), code) : new TaskError("执行失败");
  }
}

await serve(async (task: SqliteTask | RemoteTask, limits: Limits) => {
  if (!Number.isSafeInteger(task.maxRows) || task.maxRows < 1) throw new TaskError("行数上限不正确");
  if ("connection" in task) return runRemote(task, limits);
  try {
    return await querySqlite(task);
  } catch (e) {
    if (e instanceof TaskError) throw e;
    if ((e as { code?: string }).code === "SQLITE_NOMEM" || /out of memory/i.test(messageOf(e))) throw new TaskError("内存超过上限", "memory");
    throw new TaskError(`查询失败：${messageOf(e)}`);
  }
});
