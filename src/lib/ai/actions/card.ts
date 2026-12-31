/**
 * 动作草稿 → IM 卡片（纯函数）：L1 执行回执卡（10 分钟内可撤销）、L2 Diff 待确认卡、L3 强确认卡，
 * 以及按个人信任策略免确认执行的 L2 回执（⚡ 标识）与无人值守（定时巡检、AI 工作流）生成的卡片（来源提示）。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { Card, CardAction } from "@/lib/im/types";
import { AI_ACTION_UNDO_WINDOW_MS, aiActionMeta } from "./catalog";
import type { ActionContext, ActionMode, ActionPreview, ActionResult, WriteRisk } from "./types";

export type ActionDraftLike = Pick<
  AiActionDraft,
  "id" | "kind" | "status" | "payload" | "result" | "error" | "userId" | "actionName" | "riskLevel" | "executionMode" | "diffJson" | "undoJson" | "undoneAt" | "decidedAt"
> &
  Partial<Pick<AiActionDraft, "source" | "autoApproved">>;

function parse<T>(json: string | null | undefined): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

/**
 * 回执的撤销截止时间：直接执行（L1 / 信任策略免确认的 L2）或无人值守时生成、本人确认后执行的 L1 卡，
 * 且记录了撤销信息、尚未撤销的才可撤销；人工确认的 L2 / L3 不可撤销。
 */
export function undoDeadline(d: Pick<ActionDraftLike, "status" | "executionMode" | "undoJson" | "decidedAt" | "undoneAt"> & { riskLevel?: string | null }): Date | null {
  const direct = d.executionMode === "direct" || (d.executionMode === "confirm" && d.riskLevel === "L1");
  if (d.status !== "CONFIRMED" || !direct || !d.undoJson || !d.decidedAt || d.undoneAt) return null;
  return new Date(d.decidedAt.getTime() + AI_ACTION_UNDO_WINDOW_MS);
}

/** 无人值守时待拍板卡的来源提示；held 为本可自动执行的 L1 这次没有执行的原因 */
export function unattendedNotice(ctx: Pick<ActionContext, "source" | "proactiveRun" | "workflowRun">, held: string | null = null): string {
  if (ctx.source === "workflow" && !ctx.proactiveRun) {
    const name = ctx.workflowRun?.name;
    return `🔀 来自 AI 工作流${name ? `「${name}」` : ""}：${held ?? "这项操作在无人值守的运行中不会自动执行"}，需你确认后才执行`;
  }
  const name = ctx.proactiveRun?.name;
  return `⏰ 来自定时巡检${name ? `「${name}」` : ""}：后台巡检只生成建议，不会自动修改业务数据，需你确认后才执行`;
}

type Color = NonNullable<Card["status"]>["color"];

function statusOf(status: string, mode: ActionMode): { label: string; color: Color } {
  switch (status) {
    case "CONFIRMED":
      return { label: "已执行", color: "green" };
    case "UNDONE":
      return { label: "已撤销", color: "gray" };
    case "CANCELLED":
      return { label: "已取消", color: "gray" };
    case "FAILED":
      return { label: "失败", color: "red" };
    default:
      return mode === "strong" ? { label: "待强确认", color: "red" } : { label: "待确认", color: "blue" };
  }
}

export function buildActionCard(d: ActionDraftLike, ownerName: string): Card {
  const name = d.actionName ?? d.kind;
  const meta = aiActionMeta(name);
  const preview = parse<ActionPreview>(d.diffJson) ?? { title: meta?.label ?? name };
  const result = parse<ActionResult & { undoSummary?: string }>(d.result);
  const mode = (d.executionMode as ActionMode) || "confirm";
  const status = d.status;
  const deadline = undoDeadline(d);
  const action: CardAction = {
    name,
    risk: (d.riskLevel as WriteRisk) || "L2",
    mode,
    diff: preview.diff ?? [],
    textDiff: preview.textDiff ?? null,
    warning: preview.warning ?? null,
    decision: preview.decision ?? null,
    confirmLabel: preview.confirmLabel ?? null,
    undoUntil: deadline ? deadline.toISOString() : null,
    undoneAt: d.undoneAt ? d.undoneAt.toISOString() : null,
    resultSummary: status === "UNDONE" ? (result?.undoSummary ?? "已撤销，已恢复执行前的状态") : status === "CONFIRMED" ? (result?.summary ?? null) : null,
    trusted: !!d.autoApproved,
    notice: preview.notice ?? null,
    source: d.source ?? null,
  };
  return {
    template: "ai_draft",
    title: preview.title,
    body: preview.summary ?? null,
    fields: (status === "CONFIRMED" ? result?.fields : null) ?? preview.fields ?? [],
    link: status === "CONFIRMED" ? (result?.href ?? preview.href ?? null) : (preview.href ?? null),
    status: statusOf(status, mode),
    draft: {
      id: d.id,
      kind: name,
      kindLabel: meta?.label ?? name,
      ownerId: d.userId,
      ownerName,
      status,
      error: status === "FAILED" ? d.error : null,
      action,
    },
  };
}

/** 卡片消息的纯文本（会话列表预览、全文搜索） */
export function actionCardText(card: Card): string {
  const diff = card.draft?.action?.diff?.map((r) => `${r.label}：${r.before ?? "—"} → ${r.after ?? "—"}`) ?? [];
  return [`[${card.draft?.kindLabel ?? "AI 动作"}] ${card.title}`, card.body, ...diff].filter(Boolean).join("\n").slice(0, 5000);
}
