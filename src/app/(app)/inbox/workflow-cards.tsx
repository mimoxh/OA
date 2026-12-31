"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { ActionCardView } from "@/components/ai/action-card";
import { subscribeRealtime } from "@/components/realtime/provider";
import { EmptyState } from "@/components/ui/page";
import { formatDateTime } from "@/lib/format";
import type { WorkflowCardItem } from "@/lib/inbox/workflow";

/** 工作流的待办（确认 / 取消）与执行回执（撤销）。卡片与聊天里的相同，操作由服务端再次校验本人 */
export function WorkflowCards({ kind, items, meId }: { kind: "todo" | "receipt"; items: WorkflowCardItem[]; meId: string }) {
  const router = useRouter();
  // 有新待办，或在别处处理、撤销了：重新读取
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeRealtime((e) => {
      if (e.type !== "ai.pending" && e.type !== "ai.changed" && e.type !== "reconnected") return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => router.refresh(), 300);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [router]);

  if (!items.length) {
    if (kind === "receipt") return null;
    return <EmptyState icon={<CheckCircle2 />} title="没有待你确认的操作" description="AI 工作流里需要你本人确认的写操作会出现在这里，确认后流程继续运行。" />;
  }
  return (
    <section className="@container py-4" data-inbox-workflow={kind}>
      <h3 className="mb-2 px-2 text-xs font-medium text-ink-3">{kind === "todo" ? "等你确认，7 天内没有处理会按取消继续" : "最近的执行回执，可撤销的 10 分钟内有效"}</h3>
      <div className="grid grid-cols-1 items-start gap-5 @3xl:grid-cols-2">
        {items.map((item) => (
          <article key={item.id} className="min-w-0" data-inbox-workflow-item={item.id}>
            <div className="mb-1.5 flex min-w-0 items-baseline justify-between gap-2 px-2 text-xs text-ink-3">
              <span className="truncate">{item.workflowName ?? "AI 工作流"}</span>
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
