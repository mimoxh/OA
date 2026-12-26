"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowUpRight, Sparkles } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import type { Card } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { useAction } from "@/components/ui/use-action";
import { cardAction } from "@/app/(app)/messages/actions";
import { cancelAiDraftAction, confirmAiDraftAction } from "@/app/(app)/messages/ai-actions";
import { ActionCardView } from "@/components/ai/action-card";
import { ActionPlanCardView } from "@/components/ai/plan-card";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { TaskRefCard } from "./ref-preview";

const DOT_CLS: Record<string, string> = {
  blue: "bg-dot-blue",
  green: "bg-dot-teal",
  red: "bg-dot-red",
  orange: "bg-dot-amber",
  gray: "bg-dot-gray",
};

/** 机器人/业务卡片；fluid：铺满容器宽度（AI Studio 侧栏） */
export function CardView({ messageId, card, meId, fluid = false }: { messageId: string; card: Card; meId: string; fluid?: boolean }) {
  if (card.template === "task" && card.ref?.type === "task") return <TaskRefCard taskId={card.ref.id} fluid={fluid} />;
  if (card.template === "ai_plan" && card.plan) return <ActionPlanCardView card={card} meId={meId} fluid={fluid} />;
  if (card.template === "ai_draft" && card.draft?.action) return <ActionCardView card={card} meId={meId} fluid={fluid} />;
  if (card.template === "ai_draft" && card.draft) return <DraftCardView card={card} meId={meId} fluid={fluid} />;
  return <BizCardView messageId={messageId} card={card} fluid={fluid} />;
}

const CARD_CLS = "w-[320px] max-w-[80vw] overflow-hidden oa-spotlight rounded-[10px] border border-line bg-canvas shadow-card max-md:max-w-full";
const cardCls = (fluid: boolean) =>
  fluid ? "oa-spotlight w-full overflow-hidden rounded-[10px] border border-line bg-canvas shadow-card" : CARD_CLS;

function BizCardView({ messageId, card, fluid }: { messageId: string; card: Card; fluid: boolean }) {
  const { run, pending } = useAction();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [comment, setComment] = useState("");

  const act = (action: "approve" | "reject", c?: string) =>
    run(() => cardAction({ messageId, action, comment: c }), {
      refresh: false,
      success: action === "approve" ? "已同意" : "已驳回",
      onSuccess: () => {
        setRejectOpen(false);
        setComment("");
      },
    });

  return (
    <div className={cardCls(fluid)} onPointerMove={updateSpotlightCoords}>
      <div className="p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 text-[14px] font-semibold leading-snug text-ink">{card.title}</div>
          {card.status && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-ink-2">
              <span className={cn("size-[7px] shrink-0 rounded-full", DOT_CLS[card.status.color] ?? DOT_CLS.gray)} />
              {card.status.label}
            </span>
          )}
        </div>
        {card.body && <div className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed text-ink-2">{card.body}</div>}
        {!!card.fields?.length && (
          <div className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-[7px] border border-line bg-panel-soft px-2.5 py-2">
            {card.fields.map((f, i) => (
              <div key={i} className="contents">
                <span className="text-[12px] text-ink-3">{f.label}</span>
                <span className="truncate text-[12px] text-ink">{f.value}</span>
              </div>
            ))}
          </div>
        )}
        {card.actor && (
          <div className="mt-2.5 flex items-center gap-1.5 text-[12px] text-ink-2">
            <Avatar name={card.actor.name} color={card.actor.avatarColor} size={18} />
            {card.actor.name}
          </div>
        )}
        {(card.actions?.length || card.link) && (
          <div className="mt-3 flex items-center gap-2 border-t border-line pt-2.5">
            {card.actions?.map((a) =>
              a.key === "approve" ? (
                <button
                  key={a.key}
                  disabled={pending}
                  onClick={() => act("approve")}
                  className="oa-btn-obsidian h-7 flex-1 rounded-[7px] px-3 text-[13px] font-medium disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
                >
                  {a.label}
                </button>
              ) : (
                <button
                  key={a.key}
                  disabled={pending}
                  onClick={() => setRejectOpen(true)}
                  className="oa-btn-keycap h-7 flex-1 rounded-[7px] px-3 text-[13px] font-medium text-ink disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
                >
                  {a.label}
                </button>
              ),
            )}
            {card.link && (
              <Link
                href={card.link}
                className={cn(
                  "oa-btn-keycap flex h-7 items-center justify-center gap-1 rounded-[7px] px-3 text-[13px] font-medium text-ink-2 pointer-coarse:h-10 pointer-coarse:text-sm",
                  card.actions?.length ? "" : "flex-1",
                )}
              >
                查看详情
                <ArrowUpRight className="size-3.5" />
              </Link>
            )}
          </div>
        )}
      </div>
      <Dialog open={rejectOpen} onOpenChange={setRejectOpen}>
        <DialogContent
          title="驳回审批"
          footer={
            <>
              <button onClick={() => setRejectOpen(false)} className="h-8 rounded-md px-3 text-[13px] text-ink-2 hover:bg-hover">
                取消
              </button>
              <button
                onClick={() => act("reject", comment)}
                disabled={!comment.trim() || pending}
                className="h-8 rounded-md bg-danger px-3 text-[13px] font-medium text-white disabled:opacity-50"
              >
                确认驳回
              </button>
            </>
          }
        >
          <textarea
            autoFocus
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={3}
            maxLength={1000}
            placeholder="请填写驳回意见（必填）"
            className="w-full resize-none rounded-md border border-line-strong p-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

const DRAFT_CONFIRM_LABEL: Record<string, string> = {
  create_doc: "确认创建",
  create_task: "确认创建",
  approval_draft: "确认并填写",
  create_event: "确认创建",
  crm_followup: "确认记录",
  send_message: "确认发送",
  create_reminder: "确认创建",
};
const DRAFT_LINK_LABEL: Record<string, string> = {
  create_doc: "打开文档",
  create_task: "查看任务",
  approval_draft: "继续填写并提交",
  create_event: "查看日程",
  crm_followup: "查看客户",
  send_message: "查看会话",
  create_reminder: "查看会话",
};
const DRAFT_DONE_LABEL: Record<string, string> = {
  create_doc: "已创建文档",
  create_task: "已创建任务",
  approval_draft: "已保存草稿",
  create_event: "已创建日程",
  crm_followup: "已记录跟进",
  send_message: "已发送",
  create_reminder: "已创建定时任务",
};

type DraftOverride = { status: string; error?: string | null; href?: string | null };

/** AI 写操作的待确认卡片：只有发起人本人看到确认 / 取消按钮，其他成员只能查看 */
function DraftCardView({ card, meId, fluid }: { card: Card; meId: string; fluid: boolean }) {
  const router = useRouter();
  const draft = card.draft!;
  const { run, pending } = useAction();
  // 实时事件到达前先用操作结果刷新卡片；卡片内容更新后以服务端为准
  const [override, setOverride] = useState<{ base: Card; v: DraftOverride } | null>(null);
  const local = override?.base === card ? override.v : null;
  const status = local?.status ?? draft.status;
  const error = local ? local.error : draft.error;
  const href = local?.href ?? card.link;
  const isOwner = draft.ownerId === meId;
  const actionable = status === "PENDING" || status === "FAILED";
  const color = status === "CONFIRMED" ? "green" : status === "FAILED" ? "red" : status === "CANCELLED" ? "gray" : "blue";
  const statusLabel = local
    ? status === "CONFIRMED"
      ? (DRAFT_DONE_LABEL[draft.kind] ?? "已确认")
      : status === "FAILED"
        ? "失败"
        : status === "CANCELLED"
          ? "已取消"
          : "待确认"
    : (card.status?.label ?? "待确认");

  const confirm = () =>
    run(() => confirmAiDraftAction({ draftId: draft.id }), {
      refresh: false,
      success:
        draft.kind === "approval_draft"
          ? "已保存审批草稿"
          : draft.kind === "crm_followup"
            ? "已记录"
            : draft.kind === "send_message"
              ? "已发送"
              : draft.kind === "create_reminder"
                ? "已创建定时任务"
                : "已创建",
      onSuccess: (r) => {
        setOverride({ base: card, v: { status: r.status, error: r.error, href: r.result?.href ?? null } });
        if (draft.kind === "approval_draft" && r.result?.href) router.push(r.result.href);
      },
    }).then((r) => {
      if (!r.ok) setOverride({ base: card, v: { status: "FAILED", error: r.error } });
    });
  const cancel = () =>
    run(() => cancelAiDraftAction({ draftId: draft.id }), {
      refresh: false,
      success: "已取消",
      onSuccess: (r) => setOverride({ base: card, v: { status: r.status, error: null } }),
    });

  return (
    <div className={cardCls(fluid)} data-ai-draft={draft.kind} onPointerMove={updateSpotlightCoords}>
      <div className="p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1 text-[11.5px] text-ink-3">
            <Sparkles className="size-3 shrink-0 text-ink-2" />
            <span className="truncate">AI 草稿 · {draft.kindLabel}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-ink-2">
            <span className={cn("size-[7px] shrink-0 rounded-full", DOT_CLS[color] ?? DOT_CLS.gray)} />
            {statusLabel}
          </span>
        </div>
        <div className="mt-1.5 break-words text-[14px] font-semibold leading-snug text-ink">{card.title}</div>
        {card.body && <div className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-2">{card.body}</div>}
        {!!card.fields?.length && (
          <div className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-[7px] border border-line bg-panel-soft px-2.5 py-2">
            {card.fields.map((f, i) => (
              <div key={i} className="contents">
                <span className="text-[12px] text-ink-3">{f.label}</span>
                <span className="truncate text-[12px] text-ink">{f.value}</span>
              </div>
            ))}
          </div>
        )}
        {status === "FAILED" && error && (
          <div className="mt-2 flex items-start gap-1.5 rounded-[7px] border border-dot-red/25 bg-panel-soft px-2.5 py-1.5 text-[12px] text-danger">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 break-words">执行失败：{error}</span>
          </div>
        )}
        {actionable && !isOwner && <div className="mt-2.5 border-t border-line pt-2.5 text-[12px] text-ink-3">仅 {draft.ownerName} 本人可以确认</div>}
        {actionable && isOwner && (
          <div className="mt-3 flex items-center gap-2 border-t border-line pt-2.5">
            <button
              disabled={pending}
              onClick={confirm}
              className="oa-btn-obsidian h-7 flex-1 rounded-[7px] px-3 text-[13px] font-medium disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
            >
              {status === "FAILED" ? "重新确认" : (DRAFT_CONFIRM_LABEL[draft.kind] ?? "确认")}
            </button>
            <button
              disabled={pending}
              onClick={cancel}
              className="oa-btn-keycap h-7 flex-1 rounded-[7px] px-3 text-[13px] font-medium text-ink disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
            >
              取消
            </button>
          </div>
        )}
        {status === "CONFIRMED" && href && (
          <div className="mt-3 flex items-center border-t border-line pt-2.5">
            <Link
              href={href}
              className="oa-btn-keycap flex h-7 flex-1 items-center justify-center gap-1 rounded-[7px] px-3 text-[13px] font-medium text-ink-2 pointer-coarse:h-10 pointer-coarse:text-sm"
            >
              {DRAFT_LINK_LABEL[draft.kind] ?? "查看详情"}
              <ArrowUpRight className="size-3.5" />
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
