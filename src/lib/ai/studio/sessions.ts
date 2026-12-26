/**
 * AI Studio 侧栏会话：本人 × AI 助手的 DIRECT 会话（Conversation.studio = true），每个话题一个会话，
 * 复用 IM 的消息、流式回复、工具进度、动作卡片与 Hermes MCP 全链路，但不进普通 IM 会话列表、未读与推送。
 * 不依赖 next/*：Server Action 与单元测试共用。
 */
import type { DbClient } from "@/lib/db";
import { assertBotUsable } from "@/lib/bots/access";
import { requireMember } from "@/lib/im/service";
import type { MessageUpload } from "@/lib/im/types";
import { checkStagedTaskUploads } from "@/lib/pms/task-staged-media";
import { parseStringArray } from "../shared";
import { loadToolContext, type AiToolContext } from "../tools/context";
import { canUseAi, loadAiViewer, visibleAiAgentWhere } from "../visibility";
import { NO_AI_AGENT, NO_AI_PERMISSION } from "../assist";
import { normalizePagePointer, type PagePointer } from "./shared";
import { resolvePageContext, type ResolvedPageContext } from "./page-context";

/** canAttach：启用了「添加任务附件」，侧栏才提供上传 */
export type StudioAgent = { id: string; name: string; kind: "hermes" | "ai"; botUserId: string; avatarColor: string; canAttach: boolean };
export type StudioSession = { id: string; title: string; lastMessageAt: string | null; createdAt: string; empty: boolean };

export class StudioError extends Error {}

/** 当前用户可在侧栏中使用的 AI 助手（与 IM 相同的可见范围：ai:use + 私有仅创建者 + 共享按角色；只列已启用的） */
export async function listStudioAgents(client: DbClient, userId: string): Promise<{ allowed: boolean; agents: StudioAgent[] }> {
  const viewer = await loadAiViewer(client, userId);
  if (!viewer || !canUseAi(viewer)) return { allowed: false, agents: [] };
  const rows = await client.aiAgent.findMany({
    where: { AND: [visibleAiAgentWhere(viewer), { botUser: { active: true } }] },
    include: { provider: { select: { kind: true } }, botUser: { select: { id: true, name: true, avatarColor: true } } },
    orderBy: { createdAt: "asc" },
  });
  // 内置助手（OpenAI 兼容 / Claude / Gemini）在前，Hermes 在后；同类按创建时间
  rows.sort((a, b) => Number(a.provider.kind === "HERMES") - Number(b.provider.kind === "HERMES"));
  return {
    allowed: true,
    agents: rows.map((a) => ({
      id: a.id,
      name: a.botUser.name,
      kind: a.provider.kind === "HERMES" ? "hermes" : "ai",
      botUserId: a.botUser.id,
      avatarColor: a.botUser.avatarColor,
      canAttach: parseStringArray(a.enabledTools).includes("pms_add_task_attachments"),
    })),
  };
}

async function requireStudioAgent(client: DbClient, userId: string, agentId: string): Promise<StudioAgent> {
  const { allowed, agents } = await listStudioAgents(client, userId);
  if (!allowed) throw new StudioError(NO_AI_PERMISSION);
  if (!agents.length) throw new StudioError(NO_AI_AGENT);
  const hit = agents.find((a) => a.id === agentId);
  if (!hit) throw new StudioError("所选 AI 助手不存在或无权使用，请重新选择");
  return hit;
}

/** 本人与该助手的侧栏话题（最近在前，自动过滤已隐藏/删除的话题） */
export async function listStudioSessions(client: DbClient, userId: string, agentId: string, limit = 30): Promise<StudioSession[]> {
  const agent = await requireStudioAgent(client, userId, agentId);
  const rows = await client.conversation.findMany({
    where: {
      studio: true,
      AND: [{ members: { some: { userId, hidden: false } } }, { members: { some: { userId: agent.botUserId } } }],
    },
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: Math.min(100, Math.max(1, limit)),
    select: { id: true, name: true, lastSeq: true, lastMessageAt: true, createdAt: true },
  });
  return rows.map((c) => ({ id: c.id, title: c.name || "新对话", lastMessageAt: c.lastMessageAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(), empty: c.lastSeq === 0 }));
}

/**
 * 打开侧栏话题：指定 conversationId 时必须是本人与该助手的侧栏会话；
 * 否则沿用最近未隐藏的话题（fresh = true 时新建，最近的话题还没有消息则直接复用，避免空话题堆积）。
 */
export async function openStudioSession(
  client: DbClient,
  userId: string,
  input: { agentId: string; conversationId?: string | null; fresh?: boolean },
): Promise<{ conversationId: string; agent: StudioAgent; created: boolean }> {
  const agent = await requireStudioAgent(client, userId, input.agentId);
  const mineAll = { studio: true, AND: [{ members: { some: { userId } } }, { members: { some: { userId: agent.botUserId } } }] };
  if (input.conversationId) {
    const conv = await client.conversation.findFirst({ where: { id: input.conversationId, ...mineAll }, select: { id: true } });
    if (!conv) throw new StudioError("话题不存在或无权访问");
    return { conversationId: conv.id, agent, created: false };
  }
  const mineVisible = { studio: true, AND: [{ members: { some: { userId, hidden: false } } }, { members: { some: { userId: agent.botUserId } } }] };
  const latest = await client.conversation.findFirst({
    where: mineVisible,
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
    select: { id: true, lastSeq: true },
  });
  if (latest && (!input.fresh || latest.lastSeq === 0)) return { conversationId: latest.id, agent, created: false };
  await assertBotUsable(client, userId, [agent.botUserId]);
  const conv = await client.conversation.create({
    data: { type: "DIRECT", studio: true, ownerId: userId, members: { create: [{ userId }, { userId: agent.botUserId }] } },
    select: { id: true },
  });
  return { conversationId: conv.id, agent, created: true };
}

/** 侧栏会话的成员校验：必须是本人参与的侧栏会话 */
export async function requireStudioConversation(client: DbClient, conversationId: string, userId: string) {
  await requireMember(client, conversationId, userId);
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { studio: true } });
  if (!conv?.studio) throw new StudioError("不是 AI Studio 会话");
}

/** 重命名 AI Studio 侧栏历史话题标题（零迁移：复用 Conversation.name） */
export async function renameStudioSession(
  client: DbClient,
  userId: string,
  conversationId: string,
  title: string,
): Promise<{ id: string; title: string }> {
  await requireStudioConversation(client, conversationId, userId);
  const trimmed = title.replace(/\s+/g, " ").trim().slice(0, 60);
  if (!trimmed) throw new StudioError("对话标题不能为空");
  await client.conversation.update({ where: { id: conversationId }, data: { name: trimmed } });
  return { id: conversationId, title: trimmed };
}

/** 删除/隐藏 AI Studio 侧栏历史话题（零迁移：复用 ConversationMember.hidden） */
export async function hideStudioSession(
  client: DbClient,
  userId: string,
  conversationId: string,
): Promise<{ id: string }> {
  await requireStudioConversation(client, conversationId, userId);
  await client.conversationMember.update({
    where: { conversationId_userId: { conversationId, userId } },
    data: { hidden: true },
  });
  return { id: conversationId };
}

/**
 * 发送消息时携带的情境：只接受侧栏会话；指针按发送人当前权限重验，标签由服务端生成（无权 / 不存在时返回 null，消息照常发送）。
 * 返回写入 Message.pageContext 的 JSON。
 */
export async function studioMessageContext(client: DbClient, userId: string, conversationId: string, raw: unknown): Promise<string | null> {
  const pointer = normalizePagePointer(raw);
  if (!pointer) return null;
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { studio: true } });
  if (!conv?.studio) return null;
  const ctx = await loadToolContext(client, userId);
  if (!ctx) return null;
  const r = await resolvePageContext(ctx, pointer);
  if (!r) return null;
  return JSON.stringify({ route: r.route, entityType: r.entityType, entityId: r.entityId, label: r.label, emoji: r.emoji });
}

/** 随消息上传的文件：只接受侧栏会话，令牌须属于发送人且没用过，不满足时抛错、消息不发送。返回写进消息的文件名与令牌 */
export async function studioMessageUploads(client: DbClient, userId: string, conversationId: string, tokens: readonly string[]): Promise<MessageUpload[]> {
  if (!tokens.length) return [];
  await requireStudioConversation(client, conversationId, userId);
  return (await checkStagedTaskUploads(client, userId, tokens)).map(({ token, fileName }) => ({ token, fileName }));
}

/** AI 运行时：读取触发消息上的情境指针并按提问人当前权限重新解析（回复时可能已失去权限） */
export async function messagePageContext(client: DbClient, userId: string, json: string | null | undefined, ctx?: AiToolContext | null): Promise<ResolvedPageContext | null> {
  if (!json) return null;
  let pointer: PagePointer | null = null;
  try {
    pointer = normalizePagePointer(JSON.parse(json));
  } catch {
    return null;
  }
  if (!pointer) return null;
  const c = ctx ?? (await loadToolContext(client, userId));
  return c ? resolvePageContext(c, pointer) : null;
}
