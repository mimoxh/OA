"use client";

import { useState } from "react";
import { FolderGit2, GitBranch, MessageSquareText } from "lucide-react";
import {
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type OrcaBoundProjectQuickOption,
  type ProjectOrcaSummaryDTO,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { SessionReader } from "@/components/orca/session-reader";
import { StatusBadge } from "@/components/ui/badge";
import { EmptyState, Section } from "@/components/ui/page";
import { cn } from "@/lib/utils";
import { LogicalCheckoutBlock, LogicalWorktreesBlock } from "./project-orca/checkouts-section";
import { BindingPolicyDialog, PolicySummaryLine } from "./project-orca/policy-dialog";
import { ManageProjectReposDialog } from "./project-orca/repos-dialog";
import { BotTeamGrid, ManageProjectBotsDialog } from "./project-orca/bots-section";

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

export function ProjectOrcaTab({
  projectId,
  summary,
  writableSpaces,
  convertibleProjects = [],
  initialSessionId = null,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
  writableSpaces: WritableSpaceOption[];
  convertibleProjects?: OrcaBoundProjectQuickOption[];
  initialSessionId?: string | null;
}) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialSessionId ?? summary.sharedSessions[0]?.id ?? null,
  );
  const [mobileShowReader, setMobileShowReader] = useState(Boolean(initialSessionId));

  const lps = summary.logicalProjects ?? [];
  // legacy 兜底：仅渲染 orcaProjectRefId 为 null 的绑定（未升级到 v3 逻辑项目的旧绑定）
  const legacyBindings = summary.bindings.filter((b) => !b.orcaProjectRefId);
  const totalWorktrees = lps.reduce((n, lp) => n + lp.worktrees.length, 0);

  return (
    <div className="space-y-8" data-project-orca-tab>
      {/* 1. 代码仓库与主机检出 */}
      <Section
        title={`代码仓库与主机检出（${lps.length + legacyBindings.length}）`}
        className="mt-0"
        actions={summary.canManage ? <ManageProjectReposDialog projectId={projectId} summary={summary} /> : undefined}
      >
        {lps.length === 0 && legacyBindings.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 strokeWidth={1.6} />}
            title="本项目尚未绑定 Orca 代码仓库"
            description="管理员可点击右上角「管理绑定仓库」关联逻辑项目，关联后项目成员可查看主机检出与活跃工作区。"
          />
        ) : (
          <div className="space-y-5">
            {lps.map((lp) => (
              <LogicalCheckoutBlock key={lp.orcaProjectId} lp={lp} summary={summary} />
            ))}
            {legacyBindings.map((b) => (
              <div key={b.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[9px] border border-line px-3 py-2.5" data-project-orca-repo={b.repo.displayName}>
                <GitBranch className="size-3.5 shrink-0 text-ink-4" />
                <span className="text-[13.5px] font-medium text-ink">{b.repo.displayName}</span>
                <span className="text-[12px] text-ink-3">{b.repo.hostName}</span>
                {b.repo.currentBranch && <span className="break-all font-mono text-[11.5px] text-ink-3">{b.repo.currentBranch}</span>}
                {b.targetBranch && <span className="font-mono text-[11.5px] text-ink-4">目标 {b.targetBranch}</span>}
                {summary.isAdmin && b.repo.localPath && (
                  <span className="break-all font-mono text-[11px] text-ink-4">{b.repo.localPath}</span>
                )}
                <span className="ml-auto font-mono text-[11px] tabular-nums text-ink-4">同步 {fmtTime(b.repo.lastSyncedAt)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      {/* 2. 工作区与活跃 Agent */}
      {totalWorktrees > 0 && (
        <Section title={`工作区与活跃 Agent（${totalWorktrees}）`}>
          <div className="space-y-4">
            {lps.map((lp) => (
              <LogicalWorktreesBlock key={lp.orcaProjectId} lp={lp} isAdmin={summary.isAdmin} />
            ))}
          </div>
        </Section>
      )}

      {/* 3. 本项目专职 Orca Bot 团队 */}
      <Section
        title={`本项目专职 Orca Bot 团队（${summary.bots.length}）`}
        actions={summary.canManage ? <ManageProjectBotsDialog projectId={projectId} summary={summary} /> : undefined}
      >
        <BotTeamGrid projectId={projectId} summary={summary} />
      </Section>

      {/* 4. 本项目关联研发会话 */}
      <Section title={`本项目关联研发会话（${summary.sharedSessions.length}）`}>
        {summary.sharedSessions.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
            管理员尚未将 Orca 研发会话共享到此项目。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]" data-project-orca-sessions>
            <div className={cn("min-w-0 overflow-hidden rounded-[10px] border border-line", mobileShowReader && "max-lg:hidden")}>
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
                        <span>{s.botName ?? SESSION_KIND_LABELS[s.sessionKind] ?? s.sessionKind}</span>
                        <span className="ml-auto font-mono tabular-nums text-ink-4">{fmtTime(s.lastActivityAt)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={cn("min-w-0", !mobileShowReader && "max-lg:hidden")}>
              <SessionReader
                sessionId={selectedSessionId}
                canShare={false}
                convertibleProjects={convertibleProjects}
                writableSpaces={writableSpaces}
                onBack={() => setMobileShowReader(false)}
              />
            </div>
          </div>
        )}
      </Section>

      {/* 5. 项目研发策略（全员只读摘要；canManage 可编辑） */}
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
    </div>
  );
}
