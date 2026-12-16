import "server-only";
import { NextResponse } from "next/server";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { BaseError, type BaseContext } from "@/lib/base/server/source";
import { PmsForbiddenError } from "@/lib/pms/access";

export type GuardResult = { ok: true; ctx: BaseContext; user: CurrentUser } | { ok: false; response: NextResponse };

/** 登录守卫 + BaseContext 构造；表级与应用级权限在 service 层按模块判定 */
export async function guardBaseApi(): Promise<GuardResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, response: NextResponse.json({ error: "未登录" }, { status: 401 }) };
  const ctx: BaseContext = {
    client: db,
    user: { id: user.id, name: user.name, departmentId: user.departmentId, dataScopes: user.dataScopes, permissions: user.permissions },
  };
  return { ok: true, ctx, user };
}

export function handleBaseError(err: unknown): NextResponse {
  if (err instanceof PmsForbiddenError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
  }
  if (err instanceof BaseError) {
    return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
  }
  console.error("[base-api]", err);
  return NextResponse.json({ error: "服务器处理失败，请稍后重试" }, { status: 500 });
}

export function jsonNoStore(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BaseError(400, "请求体不是合法的 JSON 对象");
  return body as Record<string, unknown>;
}

/** 请求的查询参数：只切出 ? 之后的部分交给 URLSearchParams，不把整个地址交给 URL 解析器（请求地址不含 #） */
export function searchParamsOf(req: Request): URLSearchParams {
  const q = req.url.indexOf("?");
  return new URLSearchParams(q === -1 ? "" : req.url.slice(q + 1));
}
