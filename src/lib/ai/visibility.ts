/**
 * AI Agent 可见性（通讯录 / 搜索 / IM 选人 / 发消息校验 / 运行时共用；不依赖 next/*）：
 * - 需要 `ai:use`；
 * - PRIVATE：仅创建者本人（超级管理员同样看不到他人的私有 Agent）；
 * - ALL：所有拥有 `ai:use` 的成员；ROLES：拥有指定角色之一的成员；
 * - Agent 与所用模型服务都需启用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { loadUserAccess } from "@/lib/auth/access";
import { hasPermission } from "@/lib/permissions";
import { parseStringArray } from "./shared";

export type AiViewer = { id: string; permissions: readonly string[]; roles: readonly { id: string }[] };

/** 按用户 id 加载可见性判断所需的有效权限与角色（多角色合并） */
export async function loadAiViewer(client: DbClient, userId: string): Promise<AiViewer | null> {
  const access = await loadUserAccess(client, userId);
  return access ? { id: userId, permissions: access.permissions, roles: access.roles } : null;
}

export function canUseAi(viewer: Pick<AiViewer, "permissions">): boolean {
  return hasPermission(viewer.permissions, "ai:use");
}

export function canManageSharedAi(viewer: Pick<AiViewer, "permissions">): boolean {
  return hasPermission(viewer.permissions, "settings:ai");
}

const NONE: Prisma.AiAgentWhereInput = { id: { in: [] } };

/** 当前用户可使用（可见）的已启用 Agent */
export function visibleAiAgentWhere(viewer: AiViewer): Prisma.AiAgentWhereInput {
  if (!canUseAi(viewer)) return NONE;
  const or: Prisma.AiAgentWhereInput[] = [{ createdById: viewer.id }, { visibility: "ALL" }];
  for (const r of viewer.roles) or.push({ visibility: "ROLES", visibleRoleIds: { contains: JSON.stringify(r.id) } });
  return { enabled: true, provider: { is: { enabled: true } }, OR: or };
}

/** 当前用户可见的 AI 机器人影子账号 */
export function visibleAiBotUserWhere(viewer: AiViewer): Prisma.UserWhereInput {
  return { active: true, isBot: true, aiAgent: { is: visibleAiAgentWhere(viewer) } };
}

/**
 * 本人创建的 Webhook 机器人 + 可见的 AI Agent。
 * @deprecated 产品代码一律用 bots/access.ts 的 viewableBotUserWhere；只剩测试在用，机器人体系合并的 P6 阶段删除
 */
export function visibleBotUserWhere(viewer: AiViewer): Prisma.UserWhereInput {
  return {
    active: true,
    isBot: true,
    OR: [{ webhookConnector: { is: { enabled: true, createdById: viewer.id } } }, { aiAgent: { is: visibleAiAgentWhere(viewer) } }],
  };
}

export type AgentVisibilityTarget = {
  createdById: string | null;
  visibility: string;
  visibleRoleIds: string;
};

/** 与 visibleAiAgentWhere 相同的规则（不含启用状态），用于已加载的 Agent */
export function isAgentVisibleTo(agent: AgentVisibilityTarget, viewer: AiViewer): boolean {
  if (!canUseAi(viewer)) return false;
  if (agent.createdById && agent.createdById === viewer.id) return true;
  if (agent.visibility === "ALL") return true;
  if (agent.visibility === "ROLES") {
    const ids = new Set(parseStringArray(agent.visibleRoleIds));
    return viewer.roles.some((r) => ids.has(r.id));
  }
  return false;
}
