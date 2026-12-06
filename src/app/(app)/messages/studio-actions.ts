"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { getConversation } from "@/lib/im/queries";
import { getAiChatContext } from "@/lib/ai/runtime";
import { loadToolContext } from "@/lib/ai/tools/context";
import { hideStudioSession, listStudioAgents, listStudioSessions, openStudioSession, renameStudioSession } from "@/lib/ai/studio/sessions";
import { resolvePageContext, toPageContextChip } from "@/lib/ai/studio/page-context";
import { normalizePagePointer } from "@/lib/ai/studio/shared";
import { availablePlaybooks } from "@/lib/ai/studio/playbooks";

const id = z.string().min(1).max(100);

/** AI Studio 侧栏：当前用户可用的 AI 助手（内置 AI 与 Hermes，按 IM 相同的可见范围） */
export async function studioAgentsAction() {
  return runAction(null, async (user) => {
    const [r, ctx] = await Promise.all([listStudioAgents(db, user.id), loadToolContext(db, user.id)]);
    // 场景模板按当前用户实际拥有的模块权限与应用启停筛选
    return { ...r, playbooks: ctx ? availablePlaybooks(ctx.user.permissions, ctx.disabledApps).map((p) => p.key) : [] };
  });
}

const openSchema = z.object({ agentId: id, conversationId: id.nullable().optional(), fresh: z.boolean().optional() });

/** 打开（或新建）侧栏话题：返回会话 DTO、助手状态与该助手下的历史话题 */
export async function openStudioSessionAction(input: z.input<typeof openSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(openSchema, input);
    const { conversationId } = await openStudioSession(db, user.id, { agentId: v.agentId, conversationId: v.conversationId ?? null, fresh: v.fresh });
    const [conv, bots, sessions] = await Promise.all([
      getConversation(user.id, conversationId, db),
      getAiChatContext(db, conversationId, user.id),
      listStudioSessions(db, user.id, v.agentId),
    ]);
    if (!conv) throw new Error("话题不存在或无权访问");
    return { conversation: conv.conversation, bot: bots[0] ?? null, sessions };
  });
}

export async function listStudioSessionsAction(agentId: string) {
  return runAction(null, async (user) => listStudioSessions(db, user.id, parseInput(id, agentId)));
}

const renameSessionSchema = z.object({
  conversationId: id,
  title: z.string().trim().min(1, "对话标题不能为空").max(60, "对话标题不能超过 60 字"),
});

/** 重命名 AI Studio 侧栏历史话题 */
export async function renameStudioSessionAction(input: z.input<typeof renameSessionSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(renameSessionSchema, input);
    return renameStudioSession(db, user.id, v.conversationId, v.title);
  });
}

const hideSessionSchema = z.object({ conversationId: id });

/** 删除/隐藏 AI Studio 侧栏历史话题 */
export async function hideStudioSessionAction(input: z.input<typeof hideSessionSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(hideSessionSchema, input);
    return hideStudioSession(db, user.id, v.conversationId);
  });
}

const pointerSchema = z.object({ route: z.string().max(300), entityType: z.string().max(40), entityId: z.string().max(100).nullable() });

/**
 * 情境胶囊：客户端只上报指针，服务端按当前用户权限重新读取对象并返回展示信息（不含正文）；
 * 无权 / 不存在 / 应用停用时返回 null，侧栏不显示胶囊。
 */
export async function resolveStudioContextAction(input: z.input<typeof pointerSchema>) {
  return runAction(null, async (user) => {
    const pointer = normalizePagePointer(parseInput(pointerSchema, input));
    if (!pointer) return null;
    const ctx = await loadToolContext(db, user.id);
    if (!ctx) return null;
    const r = await resolvePageContext(ctx, pointer);
    return r ? toPageContextChip(r) : null;
  });
}
