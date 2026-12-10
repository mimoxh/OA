"use client";

import { ExternalLink } from "lucide-react";
import { replyOrcaBotItemAction } from "@/app/(app)/orca/actions";
import { useAction } from "@/components/ui/use-action";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import type { BotDetail } from "@/lib/orca/v3/dto";
import type { DecisionSet } from "@/lib/orca/v3/decision";
import type { BotItemReplyStateDTO } from "@/lib/orca/types";
import { ITEM_BUCKET_META, fmtDuration, fmtRelative, isWorkerItemLinkKind } from "@/lib/orca/v3/ui-shared";
import { ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { OrcaDrawer } from "./orca-drawer";

export type ItemLinkDto = {
  kind: string;
  ref: string;
  title: string | null;
  state: string | null;
  agent: string | null;
  executorHostLabel?: string | null;
  executorInstanceName?: string | null;
  dispatchId: string | null;
  durationMs: number | null;
  report?: string | null;
  href: string | null;
  pr?: { url?: string } | null;
};

export type ItemDto = {
  uid: string;
  number: number | null;
  title: string;
  description?: string | null;
  doneMeans?: string | null;
  statusKey: string;
  version: number;
  waitNote?: string | null;
  closeNote?: string | null;
  decision?: DecisionSet | null;
  replyState?: BotItemReplyStateDTO | null;
  questions?: { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[];
  chat?: { id: string; sessionId?: string | null; title: string | null } | null;
  links?: ItemLinkDto[];
  updatedAt?: string | null;
};

export function itemWorkerSummary(item: ItemDto): string | null {
  const workers = (item.links ?? []).filter((l) => isWorkerItemLinkKind(l.kind));
  if (workers.length === 0) return null;
  const running = workers.filter((l) => l.state && !["succeeded", "failed", "canceled", "cancelled", "done", "stopped"].includes(l.state.toLowerCase())).length;
  return `${workers.length} 个 Worker · ${running} 运行中`;
}

export function BotItemDrawer({
  botId,
  itemUid,
  onClose,
  onMutated,
}: {
  botId: string;
  itemUid: string;
  onClose: () => void;
  onMutated: () => void;
}) {
  const { run } = useAction();
  const res = useOrcaResource<BotDetail>(`/api/orca/bots/${encodeURIComponent(botId)}`, { refreshMs: 30_000 });

  const detail = res.data;
  const items = Object.values((detail?.itemsByStatus ?? {}) as Record<string, ItemDto[]>).flat();
  const item = items.find((it) => it.uid === itemUid) ?? null;

  const chatSessionId = item?.chat?.sessionId ?? null;
  const chatHref = chatSessionId
    ? `/orca?tab=bots&bot=${encodeURIComponent(botId)}&session=${encodeURIComponent(chatSessionId)}`
    : null;

  const handleSubmit = async (payload: { picks: Record<string, string[]>; note: string }): Promise<DecisionSubmitResult> => {
    if (!item) return { ok: false, error: "工作项不存在" };
    const r = await run(
      () =>
        replyOrcaBotItemAction({
          botId,
          itemUid: item.uid,
          ...(item.number != null ? { itemNumber: item.number } : {}),
          version: item.version,
          eventId: item.decision?.eventId ?? null,
          picks: payload.picks,
          note: payload.note || undefined,
        }),
      { refresh: false },
    );
    if (r.ok) {
      const d = r.data as { hostOffline?: boolean } | undefined;
      return { ok: true, hostOffline: d?.hostOffline === true };
    }
    return { ok: false, code: r.code, error: r.error };
  };

  return (
    <OrcaDrawer open onClose={onClose} title={
      <span className="flex min-w-0 items-center gap-2">
        {item?.number != null && <Mono className="text-[12px] text-ink-3">#{item.number}</Mono>}
        <span className="min-w-0 truncate">{item?.title ?? "工作项"}</span>
      </span>
    }>
      {!detail && res.loading && <LoadingRow />}
      {!detail && res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}
      {detail && !item && <div className="py-6 text-center text-[12.5px] text-ink-4">该工作项不存在或已关闭</div>}
      {detail && item && (
        <div className="space-y-4" data-orca-item-drawer>
          <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="inline-flex items-center gap-1">
              <StateDot color={(ITEM_BUCKET_META[item.statusKey] ?? { color: "gray" as const }).color} />
              {(ITEM_BUCKET_META[item.statusKey] ?? { label: item.statusKey }).label}
            </span>
            {item.chat && chatHref && (
              <OrcaLink href={chatHref} className="text-ink-2 underline-offset-2 hover:underline">
                话题：{item.chat.title ?? "未命名"}
              </OrcaLink>
            )}
            {item.chat && !chatHref && (
              <span className="text-ink-3">话题：{item.chat.title ?? "未命名"}</span>
            )}
            {item.updatedAt && <span className="text-[11.5px] text-ink-4">更新 {fmtRelative(item.updatedAt)}</span>}
          </div>

          {item.description && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-4">描述</div>
              <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-2">{item.description}</div>
            </div>
          )}
          {item.doneMeans && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-4">完成标准</div>
              <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-2">{item.doneMeans}</div>
            </div>
          )}
          {item.waitNote && (
            <div className="text-[12.5px] text-ink-3"><span className="text-ink-4">等待说明：</span>{item.waitNote}</div>
          )}
          {item.closeNote && (
            <div className="text-[12.5px] text-ink-3"><span className="text-ink-4">关闭说明：</span>{item.closeNote}</div>
          )}

          {item.statusKey === "needs_you" && (
            <div className="border-y border-line py-3">
              <DecisionCard
                decision={item.decision ?? { eventId: null, context: item.waitNote ?? "", questions: [] }}
                canAnswer
                replyState={item.replyState ?? null}
                sessionHref={chatHref}
                onSubmit={handleSubmit}
                onRefresh={() => {
                  res.refresh();
                  onMutated();
                }}
              />
            </div>
          )}

          {(item.links ?? []).length > 0 && (
            <div>
              <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">关联</div>
              <div className="divide-y divide-line rounded-[8px] border border-line" data-orca-item-links>
                {(item.links ?? []).map((l, i) => (
                  <div key={`${l.kind}-${l.ref}-${i}`} className="px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                      <StateDot color={l.state && !["succeeded", "failed", "canceled", "done"].includes(l.state.toLowerCase()) ? "blue" : "gray"} />
                      <span className="text-[11.5px] text-ink-4">{l.kind}</span>
                      {l.href ? (
                        <OrcaLink href={l.href} className="min-w-0 flex-1 truncate text-ink underline-offset-2 hover:underline">
                          {l.title ?? l.ref}
                        </OrcaLink>
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-ink">{l.title ?? l.ref}</span>
                      )}
                      {l.agent && <Mono className="text-[11px] text-ink-3">{l.agent}</Mono>}
                      {(l.executorInstanceName ?? l.executorHostLabel) && <span className="text-[11.5px] text-ink-3">{l.executorInstanceName ?? l.executorHostLabel}</span>}
                      {l.state && <span className="text-[11.5px] text-ink-3">{l.state}</span>}
                      {l.durationMs != null && <Mono className="text-[11px] text-ink-3">{fmtDuration(l.durationMs)}</Mono>}
                      {l.pr?.url && (
                        <a href={l.pr.url} target="_blank" rel="noreferrer" className="text-ink-3 hover:text-ink" aria-label="PR">
                          <ExternalLink className="size-3" strokeWidth={1.75} />
                        </a>
                      )}
                    </div>
                    {l.report && <div className="mt-1 line-clamp-2 pl-4 text-[12px] text-ink-3">{l.report}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </OrcaDrawer>
  );
}
