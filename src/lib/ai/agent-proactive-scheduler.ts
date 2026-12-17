/**
 * 内置 AI 助手主动推送的定时调度：由实时服务（server/realtime.ts）每 15 秒轮询一次，也供「立即执行一次」与单元测试调用。
 * - 抢占：updateMany 以「enabled + nextRunAt 未变 + 未加锁或锁已过期」为条件写 lockedUntil，多进程 / 多实例只有一方成功；
 * - 停机恢复不补发：计划时间已过去超过 PROACTIVE_MISS_GRACE_MS 的任务记为 MISSED 并跳到下一个未来时间点；
 *   宽限期内的只执行一次，下一次按计划对齐到未来；
 * - 同一任务同一计划时间的投递带 dedupKey，即使锁过期被重复抢占也不会发两条；
 * - 生成内容以任务所有人的实时权限运行助手：只读工具照常可用；助手启用的 Unified Action Gateway 写动作（含 propose_action_plan）
 *   在无人值守上下文（source = schedule）中一律只生成待拍板卡片（单步卡 / 复合计划卡），发到任务所有人与助手的私聊并汇聚到
 *   「AI 协作中心」，由所有人本人确认后才执行，绝不在后台静默修改业务数据；另有受限的跟进提醒工具。
 */
import type { AiAgentProactiveTask } from "@/generated/prisma/client";
import { PushDenied, type PushTarget } from "@/lib/bots/push";
import { composePushText } from "@/lib/bots/push-shared";
import { db, type DbClient } from "@/lib/db";
import { AiServiceError, streamChatCompletion, type AiChatMessage, type AiToolSpec } from "./client";
import { agentEndpoint, effectiveModel } from "./runtime";
import { isAiWriteTool, isBuiltinOnlyTool, parseStringArray } from "./shared";
import { aiActionMeta, isAiActionName } from "./actions/catalog";
import { ensureDirectChat } from "./hermes-chat";
import { executeToolCall, loadToolContext, MAX_TOOL_ROUNDS, toolSpecsFor } from "./tools";
import type { AiActor } from "./admin";
import {
  auditProactive,
  confirmedTaskTarget,
  deliverProactive,
  deniedAction,
  loadConfig,
  loadProactiveAgent,
  proactiveTaskSpec,
  requireAgentReady,
  requireEditableTask,
  requireTaskOwner,
  selfTarget,
  whitelistTarget,
  type ProactiveAgent,
} from "./agent-proactive";
import {
  formatZoned,
  isNoPushReply,
  nextRunAfter,
  PROACTIVE_FOLLOWUP_MAX_DEPTH,
  PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES,
  PROACTIVE_LOCK_MS,
  PROACTIVE_MISS_GRACE_MS,
  PROACTIVE_NO_PUSH,
  PROACTIVE_POLL_MS,
  PROACTIVE_RUN_TIMEOUT_MS,
  type ProactiveRunStatus,
} from "./agent-proactive-shared";

type Client = typeof db;
type Task = AiAgentProactiveTask;

export type ProactiveRunOutcome = {
  taskId: string;
  status: ProactiveRunStatus;
  error: string | null;
  messageId: string | null;
  conversationId: string | null;
  deduplicated?: boolean;
};

const ERROR_MAX = 300;
const DUE_BATCH = 20;

const clipError = (s: string) => (s.length > ERROR_MAX ? s.slice(0, ERROR_MAX - 1) + "…" : s);
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const kindText = (t: Pick<Task, "targetKind">) => (t.targetKind === "SELF" ? "个人提醒" : "共享任务");

// ── 生成 ──

const FOLLOWUP_TOOL = "schedule_followup_reminder";

/** 定时任务可调用的工具：只读工具（旧工具 + 网关 L0 动作）、网关写动作（只生成待拍板卡）；内置专属工具与旧的起草类写工具不提供 */
export function scheduledToolNames(enabledTools: readonly string[], followUp: boolean): string[] {
  const picked = enabledTools.filter((n) => !isBuiltinOnlyTool(n) && (!isAiWriteTool(n) || isAiActionName(n)));
  return [...picked, ...(followUp ? [FOLLOWUP_TOOL] : [])];
}

const isGatewayWrite = (n: string) => isAiActionName(n) && aiActionMeta(n)?.access === "write";

function scheduledSystemPrompt(agent: ProactiveAgent, task: Task, ownerName: string, target: PushTarget, now: Date, toolNames: readonly string[]): string {
  const hasTools = toolNames.some((n) => n !== FOLLOWUP_TOOL);
  const writes = toolNames.some(isGatewayWrite);
  const base = agent.systemPrompt?.trim() || `你是「${agent.botUser.name}」，内置在企业 OA 办公系统中的 AI 助手。请使用简体中文，回答准确、简洁；不确定时直接说明。`;
  const lines = [
    base,
    "",
    `这是一次定时任务「${task.name}」，由 ${ownerName} 设置；当前时间（${task.timezone}）：${formatZoned(now, task.timezone)}。`,
    `你的回复会以你的身份直接发送到「${target.label.replace(/^(私聊|群聊)：/, "")}」${target.kind === "group" ? "群聊" : "私聊"}，请直接给出要发送的正文，不要寒暄或解释你在执行任务。`,
  ];
  if (hasTools) lines.push("你可以调用只读工具查询 OA 数据，工具只返回任务设置人有权查看的数据，请以工具结果为准，不要编造。");
  if (writes) {
    lines.push(
      `这是无人值守的后台巡检：你可以调用写操作工具（多步需求用 propose_action_plan）提出修改建议，但任何写操作都不会被直接执行，` +
        `只会生成待拍板卡片，发到 ${ownerName} 与你的私聊并汇聚到「AI 协作中心」，由 ${ownerName} 本人确认后才执行。` +
        "请在回复中简要列出你提出了哪些待拍板建议，不要声称已经修改了数据。",
    );
  }
  if (toolNames.includes(FOLLOWUP_TOOL)) {
    lines.push(
      writes
        ? `${FOLLOWUP_TOOL} 可创建 1 条至少 ${PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES} 分钟后的一次性跟进提醒（发到同一目标）；只在确有需要稍后再次跟进时使用，不要为了重复本任务而创建。`
        : `除 ${FOLLOWUP_TOOL}（本次最多 1 条、至少 ${PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES} 分钟后的一次性跟进提醒，发到同一目标）外不能执行任何写操作；只在确有需要稍后再次跟进时使用，不要为了重复本任务而创建。`,
    );
  } else if (!writes) {
    lines.push("本次不能执行任何写操作。");
  }
  if (task.skipIfEmpty) lines.push(`如果没有需要发送的内容，只回复 ${PROACTIVE_NO_PUSH}（不要附加其他文字），本次将不发送消息。`);
  return lines.join("\n");
}

/** 以任务所有人的权限运行助手（非流式、总时长 60 秒）；写动作只生成待拍板卡片（见 ./actions/gateway 的无人值守铁律） */
async function generateContent(client: DbClient, agent: ProactiveAgent, task: Task, owner: { id: string; name: string }, target: PushTarget, now: Date): Promise<string> {
  const model = effectiveModel(agent, agent.provider, null);
  if (!model) throw new AiServiceError("该模型服务没有可用模型，请在 AI 设置中拉取或填写模型列表");
  const cfg = agentEndpoint(agent);
  // 跟进提醒工具不受「内置工具」勾选影响；跟进链到达深度上限后不再提供
  const allowed = scheduledToolNames(parseStringArray(agent.enabledTools), task.followUpDepth < PROACTIVE_FOLLOWUP_MAX_DEPTH);
  const toolCtx = allowed.length ? await loadToolContext(client, owner.id) : null;
  if (toolCtx) {
    toolCtx.now = now;
    toolCtx.proactiveRun = { taskId: task.id, created: 0, name: task.name };
    toolCtx.source = "schedule";
    toolCtx.agentId = agent.id;
    // 待拍板卡片只发到所有人本人与助手的私聊（发到群 / 同事的共享任务也一样），不把所有人数据范围内的变更详情暴露给其他人
    if (allowed.some(isGatewayWrite)) {
      const dm = await ensureDirectChat(client, owner.id, agent.botUserId);
      toolCtx.chat = { conversationId: dm.conversationId, botUserId: agent.botUserId, replyToId: null, threadRootId: null };
    }
  }
  const tools: AiToolSpec[] = toolCtx ? toolSpecsFor(allowed, toolCtx) : [];
  const messages: AiChatMessage[] = [
    { role: "system", content: scheduledSystemPrompt(agent, task, owner.name, target, now, tools.map((t) => t.function.name)) },
    { role: "user", content: task.prompt },
  ];
  const deadline = Date.now() + PROACTIVE_RUN_TIMEOUT_MS;
  const signal = AbortSignal.timeout(PROACTIVE_RUN_TIMEOUT_MS);
  let content = "";
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const offerTools = tools.length > 0 && round < MAX_TOOL_ROUNDS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AiServiceError(`生成超时（超过 ${PROACTIVE_RUN_TIMEOUT_MS / 1000} 秒）`);
    const res = await streamChatCompletion(cfg, { model, messages, tools: offerTools ? tools : undefined, temperature: agent.temperature, signal, timeoutMs: remaining });
    if (!res.toolCalls.length || !offerTools || !toolCtx) {
      content = res.content;
      break;
    }
    messages.push({ role: "assistant", content: res.content || null, tool_calls: res.toolCalls });
    for (const call of res.toolCalls) {
      const outcome = await executeToolCall(call, allowed, toolCtx);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(outcome.result).slice(0, 12000) });
    }
    if (signal.aborted) throw new AiServiceError(`生成超时（超过 ${PROACTIVE_RUN_TIMEOUT_MS / 1000} 秒）`);
  }
  return content.trim();
}

// ── 执行一次（不改动定时字段） ──

async function resolveTarget(client: DbClient, agent: ProactiveAgent, task: Task, owner: Awaited<ReturnType<typeof requireTaskOwner>>) {
  const config = await loadConfig(client, agent.id);
  if (task.targetKind === "SELF") return { config, target: await selfTarget(client, agent, config, owner) };
  if (task.ownerConfirmed && task.targetRefId) return { config, target: await confirmedTaskTarget(client, agent, owner, task.targetKind as "DM" | "GROUP", task.targetRefId) };
  const row = config?.targets.find((t) => t.kind === task.targetKind && t.refId === task.targetRefId);
  if (!row) throw new PushDenied("目标已不在该助手的主动推送白名单中");
  return { config, target: await whitelistTarget(client, agent, config, row) };
}

/** 每次执行都重新校验助手、模型服务、任务所有人与目标；拒绝写审计（不含提示词与密钥） */
export async function executeProactiveTask(client: Client, task: Task, now: Date, dedupKey: string): Promise<ProactiveRunOutcome> {
  const base = { taskId: task.id, messageId: null, conversationId: null };
  const agent = await loadProactiveAgent(client, task.agentId);
  try {
    if (!agent) throw new PushDenied("助手不存在或已删除", "disabled");
    await requireAgentReady(client, agent);
    const owner = await requireTaskOwner(client, agent, task.ownerId, task.targetKind !== "SELF" && !task.ownerConfirmed);
    const { config, target } = await resolveTarget(client, agent, task, owner);
    let body: string;
    if (task.mode === "TEXT") {
      body = task.prompt.trim();
    } else {
      body = await generateContent(client, agent, task, owner, target, now);
      if (isNoPushReply(body)) return { ...base, status: "SKIPPED", error: null };
      if (!body) return { ...base, status: "FAILED", error: "模型没有返回内容" };
    }
    const out = await deliverProactive(
      client,
      { agent, target, text: composePushText(body, task.title), source: "task", taskId: task.id, dedupKey, limits: config },
      new Date(),
    );
    return { taskId: task.id, status: "SENT", error: null, messageId: out.messageId, conversationId: out.conversationId, deduplicated: out.deduplicated };
  } catch (e) {
    if (e instanceof PushDenied) {
      await auditProactive(client, task.agentId, deniedAction(e), `助手 ${agent?.botUser.name ?? task.agentId}：${kindText(task)}「${task.name}」未发送：${e.message}`, task.ownerId);
      return { ...base, status: "DENIED", error: clipError(e.message) };
    }
    if (!(e instanceof AiServiceError)) console.error("[ai-proactive] 任务执行失败", task.id, errorMessage(e));
    return { ...base, status: "FAILED", error: clipError(e instanceof AiServiceError ? e.message : `执行失败：${errorMessage(e)}`) };
  }
}

function resultData(outcome: ProactiveRunOutcome, now: Date) {
  return {
    lastRunAt: now,
    lastStatus: outcome.status,
    lastError: outcome.error,
    ...(outcome.messageId ? { lastMessageId: outcome.messageId, lastConversationId: outcome.conversationId } : {}),
  };
}

// ── 调度 ──

const lockFree = (now: Date) => [{ lockedUntil: null }, { lockedUntil: { lt: now } }];

/** 抢占一条到期任务：成功返回抢占后的行（含新的 updatedAt，用于检测执行期间是否被修改） */
async function claim(client: Client, task: Task, now: Date): Promise<Task | null> {
  const { count } = await client.aiAgentProactiveTask.updateMany({
    where: { id: task.id, enabled: true, nextRunAt: task.nextRunAt, OR: lockFree(now) },
    data: { lockedUntil: new Date(now.getTime() + PROACTIVE_LOCK_MS) },
  });
  if (!count) return null;
  return client.aiAgentProactiveTask.findUnique({ where: { id: task.id } });
}

/** 写回执行结果；执行期间任务被修改（updatedAt 变化）时只记录结果，不覆盖新的定时设置 */
async function finish(client: Client, claimed: Task, schedule: { enabled: boolean; nextRunAt: Date | null }, result: Record<string, unknown>, ran: boolean) {
  const { count } = await client.aiAgentProactiveTask.updateMany({
    where: { id: claimed.id, updatedAt: claimed.updatedAt },
    data: { ...result, ...schedule, lockedUntil: null, ...(ran ? { runCount: { increment: 1 } } : {}) },
  });
  if (count) return;
  await client.aiAgentProactiveTask.updateMany({
    where: { id: claimed.id },
    data: { ...result, lockedUntil: null, ...(ran ? { runCount: { increment: 1 } } : {}) },
  });
}

function scheduleAfterRun(task: Task, slot: Date, now: Date) {
  if (task.scheduleKind === "ONCE") return { enabled: false, nextRunAt: null };
  const next = nextRunAfter(proactiveTaskSpec(task), now, task.scheduleKind === "INTERVAL" ? slot : null);
  return { enabled: !!next, nextRunAt: next };
}

async function runClaimed(client: Client, claimed: Task, now: Date): Promise<ProactiveRunOutcome> {
  const slot = claimed.nextRunAt ?? now;
  if (now.getTime() - slot.getTime() > PROACTIVE_MISS_GRACE_MS) {
    const outcome: ProactiveRunOutcome = {
      taskId: claimed.id,
      status: "MISSED",
      error: `计划时间 ${formatZoned(slot, claimed.timezone)} 时服务未运行，已跳过${claimed.scheduleKind === "ONCE" ? "" : "并顺延到下一次"}`,
      messageId: null,
      conversationId: null,
    };
    await finish(client, claimed, scheduleAfterRun(claimed, slot, now), resultData(outcome, now), false);
    return outcome;
  }
  const outcome = await executeProactiveTask(client, claimed, now, `task:${claimed.id}:${slot.toISOString()}`);
  const done = new Date(Math.max(now.getTime(), Date.now()));
  // 助手已被删除（如所属模型服务被删）：停用任务，不再每次轮询都拒绝一遍
  const gone = outcome.status === "DENIED" && !(await client.aiAgent.findUnique({ where: { id: claimed.agentId }, select: { id: true } }));
  await finish(client, claimed, gone ? { enabled: false, nextRunAt: null } : scheduleAfterRun(claimed, slot, done), resultData(outcome, done), true);
  return outcome;
}

/** 执行所有到期任务（串行，每轮最多 DUE_BATCH 条，剩余的下一轮继续） */
export async function runDueProactiveTasks(client: Client = db, now = new Date()): Promise<ProactiveRunOutcome[]> {
  const due = await client.aiAgentProactiveTask.findMany({
    where: { enabled: true, nextRunAt: { lte: now }, OR: lockFree(now) },
    orderBy: { nextRunAt: "asc" },
    take: DUE_BATCH,
  });
  const results: ProactiveRunOutcome[] = [];
  for (const task of due) {
    const claimed = await claim(client, task, now);
    if (!claimed) continue;
    try {
      results.push(await runClaimed(client, claimed, now));
    } catch (e) {
      console.error("[ai-proactive] 调度任务失败", task.id, errorMessage(e));
      await client.aiAgentProactiveTask.updateMany({ where: { id: task.id }, data: { lockedUntil: null } }).catch(() => undefined);
    }
  }
  return results;
}

/** 「立即执行一次」：与定时执行互斥（同一把锁），不改变下一次计划时间 */
export async function runProactiveTaskNow(client: Client, actor: AiActor, taskId: string, now = new Date()): Promise<ProactiveRunOutcome> {
  const { task } = await requireEditableTask(client, actor, taskId);
  const { count } = await client.aiAgentProactiveTask.updateMany({
    where: { id: task.id, OR: lockFree(now) },
    data: { lockedUntil: new Date(now.getTime() + PROACTIVE_LOCK_MS) },
  });
  if (!count) throw new Error("该任务正在执行，请稍后再试");
  try {
    const outcome = await executeProactiveTask(client, task, now, `manual:${task.id}:${now.getTime()}`);
    await client.aiAgentProactiveTask.update({ where: { id: task.id }, data: { ...resultData(outcome, new Date()), lockedUntil: null, runCount: { increment: 1 } } });
    return outcome;
  } catch (e) {
    await client.aiAgentProactiveTask.updateMany({ where: { id: task.id }, data: { lockedUntil: null } }).catch(() => undefined);
    throw e;
  }
}

/** 启动轮询；返回停止函数。同一进程内上一轮未结束时跳过本轮 */
export function startProactiveScheduler(opts: { client?: Client; intervalMs?: number; log?: (...args: unknown[]) => void } = {}): () => void {
  const client = opts.client ?? db;
  const log = opts.log ?? console.log;
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const results = await runDueProactiveTasks(client, new Date());
      const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
      if (results.length) log(`[ai-proactive] 执行 ${results.length} 个到期任务`, counts);
    } catch (e) {
      console.error("[ai-proactive] 轮询失败", errorMessage(e));
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? PROACTIVE_POLL_MS);
  timer.unref();
  const first = setTimeout(() => void tick(), 3_000);
  first.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(first);
  };
}
