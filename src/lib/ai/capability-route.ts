import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/dal";
import { AI_SERVICES_URL } from "@/lib/bots/settings-shared";
import { CapabilityApiError } from "./capability-service";
import { isSameOriginRequest } from "./stream-response";

/** 语音识别 / 嵌入 / 重排序 API 路由共用：同源校验 + 登录校验 + 统一的中文错误响应 */
export async function capabilityRouteUser(req: NextRequest): Promise<CurrentUser | NextResponse> {
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: "请求来源无效" }, { status: 403 });
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "登录已过期，请重新登录" }, { status: 401 });
  return user;
}

export function capabilityErrorResponse(e: unknown): NextResponse {
  if (e instanceof CapabilityApiError) {
    return NextResponse.json(
      { error: e.message, code: e.code, ...(e.code === "no_model" ? { settingsUrl: AI_SERVICES_URL } : {}) },
      { status: e.status === 499 ? 400 : e.status },
    );
  }
  console.error("[ai-capability]", e);
  return NextResponse.json({ error: "服务器内部错误，请稍后再试" }, { status: 500 });
}
