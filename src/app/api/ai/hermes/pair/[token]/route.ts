import { db } from "@/lib/db";
import { handleHermesPairScriptGet } from "@/lib/ai/hermes-pair";

// 不走会话 Cookie：由一次性配对令牌鉴权（proxy.ts 已放行 /api/ai/hermes/pair）；GET 拉取脚本不消耗提交资格
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handleHermesPairScriptGet(req, token, db);
}

const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "GET" } });
export const POST = notAllowed;
export const PUT = notAllowed;
export const DELETE = notAllowed;
