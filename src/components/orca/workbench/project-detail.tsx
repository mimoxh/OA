"use client";

import { useMemo, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { decideProjectSuggestionAction, renameLogicalProjectAction } from "@/app/(app)/orca/actions";
import type { BotRow, LogicalProjectDetail as Detail, LogicalProjectRow, LogicalSetupRow, LogicalWorktreeRow } from "@/lib/orca/v3/dto";
import { PROJECT_CATEGORY_META, fmtRelative, orcaCompareText } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { useOrcaNav } from "./use-orca-nav";
import {
  BindLogicalProjectDialog,
  CreateCheckoutDialog,
  LaunchWorkspaceDialog,
  NewTopicDialog,
} from "./dialogs";
import { LaunchAgentInWorktreeDialog, MergeProjectDialog, SplitSetupDialog } from "./project-detail-dialogs";
import type { WorkbenchOptions } from "./orca-workbench";

const STALE_MS = 14 * 24 * 3600_000;

function compareText(compare: LogicalSetupRow["compare"]): { text: string; color: "green" | "orange" | "red" | "gray" } | null {
  if (!compare) return null;
  const t = orcaCompareText(compare);
  if (compare.relation === "same") return { text: "一致", color: "green" };
  if (compare.relation === "ahead" || compare.relation === "behind") return { text: t ?? "", color: "orange" };
  if (compare.relation === "diverged") return { text: "已分叉", color: "red" };
  return { text: "对比未知", color: "gray" };
}

/** 未绑定项目时列表行与详情头共享的唯一绑定按钮组。 */
export function BindProjectButtonGroup({
  project,
  bots,
  oaProjects,
  onDone,
}: {
  project: { id: string; displayName: string };
  bots: BotRow[];
  oaProjects: { id: string; code: string; name: string }[];
  onDone: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1.5" data-orca-bind-group>
      <BindLogicalProjectDialog project={project} bots={bots} oaProjects={oaProjects} defaultMode="create" onDone={onDone} />
      <BindLogicalProjectDialog project={project} bots={bots} oaProjects={oaProjects} defaultMode="bind" onDone={onDone} />
    </span>
  );
}

function isStaleWorktree(wt: LogicalWorktreeRow): boolean {
  if (wt.isMain) return false;
  if (!wt.lastActivityAt) return true;
  return Date.now() - new Date(wt.lastActivityAt).getTime() > STALE_MS;
}

function WorktreeNode({
  wt,
  depth,
  childMap,
  showStale,
  renderNode,
}: {
  wt: LogicalWorktreeRow;
  depth: number;
  childMap: Map<string, LogicalWorktreeRow[]>;
  showStale: boolean;
  renderNode: (wt: LogicalWorktreeRow, depth: number) => React.ReactNode;
}) {
  const children = childMap.get(wt.workspaceKey) ?? [];
  const visible = children.filter((c) => showStale || !isStaleWorktree(c));
  return (
    <>
      {renderNode(wt, depth)}
      {visible.map((c) => (
        <WorktreeNode key={c.workspaceKey} wt={c} depth={depth + 1} childMap={childMap} showStale={showStale} renderNode={renderNode} />
      ))}
    </>
  );
}

function SetupWorktreeTree({
  setup,
  projectId,
  onMutated,
}: {
  setup: LogicalSetupRow;
  projectId: string;
  onMutated: () => void;
}) {
  const [showStale, setShowStale] = useState(false);
  const childMap = useMemo(() => {
    const m = new Map<string, LogicalWorktreeRow[]>();
    const keys = new Set(setup.worktrees.map((w) => w.workspaceKey));
    for (const w of setup.worktrees) {
      if (w.parentWorkspaceKey && keys.has(w.parentWorkspaceKey) && w.parentWorkspaceKey !== w.workspaceKey) {
        const list = m.get(w.parentWorkspaceKey) ?? [];
        list.push(w);
        m.set(w.parentWorkspaceKey, list);
      }
    }
    return m;
  }, [setup.worktrees]);

  const roots = useMemo(() => {
    const keys = new Set(setup.worktrees.map((w) => w.workspaceKey));
    const nonRoot = new Set([...childMap.values()].flat().map((w) => w.workspaceKey));
    return setup.worktrees.filter((w) => w.isMain || !nonRoot.has(w.workspaceKey) || !keys.has(w.parentWorkspaceKey ?? ""));
  }, [setup.worktrees, childMap]);

  const staleCount = useMemo(() => setup.worktrees.filter((w) => isStaleWorktree(w)).length, [setup.worktrees]);

  const renderNode = (wt: LogicalWorktreeRow, depth: number) => (
    <div key={wt.workspaceKey} className="oa-row-hover flex flex-wrap items-center gap-2.5 px-3 py-2" style={{ paddingLeft: `${12 + depth * 20}px` }} data-orca-worktree-node>
      {depth > 0 && <span className="-ml-2 mr-0 h-4 w-px bg-line-strong" />}
      <Dot color={wt.status === "active" ? "green" : "gray"} />
      <span className="min-w-0 max-w-[220px] truncate text-[13px] text-ink" title={wt.name}>{wt.name}</span>
      {wt.branch && (
        <Mono className="min-w-0 max-w-[200px] truncate break-all text-[11.5px] text-ink-3" title={`${wt.branch}${wt.headShort ? `@${wt.headShort}` : ""}`}>
          {wt.branch}{wt.headShort ? `@${wt.headShort}` : ""}
        </Mono>
      )}
      {wt.localOnly && (
        <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-2">
          <Dot color="orange" />
          只在本机未推送
        </span>
      )}
      {wt.agents.map((a, i) => (
        <span key={i} className="inline-flex min-w-0 items-center gap-1 text-[11.5px] text-ink-3">
          <Dot color={["working", "running"].includes(String(a.state).toLowerCase()) ? "blue" : "gray"} />
          {a.agent}{a.tool ? ` · ${a.tool}` : ""}
          {a.lastSaid && <span className="hidden max-w-[160px] truncate md:inline">{a.lastSaid}</span>}
          {/* 只有服务端解析出真实 OA 会话行（sessionId）才给深链：原始 orcaSessionId 不是 /api/orca/sessions/[id] 的主键 */}
          {a.sessionId && (
            <OrcaLink href={`/orca?tab=sessions&session=${encodeURIComponent(a.sessionId)}`} className="underline-offset-2 hover:underline" data-orca-agent-session-link>
              会话
            </OrcaLink>
          )}
        </span>
      ))}
      {typeof wt.terminalCount === "number" && wt.terminalCount > 0 && (
        <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3" data-orca-worktree-terminals>
          终端 <Mono className="text-ink-2">{wt.terminalCount}</Mono>
        </span>
      )}
      {(wt.ports ?? []).slice(0, 6).map((p) => (
        <Mono
          key={p.port}
          className="rounded-[4px] border border-line px-1 py-px text-[11px] text-ink-2"
          title={p.protocol && p.protocol !== "unknown" ? `${p.protocol} 端口 ${p.port}` : `端口 ${p.port}`}
          data-orca-worktree-port
        >
          :{p.port}
        </Mono>
      ))}
      {(wt.ports?.length ?? 0) > 6 && <Mono className="text-[11px] text-ink-3">+{(wt.ports?.length ?? 0) - 6}</Mono>}
      {(wt.linkedPr as { url?: string } | null)?.url && (
        <a href={(wt.linkedPr as { url: string }).url} target="_blank" rel="noreferrer" className="text-ink-3 hover:text-ink" aria-label="PR">
          <ExternalLink className="size-3" strokeWidth={1.75} />
        </a>
      )}
      {(wt.linkedIssue as { url?: string } | null)?.url && (
        <a href={(wt.linkedIssue as { url: string }).url} target="_blank" rel="noreferrer" className="text-ink-3 hover:text-ink" aria-label="Issue">
          <ExternalLink className="size-3 rotate-45" strokeWidth={1.75} />
        </a>
      )}
      {wt.source?.href ? (
        <OrcaLink href={wt.source.href} className="max-w-[180px] truncate text-[11.5px] text-ink-3 underline-offset-2 hover:underline">
          {wt.source.label}
        </OrcaLink>
      ) : wt.source ? (
        <span className="max-w-[180px] truncate text-[11.5px] text-ink-4">{wt.source.label}</span>
      ) : null}
      <span className="flex-1" />
      <LaunchAgentInWorktreeDialog projectId={projectId} setup={setup} worktree={wt} onDone={onMutated} />
    </div>
  );

  const visibleRoots = roots.filter((r) => showStale || !isStaleWorktree(r));

  return (
    <>
      <div className="divide-y divide-line">
        {visibleRoots.map((r) => (
          <WorktreeNode key={r.workspaceKey} wt={r} depth={0} childMap={childMap} showStale={showStale} renderNode={renderNode} />
        ))}
        {visibleRoots.length === 0 && <div className="px-3 py-3 text-[12px] text-ink-4">暂无活跃工作区</div>}
      </div>
      {staleCount > 0 && (
        <div className="border-t border-line px-3 py-1.5">
          <Button size="xs" variant="ghost" onClick={() => setShowStale((v) => !v)}>
            {showStale ? "收起长期不活跃工作区" : `显示 ${staleCount} 个长期不活跃工作区`}
          </Button>
        </div>
      )}
    </>
  );
}

function SetupBar({ setup }: { setup: LogicalSetupRow }) {
  const cmp = compareText(setup.compare);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[12.5px]" data-orca-setup-bar>
      <Dot color={!setup.instanceOnline ? "gray" : setup.dirExists ? "green" : "orange"} />
      <span className="font-medium text-ink">{setup.instanceName}</span>
      {setup.dirExists === false ? (
        <span className="inline-flex items-center gap-1 text-ink-2">
          <Dot color="red" />
          <span className="font-medium">目录缺失，不可派发</span>
        </span>
      ) : !setup.instanceOnline ? (
        <span className="text-ink-4">主机离线</span>
      ) : null}
      <Mono className="min-w-0 max-w-[240px] truncate break-all text-ink-2">
        {setup.currentBranch ?? setup.defaultBranch ?? "—"}{setup.headShort ? `@${setup.headShort}` : ""}
      </Mono>
      {cmp && (
        <span className="inline-flex items-center gap-1 text-ink-2">
          <Dot color={cmp.color} />
          {cmp.text}
        </span>
      )}
      {(setup.dirtyCount ?? 0) > 0 && <span>未提交 <Mono>{setup.dirtyCount}</Mono></span>}
      {setup.unpushedBranches.length > 0 && <span>未推送/只在本机 <Mono>{setup.unpushedBranches.length}</Mono></span>}
      {setup.localPath && <Mono className="w-full break-all text-[11px] text-ink-4">{setup.localPath}</Mono>}
    </div>
  );
}

export function ProjectDetail({
  projectId,
  bots,
  options,
  onMutated,
}: {
  projectId: string;
  bots: BotRow[];
  options: WorkbenchOptions;
  onMutated: () => void;
}) {
  const { go } = useOrcaNav();
  const res = useOrcaResource<Detail>(`/api/orca/projects/logical/${encodeURIComponent(projectId)}`, { refreshMs: 30_000 });
  const projectsRes = useOrcaResource<LogicalProjectRow[]>("/api/orca/projects", { refreshMs: 60_000, unwrapKey: "projects" });
  const { run, pending } = useAction();
  const [hostFilter, setHostFilter] = useState("all");
  const [viewMode, setViewMode] = useState<"tree" | "matrix">("tree");
  const [renaming, setRenaming] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const [showAllBranches, setShowAllBranches] = useState(false);

  const d = res.data;
  const refresh = () => { res.refresh(); onMutated(); };

  const filteredSetups = useMemo(() => {
    if (!d) return [];
    return hostFilter === "all" ? d.setups : d.setups.filter((s) => s.instanceId === hostFilter);
  }, [d, hostFilter]);

  if (!d && res.loading) return <LoadingRow />;
  if (!d && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;
  if (!d) return null;

  const cat = PROJECT_CATEGORY_META[d.category] ?? { label: d.category, color: "gray" as const };
  const mergeCandidates = (projectsRes.data ?? []).filter((p) => p.id !== d.id).map((p) => ({ id: p.id, displayName: p.displayName }));
  const boundProjectIds = new Set(d.boundProjects.map((b) => b.projectId));
  // 交由 Bot 处理：优先该逻辑项目绑定的 OA 项目上挂载的主责 Bot，其次任一挂载 Bot
  const mountedBots = bots.filter((b) => b.mountedProjects?.some((mp) => boundProjectIds.has(mp.projectId)));
  const leadBot = mountedBots.find((b) => b.mountedProjects.some((mp) => boundProjectIds.has(mp.projectId) && mp.isPrimary)) ?? mountedBots[0] ?? null;

  const doRename = () => {
    void run(() => renameLogicalProjectAction(d.id, renameTo.trim() || null), { success: "已重命名项目", refresh: false, onSuccess: () => { setRenaming(false); refresh(); } });
  };

  return (
    <div className="space-y-5" data-orca-project-detail>
      <div>
        <button type="button" onClick={() => go({ tab: "projects" })} className="mb-2 inline-flex items-center gap-1 text-[12.5px] text-ink-3 hover:text-ink">
          <ArrowLeft className="size-3.5" strokeWidth={1.75} />
          返回项目列表
        </button>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-ink">{d.displayName}</h2>
          {d.aliases.length > 0 && <span className="text-[12px] text-ink-4">{d.aliases.join(" / ")}</span>}
          <span className="inline-flex items-center gap-1 text-[12px] text-ink-2">
            <StateDot color={cat.color} />
            {cat.label}
          </span>
          <span className="text-[12px] text-ink-3">{d.remote.summary}</span>
          <Chip>{d.mergeSource}</Chip>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {d.boundProjects.map((b) => (b.restricted ? (
            <span key={b.projectId} className="text-[12px] text-ink-4" data-orca-restricted-project>{b.name}</span>
          ) : (
            <OrcaLink key={b.projectId} href={`/pms/projects/${b.projectId}?view=orca`} className="text-[12px] text-ink-2 underline-offset-2 hover:underline">
              [{b.code}] {b.name}
            </OrcaLink>
          )))}
          {d.boundProjects.length === 0 && (
            <BindProjectButtonGroup project={d} bots={bots} oaProjects={options.projects} onDone={refresh} />
          )}
          <span className="mx-1 h-3.5 w-px bg-line" />
          {!renaming ? (
            <Button size="xs" variant="ghost" onClick={() => { setRenaming(true); setRenameTo(d.displayName); }}>重命名项目</Button>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <Input value={renameTo} onChange={(e) => setRenameTo(e.target.value)} className="h-7 w-44 text-[12px]" />
              <Button size="xs" variant="primary" loading={pending} onClick={doRename}>保存</Button>
              <Button size="xs" variant="ghost" onClick={() => setRenaming(false)}>取消</Button>
            </span>
          )}
          {d.setups.length > 1 && <SplitSetupDialog project={d} onDone={refresh} />}
          {mergeCandidates.length > 0 && <MergeProjectDialog project={d} candidates={mergeCandidates} onDone={refresh} />}
        </div>
      </div>

      {d.pendingSuggestions.length > 0 && (
        <div className="space-y-2 rounded-[9px] border border-line p-3">
          <div className="text-[12.5px] font-medium text-ink-2">待确认归并建议</div>
          {d.pendingSuggestions.map((sg) => (
            <div key={sg.id} className="flex flex-wrap items-center gap-2 text-[12.5px]">
              <span className="text-ink">{sg.a.displayName}{sg.a.instanceName ? ` @ ${sg.a.instanceName}` : ""} ⇋ {sg.b.displayName}{sg.b.instanceName ? ` @ ${sg.b.instanceName}` : ""}</span>
              {sg.reason && <span className="text-ink-3">{sg.reason}</span>}
              <Button size="xs" variant="primary" loading={pending} onClick={() => void run(() => decideProjectSuggestionAction(sg.id, "ACCEPT"), { success: "已确认合并", refresh: false, onSuccess: refresh })}>确认合并</Button>
              <Button size="xs" loading={pending} onClick={() => void run(() => decideProjectSuggestionAction(sg.id, "IGNORE"), { success: "已忽略", refresh: false, onSuccess: refresh })}>忽略</Button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          options={[{ value: "all", label: "全部并排" }, ...d.setups.map((s) => ({ value: s.instanceId, label: s.instanceName }))]}
          value={hostFilter}
          onChange={setHostFilter}
        />
        <SegmentedControl
          options={[{ value: "tree", label: "工作区树" }, { value: "matrix", label: "按分支对齐对比" }]}
          value={viewMode}
          onChange={(v) => setViewMode(v as "tree" | "matrix")}
        />
      </div>

      {viewMode === "matrix" ? (
        <div className="overflow-x-auto rounded-[9px] border border-line">
          <table className="w-full min-w-[640px] text-[12.5px]">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="px-3 py-2 font-medium">分支</th>
                {d.setups.map((s) => (
                  <th key={s.id} className="px-3 py-2 font-medium">{s.instanceName}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {(showAllBranches ? d.branchMatrix : d.branchMatrix.slice(0, 30)).map((row) => (
                <tr key={row.branch}>
                  <td className="px-3 py-1.5"><Mono className="break-all text-[11.5px] text-ink">{row.branch}</Mono></td>
                  {d.setups.map((s) => {
                    const cell = row.rows[s.id];
                    if (!cell?.head) return <td key={s.id} className="px-3 py-1.5 text-ink-4">—</td>;
                    const rel = orcaCompareText(cell) ?? "";
                    return (
                      <td key={s.id} className="px-3 py-1.5">
                        <Mono className="text-[11.5px] text-ink-2">{cell.head.slice(0, 7)}</Mono>
                        {rel && <span className="ml-1.5 text-ink-3">{rel}</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {d.branchMatrix.length > 30 && !showAllBranches && (
            <div className="border-t border-line px-3 py-2 text-center">
              <Button size="xs" variant="ghost" onClick={() => setShowAllBranches(true)}>显示全部（{d.branchMatrix.length}）</Button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredSetups.map((setup) => (
            <div key={setup.id} className="rounded-[9px] border border-line" data-orca-setup-block>
              <div className="border-b border-line">
                <SetupBar setup={setup} />
              </div>
              <SetupWorktreeTree setup={setup} projectId={d.id} onMutated={refresh} />
              <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
                <LaunchWorkspaceDialog projectId={d.id} setup={setup} onDone={refresh} />
                <NewTopicDialog
                  botId={leadBot?.id}
                  botName={leadBot?.name}
                  instanceName={setup.instanceName}
                  projects={options.projects}
                  instances={[{ id: setup.instanceId, name: setup.instanceName }]}
                  presetInstanceId={setup.instanceId}
                  bots={bots.map((b) => ({ id: b.id, name: b.name, roleTag: b.roleTag }))}
                  onDone={refresh}
                  trigger={<Button size="xs">交由 Bot 处理</Button>}
                />
                <span className="text-[11.5px] text-ink-4">最近活动 {fmtRelative(setup.worktrees[0]?.lastActivityAt ?? null)}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {d.instancesWithoutCheckout.filter((i) => i.online).length > 0 && (
        <div className="space-y-1.5">
          {d.instancesWithoutCheckout.filter((i) => i.online).map((i) => (
            <div key={i.id} className="flex items-center gap-2 text-[12.5px] text-ink-3">
              <Dot color="gray" />
              <span>{i.name} 尚未建立检出</span>
              <CreateCheckoutDialog
                projectId={d.id}
                instanceId={i.id}
                instanceName={i.name}
                cloneUrl={d.remote.primary?.label ? `https://${d.remote.primary.label.replace(/^github:/, "github.com/")}.git` : ""}
                onDone={refresh}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
