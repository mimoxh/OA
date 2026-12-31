/**
 * 工作流的外部数据库：管理员登记 PostgreSQL、MySQL 或 SQLite 文件，流程只能选用（不依赖 next/*）。
 * 管理入口都要求 workflow:manage。密码加密保存，返回值与审计里只有「已配置」和末 4 位。
 *
 * - 地址规则与 HTTP 连接相同（outbound.ts）：解析一次、逐个校验、连接固定到已校验的地址。
 * - SQLite 文件不能是 OA 自己的数据库；保存后文件可能被换成链接，所以打开前要用 resolveSqliteFile 再查一次。
 */
import "server-only";
import fs from "node:fs";
import net, { type LookupFunction } from "node:net";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { WorkflowDatabase } from "@/generated/prisma/client";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import { sqliteFilePathFromUrl, type DbClient, type Tx, type db } from "@/lib/db";
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import { audit } from "@/lib/services/notify";
import { parseUrlBounded } from "@/lib/url/bounded";
import { parseInput } from "@/lib/validate";
import { assertWorkflowPermission } from "../server/access";
import { countReferences, deletionBlocker, loadReferences } from "../server/references";
import { connectionFields } from "./connections";
import {
  DATABASE_ACCESS_MODES,
  DATABASE_DEFAULT_PORT,
  DATABASE_KINDS,
  DATABASE_KIND_LABELS,
  DATABASE_TLS_MODES,
  type DatabaseServerKind,
  type DatabaseStatus,
  type DatabaseTestResult,
  type WorkflowDatabaseInput,
  type WorkflowDatabaseView,
} from "./databases-shared";
import { TLS_ERROR, WorkflowOutboundError, assertOutboundHost, errorCode, hostOf, pinnedLookup, resolveOutboundHost } from "./outbound";

type RootClient = typeof db;

export class WorkflowDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowDatabaseError";
  }
}

const invalid = (message: string) => new WorkflowDatabaseError(message);

// ───────────── 校验 ─────────────

const plainText = (message: string) => z.string().regex(/^[^\u0000-\u001f\u007f]*$/, message);

const inputSchema = z.object({
  name: connectionFields.name,
  kind: z.enum(DATABASE_KINDS, "数据库类型不正确"),
  host: z.string().trim().max(253, "主机过长"),
  port: z.number("端口须是 1 到 65535 的整数"),
  username: plainText("用户名不能包含换行或控制字符").trim().max(200, "用户名过长"),
  secret: plainText("密码不能包含换行或控制字符").max(8000, "密码过长"),
  database: plainText("数据库名或文件路径不能包含换行或控制字符").trim().max(1000, "数据库名或文件路径过长"),
  tlsMode: z.enum(DATABASE_TLS_MODES, "TLS 设置不正确"),
  accessMode: z.enum(DATABASE_ACCESS_MODES, "访问方式不正确"),
  allowPrivateNetwork: z.boolean(),
});

/** 统一成小写主机名或标准 IP；十进制、十六进制等 IP 写法会还原，校验才不会漏 */
function normalizeHost(raw: string): string {
  const bare = raw.replace(/^\[(.*)\]$/, "$1");
  const isV6 = net.isIPv6(bare);
  const url = isV6 || (raw && !/[\s/\\?#@:,%[\]]/.test(raw)) ? parseUrlBounded(`http://${isV6 ? `[${bare}]` : raw}/`) : null;
  const host = url && hostOf(url);
  if (!host) throw invalid("主机只填主机名或 IP，不带协议、端口和路径，例如 db.example.com");
  return host;
}

const addressOf = (s: { host: string; port: number }) => `${net.isIPv6(s.host) ? `[${s.host}]` : s.host}:${s.port}`;

/** 链接都展开后的路径；文件不存在时只展开所在目录 */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realPath(parent), path.basename(file));
  }
}

function isSameFile(a: string, b: string): boolean {
  const fold = (file: string) => (process.platform === "linux" ? realPath(file) : realPath(file).toLowerCase());
  if (fold(a) === fold(b)) return true;
  // 硬链接与个别等价写法路径不同，按文件标识比较
  const [x, y] = [a, b].map((file) => fs.statSync(file, { bigint: true, throwIfNoEntry: false }));
  return !!x && !!y && x.ino !== BigInt(0) && x.dev === y.dev && x.ino === y.ino;
}

/** 校验 SQLite 路径，返回链接都展开后的路径。文件可以还不存在 */
function resolveSqliteFile(raw: string): string {
  if (/^[\\/]{2}/.test(raw)) throw invalid("SQLite 文件不能是网络路径，请填写 OA 服务器上的绝对路径");
  if (!path.isAbsolute(raw)) throw invalid("请填写 SQLite 文件在 OA 服务器上的绝对路径");
  if (raw.split(/[\\/]/).includes("..")) throw invalid("SQLite 文件路径不能包含 ..");
  // Windows 会去掉文件名末尾的点和空格，冒号是备用数据流：看着是别的文件，打开的却是同一个
  if (process.platform === "win32" && /:|[. ](?:[\\/]|$)/.test(raw.replace(/^[a-z]:/i, ""))) throw invalid("SQLite 文件路径不正确：不能含冒号，文件名也不能以点或空格结尾");
  const own = sqliteFilePathFromUrl(process.env.DATABASE_URL ?? "file:./prisma/dev.db");
  if (own && ["", "-wal", "-shm", "-journal"].some((suffix) => isSameFile(raw, own + suffix))) throw invalid("不能指向 OA 自己的数据库");
  return realPath(raw);
}

type ConnectColumns = Pick<WorkflowDatabase, "kind" | "host" | "port" | "username" | "database" | "tlsMode" | "allowPrivateNetwork">;

/** 校验并转成要保存的列；current 为编辑前的行 */
function toColumns(raw: WorkflowDatabaseInput, current: WorkflowDatabase | null) {
  const { secret, ...input } = parseInput(inputSchema, raw);
  if (input.kind === "sqlite") {
    resolveSqliteFile(input.database);
    return { ...input, database: path.normalize(input.database), host: null, port: null, username: null, secretEncrypted: null, tlsMode: "DISABLE", allowPrivateNetwork: false };
  }
  const { port, username } = input;
  const host = normalizeHost(input.host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid("端口须是 1 到 65535 的整数");
  assertOutboundHost(host, addressOf({ host, port }), input.allowPrivateNetwork);
  if (!input.database) throw invalid("请填写数据库名");
  if (!username) throw invalid("请填写用户名");

  let secretEncrypted = current?.secretEncrypted ?? null;
  if (secret) secretEncrypted = encryptApiKey(secret);
  else if (!current || !secretEncrypted) throw invalid("请填写密码");
  // 否则改一下地址或关掉加密，就能让 OA 把原密码交给别人
  else if (current.kind !== input.kind || current.host !== host || current.port !== port || current.username !== username || (current.tlsMode !== "DISABLE" && input.tlsMode === "DISABLE"))
    throw invalid("更换地址、用户名或关闭 TLS 后，请重新填写密码");
  return { ...input, host, secretEncrypted };
}

// ───────────── 登记 ─────────────

const statusOf = (d: WorkflowDatabase): DatabaseStatus => (!d.enabled ? "disabled" : d.lastTestOk === null ? "untested" : d.lastTestOk ? "enabled" : "test_failed");

export async function listWorkflowDatabases(client: DbClient, userId: string): Promise<WorkflowDatabaseView[]> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const rows = await client.workflowDatabase.findMany({ orderBy: [{ enabled: "desc" }, { name: "asc" }, { id: "asc" }] });
  const references = await loadReferences(client, "database", rows.map((d) => d.id));
  return rows.map((d) => {
    const kind = DATABASE_KINDS.find((k) => k === d.kind) ?? "postgres";
    return {
      id: d.id,
      name: d.name,
      kind,
      host: d.host ?? "",
      port: d.port ?? (kind === "sqlite" ? 0 : DATABASE_DEFAULT_PORT[kind]),
      username: d.username ?? "",
      database: d.database,
      tlsMode: d.tlsMode === "DISABLE" ? "DISABLE" : "VERIFY",
      accessMode: d.accessMode === "READ_WRITE" ? "READ_WRITE" : "READ_ONLY",
      allowPrivateNetwork: d.allowPrivateNetwork,
      enabled: d.enabled,
      status: statusOf(d),
      secretMask: maskStoredApiKey(d.secretEncrypted),
      lastError: d.lastError,
      usedBy: countReferences(references.get(d.id)),
    };
  });
}

const auditDatabase = (tx: Tx, row: { id: string; name: string }, action: string, note: string | undefined, userId: string) =>
  audit(tx, { entityType: "workflow_database", entityId: row.id, action, detail: note ? `${row.name}（${note}）` : row.name, userId });

/** 在事务里校验权限后写入，并记审计；detail 不写地址和密码。lock 是事务的第一条语句，用来先拿到写锁 */
function write(client: RootClient, userId: string, action: string, fn: (tx: Tx) => Promise<{ id: string; name: string; note?: string }>, lock?: (tx: Tx) => Promise<unknown>): Promise<{ id: string }> {
  return client.$transaction(async (tx) => {
    await lock?.(tx);
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    const { note, ...row } = await fn(tx);
    await auditDatabase(tx, row, action, note, userId);
    return { id: row.id };
  });
}

async function find(client: DbClient, id: string): Promise<WorkflowDatabase> {
  const row = await client.workflowDatabase.findUnique({ where: { id } });
  if (!row) throw invalid("数据库不存在或已删除");
  return row;
}

const joinNotes = (notes: (string | false)[]) => notes.filter(Boolean).join("、") || undefined;

export function createWorkflowDatabase(client: RootClient, userId: string, input: WorkflowDatabaseInput): Promise<{ id: string }> {
  return write(client, userId, "create", async (tx) => {
    const { id, name, ...row } = await tx.workflowDatabase.create({ data: { ...toColumns(input, null), createdById: userId } });
    return { id, name, note: joinNotes([row.allowPrivateNetwork && "允许访问内网", row.accessMode === "READ_WRITE" && "允许写入"]) };
  });
}

/** 决定连到哪里、以谁的身份连接的列 */
const connectColumns = ({ kind, host, port, username, database, tlsMode, allowPrivateNetwork }: ConnectColumns): ConnectColumns => ({ kind, host, port, username, database, tlsMode, allowPrivateNetwork });

export function updateWorkflowDatabase(client: RootClient, userId: string, id: string, input: WorkflowDatabaseInput): Promise<{ id: string }> {
  return write(client, userId, "update", async (tx) => {
    const current = await find(tx, id);
    const columns = toColumns(input, current);
    const newSecret = columns.secretEncrypted !== current.secretEncrypted;
    const moved = JSON.stringify(connectColumns(columns)) !== JSON.stringify(connectColumns(current));
    const row = await tx.workflowDatabase.update({ where: { id }, data: { ...columns, ...(moved || newSecret ? { lastTestAt: null, lastTestOk: null, lastError: null } : {}) } });
    const note = joinNotes([
      moved && "更换连接信息",
      newSecret && (row.secretEncrypted ? "更换密码" : "清除密码"),
      row.allowPrivateNetwork !== current.allowPrivateNetwork && (row.allowPrivateNetwork ? "允许访问内网" : "禁止访问内网"),
      row.accessMode !== current.accessMode && (row.accessMode === "READ_WRITE" ? "允许写入" : "改为只读"),
    ]);
    return { id, name: row.name, note };
  });
}

export function setWorkflowDatabaseEnabled(client: RootClient, userId: string, id: string, enabled: boolean): Promise<{ id: string }> {
  return write(client, userId, enabled ? "enable" : "disable", async (tx) => {
    await find(tx, id);
    return tx.workflowDatabase.update({ where: { id }, data: { enabled }, select: { id: true, name: true } });
  });
}

/** 有引用时不能删除，见 deleteWorkflowConnection */
export async function deleteWorkflowDatabase(client: RootClient, userId: string, id: string): Promise<{ id: string }> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const remove = async (tx: Tx) => {
    const blocker = await deletionBlocker(tx, "database", await find(tx, id));
    if (blocker) throw invalid(blocker);
    return tx.workflowDatabase.delete({ where: { id }, select: { id: true, name: true } });
  };
  return write(client, userId, "delete", remove, (tx) => tx.workflowDatabase.updateMany({ where: { id }, data: { enabled: false } }));
}

// ───────────── 测试连接 ─────────────

const TEST_TIMEOUT_MS = 10_000;

/** 驱动收到的连接参数，含明文密码。连接必须经 lookup 建立，它只给出已校验的地址；host 用来校验证书 */
export type DatabaseServer = { host: string; port: number; lookup: LookupFunction; database: string; username: string; password: string; tls: boolean; timeoutMs: number };
/** 连上后返回对方的版本 */
export type DatabaseDriver = (server: DatabaseServer) => Promise<string>;
export type DatabaseTestOptions = { drivers?: Partial<Record<DatabaseServerKind, DatabaseDriver>>; resolve?: ResolveHost; timeoutMs?: number };

/** pg 自己调用 connect(port, host)，在这里换成固定的地址 */
class PinnedSocket extends net.Socket {
  constructor(private readonly server: DatabaseServer) {
    super();
  }
  override connect(): this {
    const { host, port, lookup } = this.server;
    return super.connect({ host, port, lookup });
  }
}

/** 驱动只在用到时加载，没有安装时报 ERR_MODULE_NOT_FOUND */
async function loadDriver<T>(name: string): Promise<T> {
  return ((await import(/* turbopackIgnore: true */ name)) as { default: T }).default;
}

type PgClient = { on(event: "error", listener: () => void): void; connect(): Promise<void>; query(sql: string): Promise<{ rows: { version: string }[] }>; end(): Promise<void> };
type MysqlConnection = { on(event: "error", listener: () => void): void; query(options: { sql: string; timeout: number }): Promise<[{ version: string }[], unknown]>; destroy(): void };

const DRIVERS: Record<DatabaseServerKind, DatabaseDriver> = {
  async postgres(s) {
    const pg = await loadDriver<{ Client: new (config: object) => PgClient }>("pg");
    const client = new pg.Client({
      host: s.host,
      port: s.port,
      user: s.username,
      password: s.password,
      database: s.database,
      ssl: s.tls ? { rejectUnauthorized: true } : false,
      stream: () => new PinnedSocket(s),
      connectionTimeoutMillis: s.timeoutMs,
      query_timeout: s.timeoutMs,
    });
    client.on("error", () => {});
    try {
      await client.connect();
      return `PostgreSQL ${(await client.query("SELECT current_setting('server_version') AS version")).rows[0].version}`;
    } finally {
      // 对方不回应时 end() 不会结束，不等它
      void client.end().catch(() => {});
    }
  },
  async mysql(s) {
    const mysql = await loadDriver<{ createConnection(config: object): Promise<MysqlConnection> }>("mysql2/promise");
    const connection = await mysql.createConnection({
      host: s.host,
      port: s.port,
      user: s.username,
      password: s.password,
      database: s.database,
      // mysql2 默认不核对证书里的主机名
      ...(s.tls ? { ssl: { rejectUnauthorized: true, verifyIdentity: true } } : {}),
      stream: () => net.connect({ host: s.host, port: s.port, lookup: s.lookup }),
      connectTimeout: s.timeoutMs,
    });
    connection.on("error", () => {});
    try {
      const [rows] = await connection.query({ sql: "SELECT VERSION() AS version", timeout: s.timeoutMs });
      return `MySQL ${rows[0].version}`;
    } finally {
      connection.destroy();
    }
  },
};

const AUTH_ERROR = /^(28P01|28000|ER_ACCESS_DENIED_ERROR|ER_ACCESS_DENIED_NO_PASSWORD_ERROR)$/;
const MISSING_DATABASE = /^(3D000|ER_BAD_DB_ERROR|ER_DBACCESS_DENIED_ERROR)$/;

/** 驱动的原文可能含用户名等内容，只取错误码 */
function describeError(e: unknown, kind: DatabaseServerKind, target: string): string {
  if (e instanceof WorkflowOutboundError || e instanceof WorkflowDatabaseError) return e.message;
  const code = String((e as NodeJS.ErrnoException | null)?.code ?? "");
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return `OA 服务器没有安装 ${DATABASE_KIND_LABELS[kind]} 驱动，暂时不能连接`;
  if (AUTH_ERROR.test(code)) return `${target} 拒绝了用户名或密码${errorCode(e)}`;
  if (MISSING_DATABASE.test(code)) return `${target} 上的数据库不存在或无权访问${errorCode(e)}`;
  // pg 在这种情况下没有错误码
  if (code === "HANDSHAKE_NO_SSL_SUPPORT" || (e instanceof Error && e.message === "The server does not support SSL connections")) return `${target} 不支持 TLS。请在服务器上开启，或确认网络可信后把 TLS 改为不加密`;
  if (TLS_ERROR.test(code)) return `${target} 的 TLS 证书校验或握手失败${errorCode(e)}`;
  return `${target} 连接失败${errorCode(e)}`;
}

function sqliteVersion(raw: string): string {
  const file = resolveSqliteFile(raw);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) throw invalid("SQLite 文件不存在，或 OA 没有权限访问");
  if (!stat.isFile()) throw invalid("SQLite 路径不是文件");
  let external: Database.Database | null = null;
  try {
    external = new Database(file, { readonly: true, fileMustExist: true, timeout: 1000 });
    // 读一次表结构，确认确实是数据库
    external.prepare("SELECT count(*) FROM sqlite_master").get();
    return `SQLite ${external.prepare("SELECT sqlite_version()").pluck().get()}`;
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw invalid(code === "SQLITE_NOTADB" ? "文件不是 SQLite 数据库" : `SQLite 文件打不开${errorCode(e)}`);
  } finally {
    external?.close();
  }
}

/** 地址按现行规则重新校验，保存后规则或解析结果都可能变 */
async function serverVersion(d: WorkflowDatabase, kind: DatabaseServerKind, target: string, timeoutMs: number, options: DatabaseTestOptions): Promise<string> {
  const { host, port, username, allowPrivateNetwork } = d;
  let password: string | null = null;
  try {
    password = decryptApiKey(d.secretEncrypted);
  } catch {
    // 与没有密码一样处理
  }
  if (!host || !port || !username || !password) throw invalid("连接信息不完整或密码无法使用，请重新填写");
  assertOutboundHost(host, target, allowPrivateNetwork);
  const addresses = await resolveOutboundHost(host, target, { allowPrivateNetwork, resolve: options.resolve });
  return (options.drivers?.[kind] ?? DRIVERS[kind])({ host, port, lookup: pinnedLookup(addresses), database: d.database, username, password, tls: d.tlsMode !== "DISABLE", timeoutMs });
}

async function connect(d: WorkflowDatabase, options: DatabaseTestOptions): Promise<{ version: string } | { error: string }> {
  const kind = DATABASE_KINDS.find((k) => k === d.kind);
  if (!kind) return { error: "数据库类型不正确，请重新保存" };
  if (kind === "sqlite") {
    try {
      return { version: sqliteVersion(d.database) };
    } catch (e) {
      if (e instanceof WorkflowDatabaseError) return { error: e.message };
      throw e;
    }
  }
  const target = addressOf({ host: d.host ?? "", port: d.port ?? 0 });
  const timeoutMs = options.timeoutMs ?? TEST_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WorkflowOutboundError("timeout", `连接 ${target} 超时`)), timeoutMs);
  });
  try {
    return { version: (await Promise.race([serverVersion(d, kind, target, timeoutMs, options), expired])).slice(0, 200) };
  } catch (e) {
    return { error: describeError(e, kind, target) };
  } finally {
    clearTimeout(timer);
  }
}

/** 测试连接。连不上也是正常结果，记下原因后返回 */
export async function testWorkflowDatabase(client: RootClient, userId: string, id: string, options: DatabaseTestOptions = {}): Promise<DatabaseTestResult> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const row = await find(client, id);
  const started = performance.now();
  const result = await connect(row, options);
  const durationMs = Math.round(performance.now() - started);
  const error = "error" in result ? result.error : null;
  await client.$transaction(async (tx) => {
    // 仍是测试时的连接信息才记，期间改过就不能把结果记到新配置上
    const { count } = await tx.workflowDatabase.updateMany({ where: { id, ...connectColumns(row), secretEncrypted: row.secretEncrypted }, data: { lastTestAt: new Date(), lastTestOk: error === null, lastError: error } });
    if (!count) throw invalid("测试期间数据库的配置已修改，请重新测试");
    // 连接期间可能被收回权限
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    await auditDatabase(tx, row, "test_connection", error === null ? "成功" : "失败", userId);
  });
  return "error" in result ? { ok: false, durationMs, error: result.error } : { ok: true, durationMs, version: result.version };
}
