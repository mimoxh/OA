import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handleWorkflowHook } from "@/lib/workflow/server/webhooks";

// 不走会话 Cookie：由 X-OA-Signature 鉴权（proxy.ts 的 matcher 已排除这个路由）
export async function POST(req: NextRequest, ctx: RouteContext<"/api/workflow/hooks/[token]">) {
  const { token } = await ctx.params;
  return handleWorkflowHook(db, req, token);
}
