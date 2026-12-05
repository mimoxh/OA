/**
 * Unified Action Gateway：内置 AI（function calling）与 Hermes MCP 调用业务动作的唯一入口。
 * - L0 只读：直接返回数据；
 * - L1 低风险个人可逆：直接执行（同一事务内落执行记录 + 审计 + 回执卡），10 分钟内可一键撤销；
 * - L2 跨人协作 / 重要变更：生成 Diff 待确认卡，发起人本人确认后执行；
 * - L3 高危：生成强确认卡，服务端硬校验必须带卡片上的二次确认（strong），任何路径都不能免确认执行。
 * prepare 以提问人身份校验实时权限 / 数据范围 / 应用启停并判级；确认（或 L1 直执）时以确认人当前身份再次校验后执行。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { appendMessage, requireMember } from "@/lib/im/service";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { loadToolContext, ToolDenied, type AiToolChat } from "../tools/context";
import { actionCardText, buildActionCard, undoDeadline } from "./card";
import { publishAiChanged } from "./changed";
import { AI_ACTION_UNDO_WINDOW_MS, aiActionMeta, type AiActionName } from "./catalog";
import { isBusinessError } from "./domains/common";
import { actionDef, parseActionInput } from "./registry";
import { applyUndo, isExternalUndo } from "./undo";
import { isReadShortcut, RISK_MODE, type ActionContext, type ActionPlan, type ConfirmOptions, type ExecuteOutput, type UndoSpec, type WriteActionDef } from "./types";

/** 确认 / 撤销时的业务错误：原因直接展示给用户 */
export class ActionGatewayError extends Error {}
class AlreadyHandled extends ActionGatewayError {}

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
  const input = parseActionInput(def, rawArgs);
  if (def.access === "read") return def.run(ctx, input);
  def.guard(ctx);
  if (def.override) {
    const r = await def.override(ctx, input);
    if (r !== null) return r;
  }
  const plan = await def.prepare(ctx, input);
  if (isReadShortcut(plan)) return plan.read;
  if (!ctx.chat) throw new ToolDenied("只能在聊天中执行写操作（需要在会话中生成回执或待确认卡片）");
  // L1 只能由动作自己按目标归属判定；未知值一律按确认处理，L3 永远走强确认
  const risk = plan.risk === "L1" || plan.risk === "L3" ? plan.risk : "L2";
  if (risk === "L1") return executeDirect(ctx, ctx.chat, def, plan);
  const draft = await createPendingCard(ctx, ctx.chat, def, { ...plan, risk });
  return {
    status: "pending_confirmation",
    risk,
    draftId: draft.id,
    title: plan.preview.title,
    note:
      risk === "L3"
        ? "已在会话中发出高风险强确认卡片。只有用户本人在卡片上二次确认后才会执行；请提醒用户核对单据后自行确认，不要声称已经完成，也不要尝试替用户确认。"
        : "已在会话中发出待确认卡片（含变更对比）。只有用户本人点击「确认」后才会执行；请简短提示用户核对后确认，不要声称已经完成。",
  };
}

function draftData(ctx: ActionContext, chat: AiToolChat, def: WriteActionDef, plan: ActionPlan, risk: "L1" | "L2" | "L3") {
  return {
    kind: def.name,
    actionName: def.name,
    riskLevel: risk,
    executionMode: RISK_MODE[risk],
    source: ctx.source ?? "im",
    agentId: ctx.agentId ?? null,
    payload: JSON.stringify(plan.payload ?? {}),
    diffJson: JSON.stringify(plan.preview),
    contextEntityType: plan.context?.entityType ?? null,
    contextEntityId: plan.context?.entityId ?? null,
    userId: ctx.user.id,
    conversationId: chat.conversationId,
    botUserId: chat.botUserId,
  };
}

/** 在会话中发出动作卡片（调用方的事务内），并回写 messageId */
async function postCard(tx: DbClient, chat: AiToolChat, draft: AiActionDraft, ownerName: string) {
  const card = buildActionCard(draft, ownerName);
  const { message } = await appendMessage(tx, {
    conversationId: chat.conversationId,
    senderId: chat.botUserId,
    type: "CARD",
    content: card,
    text: actionCardText(card),
    replyToId: chat.replyToId,
    threadRootId: chat.threadRootId,
    // 回复生成完成后统一提醒一次
    silentPush: true,
  });
  return tx.aiActionDraft.update({ where: { id: draft.id }, data: { messageId: message.id } });
}

async function createPendingCard(ctx: ActionContext, chat: AiToolChat, def: WriteActionDef, plan: ActionPlan & { risk: "L2" | "L3" }) {
  const { result, flush } = await withRealtimeBuffer(() =>
    (ctx.client as typeof Db).$transaction(async (tx) => {
      await requireMember(tx, chat.conversationId, chat.botUserId);
      const draft = await tx.aiActionDraft.create({ data: draftData(ctx, chat, def, plan, plan.risk) });
      await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "drafted", detail: `${label(def.name)}「${plan.preview.title}」（${plan.risk} 待确认）`, userId: ctx.user.id });
      return postCard(tx, chat, draft, ctx.user.name);
    }),
  );
  await flush();
  return result;
}

/** L1：直接执行 + 执行回执卡；执行失败时什么都不落库，原因返回给模型 */
async function executeDirect(ctx: ActionContext, chat: AiToolChat, def: WriteActionDef, plan: ActionPlan) {
  const client = ctx.client as typeof Db;
  const now = new Date();
  const record = async (tx: DbClient, draftId: string, out: ExecuteOutput) => {
    await audit(tx, { entityType: "ai_draft", entityId: draftId, action: "executed", detail: `${label(def.name)}「${out.result.title}」（L1 直接执行）`, userId: ctx.user.id });
    return tx.aiActionDraft.update({ where: { id: draftId }, data: { result: JSON.stringify(out.result), undoJson: out.undo ? JSON.stringify(out.undo) : null } });
  };
  let draft: AiActionDraft;
  if (def.mode === "external") {
    // 协同服务在另一个连接里写库：先在事务外执行，成功后再落执行记录与回执卡
    await requireMember(client, chat.conversationId, chat.botUserId);
    const exec = await withRealtimeBuffer(() => def.execute(ctx, plan.payload, { draftId: "" }));
    await exec.flush();
    const { result, flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        const created = await tx.aiActionDraft.create({ data: { ...draftData(ctx, chat, def, plan, "L1"), status: "CONFIRMED", decidedAt: now } });
        return postCard(tx, chat, await record(tx, created.id, exec.result), ctx.user.name);
      }),
    );
    await flush();
    draft = result;
  } else {
    const { result, flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        await requireMember(tx, chat.conversationId, chat.botUserId);
        const created = await tx.aiActionDraft.create({ data: { ...draftData(ctx, chat, def, plan, "L1"), status: "CONFIRMED", decidedAt: now } });
        const out = await def.execute({ ...ctx, client: tx }, plan.payload, { draftId: created.id });
        return postCard(tx, chat, await record(tx, created.id, out), ctx.user.name);
      }),
    );
    await flush();
    draft = result;
  }
  const res = parse<{ title: string; href: string | null; summary?: string | null; data?: Record<string, string | null> }>(draft.result);
  const undoable = !!draft.undoJson;
  // 左侧画布（文档 / 任务 / 日程…）实时刷新
  await publishAiChanged(ctx.user.id, { action: def.name, status: "executed", href: res?.href ?? null, entityType: draft.contextEntityType, entityId: draft.contextEntityId });
  return {
    status: "executed",
    risk: "L1",
    draftId: draft.id,
    title: res?.title ?? plan.preview.title,
    href: res?.href ?? null,
    ...(res?.summary ? { summary: res.summary } : {}),
    ...(res?.data ? { data: res.data } : {}),
    undoableUntil: undoable ? new Date(now.getTime() + AI_ACTION_UNDO_WINDOW_MS).toISOString() : null,
    note: undoable
      ? "已直接执行，并在会话中发出执行回执卡；用户可在 10 分钟内点击卡片上的「撤销」恢复。请简短告知结果，不要重复卡片内容。"
      : "已直接执行，并在会话中发出执行回执卡。请简短告知结果。",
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
    return tx.aiActionDraft.update({ where: { id: draft.id }, data: { result: JSON.stringify(out.result) } });
  };
  let next: AiActionDraft;
  try {
    def.guard(ctx);
    if (def.mode === "external") {
      const claimed = await client.aiActionDraft.updateMany({ where, data: claim });
      if (!claimed.count) throw new AlreadyHandled("该卡片已处理");
      try {
        const { result, flush } = await withRealtimeBuffer(() => def.execute(ctx, payload, execOpts));
        await flush();
        next = await done(client, result);
      } catch (e) {
        await client.aiActionDraft.update({ where: { id: draft.id }, data: { status: "PENDING", decidedAt: null } });
        throw e;
      }
    } else {
      const { result, flush } = await withRealtimeBuffer(() =>
        client.$transaction(async (tx) => {
          // 先占位再执行：并发重复确认只有一个能成功
          const claimed = await tx.aiActionDraft.updateMany({ where, data: claim });
          if (!claimed.count) throw new AlreadyHandled("该卡片已处理");
          return done(tx, await def.execute({ ...ctx, client: tx }, payload, execOpts));
        }),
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
    } else {
      const { result, flush } = await withRealtimeBuffer(() =>
        client.$transaction(async (tx) => {
          const claimed = await tx.aiActionDraft.updateMany({ where, data: { status: "UNDONE", undoneAt: now } });
          if (!claimed.count) throw new ActionGatewayError("该操作已撤销");
          const m = await applyUndo({ ...ctx, client: tx }, spec);
          await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "undone", detail: `${label(draft.actionName!)}：${m}`, userId: actorId });
          return m;
        }),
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
