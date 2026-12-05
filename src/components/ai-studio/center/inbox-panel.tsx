"use client";

import Link from "next/link";
import { ArrowUpRight, MessageSquareText, PanelRightOpen } from "lucide-react";
import type { InboxItem } from "@/lib/ai/studio/center";
import { STUDIO_MODULES, STUDIO_SOURCES } from "@/lib/ai/studio/center-shared";
import { aiActionSourceMeta } from "@/lib/ai/actions/catalog";
import { FilterPills } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { CardView } from "@/components/im/card-view";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { cn } from "@/lib/utils";

const SOURCE_CLS: Record<string, string> = {
  studio: "bg-tag-purple text-tag-purple-ink",
  im: "bg-tag-blue text-tag-blue-ink",
  schedule: "bg-tag-orange text-tag-orange-ink",
  mcp: "bg-tag-pink text-tag-pink-ink",
};

const time = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const LINK = "inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-white px-2 text-xs text-ink-2 hover:bg-hover pointer-coarse:h-9";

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
  return (
    <div className="min-w-0 space-y-3" data-studio-inbox>
      <div className="space-y-1.5 rounded-lg border border-line bg-white p-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 text-xs font-medium text-ink-3">来源</span>
          <FilterPills param="source" options={STUDIO_SOURCES.map((s) => ({ value: s.key, label: `${s.emoji} ${s.label}`, count: sourceCounts[s.key] ?? 0 }))} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 text-xs font-medium text-ink-3">模块</span>
          <FilterPills param="module" options={STUDIO_MODULES.map((m) => ({ value: m.key, label: `${m.emoji} ${m.label}`, count: moduleCounts[m.key] ?? 0 }))} />
        </div>
      </div>

      {items.length === 0 ? (
        <EmptyState
          icon="🎉"
          title={total ? "当前筛选下没有待拍板事项" : "没有待我拍板的事项"}
          description="AI 在 IM 对话、AI Studio 侧栏、定时巡检与 Hermes MCP 中生成的待确认卡片和复合计划都会汇聚到这里，就地批准或拒绝。"
        />
      ) : (
        <div className="@container">
          <div className="grid grid-cols-1 items-start gap-3 @3xl:grid-cols-2 @6xl:grid-cols-3" data-inbox-list>
            {items.map((item) => {
              const src = aiActionSourceMeta(item.source);
              return (
                <article
                  key={`${item.kind}:${item.id}`}
                  className="min-w-0 rounded-xl border border-line bg-sidebar/60 p-2"
                  data-inbox-item={item.id}
                  data-inbox-kind={item.kind}
                  data-inbox-source={item.source}
                  data-inbox-modules={item.modules.join(",")}
                >
                  <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1 px-0.5 text-[11px] text-ink-3">
                    <span className={cn("shrink-0 rounded px-1.5 py-px", SOURCE_CLS[item.source] ?? SOURCE_CLS.im)} data-inbox-source-badge>
                      {src.emoji} {src.label}
                    </span>
                    {item.kind === "plan" && <span className="shrink-0 rounded bg-white px-1.5 py-px text-ink-2">🧭 复合计划</span>}
                    {item.modules.map((m) => {
                      const meta = STUDIO_MODULES.find((x) => x.key === m)!;
                      return (
                        <span key={m} className="shrink-0 rounded bg-white px-1.5 py-px text-ink-2">
                          {meta.emoji} {meta.label}
                        </span>
                      );
                    })}
                    {item.agent && <span className="min-w-0 truncate">· {item.agent.name}</span>}
                    {item.reminder && <span className="min-w-0 truncate">· ⏰ {item.reminder.name}</span>}
                    <span className="ml-auto shrink-0 tabular-nums" suppressHydrationWarning>
                      {time(item.createdAt)}
                    </span>
                  </div>
                  <CardView messageId={item.messageId ?? item.id} card={item.card} meId={me.id} fluid />
                  <ItemLinks item={item} />
                </article>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
