/**
 * 工作流的外部数据库：管理员登记 PostgreSQL、MySQL 或 SQLite 文件，流程只能选用（不依赖 next/*）。
 * 管理入口都要求 workflow:manage。密码加密保存，返回值与审计里只有「已配置」和末 4 位。
 *
 * 地址与 SQLite 路径的规则在 sql/external-target.ts，保存、测试与执行共用；保存后解析结果或文件都可能变，所以每次连接前再查一次。
 */
import "server-only";
import net, { type LookupFunction } from "node:net";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { WorkflowDatabase } from "@/generated/prisma/client";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import type { DbClient, Tx, db } from "@/lib/db";
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import { audit } from "@/lib/services/notify";
import { parseInput } from "@/lib/validate";
import { assertWorkflowPermission } from "../server/access";
import type { ExternalDatabase } from "../server/nodes/sql-external";
import { countReferences, deletionBlocker, loadReferences } from "../server/references";
import { ExternalTargetError, checkDatabaseHost, resolveDatabaseHost, resolveSqliteFile } from "../sql/external-target";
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
import { TLS_ERROR, WorkflowOutboundError, errorCode, pinnedLookup } from "./outbound";

type RootClient = typeof db;

export class WorkflowDatabaseError extends ExternalTargetError {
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

const addressOf = (host: string, port: number) => `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;

type ConnectColumns = Pick<WorkflowDatabase, "kind" | "host" | "port" | "username" | "database" | "tlsMode" | "allowPrivateNetwork">;

/** 校验并转成要保存的列；current 为编辑前的行 */
function toColumns(raw: WorkflowDatabaseInput, current: WorkflowDatabase | null) {
  const { secret, ...input } = parseInput(inputSchema, raw);
  if (input.kind === "sqlite") {
    resolveSqliteFile(input.database);
    return { ...input, database: path.normalize(input.database), host: null, port: null, username: null, secretEncrypted: null, tlsMode: "DISABLE", allowPrivateNetwork: false };
  }
  const { port, username } = input;
  const host = checkDatabaseHost(input, (h) => addressOf(h, port));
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

// ───────────── 供执行使用 ─────────────

/** 登记的一行转成连接参数，密码已解密，不要写日志或返回前端。报错会显示给没有管理权限的人 */
function externalDatabaseOf(d: WorkflowDatabase): ExternalDatabase {
  // 只有明确写着可写入才放行
  const accessMode = d.accessMode === "READ_WRITE" ? "READ_WRITE" : "READ_ONLY";
  if (d.kind === "sqlite") return { kind: "sqlite", accessMode, file: d.database };
  if (d.kind !== "postgres" && d.kind !== "mysql") throw invalid("数据库类型不正确，请重新保存");
  const { kind, host, port, database, username, allowPrivateNetwork } = d;
  let password: string | null = null;
  try {
    password = decryptApiKey(d.secretEncrypted);
  } catch {
    // 与没有密码一样处理
  }
  if (!host || !port || !username || !password) throw invalid("数据库的连接信息不完整或密码无法使用，请管理员重新填写");
  return { kind, accessMode, host, port, database, username, password, tls: d.tlsMode !== "DISABLE", allowPrivateNetwork };
}

/** 供 externalSqlNode 使用。不存在或已停用时返回 null；配置无法使用时抛出原因 */
export async function loadExternalDatabase(client: DbClient, id: string): Promise<ExternalDatabase | null> {
  const row = await client.workflowDatabase.findUnique({ where: { id } });
  return row?.enabled ? externalDatabaseOf(row) : null;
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

type MysqlConnection = { on(event: "error", listener: () => void): void; query(options: { sql: string; timeout: number }): Promise<[{ version: string }[], unknown]>; destroy(): void };

/** 只在用到时加载。包名要写成字面量，打包时才会带上驱动 */
const DRIVERS: Record<DatabaseServerKind, DatabaseDriver> = {
  async postgres(s) {
    const { default: pg } = await import("pg");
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
    const { default: mysql } = (await import("mysql2/promise")) as unknown as { default: { createConnection(config: object): Promise<MysqlConnection> } };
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
  if (e instanceof WorkflowOutboundError || e instanceof ExternalTargetError) return e.message;
  const code = String((e as NodeJS.ErrnoException | null)?.code ?? "");
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return `OA 服务器没有安装 ${DATABASE_KIND_LABELS[kind]} 驱动，暂时不能连接`;
  if (code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") return `${target} 的账号认证要求加密连接（MySQL 8 默认如此），请开启 TLS`;
  if (AUTH_ERROR.test(code)) return `${target} 拒绝了用户名或密码${errorCode(e)}`;
  if (MISSING_DATABASE.test(code)) return `${target} 上的数据库不存在或无权访问${errorCode(e)}`;
  // pg 在这种情况下没有错误码
  if (code === "HANDSHAKE_NO_SSL_SUPPORT" || (e instanceof Error && e.message === "The server does not support SSL connections")) return `${target} 不支持 TLS。请在服务器上开启，或确认网络可信后把 TLS 改为不加密`;
  if (TLS_ERROR.test(code)) return `${target} 的 TLS 证书校验或握手失败${errorCode(e)}`;
  return `${target} 连接失败${errorCode(e)}`;
}

function sqliteVersion(raw: string): string {
  const file = resolveSqliteFile(raw);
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
async function serverVersion(d: WorkflowDatabase, kind: DatabaseServerKind, timeoutMs: number, options: DatabaseTestOptions): Promise<string> {
  const target = externalDatabaseOf(d);
  if (target.kind === "sqlite") throw invalid("数据库类型不正确，请重新保存");
  const { port, database, username, password, tls } = target;
  const { host, addresses } = await resolveDatabaseHost(target, { resolve: options.resolve, label: (h) => addressOf(h, port) });
  return (options.drivers?.[kind] ?? DRIVERS[kind])({ host, port, lookup: pinnedLookup(addresses), database, username, password, tls, timeoutMs });
}

async function connect(d: WorkflowDatabase, options: DatabaseTestOptions): Promise<{ version: string } | { error: string }> {
  const kind = DATABASE_KINDS.find((k) => k === d.kind);
  if (!kind) return { error: "数据库类型不正确，请重新保存" };
  if (kind === "sqlite") {
    try {
      return { version: sqliteVersion(d.database) };
    } catch (e) {
      if (e instanceof ExternalTargetError) return { error: e.message };
      throw e;
    }
  }
  const target = addressOf(d.host ?? "", d.port ?? 0);
  const timeoutMs = options.timeoutMs ?? TEST_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WorkflowOutboundError("timeout", `连接 ${target} 超时`)), timeoutMs);
  });
  try {
    return { version: (await Promise.race([serverVersion(d, kind, timeoutMs, options), expired])).slice(0, 200) };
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
