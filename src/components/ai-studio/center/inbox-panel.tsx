"use client";

import Link from "next/link";
import { AlertCircle, ArrowUpRight, CheckCircle2, Clock, Copy, Layers, MessageSquareText, PanelRightOpen, XCircle } from "lucide-react";
import type { InboxItem } from "@/lib/ai/studio/center";
import { STUDIO_MODULES, STUDIO_SOURCES } from "@/lib/ai/studio/center-shared";
import { aiActionSourceMeta } from "@/lib/ai/actions/catalog";
import { copyWithToast } from "@/lib/clipboard";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { FilterPills } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { CardView } from "@/components/im/card-view";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { refreshAiPendingCount } from "@/components/ai-studio/pending-count";
import { cancelAiDraftAction, cancelAiPlanAction } from "@/app/(app)/messages/ai-actions";
import { cn } from "@/lib/utils";

const SOURCE_DOT: Record<string, string> = {
  studio: "bg-[var(--dot-violet)]",
  im: "bg-[var(--dot-blue)]",
  schedule: "bg-[var(--dot-amber)]",
  mcp: "bg-[#c0608a]",
};

const time = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const LINK = "oa-btn-keycap inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium text-ink-2 hover:text-ink pointer-coarse:h-9";

function ItemLinks({ item }: { item: InboxItem }) {
  const studio = useAiStudio();
  const conv = item.conversation;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 px-0.5">
      {conv && conv.studio && item.agent && studio?.enabled && (
        <button type="button" className={LINK} onClick={() => studio.openAgent(item.agent!.id, conv.id)} data-inbox-open-studio>
          <PanelRightOpen className="size-3.5" />
          在 AI Studio 打开原话题
        </button>
      )}
      {conv && !conv.studio && (
        <Link href={`/messages/${conv.id}${conv.seq ? `?seq=${conv.seq}` : ""}`} className={LINK} data-inbox-open-chat>
          <MessageSquareText className="size-3.5" />
          跳转原会话
        </Link>
      )}
      {item.targetHref && (
        <Link href={item.targetHref} className={LINK} data-inbox-open-target>
          打开业务页
          <ArrowUpRight className="size-3.5" />
        </Link>
      )}
    </div>
  );
}

/**
 * 待我拍板收件箱：聚合本人名下待确认 / 失败可重试的单步卡与待批准 / 部分失败的复合计划卡，
 * 直接内嵌 IM 同款卡片（L2 Diff 确认、L3 强确认、计划卡勾选步骤批准 / 拒绝），处理后自动移出并联动导航角标。
 */
export function PendingInboxPanel({
  items,
  total,
  sourceCounts,
  moduleCounts,
  me,
}: {
  items: InboxItem[];
  total: number;
  sourceCounts: Record<string, number>;
  moduleCounts: Record<string, number>;
  me: { id: string; name: string };
}) {
  const studio = useAiStudio();
  const { run, pending } = useAction();

  return (
    <div className="min-w-0 space-y-3" data-studio-inbox>
      <div className="space-y-2 border-b border-line pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="w-8 shrink-0 text-xs font-medium text-ink-4">来源</span>
          <FilterPills param="source" options={STUDIO_SOURCES.map((s) => ({ value: s.key, label: s.label, count: sourceCounts[s.key] ?? 0 }))} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="w-8 shrink-0 text-xs font-medium text-ink-4">模块</span>
          <FilterPills param="module" options={STUDIO_MODULES.map((m) => ({ value: m.key, label: m.label, count: moduleCounts[m.key] ?? 0 }))} />
        </div>
      </div>

      {items.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 />}
          title={total ? "当前筛选下没有待拍板事项" : "没有待我拍板的事项"}
          description="AI 在 IM 对话、AI Studio 侧栏、定时巡检与 Hermes MCP 中生成的待确认卡片和复合计划都会汇聚到这里，就地批准或拒绝。"
        />
      ) : (
        <div className="@container">
          <div className="grid grid-cols-1 items-start gap-3 @3xl:grid-cols-2 @6xl:grid-cols-3" data-inbox-list>
            {items.map((item) => {
              const src = aiActionSourceMeta(item.source);
              const conv = item.conversation;
              const summaryText = [item.card.title, item.card.body].filter(Boolean).join("\n");
              const errorText = item.card.draft?.error || item.card.plan?.error || null;
              const canCancelPending = item.status === "PENDING";
              return (
                <ContextMenuArea
                  key={`${item.kind}:${item.id}`}
                  asChild
                  getItems={() => [
                    // 严守风控红线：右键菜单仅提供安全辅助与取消操作，严禁绕过 L2 Diff 审阅或 L3 强确认的一键批准
                    {
                      key: "open-studio",
                      label: "在 AI Studio 打开原话题",
                      icon: <PanelRightOpen />,
                      hidden: !(conv && conv.studio && item.agent && studio?.enabled),
                      onSelect: () => {
                        if (conv && item.agent && studio?.enabled) studio.openAgent(item.agent.id, conv.id);
                      },
                    },
                    {
                      key: "open-chat",
                      label: "跳转原会话消息",
                      icon: <MessageSquareText />,
                      hidden: !(conv && !conv.studio),
                      href: conv ? `/messages/${conv.id}${conv.seq ? `?seq=${conv.seq}` : ""}` : undefined,
                    },
                    {
                      key: "open-target",
                      label: "打开目标业务页",
                      icon: <ArrowUpRight />,
                      hidden: !item.targetHref,
                      href: item.targetHref ?? undefined,
                    },
                    { kind: "separator", key: "sep-copy" },
                    {
                      key: "copy-summary",
                      label: "复制摘要",
                      icon: <Copy />,
                      hidden: !summaryText,
                      onSelect: () => void copyWithToast(summaryText, "已复制摘要", { label: "摘要" }),
                    },
                    {
                      key: "copy-error",
                      label: "复制失败原因",
                      icon: <AlertCircle />,
                      hidden: !errorText,
                      onSelect: () => {
                        if (errorText) void copyWithToast(errorText, "已复制失败原因", { label: "失败原因" });
                      },
                    },
                    { kind: "separator", key: "sep-cancel" },
                    {
                      key: "cancel",
                      label: item.kind === "plan" ? "取消此复合计划" : "取消待确认项",
                      icon: <XCircle />,
                      danger: true,
                      disabled: pending,
                      hidden: !canCancelPending,
                      onSelect: () => {
                        if (item.kind === "plan") {
                          void run(() => cancelAiPlanAction({ planId: item.id }), {
                            success: "已取消计划",
                            onSuccess: () => refreshAiPendingCount(),
                          });
                        } else {
                          void run(() => cancelAiDraftAction({ draftId: item.id }), {
                            success: "已取消待确认项",
                            onSuccess: () => refreshAiPendingCount(),
                          });
                        }
                      },
                    },
                  ]}
                >
                  <article
                    className="min-w-0 rounded-[11px] border border-line bg-panel-soft/75 p-2.5"
                    data-inbox-item={item.id}
                    data-inbox-kind={item.kind}
                    data-inbox-source={item.source}
                    data-inbox-modules={item.modules.join(",")}
                  >
                    <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2 px-1 text-[11.5px] text-ink-3">
                      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-ink-2" data-inbox-source-badge>
                        <span className={cn("size-[7px] rounded-full", SOURCE_DOT[item.source] ?? SOURCE_DOT.im)} aria-hidden />
                        {src.label}
                      </span>
                      {item.kind === "plan" && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-line bg-white px-1.5 py-px text-[11px] text-ink-2">
                          <Layers className="size-3 text-ink-4" />
                          复合计划
                        </span>
                      )}
                      {item.modules.map((m) => {
                        const meta = STUDIO_MODULES.find((x) => x.key === m)!;
                        return (
                          <span key={m} className="shrink-0 rounded-[5px] border border-line bg-white px-1.5 py-px text-[11px] text-ink-3">
                            {meta.label}
                          </span>
                        );
                      })}
                      {item.agent && <span className="min-w-0 truncate">· {item.agent.name}</span>}
                      {item.reminder && (
                        <span className="inline-flex min-w-0 items-center gap-1 truncate">
                          · <Clock className="size-3 shrink-0" />
                          {item.reminder.name}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>
                        {time(item.createdAt)}
                      </span>
                    </div>
                    <CardView messageId={item.messageId ?? item.id} card={item.card} meId={me.id} fluid />
                    <ItemLinks item={item} />
                  </article>
                </ContextMenuArea>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
