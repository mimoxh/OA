/**
 * 工作流的 HTTP 连接：管理员登记外部接口的地址、凭据与放行范围，流程只能选用（不依赖 next/*）。
 * 管理入口都要求 workflow:manage。凭据加密保存，返回值与审计里只有「已配置」和末 4 位。
 */
import "server-only";
import { z } from "zod";
import type { WorkflowConnection } from "@/generated/prisma/client";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "@/lib/ai/secret";
import type { DbClient, Tx, db } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { parseInput } from "@/lib/validate";
import { parseUrlBounded } from "@/lib/url/bounded";
import { assertWorkflowPermission } from "../server/access";
import { countReferences, deletionBlocker, loadReferences } from "../server/references";
import {
  CONNECTION_AUTH_KINDS,
  CONNECTION_METHODS,
  CONNECTION_NAME_MAX,
  type ConnectionAuthKind,
  type ConnectionMethod,
  type WorkflowConnectionInput,
  type WorkflowConnectionView,
} from "./connections-shared";
import { assertOutboundUrl, isControlledHeader } from "./outbound";

type RootClient = typeof db;

export type WorkflowConnectionErrorCode = "invalid_input" | "not_found" | "disabled" | "method_not_allowed" | "path_not_allowed";

export class WorkflowConnectionError extends Error {
  constructor(
    readonly code: WorkflowConnectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowConnectionError";
  }
}

const invalid = (message: string) => new WorkflowConnectionError("invalid_input", message);

/** 名称、认证与内网放行，HTTP 连接与 MCP Server 相同 */
export const connectionFields = {
  name: z.string().trim().min(1, "请填写连接名称").max(CONNECTION_NAME_MAX, `连接名称最多 ${CONNECTION_NAME_MAX} 个字`),
  authKind: z.enum(CONNECTION_AUTH_KINDS, "认证方式不正确"),
  authName: z.string().trim().max(200, "请求头名称或用户名过长"),
  secret: z.string().max(8000, "凭据过长"),
  allowPrivateNetwork: z.boolean(),
};

const inputSchema = z.object({
  ...connectionFields,
  baseUrl: z.string().trim().min(1, "请填写基础地址").max(2000, "基础地址过长"),
  allowedMethods: z.array(z.enum(CONNECTION_METHODS, "请求方法不正确")).min(1, "至少允许一种请求方法"),
  allowedPathPrefixes: z.array(z.string().trim().max(500, "路径前缀过长")).min(1, "至少填写一个路径前缀，填 / 表示不限").max(50, "路径前缀最多 50 个"),
});

const unique = <T>(list: T[]): T[] => [...new Set(list)];

/**
 * 路径里有没有会让对方服务器跳到别处的写法：`.` / `..` 段（含多层百分号编码、`..;` 参数写法）、反斜杠、控制字符、`//` 开头。
 * 解码到不再变化为止，对方服务器多解码几次也一样。
 */
function isPlainPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || /%(?![0-9a-f]{2})/i.test(path)) return false;
  let decoded = path;
  for (let previous = ""; decoded !== previous; ) {
    if (/[\\\u0000-\u001f\u007f]/.test(decoded)) return false;
    if (decoded.split("/").some((segment) => /^\.{1,2}$/.test(segment.split(";", 1)[0]))) return false;
    previous = decoded;
    // 解码后剩下的单个 % 是普通字符（来自 %25），不再继续
    if (!/%[0-9a-f]{2}/i.test(decoded)) break;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return false;
    }
  }
  return true;
}

function normalizePrefix(raw: string): string {
  if (!isPlainPath(raw) || /[?#%\s]/.test(raw)) throw invalid("路径前缀须以 / 开头，不能包含 ..、查询串、百分号编码或空格，例如 /api/tickets");
  return raw.replace(/\/+$/, "") || "/";
}

function normalizeBaseUrl(raw: string, allowPrivate: boolean): URL {
  const url = assertOutboundUrl(raw, allowPrivate);
  if (url.search || url.hash) throw invalid("基础地址不能带查询串或 #，凭据请填到认证方式里");
  if (!isPlainPath(url.pathname)) throw invalid("基础地址的路径不正确");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function normalizeAuthName(kind: ConnectionAuthKind, name: string): string | null {
  if (kind === "HEADER") {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) || isControlledHeader(name)) throw invalid("请填写有效的 Header 名称，例如 X-Api-Key；Host 等由系统设置的不能用");
    return name;
  }
  if (kind === "BASIC") {
    if (!name || /[:\u0000-\u001f\u007f]/.test(name)) throw invalid("请填写用户名，不能包含冒号");
    return name;
  }
  return null;
}

function assertSecret(kind: ConnectionAuthKind, secret: string): void {
  // Basic 会先编码；另两种直接写进请求头，只能是可见的 ASCII 字符
  if (kind === "BASIC" ? /[\u0000-\u001f\u007f]/.test(secret) : !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(secret)) throw invalid("凭据包含不能用于请求头的字符，请检查是否多复制了换行或空格");
}

type StoredAuth = Pick<WorkflowConnection, "authKind" | "authName" | "secretEncrypted">;

/** 校验认证方式并加密凭据；current 为编辑前的认证与地址，凭据留空时沿用 */
export function authColumns(input: { authKind: ConnectionAuthKind; authName: string; secret: string }, url: URL, current: (StoredAuth & { url: string }) | null): StoredAuth {
  const kind = input.authKind;
  const authName = normalizeAuthName(kind, input.authName);

  let secretEncrypted: string | null = null;
  if (kind !== "NONE") {
    if (input.secret) {
      assertSecret(kind, input.secret);
      secretEncrypted = encryptApiKey(input.secret);
    } else if (!current?.secretEncrypted) {
      throw invalid("请填写凭据");
    } else if (current.authKind !== kind || parseUrlBounded(current.url)?.origin !== url.origin) {
      // 否则改一下地址就能让 OA 把原凭据发到别的服务器
      throw invalid("更换服务器或认证方式后，请重新填写凭据");
    } else {
      secretEncrypted = current.secretEncrypted;
    }
  }
  return { authKind: kind, authName, secretEncrypted };
}

/** 校验并转成要保存的列；current 为编辑前的行 */
function toColumns(raw: WorkflowConnectionInput, current: WorkflowConnection | null) {
  const input = parseInput(inputSchema, raw);
  const url = normalizeBaseUrl(input.baseUrl, input.allowPrivateNetwork);
  return {
    name: input.name,
    baseUrl: url.toString().replace(/\/$/, ""),
    ...authColumns(input, url, current && { ...current, url: current.baseUrl }),
    allowPrivateNetwork: input.allowPrivateNetwork,
    allowedMethodsJson: JSON.stringify(unique(input.allowedMethods)),
    allowedPathPrefixesJson: JSON.stringify(unique(input.allowedPathPrefixes.map(normalizePrefix))),
  };
}

/** 无法识别的内容按空数组处理，即都不允许 */
function parseList(json: string): string[] {
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const methodsOf = (c: Pick<WorkflowConnection, "allowedMethodsJson">): ConnectionMethod[] => {
  const list = parseList(c.allowedMethodsJson);
  return CONNECTION_METHODS.filter((m) => list.includes(m));
};

function toView(c: WorkflowConnection): Omit<WorkflowConnectionView, "usedBy"> {
  return {
    id: c.id,
    name: c.name,
    baseUrl: c.baseUrl,
    authKind: CONNECTION_AUTH_KINDS.find((k) => k === c.authKind) ?? "NONE",
    authName: c.authName ?? "",
    secretMask: maskStoredApiKey(c.secretEncrypted),
    allowPrivateNetwork: c.allowPrivateNetwork,
    allowedMethods: methodsOf(c),
    allowedPathPrefixes: parseList(c.allowedPathPrefixesJson),
    enabled: c.enabled,
  };
}

export async function listWorkflowConnections(client: DbClient, userId: string): Promise<WorkflowConnectionView[]> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const rows = await client.workflowConnection.findMany({ orderBy: [{ enabled: "desc" }, { name: "asc" }, { id: "asc" }] });
  const references = await loadReferences(client, "connection", rows.map((c) => c.id));
  return rows.map((c) => ({ ...toView(c), usedBy: countReferences(references.get(c.id)) }));
}

/** 在事务里校验权限后写入，并记审计；detail 只写连接名与放行内网的变化，不写地址和凭据。lock 是事务的第一条语句，用来先拿到写锁 */
function write<T extends { id: string; name: string }>(client: RootClient, userId: string, action: string, fn: (tx: Tx) => Promise<T & { note?: string }>, lock?: (tx: Tx) => Promise<unknown>): Promise<{ id: string }> {
  return client.$transaction(async (tx) => {
    await lock?.(tx);
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    const { id, name, note } = await fn(tx);
    await audit(tx, { entityType: "workflow_connection", entityId: id, action, detail: note ? `${name}（${note}）` : name, userId });
    return { id };
  });
}

async function find(tx: Tx, id: string): Promise<WorkflowConnection> {
  const row = await tx.workflowConnection.findUnique({ where: { id } });
  if (!row) throw new WorkflowConnectionError("not_found", "连接不存在或已删除");
  return row;
}

export function createWorkflowConnection(client: RootClient, userId: string, input: WorkflowConnectionInput): Promise<{ id: string }> {
  return write(client, userId, "create", async (tx) => {
    const row = await tx.workflowConnection.create({ data: { ...toColumns(input, null), createdById: userId } });
    return { id: row.id, name: row.name, note: row.allowPrivateNetwork ? "允许访问内网" : undefined };
  });
}

export function updateWorkflowConnection(client: RootClient, userId: string, id: string, input: WorkflowConnectionInput): Promise<{ id: string }> {
  return write(client, userId, "update", async (tx) => {
    const current = await find(tx, id);
    const row = await tx.workflowConnection.update({ where: { id }, data: toColumns(input, current) });
    const notes = [
      row.secretEncrypted !== current.secretEncrypted && (row.secretEncrypted ? "更换凭据" : "清除凭据"),
      row.allowPrivateNetwork !== current.allowPrivateNetwork && (row.allowPrivateNetwork ? "允许访问内网" : "禁止访问内网"),
    ].filter(Boolean);
    return { id, name: row.name, note: notes.join("、") || undefined };
  });
}

export function setWorkflowConnectionEnabled(client: RootClient, userId: string, id: string, enabled: boolean): Promise<{ id: string }> {
  return write(client, userId, enabled ? "enable" : "disable", async (tx) => {
    await find(tx, id);
    return tx.workflowConnection.update({ where: { id }, data: { enabled }, select: { id: true, name: true } });
  });
}

/** 有引用时不能删除；与送审并发时，后拿到写锁的一方看到的是先完成一方的结果 */
export async function deleteWorkflowConnection(client: RootClient, userId: string, id: string): Promise<{ id: string }> {
  // 先过权限再开写事务，外人不会占用写锁
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const remove = async (tx: Tx) => {
    const blocker = await deletionBlocker(tx, "connection", await find(tx, id));
    if (blocker) throw invalid(blocker);
    return tx.workflowConnection.delete({ where: { id }, select: { id: true, name: true } });
  };
  return write(client, userId, "delete", remove, (tx) => tx.workflowConnection.updateMany({ where: { id }, data: { enabled: false } }));
}

/** 认证请求头，含明文凭据 */
export function authHeaders(c: StoredAuth & { name: string }): Record<string, string> {
  if (c.authKind === "NONE") return {};
  let secret: string | null;
  try {
    secret = decryptApiKey(c.secretEncrypted);
  } catch {
    secret = null;
  }
  if (!secret) throw invalid(`连接「${c.name}」的凭据无法使用，请管理员重新填写`);
  if (c.authKind === "BEARER") return { authorization: `Bearer ${secret}` };
  if (c.authKind === "HEADER" && c.authName) return { [c.authName.toLowerCase()]: secret };
  if (c.authKind === "BASIC" && c.authName) return { authorization: `Basic ${Buffer.from(`${c.authName}:${secret}`, "utf8").toString("base64")}` };
  throw invalid(`连接「${c.name}」的认证方式不正确，请管理员重新保存`);
}

export type ResolvedConnectionRequest = { url: string; method: ConnectionMethod; headers: Record<string, string>; allowPrivateNetwork: boolean };

/** 送审检查时在路径里代替变量，见 assertConnectionScope 的 templated */
export const PATH_VARIABLE = "\uE000";

/** 路径段是否等于前缀段；含变量时只要可能相等就算 */
function segmentMatches(segment: string, expected: string): boolean {
  const [head, ...rest] = segment.split(PATH_VARIABLE);
  if (!rest.length) return segment === expected;
  const tail = rest.pop()!;
  if (!expected.startsWith(head)) return false;
  let at = head.length;
  for (const part of rest) {
    const found = expected.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return expected.length - tail.length >= at && expected.endsWith(tail);
}

function underPrefix(path: string, prefix: string, templated: boolean): boolean {
  if (prefix === "/") return true;
  const segments = path.split("/");
  return prefix.split("/").every((expected, i) => segments[i] !== undefined && (templated ? segmentMatches(segments[i], expected) : segments[i] === expected));
}

/**
 * 按连接的方法与路径白名单检查，不放行时抛错。path 相对基础地址，可带查询串。
 * templated：变量已换成 PATH_VARIABLE，只拒绝写死的部分就不可能放行的。发请求前一律用默认的精确匹配。
 */
export function assertConnectionScope(connection: Pick<WorkflowConnection, "name" | "allowedMethodsJson" | "allowedPathPrefixesJson">, request: { method: string; path: string }, templated = false): { method: ConnectionMethod; path: string; query: string } {
  const method = methodsOf(connection).find((m) => m === request.method.toUpperCase());
  if (!method) throw new WorkflowConnectionError("method_not_allowed", `连接「${connection.name}」不允许 ${request.method.slice(0, 10).toUpperCase()} 请求`);
  const [, path, query = ""] = /^([^?#]*)(\?[^#]*)?$/.exec(request.path) ?? [];
  if (!path || !isPlainPath(path) || !parseList(connection.allowedPathPrefixesJson).some((p) => underPrefix(path, p, templated))) throw new WorkflowConnectionError("path_not_allowed", `请求路径不在连接「${connection.name}」允许的范围内`);
  return { method, path, query };
}

/**
 * 按连接的方法与路径白名单校验一次请求，返回完整地址与认证请求头，交给 outbound.ts 发出。
 * path 相对基础地址，可带查询串。headers 含明文凭据，不得写进节点的输入输出或日志；合并节点自己的请求头时要让这里的覆盖它们。
 */
export function resolveConnectionRequest(connection: WorkflowConnection, request: { method: string; path: string }): ResolvedConnectionRequest {
  if (!connection.enabled) throw new WorkflowConnectionError("disabled", `连接「${connection.name}」已停用`);
  const { method, path, query } = assertConnectionScope(connection, request);

  // 改已解析地址的属性，不拼接后重新解析：路径不可能改变协议和主机
  const url = normalizeBaseUrl(connection.baseUrl, connection.allowPrivateNetwork);
  url.pathname = url.pathname.replace(/\/$/, "") + path;
  url.search = query;
  return { url: url.toString(), method, headers: authHeaders(connection), allowPrivateNetwork: connection.allowPrivateNetwork };
}
