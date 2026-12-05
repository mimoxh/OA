import { NextResponse, type NextRequest } from "next/server";
import { agentRouteUser, createAgentResponse, readJsonBody } from "@/lib/ai/agent-route";

/**
 * 新建助手（JSON，字段同设置页「新建 Agent」）：系统级模型服务 / Hermes 连接仅 AI 管理员（settings:ai）可用，
 * 普通成员只能用本人的个人模型服务，否则 403。
 */
export async function POST(req: NextRequest) {
  const user = await agentRouteUser(req);
  if (user instanceof NextResponse) return user;
  return createAgentResponse(user, await readJsonBody(req));
}
