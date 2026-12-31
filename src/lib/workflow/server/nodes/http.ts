/**
 * HTTP 节点：按管理员登记的连接请求外部接口。地址、凭据与放行范围都来自连接，出站统一走 connect/outbound.ts。
 *
 * - GET 只读，遇到 429、503 或连接错误最多重试 2 次；其他方法有副作用，只发一次。
 * - 有副作用的请求发出后没得到结果，记为「结果不明」，由人核对，不自动重试。
 * - 非 2xx 默认算失败；开启状态码分支后作为输出交给对应的出口（core/exits.ts），大小上限与脱敏照旧。
 * - 正式运行里有副作用的请求以版本审批通过为授权，直接执行；试运行只检查，不发出。填了模拟响应的，试运行按它走，GET 也不发出。
 * - 连接的凭据只在发请求时解密。响应里若回显了凭据，存入节点输出前替换掉；报错只写状态码，不带响应内容。
 */
import "server-only";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseTemplate, renderTemplate, type ExpressionContext } from "../../core/expression";
import { isSuccessStatus } from "../../core/exits";
import { MAX_NODE_PAYLOAD_BYTES } from "../../core/limits";
import { utf8Bytes } from "../../core/schema";
import type { WorkflowNode } from "../../core/types";
import { PATH_VARIABLE, WorkflowConnectionError, assertConnectionScope, resolveConnectionRequest } from "../../connect/connections";
import { WorkflowOutboundError, isControlledHeader, workflowOutboundRequest, type OutboundRequest, type OutboundResponse } from "../../connect/outbound";
import type { NodeAdapters, NodeExecution, NodeProblem } from "../engine";
import { NodeError, done } from "./value";

export { matchStatusBranch } from "../../core/exits";

type HttpNode = Extract<WorkflowNode, { type: "http" }>;
type Input = { connectionId: string; method: HttpNode["config"]["method"]; path: string; headers: Record<string, string>; body: string };

const IDEMPOTENCY_HEADER = "idempotency-key";
const MAX_RETRIES = 2;
const RETRY_BASE_MS = 500;
const RETRY_STATUS: ReadonlySet<number> = new Set([429, 503]);
const RETRY_CODES: ReadonlySet<string> = new Set(["connection_failed", "dns_failed"]);
/** 网关没拿到后端的结果，请求可能已经生效 */
const UNKNOWN_STATUS: ReadonlySet<number> = new Set([502, 504]);
/** 流程定义与节点输入会原样保存，凭据只能放在连接里 */
const CREDENTIAL_HEADER = /^(authorization|cookie)$|api-?key|secret|password|(access|auth)-?token/i;
const MAX_JSON_DEPTH = 64;

/** 不查数据库就能发现的问题 */
export function httpConfigProblem({ config }: HttpNode): NodeProblem | null {
  if (!config.connectionId) return { field: "config.connectionId", message: "请选择 HTTP 连接" };
  if (config.method === "GET" && config.body.trim()) return { field: "config.body", message: "GET 请求不能带请求体" };
  const seen = new Set<string>();
  for (const [i, { key }] of config.headers.entries()) {
    const at = (message: string): NodeProblem => ({ field: `config.headers.${i}.key`, message });
    const name = key.toLowerCase();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) return at(`请求头名称「${key}」不正确`);
    if (isControlledHeader(name) || name === IDEMPOTENCY_HEADER) return at(`请求头 ${key} 由系统设置，不能填写`);
    if (CREDENTIAL_HEADER.test(name)) return at(`请求头 ${key} 用于传递凭据，请由管理员配置在 HTTP 连接里`);
    if (seen.has(name)) return at(`请求头 ${key} 重复`);
    seen.add(name);
  }
  return null;
}

/** 连接此刻的方法与路径范围是否放行这个节点。路径里的变量运行时才有值，只拒绝写死的部分就能判断的 */
export function httpScopeProblem({ config }: HttpNode, connection: Parameters<typeof assertConnectionScope>[0]): NodeProblem | null {
  const path = parseTemplate(config.url)
    .map((part) => (part.type === "text" ? part.text : PATH_VARIABLE))
    .join("")
    .trim();
  try {
    assertConnectionScope(connection, { method: config.method, path }, true);
    return null;
  } catch (e) {
    if (!(e instanceof WorkflowConnectionError)) throw e;
    return { field: e.code === "method_not_allowed" ? "config.method" : "config.url", message: e.message };
  }
}

export const httpNode: NodeAdapters["http"] = {
  effect: (node) => (node.config.method === "GET" ? "read" : "write"),
  validate: (node) => httpConfigProblem(node)?.message ?? null,
  resolveInput: ({ config }, scope): Input => ({
    connectionId: config.connectionId!,
    method: config.method,
    path: renderPath(config.url, scope),
    headers: Object.fromEntries(config.headers.map((h) => [h.key.toLowerCase(), renderTemplate(parseTemplate(h.value), scope).trim()])),
    body: renderTemplate(parseTemplate(config.body), scope),
  }),
  async execute(x) {
    const { request, allowPrivateNetwork, secrets } = await prepare(x);
    const branching = !!x.node.config.statusBranches;
    if (x.run.mode === "TRIAL" && x.node.config.simulation) return simulate(x.node.config);
    const send = (signal?: AbortSignal) => workflowOutboundRequest({ ...request, signal }, { allowPrivateNetwork });
    if (request.method === "GET") return done(readResponse(await getWithRetry(() => send(x.signal), x.signal), secrets, branching));

    await assertApproved(x);
    if (x.signal.aborted) throw new NodeError("node_failed", "运行已停止，请求没有发出");
    // 不传 signal：已经发出的请求尽量等到结果，执行器另有等待上限
    const response = await send().catch((e: unknown) => {
      throw e instanceof WorkflowOutboundError && !e.requestSent ? toNodeError(e) : unknownOutcome(e instanceof WorkflowOutboundError ? e.message : "请求中断");
    });
    if (UNKNOWN_STATUS.has(response.status)) throw unknownOutcome(`对方网关返回 ${response.status}`);
    return done(readResponse(response, secrets, branching));
  },
  async dryRun(x) {
    await prepare(x);
    if (x.node.config.simulation) return simulate(x.node.config);
    return done({ simulated: true, status: 200, contentType: null, body: null });
  },
};

/** 用模拟的响应走一遍与正式运行相同的处理；不重试 */
function simulate({ method, simulation, statusBranches }: HttpNode["config"]) {
  const { status, body } = simulation!;
  if (method !== "GET" && UNKNOWN_STATUS.has(status)) throw new NodeError("outcome_unknown", `模拟的 HTTP ${status}：写请求遇到它无法确定是否生效，正式运行会按「结果不明」停下，不进入状态码分支`);
  const headers = new Headers(body ? { "content-type": isJson(body) ? "application/json" : "text/plain" } : {});
  return done({ simulated: true, ...readResponse({ status, headers, body: new TextEncoder().encode(body) }, [], !!statusBranches) });
}

const unknownOutcome = (reason: string) => new NodeError("outcome_unknown", `结果不明：请求已发出，但没有得到结果（${reason}）。请到对方系统核对后再处理`);

/** 连接与出站的报错都不含凭据与路径，可以直接展示 */
const toNodeError = (e: unknown) => (e instanceof WorkflowConnectionError || e instanceof WorkflowOutboundError ? new NodeError("node_failed", e.message) : e);

/** 变量按一个路径段或查询值编码，内容里的 / ? & 不会改变地址结构 */
function renderPath(source: string, scope: ExpressionContext): string {
  return parseTemplate(source)
    .map((part) => (part.type === "text" ? part.text : encodeURIComponent(renderTemplate([part], scope).toWellFormed())))
    .join("")
    .trim();
}

/** 同一次运行里同一节点同一轮始终相同，重试与换执行器重做都沿用 */
const idempotencyKey = ({ run, node, iterationKey }: Pick<NodeExecution, "run" | "node" | "iterationKey">) =>
  `oa-wf-${createHash("sha256").update(JSON.stringify([run.id, node.id, iterationKey])).digest("hex").slice(0, 40)}`;

type Prepared = { request: OutboundRequest & { method: string }; allowPrivateNetwork: boolean; secrets: string[] };

/** 发出前的全部检查，试运行也走这里 */
async function prepare(x: NodeExecution<HttpNode>): Promise<Prepared> {
  const input = x.input as Input;
  const connection = await x.client.workflowConnection.findUnique({ where: { id: input.connectionId } });
  if (!connection) throw new NodeError("node_failed", "HTTP 连接不存在或已删除");
  const body = input.body.trim() ? input.body : undefined;
  let resolved: ReturnType<typeof resolveConnectionRequest>;
  try {
    resolved = resolveConnectionRequest(connection, input);
  } catch (e) {
    throw toNodeError(e);
  }
  const { url, method, allowPrivateNetwork } = resolved;
  const headers = { ...(body === undefined ? {} : { "content-type": contentTypeOf(input.headers["content-type"], body) }), ...input.headers, ...resolved.headers, [IDEMPOTENCY_HEADER]: idempotencyKey(x) };
  try {
    new Headers(headers);
  } catch {
    throw new NodeError("node_failed", "请求头包含不支持的字符，只能使用英文、数字与常用符号");
  }
  return { request: { url, method, headers, body }, allowPrivateNetwork, secrets: secretsOf(resolved.headers) };
}

const isJsonType = (type: string) => /^application\/(?:[\w.-]+\+)?json\b/i.test(type);

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function contentTypeOf(declared: string | undefined, body: string): string {
  if (!declared) return isJson(body) ? "application/json" : "text/plain; charset=utf-8";
  if (isJsonType(declared) && !isJson(body)) throw new NodeError("node_failed", "请求体不是合法的 JSON，文字变量请用 json() 转换后再填入");
  return declared;
}

/** 发布审批就是对外部写操作的授权，没有通过审批的版本不能发出 */
export async function assertApproved({ client, run }: Pick<NodeExecution, "client" | "run">): Promise<void> {
  const version = run.versionId ? await client.workflowVersion.findUnique({ where: { id: run.versionId }, select: { status: true, workflowId: true } }) : null;
  if (version?.status !== "APPROVED" || version.workflowId !== run.workflowId) throw new NodeError("permission_denied", "只有审批通过的版本才能写入外部系统");
}

async function getWithRetry(send: () => Promise<OutboundResponse>, signal: AbortSignal): Promise<OutboundResponse> {
  for (let retry = 0; ; retry++) {
    try {
      const response = await send();
      if (retry === MAX_RETRIES || !RETRY_STATUS.has(response.status)) return response;
    } catch (e) {
      if (retry === MAX_RETRIES || !(e instanceof WorkflowOutboundError) || !RETRY_CODES.has(e.code)) throw toNodeError(e);
    }
    await sleep(RETRY_BASE_MS * 2 ** retry, undefined, { signal });
  }
}

// ───────────── 响应 ─────────────

/** body：JSON 响应为解析后的值，其他文本原样；空响应与无法按文本读取的内容为 null */
function readResponse({ status, headers, body }: OutboundResponse, secrets: readonly string[], branching: boolean) {
  if (!branching && !isSuccessStatus(status)) throw new NodeError("node_failed", `对方返回 HTTP ${status}`);
  const contentType = headers.get("content-type");
  const received = isSuccessStatus(status) ? `请求已成功（HTTP ${status}）` : `对方返回 HTTP ${status}`;
  const output = redact({ status, contentType, body: parseBody(contentType ?? "", body) }, secrets, received) as { status: number; contentType: string | null; body: unknown };
  if (utf8Bytes(JSON.stringify(output)) > MAX_NODE_PAYLOAD_BYTES) throw new NodeError("payload_too_large", `${received}，但响应超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB，无法交给后续节点`);
  return output;
}

function parseBody(contentType: string, bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder(/charset="?([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!text) return null;
  if (!isJsonType(contentType)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** 认证请求头里的凭据，以及 Basic 解码后的密码。太短的不处理，否则会误伤正常内容 */
function secretsOf(auth: Record<string, string>): string[] {
  const found = Object.values(auth).flatMap((value) => {
    const [, scheme, token] = /^(Bearer|Basic) (.+)$/.exec(value) ?? [];
    if (!token) return [value];
    const password = scheme === "Basic" ? Buffer.from(token, "base64").toString("utf8").replace(/^[^:]*:/, "") : "";
    return [token, password];
  });
  return found.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
}

function redact(value: unknown, secrets: readonly string[], received: string, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) throw new NodeError("node_failed", `${received}，但响应的 JSON 嵌套过深，无法处理`);
  if (typeof value === "string") return secrets.reduce((s, secret) => s.replaceAll(secret, "***"), value);
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets, received, depth + 1));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, secrets, received) as string, redact(v, secrets, received, depth + 1)]));
}
