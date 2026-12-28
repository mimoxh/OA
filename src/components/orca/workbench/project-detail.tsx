"use client";

/**
 * /orca 里的项目详情，只服务还没绑定 OA 项目的仓库：绑定入口、最近相关会话、只读工作区。
 * 绑定之后派单、会话、Bot 都在项目应用的「代码与 Orca」里，这里直接转过去（服务端对旧链接做同样的跳转，见 bound-project-redirect.ts）。
 */
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import type { BotRow, LogicalProjectDetail as Detail } from "@/lib/orca/v3/dto";
import { boundProjectHref, PROJECT_CATEGORY_META } from "@/lib/orca/v3/ui-shared";
import { BindLogicalProjectDialog } from "./dialogs";
import type { WorkbenchOptions } from "./orca-workbench";
import { ErrorRow, LoadingRow, StateDot } from "./parts";
import { ReadOnlyWorktrees, RelatedSessions } from "./project-sections";
import { useOrcaNav } from "./use-orca-nav";
import { useOrcaResource } from "./use-orca-resource";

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
  const router = useRouter();
  const res = useOrcaResource<Detail>(`/api/orca/projects/logical/${encodeURIComponent(projectId)}`, { refreshMs: 30_000 });
  const d = res.data;
  const boundHref = d ? boundProjectHref(d.boundProjects) : null;

  useEffect(() => {
    if (boundHref) router.replace(boundHref);
  }, [boundHref, router]);

  if (!d && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;
  if (!d) return res.loading ? <LoadingRow /> : null;
  if (boundHref) return <LoadingRow label="正在打开项目…" />;

  const cat = PROJECT_CATEGORY_META[d.category] ?? { label: d.category, color: "gray" as const };
  const refresh = () => {
    res.refresh();
    onMutated();
  };

  return (
    <div className="space-y-6" data-orca-project-detail>
      <div className="space-y-2.5 border-b border-line pb-4">
        <button type="button" onClick={() => go({ tab: "projects" })} className="inline-flex items-center gap-1 text-[12.5px] text-ink-3 hover:text-ink">
          <ArrowLeft className="size-3.5" strokeWidth={1.75} />
          返回项目列表
        </button>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-ink">{d.displayName}</h2>
          <span className="inline-flex items-center gap-1 text-[12px] text-ink-3">
            <StateDot color={cat.color} />
            {cat.label}
          </span>
          <span className="text-[12px] text-ink-3">{d.remote.summary}</span>
        </div>
      </div>

      {d.boundProjects.length === 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-[9px] border border-dashed border-line-strong px-4 py-6 text-[13px] text-ink-3"
          data-orca-project-unbound-guide
        >
          <span>绑定 OA 项目后，任务派单、共享会话与项目 Bot 都在项目应用的「代码与 Orca」里</span>
          <BindProjectButtonGroup project={d} bots={bots} oaProjects={options.projects} onDone={refresh} />
        </div>
      ) : (
        <div className="rounded-[9px] border border-line bg-panel-soft px-4 py-4 text-[12.5px] text-ink-3" data-orca-project-tasks-restricted>
          已绑定 OA 项目，当前账号没有查看该项目的权限。
        </div>
      )}

      <RelatedSessions orcaProjectId={d.id} />
      <div className="border-t border-line pt-4">
        <ReadOnlyWorktrees orcaProjectId={d.id} checkoutCount={d.setups.length} worktreeCount={d.setups.reduce((n, s) => n + s.worktrees.length, 0)} />
      </div>
    </div>
  );
}
