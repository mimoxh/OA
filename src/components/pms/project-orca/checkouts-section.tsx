"use client";

import { useMemo, useState } from "react";
import { ExternalLink, Layers } from "lucide-react";
import type { ProjectOrcaLogicalProjectDTO, ProjectOrcaSummaryDTO } from "@/lib/orca/types";
import { cn } from "@/lib/utils";

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

function Dot({ color }: { color: "green" | "gray" | "orange" | "red" | "teal" | "blue" }) {
  const cls = {
    green: "bg-[var(--dot-green)]", gray: "bg-[var(--dot-gray)]", orange: "bg-[var(--dot-orange)]",
    red: "bg-[var(--dot-red)]", teal: "bg-[var(--dot-teal,var(--dot-green))]", blue: "bg-[var(--dot-blue)]",
  }[color];
  return <span className={`inline-block size-[7px] shrink-0 rounded-full ${cls}`} />;
}

const CATEGORY_LABEL: Record<string, string> = {
  cross_git: "跨机 Git 项目",
  single_git: "单机 Git 项目",
  local_git: "本地仓库",
  folder: "文件夹工作区",
};

function compareText(c: { relation: string; count: number | null } | null): string | null {
  if (!c) return null;
  if (c.relation === "equal" || c.relation === "same") return "一致";
  if (c.relation === "a_ahead") return `领先 ${c.count ?? "?"} 个提交`;
  if (c.relation === "a_behind") return `落后 ${c.count ?? "?"} 个提交`;
  if (c.relation === "diverged") return "已分叉";
  return null;
}

function readiness(co: ProjectOrcaLogicalProjectDTO["checkouts"][number]): { color: "red" | "gray" | "teal" | "orange"; label: string } {
  if (co.notReadyReason === "dir_missing") return { color: "red", label: "目录缺失，不可派发" };
  if (!co.instanceOnline || co.notReadyReason === "host_offline") return { color: "gray", label: "主机离线" };
  if (!co.ready) return { color: "orange", label: co.notReadyReason ?? "未就绪" };
  return { color: "teal", label: "就绪" };
}

function agentActive(state: string | null): boolean {
  return ["working", "running", "waiting-on-input", "waiting_on_input"].includes((state ?? "").toLowerCase());
}

const IDLE_COLLAPSE_MS = 14 * 24 * 3600_000;

function WorktreeTree({ lp, isAdmin, orcaProjectId }: { lp: ProjectOrcaLogicalProjectDTO; isAdmin: boolean; orcaProjectId: string }) {
  const [expandIdle, setExpandIdle] = useState(false);
  const tree = useMemo(() => {
    const nodes = lp.worktrees;
    const mains = nodes.filter((w) => w.isMain || !w.parentWorkspaceKey);
    const childrenOf = new Map<string, typeof nodes>();
    for (const w of nodes) {
      if (!w.parentWorkspaceKey || w.isMain) continue;
      const list = childrenOf.get(w.parentWorkspaceKey) ?? [];
      list.push(w);
      childrenOf.set(w.parentWorkspaceKey, list);
    }
    return { mains, childrenOf };
  }, [lp.worktrees]);

  const [idleCutoff] = useState(() => Date.now() - IDLE_COLLAPSE_MS);
  const isIdle = (w: ProjectOrcaLogicalProjectDTO["worktrees"][number]) =>
    !w.agents.some((a) => agentActive(a.state)) && (!w.lastActivityAt || new Date(w.lastActivityAt).getTime() < idleCutoff);

  const visibleMains = tree.mains.filter((w) => expandIdle || !isIdle(w) || w.isMain);
  const hiddenCount = tree.mains.length - visibleMains.length;

  const renderNode = (w: ProjectOrcaLogicalProjectDTO["worktrees"][number], depth: number) => (
    <div key={w.workspaceKey} className={cn("px-2 py-2", depth > 0 && "ml-5 border-l border-line pl-3")}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[13px]">
        <Layers className="size-3.5 shrink-0 text-ink-4" />
        <span className="font-medium text-ink">{w.name}</span>
        {w.branch && (
          <span className="break-all font-mono text-[11.5px] tabular-nums text-ink-2">
            {w.branch}{w.headShort ? `@${w.headShort}` : ""}
          </span>
        )}
        {w.localOnly && <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3"><Dot color="orange" />只在本机未推送</span>}
        <span className="ml-auto font-mono text-[11px] tabular-nums text-ink-4">{fmtTime(w.lastActivityAt)}</span>
      </div>
      {w.agents.map((a, ai) => (
        <div key={ai} className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-7 text-[12px] text-ink-3">
          <Dot color={agentActive(a.state) ? "blue" : "gray"} />
          {a.agent && <span className="font-mono text-[11.5px]">{a.agent}</span>}
          {a.tool && <span className="text-ink-4">{a.tool}</span>}
          {a.state && <span className="text-ink-4">{a.state}</span>}
          {a.lastSaid && <span className="line-clamp-1 min-w-0 max-w-full flex-1 text-ink-4">{a.lastSaid}</span>}
        </div>
      ))}
      {(tree.childrenOf.get(w.workspaceKey) ?? [])
        .filter((c) => expandIdle || !isIdle(c))
        .map((c) => renderNode(c, depth + 1))}
    </div>
  );

  return (
    <div className="divide-y divide-line border-t border-line" data-project-orca-worktrees>
      {visibleMains.map((w) => renderNode(w, 0))}
      {hiddenCount > 0 && (
        <button type="button" className="block w-full px-3 py-1.5 text-center text-[11.5px] text-ink-3 hover:text-ink" onClick={() => setExpandIdle(true)}>
          展开 {hiddenCount} 个 14 天未活动的空闲工作区
        </button>
      )}
      {expandIdle && hiddenCount === 0 && tree.mains.some((w) => isIdle(w) && !w.isMain) && (
        <button type="button" className="block w-full px-3 py-1.5 text-center text-[11.5px] text-ink-3 hover:text-ink" onClick={() => setExpandIdle(false)}>
          收起空闲工作区
        </button>
      )}
      {isAdmin && (
        <div className="px-3 py-1.5 text-right">
          <a href={`/orca?tab=projects&project=${encodeURIComponent(orcaProjectId)}`} className="text-[11.5px] text-link hover:underline">
            在 Orca 工作台查看
          </a>
        </div>
      )}
    </div>
  );
}

/** 单个逻辑项目的检出块（头部 + 主机检出行）。 */
export function LogicalCheckoutBlock({ lp, summary }: { lp: ProjectOrcaLogicalProjectDTO; summary: ProjectOrcaSummaryDTO }) {
  return (
        <div className="space-y-0" data-project-orca-logical={lp.orcaProjectId}>
          {/* 逻辑项目头 */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-2">
            <span className="text-[15px] font-semibold text-ink">{lp.displayName}</span>
            <span className="inline-flex items-center gap-1 text-[12px] text-ink-3">
              <Dot color="gray" />
              {CATEGORY_LABEL[lp.category] ?? lp.category}
            </span>
            {lp.remote.summary && <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-3">{lp.remote.summary}</span>}
            {lp.remote.primary && (
              <span className="inline-flex items-center gap-1 text-[12px] text-ink-3">
                {lp.remote.primary.label}
              </span>
            )}
            {(lp.remote.primary as { webUrl?: string } | null)?.webUrl && (
              <a href={(lp.remote.primary as { webUrl?: string }).webUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-[12px] text-link hover:underline">
                远端 <ExternalLink className="size-3" />
              </a>
            )}
          </div>

          {/* 主机检出行 */}
          <div className="divide-y divide-line rounded-[9px] border border-line" data-project-orca-checkouts>
            {lp.checkouts.map((co) => {
              const r = readiness(co);
              const cmp = compareText(co.compare);
              const isDefault = lp.policy?.defaultHostSetupId === co.setupId;
              return (
                <div key={co.setupId} className="px-3 py-2.5" data-project-orca-checkout={co.setupId}>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[13px]">
                    <Dot color={co.instanceOnline ? "green" : "gray"} />
                    <span className="font-medium text-ink">{co.instanceName}</span>
                    {isDefault && <span className="text-[11.5px] text-ink-3">默认</span>}
                    <span className="inline-flex items-center gap-1 text-[12px]" data-readiness={r.label}>
                      <Dot color={r.color} />
                      <span className={r.color === "red" ? "text-ink" : "text-ink-3"}>{r.label}</span>
                    </span>
                    {co.currentBranch && (
                      <span className="break-all font-mono text-[11.5px] tabular-nums text-ink-2">
                        {co.currentBranch}{co.headShort ? `@${co.headShort}` : ""}
                      </span>
                    )}
                    {cmp && <span className="text-[11.5px] text-ink-3">{cmp}</span>}
                    {co.dirtyCount > 0 && <span className="font-mono text-[11.5px] tabular-nums text-ink-3">未提交 {co.dirtyCount}</span>}
                    {co.unpushedCount > 0 && <span className="font-mono text-[11.5px] tabular-nums text-ink-3">未推送 {co.unpushedCount}</span>}
                  </div>
                  {summary.isAdmin && co.localPath && (
                    <div className="mt-0.5 break-all pl-5 font-mono text-[11px] text-ink-4">{co.localPath}</div>
                  )}
                </div>
              );
            })}
            {lp.checkouts.length === 0 && (
              <div className="px-3 py-4 text-center text-[12.5px] text-ink-4">该逻辑项目暂无可用主机检出</div>
            )}
          </div>

        </div>
  );
}

/** 单个逻辑项目的工作区与活跃 Agent 紧凑树。 */
export function LogicalWorktreesBlock({ lp, isAdmin }: { lp: ProjectOrcaLogicalProjectDTO; isAdmin: boolean }) {
  if (lp.worktrees.length === 0) return null;
  return (
    <div data-project-orca-logical-worktrees={lp.orcaProjectId}>
      <div className="py-1.5 text-[12.5px] font-medium text-ink-2">{lp.displayName}</div>
      <WorktreeTree lp={lp} isAdmin={isAdmin} orcaProjectId={lp.orcaProjectId} />
    </div>
  );
}
