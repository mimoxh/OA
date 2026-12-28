"use client";

/** 逻辑项目的两块只读内容，/orca 项目详情与项目应用的「代码与 Orca」共用：最近相关会话、工作区与分支。 */
import { useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, MessageSquareText } from "lucide-react";
import type { LogicalProjectDetail, LogicalWorktreeRow, SessionListPage } from "@/lib/orca/v3/dto";
import { fmtRelative, orcaBotChatHref, orcaCompareText } from "@/lib/orca/v3/ui-shared";
import { Dot } from "@/components/ui/badge";
import { ErrorRow, LoadingRow, Mono, OrcaLink } from "./parts";
import { useOrcaResource } from "./use-orca-resource";

/** 最近 5 条与该逻辑项目直接关联、且查看者有权看的会话 */
export function RelatedSessions({ orcaProjectId }: { orcaProjectId: string }) {
  const res = useOrcaResource<SessionListPage>(`/api/orca/sessions?orcaProjectId=${encodeURIComponent(orcaProjectId)}&limit=5`, { refreshMs: 30_000 });
  const items = (res.data?.items ?? []).slice(0, 5);
  return (
    <section className="space-y-2.5" data-orca-project-sessions>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13.5px] font-semibold text-ink">相关会话</h3>
        <OrcaLink href="/messages" className="text-[12px] text-ink-3 hover:text-ink hover:underline">
          全部会话
        </OrcaLink>
      </div>
      {!res.data && res.error ? (
        <ErrorRow error={res.error} onRetry={res.refresh} />
      ) : items.length === 0 ? (
        <div className="text-[12.5px] text-ink-3">{res.loading ? "正在加载…" : "暂无与该项目直接关联的会话"}</div>
      ) : (
        <div className="divide-y divide-line rounded-[9px] border border-line">
          {items.map((s) => (
            <OrcaLink
              key={s.id}
              href={s.botId ? orcaBotChatHref(s.botId, { session: s.id }) : `/orca?tab=overview&session=${s.id}`}
              className="oa-row-hover flex items-center gap-2.5 px-3 py-2 text-[13px]"
            >
              <MessageSquareText className="size-3.5 shrink-0 text-ink-4" />
              <span className="min-w-0 flex-1 truncate text-ink">{s.displayTitle}</span>
              {s.botName && <span className="hidden shrink-0 text-[12px] text-ink-3 sm:inline">{s.botName}</span>}
              <Mono className="shrink-0 text-[11.5px] text-ink-4">{fmtRelative(s.lastActivityAt)}</Mono>
            </OrcaLink>
          ))}
        </div>
      )}
    </section>
  );
}

/** 只读的工作区与分支，默认折叠，展开时才去取明细；没有任何操作按钮 */
export function ReadOnlyWorktrees({ orcaProjectId, checkoutCount, worktreeCount }: { orcaProjectId: string; checkoutCount: number; worktreeCount: number }) {
  const [open, setOpen] = useState(false);
  const res = useOrcaResource<LogicalProjectDetail>(open ? `/api/orca/projects/logical/${encodeURIComponent(orcaProjectId)}` : null, { refreshMs: 30_000 });
  return (
    <section data-orca-readonly-worktrees>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="oa-row-hover inline-flex items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[13px] font-medium text-ink-2 hover:text-ink"
        data-orca-readonly-worktrees-toggle
      >
        {open ? <ChevronDown className="size-3.5 text-ink-3" /> : <ChevronRight className="size-3.5 text-ink-3" />}
        <span>工作区与分支（只读）</span>
        <Mono className="text-[11.5px] font-normal text-ink-4">
          {checkoutCount} 处检出 · {worktreeCount} 个工作区
        </Mono>
      </button>

      {open && !res.data && (res.error ? <ErrorRow error={res.error} onRetry={res.refresh} /> : <LoadingRow />)}
      {open && res.data && (
        <div className="mt-3 space-y-3" data-orca-readonly-worktrees-body>
          {res.data.setups.map((setup) => {
            const cmp = orcaCompareText(setup.compare);
            return (
              <div key={setup.id} className="rounded-[9px] border border-line" data-orca-setup-block>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-2 text-[12.5px]">
                  <Dot color={!setup.instanceOnline ? "gray" : setup.dirExists ? "green" : "orange"} />
                  <span className="font-medium text-ink">{setup.instanceName}</span>
                  <Mono className="min-w-0 text-ink-2 [overflow-wrap:anywhere]">
                    {setup.currentBranch ?? setup.defaultBranch ?? "—"}
                    {setup.headShort ? `@${setup.headShort}` : ""}
                  </Mono>
                  {cmp && <span className="text-[12px] text-ink-3">{cmp}</span>}
                  {(setup.dirtyCount ?? 0) > 0 && (
                    <span className="text-[12px] text-ink-3">
                      未提交 <Mono>{setup.dirtyCount}</Mono>
                    </span>
                  )}
                  {setup.unpushedBranches.length > 0 && (
                    <span className="text-[12px] text-ink-3">
                      未推送 <Mono>{setup.unpushedBranches.length}</Mono>
                    </span>
                  )}
                </div>
                <div className="divide-y divide-line">
                  {setup.worktrees.length === 0 && <div className="px-3 py-2.5 text-[12px] text-ink-4">暂无工作区</div>}
                  {setup.worktrees.map((wt: LogicalWorktreeRow) => (
                    <div key={wt.workspaceKey} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2 text-[12.5px]">
                      <Dot color={wt.status === "active" ? "green" : "gray"} />
                      <span className="max-w-[200px] truncate text-ink" title={wt.name}>
                        {wt.name}
                      </span>
                      {wt.branch && (
                        <Mono className="max-w-[200px] truncate text-[11.5px] text-ink-3">
                          {wt.branch}
                          {wt.headShort ? `@${wt.headShort}` : ""}
                        </Mono>
                      )}
                      {wt.agents.map((a, i) => (
                        <span key={i} className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
                          <Dot color={["working", "running"].includes(String(a.state).toLowerCase()) ? "blue" : "gray"} />
                          {a.agent}
                          {a.sessionId && (
                            <OrcaLink
                              href={`/orca?tab=overview&session=${encodeURIComponent(a.sessionId)}`}
                              className="underline-offset-2 hover:text-ink hover:underline"
                              data-orca-agent-session-link
                            >
                              会话
                            </OrcaLink>
                          )}
                        </span>
                      ))}
                      {(wt.linkedPr as { url?: string } | null)?.url && (
                        <a href={(wt.linkedPr as { url: string }).url} target="_blank" rel="noreferrer" className="text-ink-3 hover:text-ink" aria-label="PR">
                          <ExternalLink className="size-3" strokeWidth={1.75} />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
