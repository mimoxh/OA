"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { clearAiContext, getAiChatContext, setAiConversationModel, stopAiGeneration } from "@/lib/ai/runtime";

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
