"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { clearAiContext, getAiChatContext, setAiConversationModel, stopAiGeneration } from "@/lib/ai/runtime";
import { cancelDraft, confirmDraft } from "@/lib/ai/drafts";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { listAssistAgents } from "@/lib/ai/assist";
import { setAgentPersona } from "@/lib/ai/admin";
import { HERMES_PERSONA_MAX } from "@/lib/ai/persona";
import { agentAuditDetail } from "@/lib/ai/shared";
import { audit } from "@/lib/services/notify";

const id = z.string().min(1);

const modelSchema = z.object({ conversationId: id, botUserId: id, model: z.string().trim().max(200).nullable() });

/** 切换本会话中某个 AI Agent 使用的模型（null 恢复 Agent 默认） */
export async function setAiModelAction(input: z.input<typeof modelSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(modelSchema, input);
    return setAiConversationModel(db, v.conversationId, v.botUserId, user.id, v.model);
  });
}

const botSchema = z.object({ conversationId: id, botUserId: id });

export async function clearAiContextAction(input: z.input<typeof botSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(botSchema, input);
    return clearAiContext(db, v.conversationId, v.botUserId, user.id);
  });
}

const personaSchema = z.object({
  botUserId: id,
  personaPrompt: z.string().max(HERMES_PERSONA_MAX * 2, `人设提示词不能超过 ${HERMES_PERSONA_MAX} 字`).nullable(),
});

/** 聊天页快捷修改 Hermes 助手人设：权限同「编辑助手」（私有仅创建者，共享需 settings:ai） */
export async function setHermesPersonaAction(input: z.input<typeof personaSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(personaSchema, input);
    const { agent, personaPrompt } = await db.$transaction((tx) => setAgentPersona(tx, user, v.botUserId, v.personaPrompt));
    await audit(db, { entityType: "ai_agent", entityId: agent.id, action: "update", detail: agentAuditDetail(agent.botUser.name, agent.visibility), userId: user.id });
    revalidatePath("/settings/ai");
    return { personaPrompt };
  });
}

const stopSchema = z.object({ conversationId: id, botUserId: id.optional() });

export async function stopAiGenerationAction(input: z.input<typeof stopSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(stopSchema, input);
    return { stopped: await stopAiGeneration(db, v.conversationId, user.id, v.botUserId ?? null) };
  });
}

export async function fetchAiChatContextAction(conversationId: string) {
  return runAction(null, async (user) => getAiChatContext(db, parseInput(id, conversationId), user.id));
}

const draftSchema = z.object({ draftId: id });

const confirmSchema = z.object({
  draftId: id,
  /** L3 强确认卡上的二次确认；服务端对 L3 动作硬校验 */
  strong: z.boolean().optional(),
  /** 审批决定卡：可改选同意 / 驳回，驳回必须填写理由 */
  decision: z.enum(["approve", "reject"]).optional(),
  reason: z.string().trim().max(1000, "意见不能超过 1000 字").optional(),
});

/** 确认 AI 待确认卡片：只有草稿发起人本人可以确认，按其当前权限执行；失败原因写回卡片并提示 */
export async function confirmAiDraftAction(input: z.input<typeof confirmSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(confirmSchema, input);
    const r = await confirmDraft(db, v.draftId, user.id, { strong: v.strong, decision: v.decision, reason: v.reason });
    if (r.status === "FAILED") throw new Error(r.error ?? "执行失败");
    // 新文档要出现在侧栏文档树、新任务要出现在项目看板
    revalidatePath("/", "layout");
    return r;
  });
}

export async function cancelAiDraftAction(input: z.input<typeof draftSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(draftSchema, input);
    return cancelDraft(db, v.draftId, user.id);
  });
}

/** 撤销 L1 执行回执：仅发起人本人、执行后 10 分钟内，按其当前权限恢复原状 */
export async function undoAiActionAction(input: z.input<typeof draftSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(draftSchema, input);
    const r = await undoActionDraft(db, v.draftId, user.id);
    revalidatePath("/", "layout");
    return r;
  });
}

/** 编辑器内联 AI 与工作台日报可选的 AI 助手（只含名称与类型） */
export async function listAssistAgentsAction() {
  return runAction(null, async (user) => listAssistAgents(db, user.id));
}
