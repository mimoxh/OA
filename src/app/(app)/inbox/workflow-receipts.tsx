"use client";

import { ActionCardView } from "@/components/ai/action-card";
import { useInboxRefresh } from "@/components/inbox/use-inbox-refresh";
import { formatDateTime } from "@/lib/format";
import type { WorkflowCardItem } from "@/lib/inbox/workflow";

/** 工作流的执行回执（撤销）。卡片与聊天里的相同，操作由服务端再次校验本人 */
export function WorkflowReceipts({ items, meId }: { items: WorkflowCardItem[]; meId: string }) {
  useInboxRefresh();
  if (!items.length) return null;
  return (
    <section className="@container py-4" data-inbox-workflow="receipt">
      <h3 className="mb-2 px-2 text-xs font-medium text-ink-3">最近的执行回执，可撤销的 10 分钟内有效</h3>
      <div className="grid grid-cols-1 items-start gap-5 @3xl:grid-cols-2">
        {items.map((item) => (
          <article key={item.id} className="min-w-0" data-inbox-workflow-item={item.id}>
            <div className="mb-1.5 flex min-w-0 items-baseline justify-between gap-2 px-2 text-xs text-ink-3">
              <span className="truncate">{item.workflowName ?? "工作流"}</span>
              <time className="shrink-0 font-mono" dateTime={item.at}>
                {formatDateTime(item.at)}
              </time>
            </div>
            <ActionCardView card={item.card} meId={meId} fluid />
          </article>
        ))}
      </div>
    </section>
  );
}
