import { db } from "@/lib/db";
import { handleHermesPairPlanPost } from "@/lib/ai/hermes-pair";

// --dry-run 预检：由 Authorization: Bearer <配对令牌> 鉴权，不消耗令牌、不写数据库（proxy.ts 已放行 /api/ai/hermes/pair）
export async function POST(req: Request) {
  return handleHermesPairPlanPost(req, db);
}

const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = notAllowed;
export const PUT = notAllowed;
export const DELETE = notAllowed;
