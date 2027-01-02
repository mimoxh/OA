/**
 * 工作流 REST API（src/app/api/workflow/**）共用：同源与登录校验、幂等键、修订号、错误与状态码。
 *
 * 只认浏览器登录态，不发访问令牌。读写都以本人身份经统一动作网关执行，分级、遮蔽、审计与 AI 助手调用时相同；
 * 待拍板的操作与执行回执（含 10 分钟撤销）列在收件箱。路由只负责把路径、查询与请求体拼成动作参数。
 */
import "server-only";
import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { aiActionMeta, type AiActionName } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { isSameOriginRequest } from "@/lib/ai/stream-response";
import { loadToolContext, ToolDenied } from "@/lib/ai/tools/context";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { OrcaPluginError } from "@/lib/orca/guard";
import { readLimitedBody } from "@/lib/orca/bridge-body";
import { parseUrlBounded } from "@/lib/url/bounded";

/** 一次补丁最多带整份草稿（MAX_DEFINITION_BYTES）的内容，留出转义的余量 */
const MAX_BODY_BYTES = 1024 * 1024;

/** 动作的错误码对应的状态码；没有列出的预期错误按 400 */
const STATUS: Record<string, number> = {
  forbidden: 403,
  role_insufficient: 403,
  payload_forbidden: 403,
  not_found: 404,
  draft_conflict: 409,
  members_changed: 409,
  version_pending: 409,
  publish_mode_changed: 409,
  archived: 409,
  not_published: 409,
  approval_unavailable: 409,
  in_progress: 409,
  invalid_definition: 422,
  idempotency_mismatch: 422,
};

class RestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (body: object, status: number, headers: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

function errorResponse(e: unknown): NextResponse {
  if (e instanceof RestError || e instanceof OrcaPluginError) return json({ error: e.message, code: e.code }, e.status);
  if (e instanceof ToolDenied) {
    const { code = "invalid_input", reason = e.message, issues = [] } = e.detail ?? {};
    return json({ error: reason, code, ...(issues.length ? { issues } : {}) }, STATUS[code] ?? 400);
  }
  console.error("[workflow] 接口执行失败", e instanceof Error ? e.message : e);
  return json({ error: "操作失败，请稍后重试", code: "internal" }, 500);
}

/** 写请求须来自本站页面：看 Origin，没有时看 Referer，都没有就拒绝 */
function isSameOrigin(req: NextRequest): boolean {
  if (req.headers.has("origin")) return isSameOriginRequest(req);
  const referer = parseUrlBounded(req.headers.get("referer") ?? "");
  if (!referer) return false;
  return isSameOriginRequest({ nextUrl: req.nextUrl, headers: new Headers({ origin: referer.origin, host: req.headers.get("host") ?? "" }) });
}

/** 请求体须为 JSON 对象；没有请求体按空对象 */
export async function readBody(req: NextRequest): Promise<Record<string, unknown>> {
  const text = await readLimitedBody(req, MAX_BODY_BYTES, "请求体");
  if (!text.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RestError(400, "invalid_input", "请求体必须是 JSON 对象");
  return body as Record<string, unknown>;
}

/** 草稿修订号就是 ETag */
const etag = (revision: unknown) => ({ ETag: `"${revision}"` });

/** If-Match 里的修订号。不是我们发出的 ETag（含 *）时返回 -1，与任何草稿都不匹配，由服务校验权限后按冲突拒绝 */
export function ifMatchRevision(req: NextRequest): number {
  const value = req.headers.get("if-match");
  if (value === null) throw new RestError(428, "precondition_required", "缺少 If-Match：请带上读取流程时得到的 ETag");
  // 反向代理压缩响应时可能把 ETag 改成弱标记
  const m = /^(?:W\/)?"(\d{1,9})"$/.exec(value.trim());
  return m ? Number(m[1]) : -1;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** 键的顺序不影响结果 */
const canonical = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * 幂等键换成草稿的主键：同一人的同一个键只会有一条草稿，跨进程、重启后仍有效，与草稿保存得一样久。
 * 只有执行成功或已生成待拍板的请求会占用键；被拒绝的请求什么都不写，可以用原来的键重试。
 */
function idempotencyOf(req: NextRequest, userId: string, name: string, args: object, required: boolean) {
  const key = req.headers.get("idempotency-key");
  if (key === null) {
    if (required) throw new RestError(400, "idempotency_key_required", "缺少 Idempotency-Key");
    return undefined;
  }
  if (!/^[\x21-\x7e]{1,200}$/.test(key)) throw new RestError(400, "invalid_input", "Idempotency-Key 须为 1–200 个可见 ASCII 字符，不含空格");
  return { draftId: `api_${sha256(JSON.stringify([userId, key]))}`, requestHash: sha256(canonical([name, args])) };
}

type WriteResult = { status: string; risk: string; draftId: string; title: string; href?: string | null; summary?: string; data?: Record<string, string>; undoableUntil?: string | null; replayed?: boolean };

/** 只取约定的字段：网关的结果里还有写给模型看的说明 */
function writeResponse(r: WriteResult): NextResponse {
  const headers = r.replayed ? { "Idempotency-Replayed": "true" } : undefined;
  const { status, risk, draftId, title } = r;
  if (status === "pending_confirmation") return json({ status, risk, draftId, title, confirmHref: WORKFLOW_TODO_HREF }, 202, headers);
  const { href = null, summary, data, undoableUntil = null } = r;
  return json({ status, risk, draftId, title, href, summary, data, undoableUntil }, 200, { ...headers, ...(data?.draftRevision ? etag(data.draftRevision) : {}) });
}

type Options = {
  /** 必须带 Idempotency-Key */
  keyRequired?: boolean;
  /** 响应头带上草稿修订号 */
  etag?: boolean;
  /** 路径里的子资源不存在时，动作报的是参数错误 */
  missing?: boolean;
};

/** 处理一次请求。args 在同源与登录校验之后才执行，可以读请求体 */
export async function handle(req: NextRequest, name: AiActionName, args: () => Promise<Record<string, unknown>>, options: Options = {}): Promise<NextResponse> {
  try {
    if (req.method !== "GET" && req.method !== "HEAD" && !isSameOrigin(req)) throw new RestError(403, "bad_origin", "请求来源无效");
    const user = await getCurrentUser();
    const ctx = user && (await loadToolContext(db, user.id));
    if (!ctx) throw new RestError(401, "unauthenticated", "登录已过期，请重新登录");
    ctx.source = "api";
    const input = await args();
    const write = aiActionMeta(name)?.access === "write";
    if (write) ctx.idempotency = idempotencyOf(req, ctx.user.id, name, input, !!options.keyRequired);
    const result = (await runActionCall(ctx, name, input)) as object;
    if (write) return writeResponse(result as WriteResult);
    return json(result, 200, options.etag ? etag((result as { draftRevision: number }).draftRevision) : {});
  } catch (e) {
    if (options.missing && e instanceof ToolDenied && e.detail?.code === "invalid_input") return json({ error: e.detail.reason ?? e.message, code: "not_found" }, 404);
    return errorResponse(e);
  }
}

/** 查询参数。同名的取最后一个 */
export const query = (req: NextRequest): Record<string, unknown> => Object.fromEntries(req.nextUrl.searchParams);
