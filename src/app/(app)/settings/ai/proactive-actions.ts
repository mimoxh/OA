"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import type { CurrentUser } from "@/lib/auth/dal";
import { parseInput } from "@/lib/oa/validate";
import {
  createProactiveTask,
  deleteProactiveTask,
  loadProactiveAgentByBot,
  loadProactiveView,
  saveProactiveConfig,
  sendProactiveMessage,
  setProactiveTaskEnabled,
  updateProactiveTask,
  type ProactiveConfigInput,
  type ProactiveSendInput,
  type ProactiveTaskInput,
} from "@/lib/ai/agent-proactive";
import { runProactiveTaskNow } from "@/lib/ai/agent-proactive-scheduler";
import { canManageSharedAi, canUseAi } from "@/lib/ai/visibility";

/**
 * 内置 AI 助手主动推送（设置页对话框与聊天页快捷入口共用）。
 * 细粒度权限在 lib/ai/agent-proactive 中判断：共享助手的开关 / 白名单 / 共享任务需 settings:ai，私有助手仅创建者；
 * 有 ai:use 且能看到助手的成员只能管理自己的个人提醒。
 */
const id = z.string().min(1);

function requireAi(user: CurrentUser) {
  if (!canUseAi(user) && !canManageSharedAi(user)) throw new Error("没有权限执行该操作");
}

function revalidate() {
  revalidatePath("/settings/ai");
}

export async function getProactiveViewAction(agentId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    return loadProactiveView(db, user, parseInput(id, agentId));
  });
}

/** 聊天页入口：按机器人账号找到助手（Hermes 助手返回 null） */
export async function getProactiveViewByBotAction(botUserId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const agent = await loadProactiveAgentByBot(db, parseInput(id, botUserId));
    if (!agent || agent.provider.kind === "HERMES") return null;
    return loadProactiveView(db, user, agent.id);
  });
}

export async function saveProactiveConfigAction(agentId: string, input: ProactiveConfigInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    // 保存时可能把助手拉进白名单群：runAction 的实时缓冲在写库完成后再下发群消息与会话刷新事件
    const r = await saveProactiveConfig(db, user, parseInput(id, agentId), input);
    revalidate();
    return r;
  });
}

export async function sendProactiveMessageAction(agentId: string, input: ProactiveSendInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    return sendProactiveMessage(db, user, parseInput(id, agentId), input);
  });
}

export async function createProactiveTaskAction(agentId: string, input: ProactiveTaskInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await createProactiveTask(db, user, parseInput(id, agentId), input);
    revalidate();
    return r;
  });
}

export async function updateProactiveTaskAction(taskId: string, input: ProactiveTaskInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await updateProactiveTask(db, user, parseInput(id, taskId), input);
    revalidate();
    return r;
  });
}

export async function setProactiveTaskEnabledAction(taskId: string, enabled: boolean) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await setProactiveTaskEnabled(db, user, parseInput(id, taskId), parseInput(z.boolean(), enabled));
    revalidate();
    return r;
  });
}

export async function deleteProactiveTaskAction(taskId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    await deleteProactiveTask(db, user, parseInput(id, taskId));
    revalidate();
    return { ok: true };
  });
}

/** 立即执行一次：不改变下一次计划时间，结果写回任务的「上次结果」 */
export async function runProactiveTaskNowAction(taskId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await runProactiveTaskNow(db, user, parseInput(id, taskId));
    revalidate();
    return r;
  });
}
