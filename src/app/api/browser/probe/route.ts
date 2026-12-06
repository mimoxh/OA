import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { BrowserProbeError, probeWebPage } from "@/lib/browser/probe";

/**
 * 极轻量按需网页元数据与防嵌策略探针：
 * - 强制要求登录会话（未登录返回 401）
 * - 5s 超时 + <= 192KB 流式截断 + 128 条 15 分钟 LRU 缓存，NAS 零常驻负载
 */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }

  const rawUrl = request.nextUrl.searchParams.get("url");
  if (!rawUrl || !rawUrl.trim()) {
    return NextResponse.json({ error: "缺少 url 参数" }, { status: 400 });
  }

  const refresh = request.nextUrl.searchParams.get("refresh") === "1";

  // 结合反向代理头推断当前 OA 访问协议与来源（用于 mixed-content 与 frame-ancestors / SAMEORIGIN 判断）
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim();
  const hostHeader = forwardedHost || request.headers.get("host");
  const viewerProtocol = forwardedProto
    ? `${forwardedProto.replace(/:$/, "").toLowerCase()}:`
    : request.nextUrl.protocol;
  const viewerOrigin = hostHeader ? `${viewerProtocol}//${hostHeader}` : request.nextUrl.origin;

  try {
    const result = await probeWebPage(rawUrl, {
      viewerOrigin,
      viewerProtocol,
      refresh,
    });
    return NextResponse.json(result, {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof BrowserProbeError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: "探测网页失败" }, { status: 502 });
  }
}
