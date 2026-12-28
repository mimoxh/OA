"use client";

import { useState } from "react";
import { FolderGit2, GitBranch, MessageSquareText } from "lucide-react";
import {
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type OrcaBoundProjectQuickOption,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { SessionReader } from "@/components/orca/session-reader";
import { StatusBadge } from "@/components/ui/badge";
import { EmptyState, Section } from "@/components/ui/page";
import { ReadOnlyWorktrees, RelatedSessions } from "@/components/orca/workbench/project-sections";
import type { ProjectOrcaTabView } from "@/lib/orca/project-tab";
import { cn } from "@/lib/utils";
import { DispatchPanel } from "./project-orca/dispatch-panel";
import { LogicalCheckoutBlock } from "./project-orca/checkouts-section";
import { BindingPolicyDialog, PolicySummaryLine } from "./project-orca/policy-dialog";
import { ManageProjectReposDialog } from "./project-orca/repos-dialog";
import { BotTeamGrid, ManageProjectBotsDialog } from "./project-orca/bots-section";

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

/**
 * 项目「代码与 Orca」：左边是绑定的仓库、会话、Bot、策略与只读工作区，右边常驻派单列。
 * 普通成员（audience = shared）只看到已连接的仓库名和共享给项目的会话；view 在服务端就已裁好，见 lib/orca/project-tab.ts。
 */
export function ProjectOrcaTab({
  projectId,
  view,
  writableSpaces,
  convertibleProjects = [],
  initialSessionId = null,
}: {
  projectId: string;
  view: ProjectOrcaTabView;
  writableSpaces: WritableSpaceOption[];
  convertibleProjects?: OrcaBoundProjectQuickOption[];
  initialSessionId?: string | null;
}) {
  const { summary } = view;
  const team = view.audience === "team";
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialSessionId ?? summary.sharedSessions[0]?.id ?? null,
  );
  const [mobileShowReader, setMobileShowReader] = useState(Boolean(initialSessionId));

  const lps = summary.logicalProjects ?? [];
  const legacyBindings = summary.bindings.filter((b) => !b.orcaProjectRefId);

  const content = (
    <div className="@container/sessions min-w-0 space-y-8">
      {/* 1. 绑定关系（简洁只读，去掉底层主机检出运维细节） */}
      <Section
        title={`${team ? "已绑定 Orca 项目" : "已连接的代码仓库"}（${summary.connected.length || lps.length + legacyBindings.length}）`}
        className="mt-0"
        actions={summary.canManage ? <ManageProjectReposDialog projectId={projectId} summary={summary} /> : undefined}
      >
        {lps.length === 0 && legacyBindings.length === 0 && summary.connected.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 strokeWidth={1.6} />}
            title="本项目尚未绑定 Orca 项目"
            description={team ? "点击右上角「管理绑定仓库」关联 Orca 项目，关联后即可把任务交给专职 Bot、共享研发会话。" : "项目负责人关联代码仓库后，会显示在这里。"}
          />
        ) : (
          <div className="space-y-2.5">
            {lps.map((lp) => (
              <LogicalCheckoutBlock key={lp.orcaProjectId} lp={lp} />
            ))}
            {lps.length === 0 && legacyBindings.length === 0 && summary.connected.map((c) => (
              <div key={c.orcaProjectId ?? c.name} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[9px] border border-line px-3.5 py-2.5" data-project-orca-connected={c.orcaProjectId ?? c.name}>
                <GitBranch className="size-3.5 shrink-0 text-ink-4" />
                <span className="text-[13.5px] font-medium text-ink">{c.name}</span>
                <span className="text-[11.5px] text-ink-3">已连接</span>
              </div>
            ))}
            {legacyBindings.map((b) => (
              <div key={b.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[9px] border border-line px-3.5 py-2.5" data-project-orca-repo={b.repo.displayName}>
                <GitBranch className="size-3.5 shrink-0 text-ink-4" />
                <span className="text-[13.5px] font-medium text-ink">{b.repo.displayName}</span>
                {b.repo.currentBranch && <span className="break-all font-mono text-[11.5px] text-ink-3">@{b.repo.currentBranch}</span>}
                {b.targetBranch && <span className="font-mono text-[11.5px] text-ink-4">目标 {b.targetBranch}</span>}
                <span className="ml-auto font-mono text-[11px] tabular-nums text-ink-4">同步 {fmtTime(b.repo.lastSyncedAt)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      {/* 2. 共享给本项目的研发会话 */}
      <Section title={`已共享研发会话（${summary.sharedSessions.length}）`}>
        {summary.sharedSessions.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
            还没有共享到本项目的研发会话。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 @3xl/sessions:grid-cols-[280px_minmax(0,1fr)]" data-project-orca-sessions>
            <div className={cn("min-w-0 overflow-hidden rounded-[10px] border border-line", mobileShowReader && "@max-3xl/sessions:hidden")}>
              <div className="max-h-[60vh] divide-y divide-line overflow-y-auto">
                {summary.sharedSessions.map((s) => {
                  const active = selectedSessionId === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setSelectedSessionId(s.id);
                        setMobileShowReader(true);
                      }}
                      data-project-orca-session={s.id}
                      className={cn("oa-row-hover block w-full px-3.5 py-3 text-left", active && "bg-active")}
                    >
                      <div className="flex items-center gap-1.5 text-[13.5px] font-medium text-ink">
                        <MessageSquareText className="size-3.5 shrink-0 text-ink-4" />
                        <span className="truncate">{s.title}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-3">
                        <StatusBadge map={SESSION_STATE_META} value={s.state} className="text-[11px]" />
                        {team && <span>{s.botName ?? SESSION_KIND_LABELS[s.sessionKind] ?? s.sessionKind}</span>}
                        <span className="ml-auto font-mono tabular-nums text-ink-4">{fmtTime(s.lastActivityAt)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={cn("min-w-0", !mobileShowReader && "@max-3xl/sessions:hidden")}>
              <SessionReader
                sessionId={selectedSessionId}
                canShare={false}
                showKind={team}
                convertibleProjects={convertibleProjects}
                writableSpaces={writableSpaces}
                onBack={() => setMobileShowReader(false)}
              />
            </div>
          </div>
        )}
      </Section>

      {/* 3. 与绑定仓库直接关联的最近会话（含只有自己能看的） */}
      {team && lps.map((lp) => <RelatedSessions key={lp.orcaProjectId} orcaProjectId={lp.orcaProjectId} />)}

      {/* 4. 本项目专职 Orca Bot 团队 */}
      {team && (
        <Section
          title={`本项目专职 Orca Bot 团队（${summary.bots.length}）`}
          actions={summary.canManage ? <ManageProjectBotsDialog projectId={projectId} summary={summary} /> : undefined}
        >
          <BotTeamGrid projectId={projectId} summary={summary} />
        </Section>
      )}

      {/* 5. 项目研发策略（只读摘要；canManage 可编辑） */}
      {lps.some((lp) => lp.policy) && (
        <Section title="项目研发策略">
          <div className="space-y-3" data-project-orca-policy-section>
            {lps.filter((lp) => lp.policy).map((lp) => {
              const binding = summary.bindings.find((b) => b.orcaProjectRefId === lp.orcaProjectId);
              return (
                <div key={lp.orcaProjectId} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="text-[13px] font-medium text-ink">{lp.displayName}</span>
                  <PolicySummaryLine lp={lp} />
                  {summary.canManage && binding && (
                    <BindingPolicyDialog projectId={projectId} lp={lp} binding={binding} summary={summary} />
                  )}
                </div>
              );
            })}
          </div>
        </Section>
      )}

      {/* 6. 只读的工作区与分支 */}
      {lps.map((lp) => (
        <ReadOnlyWorktrees key={lp.orcaProjectId} orcaProjectId={lp.orcaProjectId} checkoutCount={lp.checkouts.length} worktreeCount={lp.worktrees.length} />
      ))}
    </div>
  );

  if (!view.canDispatch) return <div data-project-orca-tab={view.audience}>{content}</div>;
  return (
    <div data-project-orca-tab={view.audience} className="grid grid-cols-1 gap-x-8 gap-y-8 xl:grid-cols-[minmax(0,1fr)_340px] 2xl:grid-cols-[minmax(0,1fr)_400px]">
      {content}
      {/* 窄屏排在最前面：派单是这一页最常用的操作 */}
      <aside data-project-orca-dispatch className="min-w-0 max-xl:order-first">
        <div className="xl:sticky xl:top-[70px]">
          <DispatchPanel projectId={projectId} orcaProjectRefId={summary.connected.find((c) => c.orcaProjectId)?.orcaProjectId ?? null} />
        </div>
      </aside>
    </div>
  );
}
