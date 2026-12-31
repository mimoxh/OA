/**
 * 多步复合执行计划（AiActionPlan）：propose_action_plan 一次提交 2~8 个有序写操作步骤，生成计划卡；
 * 提问人本人在卡片上勾选并批准后按序执行，每步执行前以批准人当前身份完整运行 prepare + guard。
 * - 提交时：静态可知的步骤先行 prepare（权限、数据范围、参数与 Diff 预览）；依赖前序产出的步骤做 Schema 与动作级权限预检；
 * - 步骤引用：{{$step.N.字段}} / $step[N].字段 只能引用排在前面的步骤、且只能是该动作声明的产出字段；
 * - L3 硬门禁：勾选的步骤中含 L3 动作时必须带卡片上的二次强确认（strong），驳回审批必须填写理由，执行到该步时再次校验；
 * - 中途失败：已完成步骤保留回执（L1 步骤 10 分钟内可撤销），计划记为 PARTIAL_FAILED，可重试剩余步骤或终止；
 * - 全过程写入 AuditLog（entityType = ai_plan；每步执行记录为 ai_draft）。
 */
import type { AiActionDraft, AiActionPlan } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { appendMessage, requireMember } from "@/lib/im/service";
import type { Card, CardPlanStep } from "@/lib/im/types";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { isUnattendedContext, loadToolContext, ToolDenied } from "../tools/context";
import { undoDeadline } from "./card";
import { AI_ACTION_DOMAINS, AI_PLAN_STEP_ACTIONS, aiActionMeta, type AiActionName } from "./catalog";
import { publishAiChanged, publishAiPending } from "./changed";
import { isBusinessError } from "./domains/common";
import { checkStepRefs, describeStepRefs, PLAN_STATUS_META, planArgLabel, planArgValue, resolveStepRefs, StepRefError, type PlanStatus, type PlanStepStatus } from "./plan-shared";
import { actionDef, actionParameters, parseActionInput } from "./registry";
import { isReadShortcut, RISK_MODE, type ActionContext, type ActionPreview, type ActionResult, type WriteActionDef, type WriteRisk } from "./types";

/** 批准 / 重试 / 终止时的业务错误：原因直接展示给用户 */
export class PlanError extends Error {}

/** 执行中的计划超过这个时间没有任何进展（进程重启等），允许重新执行剩余步骤 */
export const PLAN_STALE_MS = 5 * 60_000;

/** 依赖前序产出的步骤做 Schema 预检时代入的占位值 */
const REF_PROBE = "plan_step_ref";

export type PlanStep = {
  index: number;
  action: AiActionName;
  /** 原始参数（含 {{$step.N.字段}} 占位） */
  args: Record<string, unknown>;
  title: string | null;
  dependsOn: number[];
  /** 已知风险等级；依赖前序产出的动态步骤执行时才能判定（null） */
  risk: WriteRisk | null;
  /** 提交时是否已完整 prepare（静态步骤） */
  prepared: boolean;
  preview: ActionPreview | null;
  selected: boolean;
  status: PlanStepStatus;
  error?: string | null;
  draftId?: string | null;
  result?: ActionResult | null;
  /** 可被后续步骤引用的产出 */
  output?: Record<string, string | null> | null;
};

export type PlanInput = { title: string; summary?: string; steps: { action: AiActionName; args?: Record<string, unknown>; title?: string }[] };

export type PlanRunOptions = {
  /** 批准时勾选的步骤序号（从 0 开始）；不传为全部 */
  steps?: number[] | null;
  /** 卡片上的二次强确认：勾选步骤含 L3 时必须为 true */
  strong?: boolean;
  /** 审批决定类步骤：按步骤序号改选同意 / 驳回 */
  decisions?: Record<string, "approve" | "reject">;
  /** 审批意见 / 驳回理由：按步骤序号 */
  reasons?: Record<string, string>;
};

type Audit = {
  proposedAt: string;
  approvals: { at: string; kind: "approve" | "retry"; selected: number[]; strong: boolean }[];
  canceledAt?: string | null;
  /** 计划卡上的来源提示（定时巡检生成的计划） */
  notice?: string | null;
};

const label = (name: string) => aiActionMeta(name)?.label ?? name;
const where = (i: number, action: string) => `第 ${i + 1} 步（${label(action)}）`;

function parse<T>(json: string | null | undefined, fallback: T): T {
  try {
    return json ? (JSON.parse(json) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const planSteps = (plan: Pick<AiActionPlan, "steps">): PlanStep[] => parse<PlanStep[]>(plan.steps, []);

const isL3 = (s: PlanStep) => s.risk === "L3" || aiActionMeta(s.action)?.risk === "L3";

const known = (e: unknown) => (e instanceof PlanError || isBusinessError(e) ? (e as Error).message : null);

/** 该动作在 Agent 的启用列表中（或启用了它取代的旧工具） */
function enabledFor(name: AiActionName, enabled: readonly string[]): boolean {
  return enabled.includes(name) || (aiActionMeta(name)?.legacyAliases ?? []).some((a) => enabled.includes(a));
}

function prefixDenied(prefix: string, e: unknown): never {
  if (e instanceof ToolDenied || e instanceof StepRefError) throw new ToolDenied(`${prefix}：${e.message}`);
  if (isBusinessError(e)) throw new ToolDenied(`${prefix}：${e.message}`);
  throw e;
}

// ── 提交计划 ──

/** propose_action_plan：校验并预检全部步骤，在会话中发出计划卡（不执行任何步骤） */
export async function proposeActionPlan(ctx: ActionContext, input: PlanInput): Promise<unknown> {
  if (ctx.source === "workflow") throw new ToolDenied("工作流不能提交复合计划：请在画布上编排步骤");
  const chat = ctx.chat;
  if (!chat) throw new ToolDenied("只能在聊天中提交复合计划（需要在会话中生成计划卡）");
  const actions = input.steps.map((s) => s.action);
  const steps: PlanStep[] = [];
  for (const [i, s] of input.steps.entries()) {
    const at = where(i, s.action);
    const def = actionDef(s.action);
    if (!def || def.access !== "write" || !AI_PLAN_STEP_ACTIONS.includes(def.name)) throw new ToolDenied(`${at}：计划只能编排写操作，且不能操作工作流`);
    if (ctx.enabledTools && !enabledFor(s.action, ctx.enabledTools)) throw new ToolDenied(`${at}：该助手没有启用这个动作`);
    let args = s.args ?? {};
    let deps: number[] = [];
    try {
      deps = checkStepRefs(i, args, actions);
      def.guard(ctx);
    } catch (e) {
      prefixDenied(at, e);
    }
    if (!def.available(ctx)) throw new ToolDenied(`${at}：当前用户不能使用该动作（缺少权限或应用已停用）`);
    if (def.stash) {
      try {
        args = await def.stash(ctx, parseActionInput(def, args));
      } catch (e) {
        prefixDenied(at, e);
      }
    }
    const staticRisk = aiActionMeta(s.action)?.risk;
    const base = { index: i, action: s.action, args, title: s.title?.trim() || null, dependsOn: deps, selected: true, status: "pending" as const };
    if (deps.length) {
      // 依赖前序步骤的产出：先代入占位值做参数 Schema 校验，执行到该步时再完整 prepare + guard
      try {
        parseActionInput(def, resolveStepRefs(args, () => REF_PROBE) as Record<string, unknown>);
      } catch (e) {
        prefixDenied(at, e);
      }
      steps.push({ ...base, risk: staticRisk === "L1" || staticRisk === "L2" || staticRisk === "L3" ? staticRisk : null, prepared: false, preview: null });
      continue;
    }
    let prepared: Awaited<ReturnType<WriteActionDef["prepare"]>>;
    try {
      prepared = await def.prepare(ctx, parseActionInput(def, args));
    } catch (e) {
      prefixDenied(at, e);
    }
    if (isReadShortcut(prepared)) throw new ToolDenied(`${at}：这是查询操作，请先单独调用查询，再把写操作放进计划`);
    const risk: WriteRisk = staticRisk === "L3" || prepared.risk === "L3" ? "L3" : prepared.risk === "L1" ? "L1" : "L2";
    steps.push({ ...base, risk, prepared: true, preview: prepared.preview });
  }
  const client = ctx.client as typeof Db;
  const now = new Date();
  const title = input.title.trim();
  const hasL3 = steps.some(isL3);
  const run = ctx.proactiveRun;
  const notice = isUnattendedContext(ctx) ? `⏰ 来自定时巡检${run?.name ? `「${run.name}」` : ""}：后台巡检只生成计划，不会自动执行，需你批准后才按序执行` : null;
  const auditJson: Audit = { proposedAt: now.toISOString(), approvals: [], ...(notice ? { notice } : {}) };
  const { result: plan, flush } = await withRealtimeBuffer(() =>
    client.$transaction(async (tx) => {
      await requireMember(tx, chat.conversationId, chat.botUserId);
      const created = await tx.aiActionPlan.create({
        data: {
          title,
          summary: input.summary?.trim() || null,
          steps: JSON.stringify(steps),
          source: ctx.source ?? "im",
          agentId: ctx.agentId ?? null,
          reminderId: run?.taskId ?? null,
          userId: ctx.user.id,
          conversationId: chat.conversationId,
          botUserId: chat.botUserId,
          auditJson: JSON.stringify(auditJson),
        },
      });
      await audit(tx, {
        entityType: "ai_plan",
        entityId: created.id,
        action: "proposed",
        detail: `复合计划「${title}」（${steps.length} 步${hasL3 ? "，含 L3 高风险步骤" : ""}${notice ? "，定时巡检生成" : ""}）`,
        userId: ctx.user.id,
      });
      const card = buildPlanCard(created, [], ctx.user.name);
      const { message } = await appendMessage(tx, {
        conversationId: chat.conversationId,
        senderId: chat.botUserId,
        type: "CARD",
        content: card,
        text: planCardText(card),
        replyToId: chat.replyToId,
        threadRootId: chat.threadRootId,
        silentPush: true,
      });
      return tx.aiActionPlan.update({ where: { id: created.id }, data: { messageId: message.id } });
    }),
  );
  await flush();
  await publishAiPending(ctx.user.id);
  return {
    status: "pending_confirmation",
    planId: plan.id,
    title,
    steps: steps.map((s) => ({ step: s.index, action: s.action, risk: s.risk ?? "执行时判定", title: s.title ?? s.preview?.title ?? label(s.action), dependsOn: s.dependsOn })),
    note:
      "已在会话中发出复合计划卡。只有用户本人在卡片上勾选并点击「批准并按序执行」后才会逐步执行" +
      (hasL3 ? "（含高风险步骤，需用户二次强确认）" : "") +
      "；请简短说明计划内容并提醒用户核对，不要声称已经完成，也不要再逐个调用这些写动作。",
  };
}

// ── 批准 / 执行 ──

async function requireOwnPlan(client: DbClient, planId: string, actorId: string) {
  const plan = await client.aiActionPlan.findUnique({ where: { id: planId } });
  if (!plan) throw new PlanError("计划不存在");
  if (plan.userId !== actorId) throw new PlanError("只有计划发起人本人可以批准、重试或终止");
  return plan;
}

/** L3 硬门禁：勾选且待执行的步骤中有 L3 动作时必须二次强确认；驳回审批必须填写理由 */
function gate(steps: PlanStep[], opts: PlanRunOptions) {
  const todo = steps.filter((s) => s.selected && (s.status === "pending" || s.status === "failed"));
  if (!todo.length) throw new PlanError("请至少勾选一个要执行的步骤");
  const l3 = todo.filter(isL3);
  if (l3.length && opts.strong !== true) {
    throw new PlanError(`计划包含高风险步骤（第 ${l3.map((s) => s.index + 1).join("、")} 步），需要在计划卡上勾选二次强确认后才能执行`);
  }
  for (const s of l3) {
    if (s.action !== "oa_decide_approval") continue;
    const decision = opts.decisions?.[String(s.index)] ?? (s.args.decision === "reject" ? "reject" : "approve");
    const reason = opts.reasons?.[String(s.index)]?.trim() || (typeof s.args.comment === "string" ? s.args.comment.trim() : "");
    if (decision === "reject" && !reason) throw new PlanError(`第 ${s.index + 1} 步驳回审批必须填写理由`);
  }
}

async function savePlan(client: DbClient, planId: string, data: Partial<Pick<AiActionPlan, "status" | "currentStep" | "error" | "finishedAt" | "auditJson">> & { steps?: PlanStep[] }) {
  const { steps, ...rest } = data;
  return client.aiActionPlan.update({ where: { id: planId }, data: { ...rest, ...(steps ? { steps: JSON.stringify(steps) } : {}) } });
}

/** 批准并按序执行：仅发起人本人；勾选的步骤依赖了未勾选步骤时自动跳过 */
export async function approveActionPlan(dbClient: DbClient, planId: string, actorId: string, opts: PlanRunOptions = {}): Promise<AiActionPlan> {
  const client = dbClient as typeof Db;
  const plan = await requireOwnPlan(client, planId, actorId);
  if (plan.status !== "PENDING") throw new PlanError("该计划已处理");
  const steps = planSteps(plan);
  const picked = new Set(opts.steps ?? steps.map((s) => s.index));
  for (const s of steps) s.selected = picked.has(s.index);
  for (const s of steps) {
    const missing = s.dependsOn.find((d) => !steps[d]?.selected);
    if (s.selected && missing !== undefined) {
      s.selected = false;
      s.error = `依赖的第 ${missing + 1} 步未勾选`;
    }
  }
  gate(steps, opts);
  const auditJson = parse<Audit>(plan.auditJson, { proposedAt: plan.createdAt.toISOString(), approvals: [] });
  const selected = steps.filter((s) => s.selected).map((s) => s.index);
  auditJson.approvals.push({ at: new Date().toISOString(), kind: "approve", selected, strong: opts.strong === true });
  // 先占位再执行：并发重复批准只有一个能成功
  const claimed = await client.aiActionPlan.updateMany({
    where: { id: plan.id, userId: actorId, status: "PENDING" },
    data: { status: "RUNNING", approvedAt: new Date(), steps: JSON.stringify(steps), auditJson: JSON.stringify(auditJson), error: null },
  });
  if (!claimed.count) throw new PlanError("该计划已处理");
  await audit(client, {
    entityType: "ai_plan",
    entityId: plan.id,
    action: "approved",
    detail: `批准复合计划「${plan.title}」：执行第 ${selected.map((i) => i + 1).join("、")} 步${opts.strong ? "（已二次强确认）" : ""}`,
    userId: actorId,
  });
  return runPlan(client, plan.id, actorId, opts);
}

/** 重试剩余步骤：只用于中途失败（或执行中断超过 5 分钟）的计划，从失败的那一步继续；已完成的步骤不会重复执行 */
export async function retryActionPlan(dbClient: DbClient, planId: string, actorId: string, opts: PlanRunOptions = {}, now = new Date()): Promise<AiActionPlan> {
  const client = dbClient as typeof Db;
  const plan = await requireOwnPlan(client, planId, actorId);
  const stale = plan.status === "RUNNING" && now.getTime() - plan.updatedAt.getTime() > PLAN_STALE_MS;
  if (plan.status !== "PARTIAL_FAILED" && !stale) throw new PlanError(plan.status === "RUNNING" ? "计划正在执行中" : "只有中途失败的计划可以重试剩余步骤");
  const steps = planSteps(plan);
  for (const s of steps) {
    if (s.status === "failed" || s.status === "running") {
      s.status = "pending";
      s.error = null;
    }
  }
  gate(steps, opts);
  const auditJson = parse<Audit>(plan.auditJson, { proposedAt: plan.createdAt.toISOString(), approvals: [] });
  const remaining = steps.filter((s) => s.selected && s.status === "pending").map((s) => s.index);
  auditJson.approvals.push({ at: now.toISOString(), kind: "retry", selected: remaining, strong: opts.strong === true });
  const claimed = await client.aiActionPlan.updateMany({
    where: { id: plan.id, userId: actorId, status: plan.status, updatedAt: plan.updatedAt },
    data: { status: "RUNNING", steps: JSON.stringify(steps), auditJson: JSON.stringify(auditJson), error: null },
  });
  if (!claimed.count) throw new PlanError("该计划已处理");
  await audit(client, { entityType: "ai_plan", entityId: plan.id, action: "retried", detail: `重试复合计划「${plan.title}」剩余步骤：第 ${remaining.map((i) => i + 1).join("、")} 步`, userId: actorId });
  return runPlan(client, plan.id, actorId, opts);
}

/** 取消（待批准）或终止（中途失败）计划：已完成步骤的结果与撤销入口保留 */
export async function cancelActionPlan(dbClient: DbClient, planId: string, actorId: string): Promise<AiActionPlan> {
  const client = dbClient as typeof Db;
  const plan = await requireOwnPlan(client, planId, actorId);
  if (plan.status !== "PENDING" && plan.status !== "PARTIAL_FAILED") throw new PlanError(plan.status === "RUNNING" ? "计划正在执行中，不能终止" : "该计划已处理");
  const steps = planSteps(plan);
  for (const s of steps) if (s.status === "pending" || s.status === "running") s.status = "canceled";
  const auditJson = parse<Audit>(plan.auditJson, { proposedAt: plan.createdAt.toISOString(), approvals: [] });
  auditJson.canceledAt = new Date().toISOString();
  const claimed = await client.aiActionPlan.updateMany({
    where: { id: plan.id, userId: actorId, status: plan.status },
    data: { status: "CANCELED", steps: JSON.stringify(steps), auditJson: JSON.stringify(auditJson), finishedAt: new Date() },
  });
  if (!claimed.count) throw new PlanError("该计划已处理");
  const done = steps.filter((s) => s.status === "succeeded").length;
  await audit(client, {
    entityType: "ai_plan",
    entityId: plan.id,
    action: "cancelled",
    detail: `${plan.status === "PENDING" ? "取消" : "终止"}复合计划「${plan.title}」${done ? `（已完成 ${done} 步保留）` : ""}`,
    userId: actorId,
  });
  await refreshPlanCard(client, plan.id);
  await publishAiPending(actorId);
  return client.aiActionPlan.findUniqueOrThrow({ where: { id: plan.id } });
}

type StepRun = { draft: AiActionDraft; result: ActionResult; risk: WriteRisk; preview: ActionPreview };

/** 执行单个步骤：解析引用 → 以批准人当前身份 guard + prepare（重新判级）→ 事务内执行、落执行记录与审计 */
async function executeStep(client: typeof Db, ctx: ActionContext, plan: AiActionPlan, s: PlanStep, outputs: Map<number, Record<string, string | null>>, opts: PlanRunOptions): Promise<StepRun> {
  const def = actionDef(s.action);
  if (!def || def.access !== "write" || !AI_PLAN_STEP_ACTIONS.includes(def.name)) throw new PlanError("该动作已不可用");
  let args: Record<string, unknown>;
  try {
    args = resolveStepRefs(s.args, (ref) => {
      const out = outputs.get(ref.step);
      return out && ref.field in out ? out[ref.field] : undefined;
    }) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof StepRefError) throw new ToolDenied(e.message);
    throw e;
  }
  const input = parseActionInput(def, args);
  def.guard(ctx);
  if (!def.available(ctx)) throw new ToolDenied("当前用户不能使用该动作（缺少权限或应用已停用）");
  const prepared = await def.prepare(ctx, input);
  if (isReadShortcut(prepared)) throw new ToolDenied("这是查询操作，不能作为计划步骤执行");
  const risk: WriteRisk = isL3(s) || prepared.risk === "L3" ? "L3" : prepared.risk === "L1" ? "L1" : "L2";
  // 服务端硬门禁：动态判级为 L3 的步骤同样必须二次强确认
  if (risk === "L3" && opts.strong !== true) throw new PlanError("高风险步骤需要在计划卡上勾选二次强确认后才能执行");
  const decision = prepared.preview.decision ? (opts.decisions?.[String(s.index)] ?? prepared.preview.decision.suggested) : null;
  const reason = opts.reasons?.[String(s.index)]?.trim() || null;
  const chat = ctx.chat!;
  const now = new Date();
  const data = {
    kind: def.name,
    actionName: def.name,
    riskLevel: risk,
    executionMode: RISK_MODE[risk],
    // 步骤执行记录沿用计划的来源（AI Studio / 定时巡检 / Hermes MCP），便于在执行轨迹中按来源筛选
    source: plan.source,
    agentId: ctx.agentId ?? null,
    reminderId: plan.reminderId,
    payload: JSON.stringify(prepared.payload ?? {}),
    diffJson: JSON.stringify(prepared.preview),
    contextEntityType: prepared.context?.entityType ?? null,
    contextEntityId: prepared.context?.entityId ?? null,
    userId: ctx.user.id,
    conversationId: chat.conversationId,
    botUserId: chat.botUserId,
    planId: plan.id,
    planStep: s.index,
    status: "CONFIRMED",
    decidedAt: now,
  };
  const detail = (title: string) => `${label(def.name)}「${title}」（复合计划第 ${s.index + 1} 步，${risk}${risk === "L3" ? " 强确认" : ""}）`;
  const finish = async (tx: DbClient, draftId: string, out: { result: ActionResult; undo?: unknown }) => {
    await audit(tx, { entityType: "ai_draft", entityId: draftId, action: risk === "L1" ? "executed" : "confirmed", detail: detail(out.result.title), userId: ctx.user.id });
    // 与单步 L1 回执一致：只有 L1 步骤可在 10 分钟内撤销
    return tx.aiActionDraft.update({ where: { id: draftId }, data: { result: JSON.stringify(out.result), undoJson: risk === "L1" && out.undo ? JSON.stringify(out.undo) : null } });
  };
  if (def.mode === "external") {
    // 协同服务在另一个连接里写库：先在事务外执行，成功后再落执行记录
    await requireMember(client, chat.conversationId, chat.botUserId);
    const exec = await withRealtimeBuffer(() => def.execute(ctx, prepared.payload, { draftId: "", decision, reason }));
    await exec.flush();
    const { result, flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        const created = await tx.aiActionDraft.create({ data });
        return finish(tx, created.id, exec.result);
      }),
    );
    await flush();
    return { draft: result, result: exec.result.result, risk, preview: prepared.preview };
  }
  const { result, flush } = await withRealtimeBuffer(() =>
    client.$transaction(async (tx) => {
      await requireMember(tx, chat.conversationId, chat.botUserId);
      const created = await tx.aiActionDraft.create({ data });
      const out = await def.execute({ ...ctx, client: tx }, prepared.payload, { draftId: created.id, decision, reason });
      return { draft: await finish(tx, created.id, out), result: out.result };
    }),
  );
  await flush();
  return { ...result, risk, preview: prepared.preview };
}

/** 按序执行勾选的待执行步骤；某步失败即停止，计划记为 PARTIAL_FAILED */
async function runPlan(client: typeof Db, planId: string, actorId: string, opts: PlanRunOptions): Promise<AiActionPlan> {
  const plan = await client.aiActionPlan.findUniqueOrThrow({ where: { id: planId } });
  const steps = planSteps(plan);
  const ctx = await loadToolContext(client, actorId);
  const outputs = new Map<number, Record<string, string | null>>();
  for (const s of steps) if (s.status === "succeeded" && s.output) outputs.set(s.index, s.output);
  let failed: number | null = null;
  if (!ctx || !plan.conversationId || !plan.botUserId) {
    failed = steps.find((s) => s.selected && s.status === "pending")?.index ?? 0;
    if (steps[failed]) {
      steps[failed].status = "failed";
      steps[failed].error = !ctx ? "当前账号不可用" : "计划所在的会话已不存在";
    }
  } else {
    ctx.chat = { conversationId: plan.conversationId, botUserId: plan.botUserId, replyToId: null, threadRootId: null };
    ctx.source = plan.source === "mcp" ? "mcp" : "im";
    ctx.agentId = plan.agentId;
    for (const s of steps) {
      if (s.status !== "pending") continue;
      if (!s.selected) {
        s.status = "skipped";
        s.error ??= "未勾选";
        continue;
      }
      const blocked = s.dependsOn.find((d) => steps[d]?.status !== "succeeded");
      if (blocked !== undefined) {
        s.status = "skipped";
        s.error = `依赖的第 ${blocked + 1} 步未成功执行`;
        continue;
      }
      s.status = "running";
      s.error = null;
      await savePlan(client, planId, { steps, currentStep: s.index });
      await refreshPlanCard(client, planId);
      try {
        const r = await executeStep(client, ctx, plan, s, outputs, opts);
        s.status = "succeeded";
        s.draftId = r.draft.id;
        s.risk = r.risk;
        s.preview = r.preview;
        s.prepared = true;
        s.result = { title: r.result.title, href: r.result.href, summary: r.result.summary ?? null, ...(r.result.fields ? { fields: r.result.fields } : {}) };
        s.output = { title: r.result.title, href: r.result.href, ...(r.result.data ?? {}) };
        outputs.set(s.index, s.output);
        await publishAiChanged(actorId, { action: s.action, status: "executed", href: r.result.href, entityType: r.draft.contextEntityType, entityId: r.draft.contextEntityId, planId });
      } catch (e) {
        const error = known(e) ?? "执行失败，请稍后重试";
        if (!known(e)) console.error("[ai] 执行计划步骤失败", e instanceof Error ? e.message : e);
        s.status = "failed";
        s.error = error;
        failed = s.index;
        await audit(client, { entityType: "ai_plan", entityId: planId, action: "step_failed", detail: `「${plan.title}」${where(s.index, s.action)}：${error}`, userId: actorId });
        break;
      }
      await savePlan(client, planId, { steps });
    }
  }
  const status: PlanStatus = failed !== null ? "PARTIAL_FAILED" : "COMPLETED";
  const done = steps.filter((s) => s.status === "succeeded").length;
  const skipped = steps.filter((s) => s.status === "skipped").length;
  await savePlan(client, planId, {
    steps,
    status,
    currentStep: failed,
    error: failed !== null ? (steps[failed]?.error ?? null) : null,
    finishedAt: status === "COMPLETED" ? new Date() : null,
  });
  await audit(client, {
    entityType: "ai_plan",
    entityId: planId,
    action: status === "COMPLETED" ? "completed" : "partial_failed",
    detail: `复合计划「${plan.title}」${status === "COMPLETED" ? "已完成" : `第 ${failed! + 1} 步失败`}：成功 ${done} 步${skipped ? `，跳过 ${skipped} 步` : ""}`,
    userId: actorId,
  });
  await refreshPlanCard(client, planId);
  await publishAiPending(actorId);
  return client.aiActionPlan.findUniqueOrThrow({ where: { id: planId } });
}

// ── 计划卡 ──

type DraftLite = Pick<AiActionDraft, "id" | "status" | "executionMode" | "undoJson" | "decidedAt" | "undoneAt">;

const clipText = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const OPAQUE_ARGS = new Set(["messageIds", "docIds", "uploadTokens"]);

/** 依赖前序产出的步骤：参数按 Schema 描述生成可读摘要，占位引用显示为「‹第 N 步·字段›」 */
function argsSummary(action: AiActionName, args: Record<string, unknown>): { label: string; value: string }[] {
  const props = (actionParameters(action).properties ?? {}) as Record<string, { description?: string }>;
  return Object.entries(args)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .slice(0, 8)
    .map(([k, v]) => {
      const desc = props[k]?.description?.split(/[（(；;，,：:]/)[0]?.trim();
      // 一串 id / 令牌对批准的人没有意义，只写个数
      if (OPAQUE_ARGS.has(k) && Array.isArray(v)) return { label: planArgLabel(k, action) ?? k, value: `${v.length} 个` };
      const raw = typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("、") : JSON.stringify(v);
      // 常见参数名一律显示中文标签（description / startAt / customerId…），其次取 Schema 描述，最后才回退到原参数名
      return { label: planArgLabel(k, action) ?? (desc && desc.length <= 12 ? desc : k), value: clipText(describeStepRefs(planArgValue(k, raw, action))) };
    });
}

export function buildPlanCard(
  plan: Pick<AiActionPlan, "id" | "title" | "summary" | "status" | "steps" | "userId" | "currentStep" | "error"> & Partial<Pick<AiActionPlan, "source" | "auditJson">>,
  drafts: DraftLite[],
  ownerName: string,
): Card {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const steps: CardPlanStep[] = planSteps(plan).map((s) => {
    const meta = aiActionMeta(s.action);
    const domain = AI_ACTION_DOMAINS.find((d) => d.key === meta?.domain);
    const d = s.draftId ? byId.get(s.draftId) : undefined;
    const deadline = d ? undoDeadline(d) : null;
    const status = d?.status === "UNDONE" ? "undone" : s.status;
    const suggested: "approve" | "reject" | null = s.args.decision === "reject" ? "reject" : s.args.decision === "approve" ? "approve" : null;
    const decisionArg: CardPlanStep["decision"] = s.action === "oa_decide_approval" && suggested ? { suggested } : null;
    return {
      index: s.index,
      action: s.action,
      label: meta?.label ?? s.action,
      emoji: meta?.emoji ?? "⚙️",
      domain: meta?.domain ?? "",
      domainLabel: domain?.label ?? "",
      domainEmoji: domain?.emoji ?? "⚙️",
      risk: s.risk,
      title: s.title ?? s.preview?.title ?? meta?.label ?? s.action,
      summary: s.preview?.summary ?? null,
      fields: (status === "succeeded" ? s.result?.fields : null) ?? s.preview?.fields ?? [],
      diff: s.preview?.diff ?? [],
      textDiff: s.preview?.textDiff ?? null,
      args: s.prepared ? undefined : argsSummary(s.action, s.args),
      dependsOn: s.dependsOn,
      decision: s.preview?.decision ?? decisionArg,
      selected: s.selected,
      status,
      error: s.error ?? null,
      result: s.result ? { title: s.result.title, href: s.result.href, summary: s.result.summary ?? null } : null,
      draftId: s.draftId ?? null,
      undoUntil: deadline ? deadline.toISOString() : null,
    };
  });
  const status = (PLAN_STATUS_META[plan.status as PlanStatus] ? plan.status : "PENDING") as PlanStatus;
  return {
    template: "ai_plan",
    title: plan.title,
    body: plan.summary ?? null,
    status: PLAN_STATUS_META[status],
    plan: {
      id: plan.id,
      title: plan.title,
      summary: plan.summary ?? null,
      status,
      ownerId: plan.userId,
      ownerName,
      steps,
      currentStep: plan.currentStep ?? null,
      error: plan.error ?? null,
      source: plan.source ?? null,
      notice: parse<Partial<Audit>>(plan.auditJson ?? null, {}).notice ?? null,
    },
  };
}

/** 计划卡的纯文本（会话列表预览、全文搜索） */
export function planCardText(card: Card): string {
  const steps = card.plan?.steps ?? [];
  return [`[复合计划] ${card.title}`, card.body, ...steps.map((s) => `${s.index + 1}. ${s.emoji} ${s.label}：${s.title}${s.risk ? `（${s.risk}）` : ""}`)]
    .filter(Boolean)
    .join("\n")
    .slice(0, 5000);
}

/** 按计划与步骤执行记录重算计划卡，推送 message.updated */
export async function refreshPlanCard(client: DbClient, planId: string): Promise<void> {
  try {
    const plan = await client.aiActionPlan.findUnique({ where: { id: planId } });
    if (!plan?.messageId) return;
    const [owner, drafts] = await Promise.all([
      client.user.findUnique({ where: { id: plan.userId }, select: { name: true } }),
      client.aiActionDraft.findMany({ where: { planId }, select: { id: true, status: true, executionMode: true, undoJson: true, decidedAt: true, undoneAt: true } }),
    ]);
    const card = buildPlanCard(plan, drafts, owner?.name ?? "");
    const updated = await client.message.update({
      where: { id: plan.messageId },
      data: { content: JSON.stringify(card), text: planCardText(card) },
      include: { sender: { select: userLiteSelect } },
    });
    const dto = await toMessageDTO(client, updated);
    await publish([{ userIds: await conversationUserIds(client, updated.conversationId), event: { type: "message.updated", conversationId: updated.conversationId, message: dto } }]);
  } catch (e) {
    console.error("[ai] 刷新计划卡失败", e instanceof Error ? e.message : e);
  }
}

export type PlanOutcome = { status: PlanStatus; error: string | null; steps: { index: number; status: PlanStepStatus; error: string | null; href: string | null }[] };

export function planOutcome(plan: AiActionPlan): PlanOutcome {
  return {
    status: plan.status as PlanStatus,
    error: plan.error,
    steps: planSteps(plan).map((s) => ({ index: s.index, status: s.status, error: s.error ?? null, href: s.result?.href ?? null })),
  };
}
