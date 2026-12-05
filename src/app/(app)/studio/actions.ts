"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { resetTrustPolicies, setTrustPolicy } from "@/lib/ai/actions/trust";
import { TRUST_MAX_PER_MINUTE, TRUST_MIN_PER_MINUTE } from "@/lib/ai/actions/trust-shared";
import { createProactiveTask, deleteProactiveTask, setProactiveTaskEnabled } from "@/lib/ai/agent-proactive";
import { runProactiveTaskNow } from "@/lib/ai/agent-proactive-scheduler";
import { PROACTIVE_MIN_INTERVAL_MINUTES, PROACTIVE_NAME_MAX, PROACTIVE_PROMPT_MAX, PROACTIVE_SCHEDULE_KINDS } from "@/lib/ai/agent-proactive-shared";
import { countProduced } from "@/lib/ai/studio/center";
import { inspectionTemplate } from "@/lib/ai/studio/center-shared";

/**
 * AI 协作中心（/studio）：个人信任策略与本人定时巡检。所有操作都只作用于登录本人（userId 来自会话），
 * 巡检任务另外要求是本人名下的任务（不在这里代管他人的共享任务，共享任务请到「设置 → AI 助手」）。
 */
const id = z.string().min(1).max(100);

function revalidate() {
  revalidatePath("/studio");
}

const trustSchema = z.object({
  actionName: z.string().min(1).max(80),
  autoApprove: z.boolean(),
  maxPerMinute: z.number().int().min(TRUST_MIN_PER_MINUTE, `每分钟至少 ${TRUST_MIN_PER_MINUTE} 次`).max(TRUST_MAX_PER_MINUTE, `每分钟最多 ${TRUST_MAX_PER_MINUTE} 次`).nullable().optional(),
});

/** 开启 / 关闭某个 L2 动作的交互态免确认（或调整每分钟上限）；L3 动作服务端拒绝 */
export async function setTrustPolicyAction(input: z.input<typeof trustSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(trustSchema, input);
    const r = await setTrustPolicy(db, user.id, v);
    revalidate();
    return r;
  });
}

/** 一键全部恢复默认待确认 */
export async function resetTrustPoliciesAction() {
  return runAction("ai:use", async (user) => {
    const n = await resetTrustPolicies(db, user.id);
    revalidate();
    return { count: n };
  });
}

async function requireOwnTask(userId: string, taskId: string) {
  const task = await db.aiAgentProactiveTask.findUnique({ where: { id: taskId }, select: { id: true, ownerId: true } });
  if (!task || task.ownerId !== userId) throw new Error("任务不存在或无权访问");
  return task;
}

const templateSchema = z.object({ agentId: id, template: z.string().min(1).max(40) });

/** 一键套用巡检模板：以本人身份新建「与我的私聊」定时任务（PROMPT），写操作只生成待拍板卡 */
export async function applyInspectionTemplateAction(input: z.input<typeof templateSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(templateSchema, input);
    const t = inspectionTemplate(v.template);
    if (!t) throw new Error("巡检模板不存在");
    const task = await createProactiveTask(
      db,
      user,
      v.agentId,
      { name: t.name, scheduleKind: t.scheduleKind, timeOfDay: t.timeOfDay, weekdays: t.weekdays, mode: "PROMPT", prompt: t.prompt, targetKind: "SELF", enabled: true },
      new Date(),
      "AI 协作中心套用模板",
    );
    revalidate();
    return task;
  });
}

const createSchema = z.object({
  agentId: id,
  name: z.string().trim().min(1, "请填写任务名称").max(PROACTIVE_NAME_MAX),
  scheduleKind: z.enum(PROACTIVE_SCHEDULE_KINDS),
  runAt: z.string().trim().max(40).nullable().optional(),
  timeOfDay: z.string().trim().max(5).nullable().optional(),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  intervalMinutes: z.number().int().min(PROACTIVE_MIN_INTERVAL_MINUTES).nullable().optional(),
  prompt: z.string().trim().min(1, "请填写巡检要做什么").max(PROACTIVE_PROMPT_MAX),
  skipIfEmpty: z.boolean().optional(),
});

/** 新建本人的定时巡检 / 提醒（发到与助手的私聊） */
export async function createInspectionAction(input: z.input<typeof createSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(createSchema, input);
    const task = await createProactiveTask(
      db,
      user,
      v.agentId,
      {
        name: v.name,
        scheduleKind: v.scheduleKind,
        runAt: v.scheduleKind === "ONCE" ? (v.runAt ?? null) : null,
        timeOfDay: v.scheduleKind === "DAILY" || v.scheduleKind === "WEEKLY" ? (v.timeOfDay ?? null) : null,
        weekdays: v.scheduleKind === "WEEKLY" ? (v.weekdays ?? []) : [],
        intervalMinutes: v.scheduleKind === "INTERVAL" ? (v.intervalMinutes ?? null) : null,
        mode: "PROMPT",
        prompt: v.prompt,
        targetKind: "SELF",
        skipIfEmpty: !!v.skipIfEmpty,
        enabled: true,
      },
      new Date(),
      "AI 协作中心",
    );
    revalidate();
    return task;
  });
}

const enabledSchema = z.object({ taskId: id, enabled: z.boolean() });

export async function setInspectionEnabledAction(input: z.input<typeof enabledSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(enabledSchema, input);
    await requireOwnTask(user.id, v.taskId);
    const r = await setProactiveTaskEnabled(db, user, v.taskId, v.enabled);
    revalidate();
    return r;
  });
}

const taskSchema = z.object({ taskId: id });

export async function deleteInspectionAction(input: z.input<typeof taskSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(taskSchema, input);
    await requireOwnTask(user.id, v.taskId);
    await deleteProactiveTask(db, user, v.taskId);
    revalidate();
    return { ok: true };
  });
}

/** 立即试跑一次：与定时执行互斥，不改变下一次计划时间；返回本次产出的待拍板卡数量（不会在后台直接修改业务数据） */
export async function runInspectionNowAction(input: z.input<typeof taskSchema>) {
  return runAction("ai:use", async (user) => {
    const v = parseInput(taskSchema, input);
    await requireOwnTask(user.id, v.taskId);
    const since = new Date();
    const outcome = await runProactiveTaskNow(db, user, v.taskId, since);
    const produced = await countProduced(db, user.id, v.taskId, since);
    revalidate();
    return { ...outcome, produced };
  });
}
