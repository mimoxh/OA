import "server-only";
import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { parseInput } from "@/lib/oa/validate";
import { audit } from "@/lib/services/notify";
import { AiAdminError, createAgent, createAgentSchema, updateAgent, updateAgentSchema, type AiActor } from "./admin";
import { agentAuditDetail } from "./shared";
import { isSameOriginRequest } from "./stream-response";
import { canManageSharedAi, canUseAi } from "./visibility";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * /api/ai/agents 共用：同源（防 CSRF）+ 登录 + 至少有 ai:use 或 settings:ai。
 * 能否使用某个模型服务 / Hermes 连接全部由 lib/ai/admin 判断，与设置页 Server Action 是同一套校验。
 */
export async function agentRouteUser(req: NextRequest): Promise<CurrentUser | NextResponse> {
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: "请求来源无效" }, { status: 403 });
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "登录已过期，请重新登录" }, { status: 401 });
  if (!canUseAi(user) && !canManageSharedAi(user)) return NextResponse.json({ error: "没有权限执行该操作", code: "forbidden" }, { status: 403 });
  return user;
}

export async function readJsonBody(req: NextRequest): Promise<unknown> {
  return req.json().catch(() => null);
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AiAdminError("请求体必须是 JSON 对象", 400);
  return body as Record<string, unknown>;
}

/** 与 Server Action 相同的错误口径：业务错误原样提示（400）；AiAdminError 带自己的状态码（403 = 权限拦截） */
export function agentErrorResponse(e: unknown): NextResponse {
  if (e instanceof AiAdminError) return NextResponse.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status, headers: NO_STORE });
  console.error("[ai-agents]", e);
  return NextResponse.json({ error: e instanceof Error ? e.message : "操作失败" }, { status: e instanceof Error ? 400 : 500, headers: NO_STORE });
}

/** 写审计并刷新通讯录 / 会话 / 设置页（与设置页 Server Action 一致；私有助手只记类型不记名称） */
async function afterAgentChange(actor: AiActor, agent: { id: string; visibility: string }, name: string, action: "create" | "update") {
  await audit(db, { entityType: "ai_agent", entityId: agent.id, action, detail: agentAuditDetail(name, agent.visibility), userId: actor.id });
  revalidatePath("/settings/ai");
  revalidatePath("/settings/bots");
  revalidatePath("/contacts");
  revalidatePath("/messages", "layout");
}

/** POST /api/ai/agents：字段同设置页「新建 Agent」，成功 201 */
export async function createAgentResponse(actor: AiActor, body: unknown): Promise<NextResponse> {
  try {
    const v = parseInput(createAgentSchema, asObject(body));
    const a = await db.$transaction((tx) => createAgent(tx, actor, v));
    await afterAgentChange(actor, a, v.name, "create");
    return NextResponse.json({ id: a.id, botUserId: a.botUserId }, { status: 201, headers: NO_STORE });
  } catch (e) {
    return agentErrorResponse(e);
  }
}

/** PUT /api/ai/agents/[id]：整份替换，字段同设置页「编辑」 */
export async function updateAgentResponse(actor: AiActor, agentId: string, body: unknown): Promise<NextResponse> {
  try {
    const v = parseInput(updateAgentSchema, { ...asObject(body), id: agentId });
    const a = await db.$transaction((tx) => updateAgent(tx, actor, v));
    await afterAgentChange(actor, a, v.name, "update");
    return NextResponse.json({ id: a.id, botUserId: a.botUserId }, { headers: NO_STORE });
  } catch (e) {
    return agentErrorResponse(e);
  }
}
