/**
 * Unified Action Gateway：内置 AI（function calling）与 Hermes MCP 调用业务动作的唯一入口。
 * - L0 只读：直接返回数据；
 * - L1 低风险个人可逆：直接执行（同一事务内落执行记录 + 审计 + 回执卡），10 分钟内可一键撤销；
 * - L2 跨人协作 / 重要变更：生成 Diff 待确认卡，发起人本人确认后执行；本人为该动作开启了个人信任策略（AiTrustPolicy）、
 *   且目标只属于本人（发消息例外）时，交互态下以本人当前权限二次鉴权后直接执行并发「⚡ 已按个人信任策略自动执行」回执（每分钟限流，超出退回待确认卡）；
 * - L3 高危：生成强确认卡，服务端硬校验必须带卡片上的二次确认（strong），任何路径（含信任策略）都不能免确认执行；
 * - 无人值守（定时巡检 source = schedule）：任何写动作（含 L1 与已开启信任策略的 L2）一律只生成待拍板卡片，绝不静默写库；
 * - 工作流（source = workflow）：定时 / 事件触发的运行自动执行目录里标了 unattendedL1 的 L1（回执卡 + 10 分钟撤销），
 *   受频控与熔断约束（见 ./unattended）；超限、熔断、运行信息不全以及 L2 / L3 都退回待拍板。信任策略在工作流中（含手动运行）不生效。
 * 回执与待确认卡经 ReceiptSink 送出（见 ./receipt-sink）：聊天里发卡片，工作流里进收件箱，REST API 的同样列在收件箱。
 * prepare 以提问人身份校验实时权限 / 数据范围 / 应用启停并判级；确认（或 L1 直执）时以确认人当前身份再次校验后执行。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { isUnattendedContext, loadToolContext, ToolDenied } from "../tools/context";
import { actionCardText, buildActionCard, undoDeadline, unattendedNotice } from "./card";
import { publishAiChanged, publishAiPending } from "./changed";
import { AI_ACTION_UNDO_WINDOW_MS, AI_PLAN_ACTION, aiActionMeta, isWorkflowToolAction, type AiActionName } from "./catalog";
import { isBusinessError } from "./domains/common";
import { receiptSinkOf, type ReceiptSink } from "./receipt-sink";
import { actionDef, parseActionInput } from "./registry";
import { activeTrustRule, countTrustedRuns, TrustRateLimited, type TrustRule } from "./trust";
import { TRUST_MESSAGE_ACTION } from "./trust-shared";
import { isOwnTarget } from "./own-target";
import { assertAutoRunAllowed, autoRunOf, AutoRunHeld, draftOfNodeRun, recordAutoRunFailure, recordAutoRunUndo, TRIGGER_LABELS, type AutoRun } from "./unattended";
import { applyUndo, isExternalUndo } from "./undo";
import { isReadShortcut, RISK_MODE, type ActionContext, type ActionMode, type ActionPlan, type ActionResult, type ConfirmOptions, type ExecuteOutput, type UndoSpec, type WriteActionDef } from "./types";
import { withPmsDenialAudit } from "@/lib/pms/service";
import { withWorkflowOrigin } from "@/lib/workflow/server/events";
import { DRAFT_WAIT, wakeWaitingNodes } from "@/lib/workflow/server/wait";

/** 确认 / 撤销时的业务错误：原因直接展示给用户 */
export class ActionGatewayError extends Error {}
class AlreadyHandled extends ActionGatewayError {}

const NOT_FROM_WORKFLOW = "工作流的步骤不能查看、修改、发布或运行工作流，请由本人在对话里或画布上操作";

const label = (name: string) => aiActionMeta(name)?.label ?? name;

function parse<T>(json: string | null | undefined): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

/** 调用一个动作：参数非法 / 无权限抛 ToolDenied（由工具层作为结果返回给模型） */
export async function runActionCall(ctx: ActionContext, name: AiActionName, rawArgs: Record<string, unknown>): Promise<unknown> {
  const def = actionDef(name);
  if (!def) throw new ToolDenied(`未知动作 ${name}`);
  // 防递归：目录与校验已经排除，这里兜底，读写都拒绝
  if (isWorkflowToolAction(name) && (ctx.source === "workflow" || ctx.workflowRun)) throw new ToolDenied(NOT_FROM_WORKFLOW);
  const input = parseActionInput(def, rawArgs);
  if (def.access === "read") return def.run(ctx, input);
  def.guard(ctx);
  // override 是聊天助手的捷径（白名单直发消息），工作流不走；复合计划的 override 会拒绝工作流
  if (def.override && (ctx.source !== "workflow" || def.name === AI_PLAN_ACTION)) {
    const r = await def.override(ctx, input);
    if (r !== null) return r;
  }
  // 工作流恢复或重试时可能带着同一次节点执行再来一次，接口调用方也可能用同一个幂等键重试：返回原来的结果，不重新执行
  const prior = await priorDraft(ctx);
  if (prior) return replay(ctx, def, prior);
  try {
    return await callWrite(ctx, def, input);
  } catch (e) {
    // 同一次节点执行或同一个幂等键的并发调用：后到的被唯一约束挡下
    const twin = await priorDraft(ctx);
    if (twin) return replay(ctx, def, twin);
    throw e;
  }
}

/** 这次调用之前已经产生的草稿 */
const priorDraft = (ctx: ActionContext) => (ctx.idempotency ? ctx.client.aiActionDraft.findUnique({ where: { id: ctx.idempotency.draftId } }) : draftOfNodeRun(ctx));

function replay(ctx: ActionContext, def: WriteActionDef, draft: AiActionDraft) {
  if (ctx.idempotency && (draft.userId !== ctx.user.id || parse<{ requestHash?: string }>(draft.diffJson)?.requestHash !== ctx.idempotency.requestHash)) {
    throw new ToolDenied("这个 Idempotency-Key 已经用在另一个内容不同的请求上，请换一个", { code: "idempotency_mismatch" });
  }
  if (draft.userId !== ctx.user.id || draft.actionName !== def.name) throw new ToolDenied("这个工作流节点已经执行过另一个动作，不能再执行");
  const res = parse<ActionResult>(draft.result);
  const common = { risk: draft.riskLevel, draftId: draft.id, title: res?.title ?? parse<{ title?: string }>(draft.diffJson)?.title ?? label(def.name), replayed: true };
  if (draft.status === "PENDING" || draft.status === "FAILED") return { status: "pending_confirmation", ...common, note: "这个节点已经生成过待拍板卡片，没有重复生成。" };
  if (draft.status === "CANCELLED") return { status: "cancelled", ...common, note: "这个节点生成的待拍板卡片已被取消，没有重新执行。" };
  // 协同写入先占位后执行：占位还在而没有结果，说明正在执行或中途中断
  if (!res) throw new ToolDenied("这个动作正在执行，或上次执行中断、结果不明。为避免重复写入没有重新执行，请人工核对", { code: "in_progress" });
  return {
    status: draft.status === "UNDONE" ? "undone" : "executed",
    ...common,
    href: res.href ?? null,
    ...(res.summary ? { summary: res.summary } : {}),
    ...(res.fields ? { fields: res.fields } : {}),
    ...(res.data ? { data: res.data } : {}),
    undoableUntil: undoDeadline(draft)?.toISOString() ?? null,
    note: "这个节点之前已经执行过，没有重复执行。",
  };
}

async function callWrite(ctx: ActionContext, def: WriteActionDef, input: Parameters<WriteActionDef["prepare"]>[1]): Promise<unknown> {
  const plan = await def.prepare(ctx, input);
  if (isReadShortcut(plan)) return plan.read;
  const sink = receiptSinkOf(ctx);
  if (!sink) throw new ToolDenied("只能在聊天中执行写操作（需要在会话中生成回执或待确认卡片）");
  // L1 只能由动作自己按目标归属判定；未知值一律按确认处理，L3 永远走强确认
  const risk = plan.risk === "L1" || plan.risk === "L3" ? plan.risk : "L2";
  // 无人值守铁律：定时巡检等后台上下文中写动作只生成待拍板卡（信任策略不生效），由本人确认后才执行；例外只有工作流的 L1（autoRunOf）
  if (isUnattendedContext(ctx)) {
    let held: string | null = null;
    const auto = risk === "L1" ? autoRunOf(ctx, def.name) : null;
    if (auto) {
      try {
        return await executeDirect(ctx, sink, def, plan, { auto });
      } catch (e) {
        if (!(e instanceof AutoRunHeld)) {
          if (!(await draftOfNodeRun(ctx))) await noteFailure(ctx.client as typeof Db, auto, def.name);
          throw e;
        }
        held = e.message;
      }
    }
    const draft = await createPendingCard(ctx, sink, def, { ...plan, risk }, unattendedNotice(ctx, held));
    return {
      status: "pending_confirmation",
      risk,
      draftId: draft.id,
      title: plan.preview.title,
      note: ctx.source === "workflow" && !ctx.proactiveRun ? "这是无人值守的工作流运行：写操作没有执行，已生成待拍板卡片，运行身份本人确认后才会执行。" : "这是无人值守的定时巡检：写操作没有执行，已生成待拍板卡片（发到任务所有人与你的私聊，并汇聚到收件箱的「待我处理」）。请在回复中简要说明你提出了哪些待拍板建议，不要声称已经完成。",
    };
  }
  if (risk === "L1") return executeDirect(ctx, sink, def, plan);
  let notice: string | null = null;
  if (risk === "L2") {
    // 个人信任策略：只对本人开启了免确认的 L2 动作生效（L3 / 不可信任的动作即使查到记录也强制忽略）
    const trusted = await executeTrusted(ctx, def, plan);
    if (trusted && "executed" in trusted) return trusted.executed;
    notice = trusted?.notice ?? null;
  }
  const draft = await createPendingCard(ctx, sink, def, { ...plan, risk }, notice);
  return {
    status: "pending_confirmation",
    risk,
    draftId: draft.id,
    title: plan.preview.title,
    ...(notice ? { trustRateLimited: true } : {}),
    note:
      risk === "L3"
        ? "已在会话中发出高风险强确认卡片。只有用户本人在卡片上二次确认后才会执行；请提醒用户核对单据后自行确认，不要声称已经完成，也不要尝试替用户确认。"
        : notice
          ? "用户对该动作开启了免确认信任策略，但 1 分钟内自动执行次数已达上限，本次已转为待确认卡片（含变更对比）；请提示用户核对后确认，不要声称已经完成。"
          : "已在会话中发出待确认卡片（含变更对比）。只有用户本人点击「确认」后才会执行；请简短提示用户核对后确认，不要声称已经完成。",
  };
}

/**
 * 本人为这个动作开启了免确认，而且目标只属于本人（发消息例外）时直接执行；不适用时返回 null，
 * 每分钟次数用完时返回 notice，由调用方退回待确认卡。内置助手发消息走 override，不经过 callWrite，也调用这里。
 */
export async function executeTrusted(ctx: ActionContext, def: WriteActionDef, plan: ActionPlan): Promise<{ executed: unknown } | { notice: string } | null> {
  const rule = await activeTrustRule(ctx, def.name);
  const sink = rule && receiptSinkOf(ctx);
  if (!rule || !sink) return null;
  if (def.name !== TRUST_MESSAGE_ACTION && !(await isOwnTarget(ctx, def.name, plan))) return null;
  try {
    return { executed: await executeDirect(ctx, sink, def, plan, { trust: rule }) };
  } catch (e) {
    if (!(e instanceof TrustRateLimited)) throw e;
    return { notice: `⚠️ 已触发信任策略限流保护：该动作 1 分钟内已自动执行 ${e.count} 次（上限 ${e.max} 次），本次转为待确认` };
  }
}

/** 自动执行失败计入熔断；记录失败不能盖住原来的错误 */
async function noteFailure(client: typeof Db, auto: AutoRun, name: string) {
  try {
    const { flush } = await withRealtimeBuffer(() => client.$transaction((tx) => recordAutoRunFailure(tx, auto, label(name))));
    await flush();
  } catch (e) {
    console.error("[ai] 记录工作流自动执行失败时出错", e instanceof Error ? e.message : e);
  }
}

function draftData(ctx: ActionContext, sink: ReceiptSink, def: WriteActionDef, plan: ActionPlan, risk: "L1" | "L2" | "L3", mode: ActionMode = RISK_MODE[risk], notice: string | null = null) {
  return {
    ...(ctx.idempotency ? { id: ctx.idempotency.draftId } : {}),
    kind: def.name,
    actionName: def.name,
    riskLevel: risk,
    executionMode: mode,
    source: ctx.source ?? "im",
    agentId: ctx.agentId ?? null,
    reminderId: ctx.proactiveRun?.taskId ?? null,
    payload: JSON.stringify(plan.payload ?? {}),
    diffJson: JSON.stringify({ ...plan.preview, ...(notice ? { notice } : {}), ...(ctx.idempotency ? { requestHash: ctx.idempotency.requestHash } : {}) }),
    workflowNodeRunId: (ctx.source === "workflow" && ctx.workflowRun?.nodeRunId) || null,
    contextEntityType: plan.context?.entityType ?? null,
    contextEntityId: plan.context?.entityId ?? null,
    userId: ctx.user.id,
    ...sink.place,
  };
}

/** 待确认 / 待拍板卡：L3 为强确认；无人值守上下文中判为 L1 的动作同样只生成待确认卡（executionMode = confirm） */
async function createPendingCard(ctx: ActionContext, sink: ReceiptSink, def: WriteActionDef, plan: ActionPlan & { risk: "L1" | "L2" | "L3" }, notice: string | null = null) {
  const mode: ActionMode = plan.risk === "L3" ? "strong" : "confirm";
  const why = isUnattendedContext(ctx) ? (ctx.source === "workflow" ? "，工作流生成" : "，定时巡检生成") : notice ? "，信任策略限流" : "";
  const { result, flush } = await withRealtimeBuffer(() =>
    (ctx.client as typeof Db).$transaction(async (tx) => {
      await sink.assertReady(tx);
      const draft = await tx.aiActionDraft.create({ data: draftData(ctx, sink, def, plan, plan.risk, mode, notice) });
      await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "drafted", detail: `${label(def.name)}「${plan.preview.title}」（${plan.risk} 待确认${why}）`, userId: ctx.user.id });
      return sink.deliver(tx, draft, ctx.user.name);
    }),
  );
  await flush();
  // 「待我处理」角标实时 +1
  await publishAiPending(ctx.user.id);
  return result;
}

/**
 * 直接执行 + 执行回执卡（L1；本人开启了信任策略的 L2，trust 不为空；或无人值守工作流的 L1，auto 不为空）。执行失败时什么都不落库，原因返回给模型。
 * 信任策略：先占位再计数（与执行同一事务），1 分钟内自动执行次数超过上限时抛 TrustRateLimited（整个事务回滚，调用方退回待确认卡）；
 * 无人值守工作流同样先占位再检查频控与熔断，不通过时抛 AutoRunHeld。
 * 执行前以本人当前身份再次 guard（二次鉴权），prepare / execute 内的权限与数据范围校验照常进行，绝不放大本人原有权限。
 */
async function executeDirect(ctx: ActionContext, sink: ReceiptSink, def: WriteActionDef, plan: ActionPlan, { trust = null, auto = null }: { trust?: TrustRule | null; auto?: AutoRun | null } = {}) {
  const client = ctx.client as typeof Db;
  const now = new Date();
  const risk = trust ? "L2" : "L1";
  const notice = auto ? `🔀 由工作流「${auto.name}」自动执行（${TRIGGER_LABELS[auto.trigger]}，无人值守）` : null;
  const data = { ...draftData(ctx, sink, def, plan, risk, "direct", notice), status: "CONFIRMED", decidedAt: now, autoApproved: !!trust };
  const how = trust ? "L2 · 个人信任策略免确认" : auto ? `L1 · 工作流无人值守自动执行，${TRIGGER_LABELS[auto.trigger]}，运行 ${auto.runId}` : "L1 直接执行";
  const action = trust ? "trust_executed" : auto ? "workflow_executed" : "executed";
  const record = async (tx: DbClient, draftId: string, out: ExecuteOutput) => {
    await audit(tx, { entityType: "ai_draft", entityId: draftId, action, detail: `${label(def.name)}「${out.result.title}」（${how}）`, userId: ctx.user.id });
    return tx.aiActionDraft.update({ where: { id: draftId }, data: { result: JSON.stringify(out.result), undoJson: out.undo ? JSON.stringify(out.undo) : null } });
  };
  const claim = async (tx: DbClient) => {
    const created = await tx.aiActionDraft.create({ data });
    if (trust) {
      const n = await countTrustedRuns(tx, ctx.user.id, def.name, now);
      if (n > trust.maxPerMinute) throw new TrustRateLimited(n - 1, trust.maxPerMinute);
      def.guard(ctx);
    }
    if (auto) await assertAutoRunAllowed(tx, auto, now);
    return created;
  };
  let draft: AiActionDraft;
  if (def.mode === "external") {
    // 协同服务在另一个连接里写库：先在事务外执行，成功后再落执行记录与回执卡；信任策略与工作流先在短事务里占位（计数、防重复），执行失败时删除占位
    await sink.assertReady(client);
    const reserved = trust || data.workflowNodeRunId ? await client.$transaction((tx) => claim(tx)) : null;
    let exec: { result: ExecuteOutput; flush: () => Promise<void> };
    try {
      exec = await withRealtimeBuffer(() => withWorkflowOrigin(data.workflowNodeRunId, () => def.execute(ctx, plan.payload, { draftId: reserved?.id ?? "" })));
    } catch (e) {
      if (reserved) await client.aiActionDraft.delete({ where: { id: reserved.id } }).catch(() => undefined);
      throw e;
    }
    await exec.flush();
    const { result, flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        const created = reserved ?? (await tx.aiActionDraft.create({ data }));
        return sink.deliver(tx, await record(tx, created.id, exec.result), ctx.user.name);
      }),
    );
    await flush();
    draft = result;
  } else {
    const { result, flush } = await withRealtimeBuffer(() =>
      withPmsDenialAudit(ctx.user, () =>
        client.$transaction(async (tx) => {
          await sink.assertReady(tx);
          const created = await claim(tx);
          const out = await withWorkflowOrigin(data.workflowNodeRunId, () => def.execute({ ...ctx, client: tx }, plan.payload, { draftId: created.id }));
          return sink.deliver(tx, await record(tx, created.id, out), ctx.user.name);
        }),
      ),
    );
    await flush();
    draft = result;
  }
  const res = parse<ActionResult>(draft.result);
  const undoable = !!draft.undoJson;
  // 左侧画布（文档 / 任务 / 日程…）实时刷新
  await publishAiChanged(ctx.user.id, { action: def.name, status: "executed", href: res?.href ?? null, entityType: draft.contextEntityType, entityId: draft.contextEntityId });
  const told = trust ? "已按用户的个人信任策略免确认直接执行（L2），并在会话中发出带「⚡ 已按个人信任策略自动执行」标识的回执卡" : "已直接执行，并在会话中发出执行回执卡";
  return {
    status: "executed",
    risk,
    ...(trust ? { trusted: true } : {}),
    draftId: draft.id,
    title: res?.title ?? plan.preview.title,
    href: res?.href ?? null,
    ...(res?.summary ? { summary: res.summary } : {}),
    ...(res?.fields ? { fields: res.fields } : {}),
    ...(res?.data ? { data: res.data } : {}),
    undoableUntil: undoable ? new Date(now.getTime() + AI_ACTION_UNDO_WINDOW_MS).toISOString() : null,
    note: undoable ? `${told}；用户可在 10 分钟内点击卡片上的「撤销」恢复。请简短告知结果，不要重复卡片内容。` : `${told}。请简短告知结果。`,
  };
}

// ── 卡片刷新 ──

export async function refreshActionCard(client: DbClient, draft: AiActionDraft) {
  // 复合计划中的步骤没有自己的卡片：刷新所属计划卡（撤销后步骤显示「已撤销」）
  if (draft.planId) return (await import("./plan")).refreshPlanCard(client, draft.planId);
  if (!draft.messageId) return;
  try {
    const owner = await client.user.findUnique({ where: { id: draft.userId }, select: { name: true } });
    const card = buildActionCard(draft, owner?.name ?? "");
    const updated = await client.message.update({
      where: { id: draft.messageId },
      data: { content: JSON.stringify(card), text: actionCardText(card) },
      include: { sender: { select: userLiteSelect } },
    });
    const dto = await toMessageDTO(client, updated);
    await publish([{ userIds: await conversationUserIds(client, updated.conversationId), event: { type: "message.updated", conversationId: updated.conversationId, message: dto } }]);
  } catch (e) {
    console.error("[ai] 刷新动作卡片失败", e instanceof Error ? e.message : e);
  }
}

const knownMessage = (e: unknown) => (e instanceof ActionGatewayError || isBusinessError(e) ? (e as Error).message : null);

// ── 确认执行（L2 / L3） ──

/**
 * 发起人本人确认待确认卡片：调用方（drafts.confirmDraft）已校验本人与可处理状态。
 * L3 必须带 strong = true（卡片上的二次确认）；审批驳回必须有理由。执行失败记为 FAILED 并显示原因，可修正后重新确认。
 */
export async function confirmActionDraft(dbClient: DbClient, draft: AiActionDraft, actorId: string, opts: ConfirmOptions = {}): Promise<AiActionDraft> {
  const client = dbClient as typeof Db;
  const def = actionDef(draft.actionName ?? "");
  if (!def || def.access !== "write") throw new ActionGatewayError("该动作已不可用");
  if (isWorkflowToolAction(def.name) && (draft.source === "workflow" || draft.workflowNodeRunId)) throw new ActionGatewayError(NOT_FROM_WORKFLOW);
  if (draft.executionMode === "direct") throw new ActionGatewayError("该操作已直接执行，无需确认");
  if (draft.executionMode === "strong" && opts.strong !== true) throw new ActionGatewayError("高风险操作需要在卡片上二次确认后才能执行");
  const preview = parse<{ decision?: { suggested: "approve" | "reject" } | null }>(draft.diffJson);
  const reason = opts.reason?.trim() || null;
  if (preview?.decision) {
    const decision = opts.decision ?? preview.decision.suggested;
    const fallback = parse<{ comment?: string | null }>(draft.payload)?.comment?.trim();
    if (decision === "reject" && !reason && !fallback) throw new ActionGatewayError("驳回必须填写理由");
  }
  const ctx = await loadToolContext(client, actorId);
  if (!ctx) throw new ActionGatewayError("当前账号不可用");
  ctx.source = draft.source === "mcp" ? "mcp" : "im";
  ctx.agentId = draft.agentId;
  const payload = parse<unknown>(draft.payload) ?? {};
  const execOpts = { draftId: draft.id, reason, decision: opts.decision ?? null };
  const where = { id: draft.id, userId: actorId, status: { in: ["PENDING", "FAILED"] } };
  const claim = { status: "CONFIRMED", error: null, decidedAt: new Date() };
  const done = async (tx: DbClient, out: ExecuteOutput) => {
    await audit(tx, {
      entityType: "ai_draft",
      entityId: draft.id,
      action: "confirmed",
      detail: `${label(def.name)}「${out.result.title}」（${draft.riskLevel}${draft.executionMode === "strong" ? " 强确认" : ""}）`,
      userId: actorId,
    });
    // 等着它的工作流节点不用等到下一次轮询
    if (draft.workflowNodeRunId) await wakeWaitingNodes(tx, DRAFT_WAIT, draft.id);
    // 无人值守时生成的 L1 待拍板卡确认后与 L1 直执一致：10 分钟内可撤销（L2 / L3 确认后仍不可撤销）
    return tx.aiActionDraft.update({ where: { id: draft.id }, data: { result: JSON.stringify(out.result), ...(draft.riskLevel === "L1" && out.undo ? { undoJson: JSON.stringify(out.undo) } : {}) } });
  };
  let next: AiActionDraft;
  try {
    def.guard(ctx);
    if (def.mode === "external") {
      const claimed = await client.aiActionDraft.updateMany({ where, data: claim });
      if (!claimed.count) throw new AlreadyHandled("该卡片已处理");
      try {
        const { result, flush } = await withRealtimeBuffer(() => withWorkflowOrigin(draft.workflowNodeRunId, () => def.execute(ctx, payload, execOpts)));
        await flush();
        next = await done(client, result);
      } catch (e) {
        await client.aiActionDraft.update({ where: { id: draft.id }, data: { status: "PENDING", decidedAt: null } });
        throw e;
      }
    } else {
      const { result, flush } = await withRealtimeBuffer(() =>
        withPmsDenialAudit(ctx.user, () =>
          client.$transaction(async (tx) => {
            // 先占位再执行：并发重复确认只有一个能成功
            const claimed = await tx.aiActionDraft.updateMany({ where, data: claim });
            if (!claimed.count) throw new AlreadyHandled("该卡片已处理");
            return done(tx, await withWorkflowOrigin(draft.workflowNodeRunId, () => def.execute({ ...ctx, client: tx }, payload, execOpts)));
          }),
        ),
      );
      await flush();
      next = result;
    }
  } catch (e) {
    if (e instanceof AlreadyHandled) throw e;
    const known = knownMessage(e);
    if (!known) console.error("[ai] 执行动作失败", e instanceof Error ? e.message : e);
    const error = known ?? "执行失败，请稍后重试";
    await client.aiActionDraft.updateMany({ where: { id: draft.id, status: { in: ["PENDING", "FAILED"] } }, data: { status: "FAILED", error } });
    await audit(client, { entityType: "ai_draft", entityId: draft.id, action: "failed", detail: `${label(def.name)}：${error}`, userId: actorId });
    next = await client.aiActionDraft.findUniqueOrThrow({ where: { id: draft.id } });
  }
  await refreshActionCard(client, next);
  if (next.status === "CONFIRMED") {
    const res = parse<{ href?: string | null }>(next.result);
    await publishAiChanged(actorId, { action: def.name, status: "executed", href: res?.href ?? null, entityType: next.contextEntityType, entityId: next.contextEntityId });
  }
  await publishAiPending(actorId);
  return next;
}

// ── L1 撤销 ──

export type UndoOutcome = { status: string; message: string };

/** 撤销 L1 执行回执：仅发起人本人、10 分钟内、以其当前权限执行；并发重复撤销只有一个能成功 */
export async function undoActionDraft(dbClient: DbClient, draftId: string, actorId: string, now = new Date()): Promise<UndoOutcome> {
  const client = dbClient as typeof Db;
  const draft = await client.aiActionDraft.findUnique({ where: { id: draftId } });
  if (!draft || !draft.actionName) throw new ActionGatewayError("记录不存在");
  if (draft.userId !== actorId) throw new ActionGatewayError("只有发起人本人可以撤销");
  if (draft.status === "UNDONE") throw new ActionGatewayError("该操作已撤销");
  const deadline = undoDeadline(draft);
  const spec = parse<UndoSpec>(draft.undoJson);
  if (!deadline || !spec) throw new ActionGatewayError("该操作不支持撤销");
  if (now.getTime() > deadline.getTime()) throw new ActionGatewayError("已超过 10 分钟撤销时限，请到对应页面手动修改");
  const def = actionDef(draft.actionName);
  const ctx = await loadToolContext(client, actorId);
  if (!def || !ctx) throw new ActionGatewayError("当前账号不可用");
  const where = { id: draft.id, userId: actorId, status: "CONFIRMED", undoneAt: null };
  let message: string;
  try {
    if (def.access === "write") def.guard(ctx);
    if (isExternalUndo(spec)) {
      const claimed = await client.aiActionDraft.updateMany({ where, data: { status: "UNDONE", undoneAt: now } });
      if (!claimed.count) throw new ActionGatewayError("该操作已撤销");
      try {
        message = await applyUndo(ctx, spec);
      } catch (e) {
        await client.aiActionDraft.update({ where: { id: draft.id }, data: { status: "CONFIRMED", undoneAt: null } });
        throw e;
      }
      await audit(client, { entityType: "ai_draft", entityId: draft.id, action: "undone", detail: `${label(draft.actionName)}：${message}`, userId: actorId });
      const { flush } = await withRealtimeBuffer(() => client.$transaction((tx) => recordAutoRunUndo(tx, draft, now)));
      await flush();
    } else {
      const { result, flush } = await withRealtimeBuffer(() =>
        withPmsDenialAudit(ctx.user, () =>
          client.$transaction(async (tx) => {
            const claimed = await tx.aiActionDraft.updateMany({ where, data: { status: "UNDONE", undoneAt: now } });
            if (!claimed.count) throw new ActionGatewayError("该操作已撤销");
            // 撤销也算这次运行造成的，否则会再次触发同一流程
            const m = await withWorkflowOrigin(draft.workflowNodeRunId, () => applyUndo({ ...ctx, client: tx }, spec));
            await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "undone", detail: `${label(draft.actionName!)}：${m}`, userId: actorId });
            await recordAutoRunUndo(tx, draft, now);
            return m;
          }),
        ),
      );
      await flush();
      message = result;
    }
  } catch (e) {
    const known = knownMessage(e);
    if (!known) {
      console.error("[ai] 撤销动作失败", e instanceof Error ? e.message : e);
      throw new ActionGatewayError("撤销失败，请稍后重试");
    }
    throw new ActionGatewayError(known);
  }
  // 撤销结果写回执行记录：卡片刷新后显示「撤销了什么」
  const next = await client.aiActionDraft.update({
    where: { id: draft.id },
    data: { result: JSON.stringify({ ...(parse<Record<string, unknown>>(draft.result) ?? {}), undoSummary: message }) },
  });
  await refreshActionCard(client, next);
  await publishAiChanged(actorId, { action: draft.actionName, status: "undone", href: parse<{ href?: string | null }>(draft.result)?.href ?? null, entityType: draft.contextEntityType, entityId: draft.contextEntityId, planId: draft.planId });
  return { status: next.status, message };
}
