import { db } from "@/lib/db";
import { handleMcpHttp } from "@/lib/ai/mcp";

// 不走会话 Cookie：由 Authorization: Bearer <MCP 连接密钥> 鉴权（proxy.ts 已放行 /api/ai/mcp）
export async function POST(req: Request) {
  return handleMcpHttp(req, db);
}

// 不提供服务端主动推送的 SSE 流（Streamable HTTP 允许返回 405）；所有响应都在 POST 中以 JSON 返回
const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = notAllowed;
export const DELETE = notAllowed;
