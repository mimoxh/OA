"use client";

import { ExternalLink } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import type { OrcaAttentionItem, OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import { fmtRelative } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, NeedsYouReply, OrcaLink, SectionTitle } from "./parts";

const SOURCE_ORDER: { key: "bot_item" | "oa_task"; label: string }[] = [
  { key: "bot_item", label: "Bot 待拍板" },
  { key: "oa_task", label: "OA 任务" },
];

function AttentionRow({ item, onMutated }: { item: OrcaAttentionItem; onMutated: () => void }) {
  const color = item.severity === "action" ? "orange" : item.severity === "warning" ? "yellow" : "gray";
  return (
    <div className="px-3 py-2.5" data-orca-attention-item data-orca-attention-source={item.source}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <Dot color={color as never} className="mt-1.5 shrink-0" />
          <div className="min-w-0">
            <div className="text-[13px] text-ink">
              {item.source === "oa_task" && (
                <span className="mr-1.5 text-[11.5px] text-ink-3">
                  {item.kind === "awaiting_approval" ? "待确认方案" : item.kind === "pr_ready" ? "待合并 PR" : ""}
                </span>
              )}
              {item.title}
            </div>
            {item.detail && <div className="mt-0.5 line-clamp-2 text-[12px] text-ink-3">{item.detail}</div>}
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {item.projectName && <Chip>{item.projectName}</Chip>}
              {item.linkedTask && (
                <OrcaLink href={item.linkedTask.href} className="font-mono text-[11px] tabular-nums text-ink-3 hover:text-ink hover:underline">
                  {item.linkedTask.taskCode}
                </OrcaLink>
              )}
            </div>
          </div>
        </div>
        {item.href && (
          <OrcaLink href={item.href} className="shrink-0 text-[12px] text-ink-2 underline-offset-2 hover:underline">
            {item.kind === "pr_ready" ? "去合并" : "查看"}
          </OrcaLink>
        )}
      </div>
      {item.botItem && (
        <div className="mt-2 pl-4">
          <div className="mb-1 text-[12px] text-ink-3">
            {item.botItem.botName}
            {item.botItem.number != null && <Mono className="ml-1.5 text-[11px] text-ink-4">#{item.botItem.number}</Mono>}
          </div>
          <NeedsYouReply botItem={item.botItem} onAnswered={onMutated} onConflict={onMutated} />
        </div>
      )}
    </div>
  );
}

export function OverviewView({
  overview,
  loading,
  error,
  onRetry,
  onMutated,
}: {
  overview: OrcaOverviewDTO | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onMutated: () => void;
}) {
  if (!overview && loading) return <LoadingRow />;
  if (!overview && error) return <ErrorRow error={error} onRetry={onRetry} />;
  if (!overview) return null;

  const attention = overview.attention;
  const groups = SOURCE_ORDER.map((g) => ({ ...g, items: attention.filter((a) => a.source === g.key) })).filter((g) => g.items.length);

  return (
    <div className="space-y-8" data-orca-overview>
      <section>
        <SectionTitle>需要处理</SectionTitle>
        {attention.length === 0 ? (
          <div className="flex items-center gap-2 py-3 text-[13px] text-ink-2" data-orca-all-ready>
            <Dot color="green" />
            全部就绪，暂无需要拍板的事项
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.key}>
                <div className="mb-1.5 text-[12px] font-medium text-ink-3">
                  {g.label} <Mono className="text-ink-4">{g.items.length}</Mono>
                </div>
                <div className="divide-y divide-line rounded-[9px] border border-line">
                  {g.items.map((item) => (
                    <AttentionRow key={item.id} item={item} onMutated={onMutated} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <SectionTitle>正在进行</SectionTitle>
        {overview.activeBotChats.length === 0 && overview.activeAgents.length === 0 ? (
          <div className="py-2 text-[12.5px] text-ink-4">当前没有活跃的 Bot 会话或 Agent</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {overview.activeBotChats.map((c) => (
              <OrcaLink key={c.sessionId} href={c.href} className="oa-row-hover flex items-center gap-3 px-3 py-2.5">
                <Dot color="blue" />
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{c.title}</span>
                {c.botName && <span className="text-[12px] text-ink-3">{c.botName}</span>}
                <Mono className="text-[11.5px] text-ink-4">{fmtRelative(c.lastActivityAt)}</Mono>
              </OrcaLink>
            ))}
            {overview.activeAgents.map((a, i) => {
              const aa = a as { workspaceKey: string; workspaceName: string; branch: string | null; agent: string | null; state: string | null; tool?: string | null; lastSaid?: string | null; instanceName: string; projectName: string | null; orcaProjectId?: string | null; sessionId?: string | null };
              const href = aa.sessionId ? `/orca?tab=sessions&session=${aa.sessionId}` : aa.orcaProjectId ? `/orca?tab=projects&project=${aa.orcaProjectId}` : "/orca?tab=projects";
              return (
                <OrcaLink key={`${aa.workspaceKey}-${i}`} href={href} className="oa-row-hover flex items-center gap-3 px-3 py-2.5">
                  <Dot color="blue" />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                    {aa.projectName ? `${aa.projectName} › ` : ""}{aa.workspaceName}
                    {aa.branch && <Mono className="ml-1 text-[11.5px] text-ink-3">({aa.branch})</Mono>}
                  </span>
                  {aa.agent && <Mono className="text-[11.5px] text-ink-3">{aa.agent}</Mono>}
                  {aa.tool && <span className="text-[11.5px] text-ink-3">{aa.tool}</span>}
                  {aa.lastSaid && <span className="hidden max-w-[240px] truncate text-[12px] text-ink-4 md:inline">{aa.lastSaid}</span>}
                  <span className="text-[12px] text-ink-3">{aa.instanceName}</span>
                </OrcaLink>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <SectionTitle>最近 24 小时完成</SectionTitle>
        {overview.recentDone.length === 0 ? (
          <div className="py-2 text-[12.5px] text-ink-4">最近 24 小时暂无完成记录</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {overview.recentDone.map((row, i) => {
              const r = row as { kind: string; dispatchId?: string; uid?: string; botId?: string; title?: string | null; summary?: string | null; prUrl?: string | null; settledAt?: string | null; at?: string; botName?: string; number?: number | null };
              const href = r.botId && r.uid ? `/orca?tab=bots&bot=${r.botId}&item=${encodeURIComponent(r.uid)}` : "/orca?tab=overview";
              return (
                <div key={`${r.kind}-${r.dispatchId ?? r.uid ?? i}`} className="oa-row-hover flex items-center gap-3 px-3 py-2.5">
                  <Dot color={r.kind === "item" ? "purple" : "green"} />
                  <OrcaLink href={href} className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-ink">{r.title ?? "—"}</span>
                    {r.summary && <span className="mt-0.5 line-clamp-2 block text-[12px] text-ink-3">{r.summary}</span>}
                  </OrcaLink>
                  {r.botName && <span className="text-[12px] text-ink-3">{r.botName}</span>}
                  {r.prUrl && (
                    <a href={r.prUrl} target="_blank" rel="noreferrer" className="shrink-0 text-ink-3 hover:text-ink" onClick={(e) => e.stopPropagation()}>
                      <ExternalLink className="size-3.5" strokeWidth={1.75} />
                    </a>
                  )}
                  <Mono className="text-[11.5px] text-ink-4">{fmtRelative(r.settledAt ?? r.at ?? null)}</Mono>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
