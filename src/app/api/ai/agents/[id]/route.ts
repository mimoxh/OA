import { NextResponse, type NextRequest } from "next/server";
import { agentRouteUser, readJsonBody, updateAgentResponse } from "@/lib/ai/agent-route";

/** 编辑 / 换绑助手（JSON，整份替换）：普通成员换绑到系统级服务、或保存仍绑定系统级服务的存量助手都返回 403 */
export async function PUT(req: NextRequest, ctx: RouteContext<"/api/ai/agents/[id]">) {
  const user = await agentRouteUser(req);
  if (user instanceof NextResponse) return user;
  const { id } = await ctx.params;
  return updateAgentResponse(user, id, await readJsonBody(req));
}
