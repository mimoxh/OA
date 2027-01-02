import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, renewSessionToken, sessionCookieOptions, verifySessionToken } from "@/lib/auth/token";

// /api/im/webhooks 由路由内部校验（回调用 Bearer Token；orca-catalog 校验登录会话）；/api/ai/mcp 校验 MCP 连接密钥；/api/ai/hermes/pair 校验一次性配对令牌
// /download/android 与 /api/mobile/version：安装 App 之前、未登录的旧版 App 都要能访问
const PUBLIC_PATHS = [
  "/login",
  "/setup",
  "/manifest.webmanifest",
  "/sw.js",
  "/api/im/webhooks",
  "/api/ai/mcp",
  "/api/ai/hermes/pair",
  "/api/orca/bridge",
  "/api/mobile/version",
  "/download/android",
];

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const isPublic = PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
  const session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);

  if (!session && !isPublic) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "未登录" }, { status: 401 });
    }
    const url = new URL("/login", request.url);
    if (pathname !== "/") url.searchParams.set("next", pathname + search);
    return NextResponse.redirect(url);
  }
  const res = NextResponse.next();
  // 只在 GET/HEAD 上续期：POST（Server Action）里登录/退出会自己写会话 Cookie，避免同一响应里两条 Set-Cookie 互相覆盖
  if (session && (request.method === "GET" || request.method === "HEAD")) {
    const renewed = await renewSessionToken(session);
    if (renewed) res.cookies.set(SESSION_COOKIE, renewed.token, sessionCookieOptions(renewed.maxAge));
  }
  return res;
}

export const config = {
  // 工作流的入站 Webhook 不走 proxy：由路由自己验签，请求体超过 256KB 就停止读取，不能先在这里缓冲
  // 个性化背景接口不走 proxy：这里会把请求体整份缓冲并在 60MB 处截断，而它要流式接收 100MB 图片；登录由路由自己校验
  // 日历订阅接口不走 proxy：手机没有登录会话，由路由校验地址里的令牌
  matcher: ["/((?!api/appearance/[^/]+$|api/users/[^/]+/background$|api/workflow/hooks/[^/]+$|api/calendar/feed/[^/]+$|_next/static|_next/image|favicon.ico|manifest\\.webmanifest|sw\\.js|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico)$).*)"],
};
