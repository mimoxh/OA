"use client";

import { useEffect, useState } from "react";

import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dot } from "@/components/ui/badge";
import { useAction } from "@/components/ui/use-action";
import { decideProjectSuggestionAction } from "@/app/(app)/orca/actions";
import type { OrcaAttentionItem, OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import { fmtDuration, fmtRelative, workerStateMeta } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, NeedsYouReply, OrcaLink, SectionTitle } from "./parts";

const SOURCE_ORDER: { key: string; label: string; kinds: string[] }[] = [
  { key: "bot_item", label: "Bot 待拍板", kinds: [] },
  { key: "oa_task", label: "OA 任务", kinds: [] },
  { key: "worker", label: "Worker", kinds: [] },
  { key: "system", label: "系统", kinds: [] },
];

function SuggestionCard({ item, onDecided }: { item: OrcaAttentionItem; onDecided: () => void }) {
  const { run, pending } = useAction();
  const sg = item.suggestion!;
  const decide = (decision: "ACCEPT" | "IGNORE") => {
    void run(() => decideProjectSuggestionAction(sg.id, decision), { success: decision === "ACCEPT" ? "已确认合并" : "已忽略该建议", onSuccess: onDecided });
  };
  return (
    <div className="space-y-2">
      <div className="text-[13px] text-ink-2">
        {sg.a.displayName}
        {sg.a.instanceName && <span className="text-ink-3"> @ {sg.a.instanceName}</span>}
        <span className="mx-1.5 text-ink-4">⇋</span>
        {sg.b.displayName}
        {sg.b.instanceName && <span className="text-ink-3"> @ {sg.b.instanceName}</span>}
      </div>
      {sg.reason && <div className="text-[12px] text-ink-3">{sg.reason}</div>}
      <div className="flex gap-2">
        <Button size="xs" variant="primary" loading={pending} onClick={() => decide("ACCEPT")}>确认合并</Button>
        <Button size="xs" loading={pending} onClick={() => decide("IGNORE")}>忽略</Button>
      </div>
    </div>
  );
}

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
                <span className="mr-1.5 text-[11.5px] text-ink-3">{item.kind === "awaiting_approval" ? "待确认方案" : item.kind === "pr_ready" ? "待合并 PR" : ""}</span>
              )}
              {item.title}
            </div>
            {item.detail && <div className="mt-0.5 line-clamp-2 text-[12px] text-ink-3">{item.detail}</div>}
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {item.instanceName && <Chip>{item.instanceName}</Chip>}
              {item.projectName && <Chip>{item.projectName}</Chip>}
            </div>
          </div>
        </div>
        {item.href && (
          <OrcaLink href={item.href} className="shrink-0 text-[12px] text-ink-2 underline-offset-2 hover:underline">
            查看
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
      {item.suggestion && (
        <div className="mt-2 pl-4">
          <SuggestionCard item={item} onDecided={onMutated} />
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
  // 运行时长走 30s 走针，避免渲染期调用 Date.now()
  const [clockNow, setClockNow] = useState(0);
  useEffect(() => {
    const first = setTimeout(() => setClockNow(Date.now()), 1_000);
    const t = setInterval(() => setClockNow(Date.now()), 30_000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, []);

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
            全部就绪，暂无需要处理的事项
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.key}>
                <div className="mb-1.5 text-[12px] font-medium text-ink-3">{g.label} <Mono className="text-ink-4">{g.items.length}</Mono></div>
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
        {overview.activeWorkers.length === 0 && overview.activeAgents.length === 0 ? (
          <div className="py-2 text-[12.5px] text-ink-4">当前没有运行中的 Worker 或活跃 Agent</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {overview.activeWorkers.map((w) => {
              const meta = workerStateMeta(w.state);
              return (
                <OrcaLink key={w.dispatchId} href={`/orca?tab=runs&worker=${encodeURIComponent(w.dispatchId)}`} className="oa-row-hover flex items-center gap-3 px-3 py-2.5">
                  <Dot color={meta.color as never} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{w.title ?? w.dispatchId}</span>
                  {w.agent && <Mono className="text-[11.5px] text-ink-3">{w.agent}</Mono>}
                  {w.crossMachine ? (
                    <span className="text-[12px] font-medium text-ink-2">{w.originInstanceName ?? "?"} → {w.executorInstanceName ?? "?"}</span>
                  ) : (
                    w.executorInstanceName && <span className="text-[12px] text-ink-3">{w.executorInstanceName}</span>
                  )}
                  {w.projectName && <Chip>{w.projectName}{w.workspaceName ? ` › ${w.workspaceName}` : ""}</Chip>}
                  {w.startedAt && clockNow > 0 && <Mono className="text-[11.5px] text-ink-4">{fmtDuration(clockNow - new Date(w.startedAt).getTime())}</Mono>}
                </OrcaLink>
              );
            })}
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
              const href = r.kind === "worker" && r.dispatchId ? `/orca?tab=runs&worker=${encodeURIComponent(r.dispatchId)}` : r.botId && r.uid ? `/orca?tab=bots&bot=${r.botId}&item=${encodeURIComponent(r.uid)}` : "/orca?tab=overview";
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

      <section>
        <SectionTitle>实例健康</SectionTitle>
        <div className="divide-y divide-line rounded-[9px] border border-line" data-orca-instance-strip>
          {overview.instances.map((inst) => {
            const full = inst as { id: string; name: string; platform?: string; online: boolean; orcaVersion?: string | null; bridgeVersion?: string | null; lastHeartbeatAt?: string | null; lastActivitySyncAt?: string | null; lastInventoryAt?: string | null; pendingCommands?: number };
            return (
              <OrcaLink key={inst.id} href="/orca?tab=hosts" className="oa-row-hover flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-[12.5px]">
                <Dot color={full.online ? "green" : "gray"} />
                <span className="font-medium text-ink">{full.name}</span>
                {full.platform && <Mono className="text-[11.5px] text-ink-3">{full.platform}</Mono>}
                {full.orcaVersion && <Mono className="text-[11.5px] text-ink-3">Orca {full.orcaVersion}</Mono>}
                {full.bridgeVersion && <Mono className="text-[11.5px] text-ink-3">Bridge {full.bridgeVersion}</Mono>}
                <span className="text-ink-4">心跳 {fmtRelative(full.lastHeartbeatAt ?? null)}</span>
                <span className="text-ink-4">活动 {fmtRelative(full.lastActivitySyncAt ?? null)}</span>
                <span className="text-ink-4">盘点 {fmtRelative(full.lastInventoryAt ?? null)}</span>
                {(full.pendingCommands ?? 0) > 0 && <span className="text-ink-2">待执行指令 <Mono>{full.pendingCommands}</Mono></span>}
              </OrcaLink>
            );
          })}
        </div>
      </section>
    </div>
  );
}
