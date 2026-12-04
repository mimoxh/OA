import { db } from "@/lib/db";
import { handleHermesPairSyncPost } from "@/lib/ai/hermes-pair";

// 不走会话 Cookie：由 Authorization: Bearer <一次性配对令牌> 鉴权并原子消费（proxy.ts 已放行 /api/ai/hermes/pair）
export async function POST(req: Request) {
  return handleHermesPairSyncPost(req, db);
}

const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = notAllowed;
export const PUT = notAllowed;
export const DELETE = notAllowed;
