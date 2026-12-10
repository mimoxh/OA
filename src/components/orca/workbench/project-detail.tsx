"use client";

/**
 * Orca v4 只读项目详情 + OA 任务双向联动（蓝图 §6.4）：
 * - 顶栏：项目名、绑定 OA 项目（保留更换绑定/解绑）、项目专职 Bot（保留调整）；
 * - 首屏核心区：「OA 任务」展示 TODO / IN_PROGRESS / REVIEW 任务与统计，支持单条「交给 Bot」、多选「批量交给 Bot」及已关联任务「打开会话」；
 * - 次级区：「相关 Bot 会话」展示最近 5 条；
 * - 底部默认折叠：「工作区与分支（只读）」，彻底零运维操作按钮。
 */
import { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MessageSquareText,
  Send,
  Settings2,
} from "lucide-react";
import { setProjectBotsAction, unbindRepoFromProjectAction } from "@/app/(app)/orca/actions";
import type {
  BotRow,
  LogicalProjectDetail as Detail,
  LogicalProjectTasksDTO,
  LogicalSetupRow,
  LogicalWorktreeRow,
  SessionListPage,
} from "@/lib/orca/v3/dto";
import { ITEM_BUCKET_META, PROJECT_CATEGORY_META, fmtRelative, orcaCompareText } from "@/lib/orca/v3/ui-shared";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { HandoffDialog, type HandoffTaskItem } from "@/components/orca/chat/handoff-dialog";
import { ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { useOrcaNav } from "./use-orca-nav";
import { BindLogicalProjectDialog } from "./dialogs";
import type { WorkbenchOptions } from "./orca-workbench";

const PRIORITY_META: Record<string, { label: string; color: "red" | "orange" | "blue" | "gray" }> = {
  URGENT: { label: "紧急", color: "red" },
  HIGH: { label: "高", color: "orange" },
  MEDIUM: { label: "中", color: "blue" },
  LOW: { label: "低", color: "gray" },
};

const TASK_STATUS_LABEL: Record<string, string> = {
  TODO: "待办",
  IN_PROGRESS: "进行中",
  REVIEW: "待评审",
};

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

/** 项目专职 Bot 调整弹窗（从原 bots-view.tsx 迁入，绑定在项目详情顶部）。 */
function AdjustProjectBotsDialog({
  oaProjectId,
  oaProjectName,
  bots,
  currentBots,
  onDone,
}: {
  oaProjectId: string;
  oaProjectName: string;
  bots: BotRow[];
  currentBots: { id: string; isPrimary: boolean }[];
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [primaryId, setPrimaryId] = useState<string | null>(null);

  const init = () => {
    const ids = currentBots.map((b) => b.id);
    setSelectedIds(ids);
    setPrimaryId(currentBots.find((b) => b.isPrimary)?.id ?? ids[0] ?? null);
  };

  const toggleBot = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id);
      if (!checked && primaryId === id) setPrimaryId(next[0] ?? null);
      if (checked && !primaryId) setPrimaryId(id);
      return next;
    });
  };

  const save = () => {
    void run(
      () => setProjectBotsAction({ projectId: oaProjectId, botIds: selectedIds, primaryBotId: primaryId }),
      {
        success: "已更新项目专职 Bot",
        refresh: false,
        onSuccess: () => {
          setOpen(false);
          onDone();
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (v) init(); }}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-orca-adjust-project-bots>
          <Settings2 className="size-3" />
          调整
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`调整项目专职 Bot · ${oaProjectName}`}
        description="选择挂载到该 OA 项目的专职 Bot，并可指定一名主责 Bot。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={save}>
              保存
            </Button>
          </>
        }
      >
        <div className="max-h-64 divide-y divide-line overflow-y-auto rounded-[8px] border border-line">
          {bots.length === 0 && <div className="p-4 text-center text-[12px] text-ink-4">暂无可用 Bot</div>}
          {bots.map((b) => {
            const checked = selectedIds.includes(b.id);
            return (
              <div key={b.id} className="flex items-center justify-between gap-2 px-3 py-2 text-[12.5px]">
                <Checkbox
                  checked={checked}
                  onChange={(e) => toggleBot(b.id, e.target.checked)}
                  label={`${b.name}${!b.online ? "（离线）" : ""}`}
                />
                {checked && (
                  <label className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
                    <input
                      type="radio"
                      name="proj-primary-bot"
                      checked={primaryId === b.id}
                      onChange={() => setPrimaryId(b.id)}
                    />
                    主责
                  </label>
                )}
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 只读工作区与分支折叠面板（零操作按钮）。 */
function ReadOnlyWorktreesSection({ setups }: { setups: LogicalSetupRow[] }) {
  const [open, setOpen] = useState(false);
  const totalWorktrees = setups.reduce((n, s) => n + s.worktrees.length, 0);

  return (
    <section className="border-t border-line pt-4" data-orca-readonly-worktrees>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="oa-row-hover inline-flex items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[13px] font-medium text-ink-2 hover:text-ink"
        data-orca-readonly-worktrees-toggle
      >
        {open ? <ChevronDown className="size-3.5 text-ink-3" /> : <ChevronRight className="size-3.5 text-ink-3" />}
        <span>工作区与分支（只读）</span>
        <Mono className="text-[11.5px] font-normal text-ink-4">
          {setups.length} 处检出 · {totalWorktrees} 个工作区
        </Mono>
      </button>

      {open && (
        <div className="mt-3 space-y-3" data-orca-readonly-worktrees-body>
          {setups.map((setup) => {
            const cmp = orcaCompareText(setup.compare);
            return (
              <div key={setup.id} className="rounded-[9px] border border-line" data-orca-setup-block>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-2 text-[12.5px]">
                  <Dot color={!setup.instanceOnline ? "gray" : setup.dirExists ? "green" : "orange"} />
                  <span className="font-medium text-ink">{setup.instanceName}</span>
                  <Mono className="text-ink-2">
                    {setup.currentBranch ?? setup.defaultBranch ?? "—"}
                    {setup.headShort ? `@${setup.headShort}` : ""}
                  </Mono>
                  {cmp && <span className="text-[12px] text-ink-3">{cmp}</span>}
                  {(setup.dirtyCount ?? 0) > 0 && (
                    <span className="text-[12px] text-ink-3">未提交 <Mono>{setup.dirtyCount}</Mono></span>
                  )}
                  {setup.unpushedBranches.length > 0 && (
                    <span className="text-[12px] text-ink-3">未推送 <Mono>{setup.unpushedBranches.length}</Mono></span>
                  )}
                </div>
                <div className="divide-y divide-line">
                  {setup.worktrees.length === 0 && (
                    <div className="px-3 py-2.5 text-[12px] text-ink-4">暂无工作区</div>
                  )}
                  {setup.worktrees.map((wt: LogicalWorktreeRow) => (
                    <div key={wt.workspaceKey} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2 text-[12.5px]">
                      <Dot color={wt.status === "active" ? "green" : "gray"} />
                      <span className="max-w-[200px] truncate text-ink" title={wt.name}>{wt.name}</span>
                      {wt.branch && (
                        <Mono className="max-w-[200px] truncate text-[11.5px] text-ink-3">
                          {wt.branch}{wt.headShort ? `@${wt.headShort}` : ""}
                        </Mono>
                      )}
                      {wt.agents.map((a, i) => (
                        <span key={i} className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
                          <Dot color={["working", "running"].includes(String(a.state).toLowerCase()) ? "blue" : "gray"} />
                          {a.agent}
                          {a.sessionId && (
                            <OrcaLink
                              href={`/orca?tab=bots&session=${encodeURIComponent(a.sessionId)}`}
                              className="underline-offset-2 hover:text-ink hover:underline"
                              data-orca-agent-session-link
                            >
                              会话
                            </OrcaLink>
                          )}
                        </span>
                      ))}
                      {(wt.linkedPr as { url?: string } | null)?.url && (
                        <a
                          href={(wt.linkedPr as { url: string }).url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-ink-3 hover:text-ink"
                          aria-label="PR"
                        >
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
  const { run, pending } = useAction();

  const res = useOrcaResource<Detail>(`/api/orca/projects/logical/${encodeURIComponent(projectId)}`, { refreshMs: 30_000 });
  const tasksRes = useOrcaResource<LogicalProjectTasksDTO>(
    `/api/orca/projects/logical/${encodeURIComponent(projectId)}/tasks`,
    { refreshMs: 20_000 },
  );
  const sessionsRes = useOrcaResource<SessionListPage>(
    `/api/orca/sessions?orcaProjectId=${encodeURIComponent(projectId)}&limit=5`,
    { refreshMs: 30_000 },
  );

  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);

  const d = res.data;
  const tasksData = tasksRes.data;

  const refresh = () => {
    res.refresh();
    tasksRes.refresh();
    sessionsRes.refresh();
    onMutated();
  };

  const selectedTasks = useMemo<HandoffTaskItem[]>(() => {
    if (!tasksData) return [];
    const set = new Set(selectedTaskIds);
    return tasksData.tasks
      .filter((t) => set.has(t.id))
      .slice(0, 5)
      .map((t) => ({ id: t.id, code: t.code, title: t.title, projectId: t.projectId }));
  }, [tasksData, selectedTaskIds]);

  const toggleSelectTask = (id: string, checked: boolean) => {
    setSelectedTaskIds((prev) => {
      if (checked) return prev.length < 5 ? [...new Set([...prev, id])] : prev;
      return prev.filter((x) => x !== id);
    });
  };

  if (!d && res.loading) return <LoadingRow />;
  if (!d && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;
  if (!d) return null;

  const cat = PROJECT_CATEGORY_META[d.category] ?? { label: d.category, color: "gray" as const };
  const primaryBound = d.boundProjects.find((b) => !b.restricted) ?? null;
  const projectBots = tasksData?.projectBots ?? [];

  const handleUnbind = (oaProjectId: string, repoId: string) => {
    void run(() => unbindRepoFromProjectAction(oaProjectId, repoId), {
      success: "已解绑 OA 项目",
      refresh: false,
      onSuccess: refresh,
    });
  };

  return (
    <div className="space-y-6" data-orca-project-detail>
      {/* 顶栏：返回 + 项目名 + 绑定状态 + 项目 Bot */}
      <div className="space-y-2.5 border-b border-line pb-4">
        <button
          type="button"
          onClick={() => go({ tab: "projects" })}
          className="inline-flex items-center gap-1 text-[12.5px] text-ink-3 hover:text-ink"
        >
          <ArrowLeft className="size-3.5" strokeWidth={1.75} />
          返回项目列表
        </button>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-ink">{d.displayName}</h2>
            <span className="inline-flex items-center gap-1 text-[12px] text-ink-3">
              <StateDot color={cat.color} />
              {cat.label}
            </span>
            <span className="text-[12px] text-ink-3">{d.remote.summary}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {d.boundProjects.length === 0 ? (
              <BindProjectButtonGroup project={d} bots={bots} oaProjects={options.projects} onDone={refresh} />
            ) : (
              <>
                {d.boundProjects.map((b) =>
                  b.restricted ? (
                    <span key={b.projectId} className="text-[12px] text-ink-4" data-orca-restricted-project>
                      {b.name}
                    </span>
                  ) : (
                    <span key={b.projectId} className="inline-flex items-center gap-2">
                      <Link
                        href={`/pms/projects/${b.projectId}?view=orca`}
                        className="inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink hover:underline"
                      >
                        <Mono className="text-[11.5px] text-ink-3">[{b.code}]</Mono>
                        {b.name}
                        <ArrowUpRight className="size-3.5 text-ink-4" />
                      </Link>
                      <BindLogicalProjectDialog
                        project={d}
                        bots={bots}
                        oaProjects={options.projects}
                        defaultMode="bind"
                        onDone={refresh}
                        trigger={<Button size="xs" variant="default">更换绑定</Button>}
                      />
                      {b.repoId && (
                        <ConfirmButton
                          size="xs"
                          variant="ghost"
                          danger
                          disabled={pending}
                          title={`解除与「${b.name}」的绑定？`}
                          description="解绑后项目任务将不再在此处联动显示，已有的历史会话与任务记录不受影响。"
                          confirmText="确认解绑"
                          onConfirm={() => handleUnbind(b.projectId, b.repoId!)}
                        >
                          解绑
                        </ConfirmButton>
                      )}
                    </span>
                  ),
                )}
              </>
            )}
          </div>
        </div>

        {/* 项目专职 Bot 栏 */}
        {primaryBound && (
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-3">
            <span className="inline-flex items-center gap-1 text-ink-4">
              <Bot className="size-3.5" />
              项目 Bot：
            </span>
            {projectBots.length === 0 ? (
              <span className="text-ink-4">暂未挂载</span>
            ) : (
              <span className="text-ink-2">
                {projectBots.map((b) => `${b.name}${b.isPrimary ? "（主）" : ""}`).join("、")}
              </span>
            )}
            <AdjustProjectBotsDialog
              oaProjectId={primaryBound.projectId}
              oaProjectName={primaryBound.name}
              bots={bots}
              currentBots={projectBots}
              onDone={refresh}
            />
          </div>
        )}
      </div>

      {/* 首屏核心区：OA 任务联动 */}
      <section className="space-y-3" data-orca-project-tasks>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">OA 任务</h3>
          {tasksData && tasksData.bound && !tasksData.restricted && (
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3" data-orca-project-task-counts>
              <span>
                待办 <Mono className="text-ink">{tasksData.counts.TODO}</Mono>
              </span>
              <span className="text-line-strong">·</span>
              <span>
                进行中 <Mono className="text-ink">{tasksData.counts.IN_PROGRESS}</Mono>
              </span>
              <span className="text-line-strong">·</span>
              <span>
                待评审 <Mono className="text-ink">{tasksData.counts.REVIEW}</Mono>
              </span>
            </div>
          )}
        </div>

        {!tasksData && tasksRes.loading && <LoadingRow label="正在加载关联 OA 任务…" />}
        {!tasksData && tasksRes.error && <ErrorRow error={tasksRes.error} onRetry={tasksRes.refresh} />}

        {tasksData && !tasksData.bound && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-[9px] border border-dashed border-line-strong px-4 py-6 text-[13px] text-ink-3"
            data-orca-project-unbound-guide
          >
            <span>绑定 OA 项目后可在这里看到任务并交给 Bot</span>
            <BindProjectButtonGroup project={d} bots={bots} oaProjects={options.projects} onDone={refresh} />
          </div>
        )}

        {tasksData && tasksData.bound && tasksData.restricted && (
          <div className="rounded-[9px] border border-line bg-panel-soft px-4 py-4 text-[12.5px] text-ink-4" data-orca-project-tasks-restricted>
            当前账号无权查看该逻辑项目绑定的 OA 项目任务。
          </div>
        )}

        {tasksData && tasksData.bound && !tasksData.restricted && (
          <>
            {tasksData.tasks.length === 0 ? (
              <div className="rounded-[9px] border border-line px-4 py-6 text-center text-[12.5px] text-ink-4">
                暂无待办 / 进行中 / 待评审的可见 OA 任务
              </div>
            ) : (
              <div className="divide-y divide-line rounded-[9px] border border-line">
                {tasksData.tasks.map((t) => {
                  const prio = PRIORITY_META[t.priority] ?? { label: t.priority, color: "gray" as const };
                  const checked = selectedTaskIds.includes(t.id);
                  const bl = t.botLink;
                  const itemStatusLabel = bl?.itemStatusKey
                    ? (ITEM_BUCKET_META[bl.itemStatusKey]?.label ?? bl.itemStatusKey)
                    : null;

                  return (
                    <div
                      key={t.id}
                      className="oa-row-hover flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 text-[13px]"
                      data-orca-project-task-row={t.code}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && selectedTaskIds.length >= 5}
                        onChange={(e) => toggleSelectTask(t.id, e.target.checked)}
                        aria-label={`选择任务 ${t.code}`}
                        className="size-3.5 shrink-0 accent-ink"
                      />

                      <Mono className="shrink-0 text-[12px] text-ink-3">{t.code}</Mono>

                      <Link
                        href={t.href}
                        className="min-w-0 flex-1 basis-[180px] truncate font-medium text-ink hover:underline"
                      >
                        {t.title}
                      </Link>

                      <span className="shrink-0 text-[12px] text-ink-4">
                        {TASK_STATUS_LABEL[t.status] ?? t.status}
                      </span>

                      {t.assignee && (
                        <span className="hidden shrink-0 text-[12px] text-ink-3 sm:inline">
                          {t.assignee.name}
                        </span>
                      )}

                      <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-ink-3">
                        <Dot color={prio.color} />
                        {prio.label}
                      </span>

                      {bl ? (
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="inline-flex items-center gap-1 text-[12px] text-ink-2">
                            <Dot color={bl.itemStatusKey === "needs_you" ? "orange" : "blue"} />
                            <span>
                              {bl.botName ? `${bl.botName} ` : "Bot "}
                              {itemStatusLabel ?? "处理中"}
                            </span>
                            {bl.itemNumber != null && <Mono className="text-[11px] text-ink-3">· #{bl.itemNumber}</Mono>}
                          </span>
                          {bl.sessionHref && (
                            <OrcaLink
                              href={bl.sessionHref}
                              className="oa-btn-keycap inline-flex h-6.5 items-center rounded-[6px] px-2 text-[12px] font-medium text-ink"
                              data-orca-project-task-open-chat={t.code}
                            >
                              打开会话
                            </OrcaLink>
                          )}
                        </div>
                      ) : (
                        <HandoffDialog
                          tasks={[{ id: t.id, code: t.code, title: t.title, projectId: t.projectId }]}
                          oaProjectId={t.projectId ?? primaryBound?.projectId ?? null}
                          orcaProjectRefId={d.id}
                          source="project_view"
                          preferredBots={projectBots}
                          bots={bots}
                          onDone={refresh}
                          trigger={
                            <Button size="xs" variant="default" data-orca-project-task-handoff={t.code}>
                              <Send className="size-3" />
                              交给 Bot
                            </Button>
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {selectedTasks.length > 0 && (
              <div className="flex items-center justify-end gap-2">
                <Button size="xs" variant="ghost" onClick={() => setSelectedTaskIds([])}>
                  清空选择
                </Button>
                <HandoffDialog
                  tasks={selectedTasks}
                  oaProjectId={primaryBound?.projectId ?? null}
                  orcaProjectRefId={d.id}
                  source="project_view"
                  preferredBots={projectBots}
                  bots={bots}
                  onDone={() => {
                    setSelectedTaskIds([]);
                    refresh();
                  }}
                  trigger={
                    <Button size="sm" variant="primary" data-orca-batch-handoff>
                      <Send className="size-3.5" />
                      批量交给 Bot（已选 <Mono>{selectedTasks.length}</Mono>）
                    </Button>
                  }
                />
              </div>
            )}
          </>
        )}
      </section>

      {/* 相关 Bot 会话（最近 5 条） */}
      <section className="space-y-2.5 border-t border-line pt-4" data-orca-project-sessions>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13.5px] font-semibold text-ink">相关 Bot 会话</h3>
          <OrcaLink href="/orca?tab=bots" className="text-[12px] text-ink-3 hover:text-ink hover:underline">
            全部会话 ▸
          </OrcaLink>
        </div>

        {(sessionsRes.data?.items ?? []).length === 0 ? (
          <div className="text-[12.5px] text-ink-4">暂无与该项目直接关联的 Bot 会话</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {(sessionsRes.data?.items ?? []).slice(0, 5).map((s) => (
              <OrcaLink
                key={s.id}
                href={s.botId ? `/orca?tab=bots&bot=${s.botId}&session=${s.id}` : `/orca?tab=bots&session=${s.id}`}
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

      {/* 工作区与分支（只读，默认折叠，无任何操作按钮） */}
      <ReadOnlyWorktreesSection setups={d.setups} />
    </div>
  );
}
