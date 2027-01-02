"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import type { CurrentUser } from "@/lib/auth/dal";
import { parseInput } from "@/lib/oa/validate";
import { createProactiveTask, deleteProactiveTask, loadProactiveView, saveProactiveConfig, sendProactiveMessage, setProactiveTaskEnabled, updateProactiveTask, type ProactiveConfigInput, type ProactiveSendInput, type ProactiveTaskInput } from "@/lib/ai/agent-proactive";
import { runProactiveTaskNow } from "@/lib/ai/agent-proactive-scheduler";
import { countProduced } from "@/lib/ai/studio/pending";
import { inspectionTemplate } from "@/lib/ai/studio/center-shared";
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
  revalidatePath("/settings/bots");
}

export async function getProactiveViewAction(agentId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    return loadProactiveView(db, user, parseInput(id, agentId));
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

/** 套用巡检模板：以本人身份新建发到本人私聊的定时任务，写操作只生成等本人确认的卡片 */
export async function applyInspectionTemplateAction(agentId: string, template: string) {
  return runAction("ai:use", async (user) => {
    const t = inspectionTemplate(parseInput(z.string().max(40), template));
    if (!t) throw new Error("巡检模板不存在");
    const { name, scheduleKind, timeOfDay, weekdays, prompt } = t;
    const r = await createProactiveTask(db, user, parseInput(id, agentId), { name, scheduleKind, timeOfDay, weekdays, mode: "PROMPT", prompt, targetKind: "SELF", enabled: true }, new Date(), "套用巡检模板");
    revalidate();
    return r;
  });
}

/** 立即执行一次：不改变下一次计划时间，结果写回任务的「上次结果」 */
export async function runProactiveTaskNowAction(taskId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const taskKey = parseInput(id, taskId);
    const since = new Date();
    const r = await runProactiveTaskNow(db, user, taskKey, since);
    revalidate();
    return { ...r, produced: await countProduced(db, user.id, taskKey, since) };
  });
}
