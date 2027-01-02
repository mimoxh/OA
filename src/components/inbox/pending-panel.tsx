"use client";

import Link from "next/link";
import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowUpRight, CheckCircle2, Copy, MessageSquareText, PanelRightOpen, XCircle } from "lucide-react";
import { decideApproval } from "@/app/(app)/oa/approvals/actions";
import { cancelAiDraftAction, cancelAiPlanAction } from "@/app/(app)/messages/ai-actions";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { CardView } from "@/components/im/card-view";
import { refreshInboxCount } from "@/components/shell/use-inbox-count";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FilterPillLabel, filterPillClass } from "@/components/ui/common";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { Textarea } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { aiActionSourceMeta } from "@/lib/ai/actions/catalog";
import type { InboxItem } from "@/lib/ai/studio/center";
import { STUDIO_MODULES } from "@/lib/ai/studio/center-shared";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime, formatRelative } from "@/lib/format";
import type { PendingApproval, PendingItem } from "@/lib/inbox/pending";
import { PENDING_SOURCES, type PendingFilter } from "@/lib/inbox/shared";
import { cn } from "@/lib/utils";
import { useInboxRefresh } from "./use-inbox-refresh";

type Group = (typeof PENDING_SOURCES)[number]["key"];

const GROUP_COLOR = { approval: "brown", workflow: "green", assistant: "purple" } as const;
const groupOf = (i: PendingItem): Group => (i.kind === "approval" ? "approval" : i.group);
const keyOf = (i: PendingItem) => `${i.kind}:${i.id}`;
const LINK = "oa-btn-keycap inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium text-ink-2 hover:text-ink pointer-coarse:h-9";

/** 卡片从哪里来：流程、定时巡检，或对话与助手 */
function originOf(item: InboxItem): string {
  if (item.workflow) return `流程「${item.workflow}」`;
  if (item.reminder) return `定时巡检「${item.reminder.name}」`;
  return [aiActionSourceMeta(item.source).label, item.agent?.name].filter(Boolean).join(" · ");
}

const isStrong = (item: InboxItem) => item.card.draft?.action?.risk === "L3";
const suggestionText = (s: NonNullable<InboxItem["approval"]>) => `建议${s.decision === "approve" ? "同意" : "驳回"}${s.comment ? `：${s.comment}` : ""}`;

function rowOf(i: PendingItem): { title: string; from: string; note: string | null } {
  if (i.kind === "approval") return { title: i.approval.title, from: [i.approval.applicant.name, i.approval.stepName].filter(Boolean).join(" · "), note: i.suggestion ? "AI 有建议" : null };
  return { title: i.item.card.title, from: originOf(i.item), note: isStrong(i.item) ? "强确认" : i.item.status === "FAILED" || i.item.status === "PARTIAL_FAILED" ? "执行失败" : null };
}

const conversationHref = (c: NonNullable<InboxItem["conversation"]>) => `/messages/${c.id}${c.seq ? `?seq=${c.seq}` : ""}`;

/** 类别筛选；旧地址带来的具体来源归在「AI 助手」下，并和模块一起列成可清除的条件 */
function Filters({ counts, filter }: { counts: Record<"all" | Group, number>; filter: PendingFilter }) {
  const router = useRouter();
  const pathname = usePathname();
  const go = (source: string) => router.replace(`${pathname}?filter=todo${source ? `&source=${source}` : ""}`);
  const detail = filter.source && !PENDING_SOURCES.some((s) => s.key === filter.source) ? aiActionSourceMeta(filter.source).label : null;
  const moduleLabel = STUDIO_MODULES.find((m) => m.key === filter.module)?.label;
  const narrowed = [detail, moduleLabel].filter(Boolean).join("、");
  const current = detail ? "assistant" : (filter.source ?? "");
  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-line py-2.5" data-pending-filters>
      {[{ key: "", label: "全部", n: counts.all }, ...PENDING_SOURCES.map((s) => ({ key: s.key as string, label: s.label, n: counts[s.key] }))].map((o) => (
        <button key={o.key} type="button" aria-pressed={current === o.key} onClick={() => go(o.key)} className={filterPillClass(current === o.key)} data-pending-source={o.key || "all"}>
          <FilterPillLabel label={o.label} count={o.n} active={current === o.key} />
        </button>
      ))}
      {narrowed && (
        <button type="button" onClick={() => go(current)} className="px-2 text-xs text-ink-3 hover:text-ink">
          只看{narrowed}，清除
        </button>
      )}
    </div>
  );
}

function ApprovalDetail({ approval, suggestion, meId, at }: { approval: PendingApproval; suggestion: InboxItem | null; meId: string; at: string }) {
  const { run, pending } = useAction();
  const [comment, setComment] = useState("");
  const advice = suggestion?.approval ?? null;
  const decide = (action: "APPROVE" | "REJECT") =>
    void run(() => decideApproval({ instanceId: approval.id, action, comment: comment.trim() || undefined }), {
      success: action === "APPROVE" ? "已同意" : "已驳回",
      onSuccess: refreshInboxCount,
    });
  return (
    <div className="min-w-0" data-pending-approval={approval.id}>
      <div className="flex items-center gap-2 text-[13px] text-ink-2">
        <Dot color={GROUP_COLOR.approval} />
        审批单
        <span className="font-mono text-xs text-ink-3">{approval.no}</span>
      </div>
      <h2 className="mt-1.5 break-words text-[17px] font-semibold tracking-[-0.015em] text-ink">{approval.title}</h2>
      <p className="mt-1 text-[13px] text-ink-3">
        {approval.applicant.name} · {approval.flow.name}
        {approval.stepName && ` · ${approval.stepName}`} · <span className="font-mono">{formatDateTime(at)}</span>
      </p>
      {approval.fields.length > 0 && (
        <dl className="mt-4 grid grid-cols-[minmax(72px,auto)_minmax(0,1fr)] gap-x-5 gap-y-2 text-[13px]">
          {approval.fields.map((f) => (
            <div key={f.label} className="contents">
              <dt className="text-ink-3">{f.label}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words text-ink">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-4 border-t border-line pt-4">
        {suggestion?.source === "workflow" ? (
          <>
            <p className="mb-2 text-[13px] text-ink-2">{originOf(suggestion)}正在等你处理这张审批单，在下面决定后流程会继续。</p>
            <CardView messageId={suggestion.messageId ?? suggestion.id} card={suggestion.card} meId={meId} fluid />
          </>
        ) : (
          <>
            {suggestion && advice && (
              <div className="mb-3 text-[13px] text-ink-2" data-pending-suggestion={suggestion.id}>
                <span className="text-ink-3">{suggestion.agent?.name ?? "AI 助手"}</span> {suggestionText(advice)}
                {advice.comment && comment !== advice.comment && (
                  <button type="button" onClick={() => setComment(advice.comment!)} className="ml-2 text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                    填入意见
                  </button>
                )}
              </div>
            )}
            <Textarea rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="审批意见，驳回时必填" aria-label="审批意见" />
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="primary" loading={pending} onClick={() => decide("APPROVE")} data-pending-approve>
                同意
              </Button>
              <Button variant="danger" disabled={pending || !comment.trim()} title={comment.trim() ? undefined : "先填写驳回原因"} onClick={() => decide("REJECT")} data-pending-reject>
                驳回
              </Button>
              <Link href={approval.href} className={LINK}>
                查看审批单
                <ArrowUpRight className="size-3.5" />
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AiDetail({ item, group, meId }: { item: InboxItem; group: "workflow" | "assistant"; meId: string }) {
  const studio = useAiStudio();
  const conv = item.conversation;
  const inStudio = !!(conv?.studio && item.agent && studio?.enabled);
  return (
    <div className="min-w-0" data-pending-card={item.id}>
      <div className="mb-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-2">
        <Dot color={GROUP_COLOR[group]} />
        {originOf(item)}
        <span className="ml-auto font-mono text-xs text-ink-3">{formatDateTime(item.createdAt)}</span>
      </div>
      <CardView messageId={item.messageId ?? item.id} card={item.card} meId={meId} fluid />
      {group === "workflow" && <p className="mt-2 text-xs text-ink-3">流程在等你处理。7 天内没有处理，会按取消继续运行。</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {inStudio && (
          <button type="button" className={LINK} onClick={() => studio!.openAgent(item.agent!.id, conv!.id)}>
            <PanelRightOpen className="size-3.5" />
            打开原话题
          </button>
        )}
        {conv && !conv.studio && (
          <Link href={conversationHref(conv)} className={LINK}>
            <MessageSquareText className="size-3.5" />
            查看原会话
          </Link>
        )}
        {item.targetHref && (
          <Link href={item.targetHref} className={LINK}>
            打开业务页
            <ArrowUpRight className="size-3.5" />
          </Link>
        )}
      </div>
    </div>
  );
}

function PendingRow({ i, active, onPick }: { i: PendingItem; active: boolean; onPick: () => void }) {
  const { run, pending } = useAction();
  const group = groupOf(i);
  const { title, from, note } = rowOf(i);
  const ai = i.kind === "ai" ? i.item : null;
  const href = i.kind === "approval" ? i.approval.href : ai!.targetHref;
  return (
    <ContextMenuArea
      asChild
      // 右键菜单只放查看、复制与取消；同意与确认必须在详情里核对内容后操作
      getItems={() => [
        { key: "open", label: i.kind === "approval" ? "查看审批单" : "打开业务页", icon: <ArrowUpRight />, hidden: !href, href: href ?? undefined },
        { key: "chat", label: "查看原会话", icon: <MessageSquareText />, hidden: !ai?.conversation || ai.conversation.studio, href: ai?.conversation ? conversationHref(ai.conversation) : undefined },
        { key: "copy", label: "复制标题", icon: <Copy />, onSelect: () => void copyWithToast(title, "已复制标题", { label: "标题" }) },
        { kind: "separator", key: "sep" },
        {
          key: "cancel",
          label: "取消这项操作",
          icon: <XCircle />,
          danger: true,
          disabled: pending,
          hidden: ai?.status !== "PENDING",
          onSelect: () => {
            if (ai) void run<unknown>(() => (ai.kind === "plan" ? cancelAiPlanAction({ planId: ai.id }) : cancelAiDraftAction({ draftId: ai.id })), { success: "已取消", onSuccess: refreshInboxCount });
          },
        },
      ]}
    >
      <li className="border-b border-line">
        <button
          type="button"
          onClick={onPick}
          aria-current={active ? "true" : undefined}
          className={cn("block w-full min-w-0 px-2.5 py-3 text-left max-md:px-1", active ? "md:bg-active" : "oa-row-hover")}
          data-pending-item={keyOf(i)}
          data-pending-group={group}
        >
          <span className="flex min-w-0 items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-[14px] font-medium text-ink">{title}</span>
            <time className="shrink-0 font-mono text-[11px] text-ink-3" dateTime={i.at} title={formatDateTime(i.at)} suppressHydrationWarning>
              {formatRelative(i.at)}
            </time>
          </span>
          <span className="mt-1 flex min-w-0 items-center justify-between gap-3 text-[12px] text-ink-3">
            <span className="min-w-0 truncate">{from}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <Dot color={GROUP_COLOR[group]} />
              {PENDING_SOURCES.find((s) => s.key === group)!.label}
              {note && ` · ${note}`}
            </span>
          </span>
        </button>
      </li>
    </ContextMenuArea>
  );
}

/**
 * 待我处理：左侧列表，右侧详情与操作。手机上一次只显示一栏，点开一项再返回。
 * AI 与工作流的卡片和聊天里的相同，确认、取消由服务端再次校验本人。
 */
export function PendingPanel({ items, counts, filter, meId }: { items: PendingItem[]; counts: Record<"all" | Group, number>; filter: PendingFilter; meId: string }) {
  const params = useSearchParams();
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  useInboxRefresh();
  const picked = items.find((i) => keyOf(i) === pickedKey) ?? null;
  const shown = picked ?? items[0];
  return (
    <div className="min-w-0" data-inbox-pending={params.get("source") ?? ""}>
      <Filters counts={counts} filter={filter} />
      {!shown ? (
        <div className="py-5">
          <EmptyState
            icon={<CheckCircle2 />}
            title={counts.all ? "这个分类下没有待处理的事项" : "没有待你处理的事项"}
            description="审批单、工作流和 AI 助手需要你决定的事会出现在这里。"
          />
        </div>
      ) : (
        <div className="grid min-w-0 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          <ul className={cn("min-w-0 md:border-r md:border-line", picked && "max-md:hidden")} data-pending-list>
            {items.map((i) => (
              <PendingRow key={keyOf(i)} i={i} active={i === shown} onPick={() => setPickedKey(keyOf(i))} />
            ))}
          </ul>
          <section className={cn("min-w-0 py-5 md:pl-7", !picked && "max-md:hidden")} aria-label="待办详情" data-pending-detail>
            <div className="md:sticky md:top-5">
              <button type="button" onClick={() => setPickedKey(null)} className="mb-4 inline-flex h-9 items-center gap-1 text-[13px] text-ink-2 md:hidden">
                <ArrowLeft className="size-4" />
                返回列表
              </button>
              {shown.kind === "approval" ? (
                <ApprovalDetail key={keyOf(shown)} approval={shown.approval} suggestion={shown.suggestion} at={shown.at} meId={meId} />
              ) : (
                <AiDetail key={keyOf(shown)} item={shown.item} group={shown.group} meId={meId} />
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
