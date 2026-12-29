"use client";

/**
 * 统一任务中心：基于 Base 引擎的任务多维表格（mode=server，对接 /api/base/pms/task）。
 * - TaskCenter：/pms/tasks 与 /pms/my-tasks，7 个预置视图（我的任务 / 我创建的 / 我协作的 / 独立任务 / 全部任务 / 状态看板 / 甘特）；
 * - ProjectTaskTable：项目详情页「任务」页签的桌面视图，锁定 projectId 作用域，所以没有「独立任务」视图；
 * 行内可直接改状态、优先级、负责人、协作人、所属项目（下拉搜索 / 清空即独立任务）、截止日期与交付物；
 * 点行的「打开」或双击标题打开统一任务抽屉（?task=<id>）；实时事件到达时单行回读。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { BaseWorkspace, type WorkspaceApi } from "@/components/base/base-workspace";
import { createBaseTableClient } from "@/components/base/lib/table-client";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useScopedQuery } from "@/components/shell/topbar-search-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { subscribeRealtime } from "@/components/realtime/provider";
import { TaskSourceChip } from "@/components/im/task-source-chip";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";
import type { MemberOption } from "@/lib/oa/types";
import { PMS_TASK_TABLE, projectSearchId, STANDALONE_TASK_LABEL } from "@/lib/pms/task-project";
import { newTaskStatus, taskStatusFilters } from "@/lib/pms/task-status-view";
import { isBaseChangedEvent } from "@/lib/realtime/events";
import { createTask } from "@/app/(app)/pms/actions";
import {
  defaultOrcaDraftConfig,
  findOrcaBotByVirtualUserId,
  TaskOrcaConfigBar,
  TaskOrcaQuickBotPicker,
  useProjectOrcaDispatchOptions,
  type OrcaDraftDispatchConfig,
} from "@/components/orca/task-orca-assign-bar";
import { orcaDraftPushRemoteOverride } from "@/lib/orca/dispatch-draft";
import { blankTaskQuickValue, TaskQuickFields, type TaskQuickValue } from "./task-quick-form";
import { useTaskProjectCanManage } from "./task-project-picker";
import { revokeInlineImages, stageTaskDraftMedia, type PendingInlineImage } from "./task-draft-attachments";
import { useTaskStatusView } from "./task-status-view";
import { resolveDispatchWorkMode } from "@/lib/orca/dispatch-options-live";
import { describeTakeoverOutcome, type OrcaCreateDispatchConfig } from "@/lib/orca/task-takeover-shared";

export const taskPermalink = (taskId: string) => `/pms/tasks/${taskId}`;

/** 任务表格的宿主钩子：打开统一抽屉、实时单行刷新、关联范围、来源对话胶囊 */
function useTaskTableHost() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const onOpenRow = useCallback(
    (row: RowDTO) => {
      const next = new URLSearchParams(params.toString());
      next.set("task", row.id);
      next.delete("deliverable");
      router.replace(`${pathname}?${next}`, { scroll: false });
      return true;
    },
    [router, pathname, params],
  );

  const subscribeRowChanges = useCallback(
    (onChange: (rowIds: string[] | null) => void) =>
      subscribeRealtime((e) => {
        if (isBaseChangedEvent(e) && e.tableKind === PMS_TASK_TABLE.tableKind && e.tableRef === PMS_TASK_TABLE.tableRef) onChange(e.rowIds.length ? e.rowIds : null);
      }),
    [],
  );

  // 里程碑 / 父任务只能选同项目（独立任务只能选独立任务作父任务）
  const relationScope = useCallback((field: FieldDefinition, row: RowDTO): Record<string, string> | undefined => {
    if (field.id !== "sys_milestone" && field.id !== "sys_parent") return undefined;
    const pid = row.relations?.sys_project?.items[0]?.id;
    return pid ? { projectId: pid } : { standalone: "1" };
  }, []);

  const relationEmptyLabel = useCallback((field: FieldDefinition) => (field.id === "sys_project" ? STANDALONE_TASK_LABEL : null), []);
  const renderImSource = useCallback((row: RowDTO) => <TaskSourceChip taskId={row.id} />, []);

  return { onOpenRow, subscribeRowChanges, relationScope, relationEmptyLabel, renderImSource };
}

function extensionColumnButton(api: WorkspaceApi): ReactNode {
  if (!api.payload.table.canManage) return null;
  return (
    <button
      type="button"
      onClick={api.openFieldDialog}
      data-add-extension-column
      className="oa-btn-keycap inline-flex h-[30px] items-center gap-1 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink-2 hover:text-ink"
    >
      <Plus className="size-3.5" />
      添加自定义扩展列
    </button>
  );
}

export function TaskCenter({ initialViewId }: { initialViewId?: string | null }) {
  const client = useMemo(() => createBaseTableClient("pms", "task"), []);
  const host = useTaskTableHost();
  return (
    <div data-task-center>
      <BaseWorkspace
        client={client}
        initialViewId={initialViewId}
        searchPlaceholder="搜索任务"
        rowHref={(row) => taskPermalink(row.id)}
        openRowOnTitleDoubleClick
        onActiveViewChange={(viewId) => {
          // 视图写进地址栏便于分享 / 刷新后保持，不触发服务端重新渲染
          const url = new URL(window.location.href);
          url.searchParams.set("view", viewId);
          window.history.replaceState(window.history.state, "", url);
        }}
        toolbarExtra={extensionColumnButton}
        loadingText="正在加载任务…"
        missingText="任务表不可用或你没有访问权限"
        {...host}
      />
    </div>
  );
}

/** 表格的读写不经过页面；增删任务或改了状态后重新取一次页面，筛选条上的数量才跟得上。短时间内的多次改动合并成一次 */
function useRefreshSoon() {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => router.refresh(), 300);
  }, [router]);
}

/**
 * 项目详情页「任务」页签的桌面视图：任务表锁定当前项目作用域，只取筛选条选中的状态；新建的行默认属于该项目、带上这个状态。
 * 关键词来自顶部搜索栏的「当前项目」范围。顶栏已有「新建任务」，工具栏不再放「新建」；添加扩展列在「字段」面板里。只读成员（canEdit 为 false）没有任何新建入口。
 * 手机上这里被隐藏、显示的是 ProjectTasks，所以识别出手机布局后不挂载表格，免得白白查询任务表。
 */
export function ProjectTaskTable({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const client = useMemo(() => createBaseTableClient("pms", "task", { projectId }), [projectId]);
  const host = useTaskTableHost();
  const mobile = useIsMobileLayout();
  const { status, emptyState } = useTaskStatusView();
  const rowFilters = useCallback((view: ViewDefinition) => taskStatusFilters(status, view), [status]);
  const search = useScopedQuery(projectSearchId(projectId));
  const refreshSoon = useRefreshSoon();
  const onRowChange = useCallback(
    (before: RowDTO | undefined, after: RowDTO | undefined, view: ViewDefinition) => {
      const inProject = after?.relations?.sys_project?.items[0]?.id === projectId;
      const moved = before?.properties.sys_status !== after?.properties.sys_status;
      if (!inProject || moved) refreshSoon();
      return inProject && (!taskStatusFilters(status, view).length || after?.properties.sys_status === status);
    },
    [projectId, status, refreshSoon],
  );
  return (
    <div data-project-task-table={projectId}>
      {!mobile && (
        <BaseWorkspace
          client={client}
          search={search}
          rowHref={(row) => taskPermalink(row.id)}
          openRowOnTitleDoubleClick
          rowFilters={rowFilters}
          emptyState={emptyState}
          newRowProperties={{ sys_status: newTaskStatus(status) }}
          createEntry={canEdit ? "inline" : "none"}
          onRowChange={onRowChange}
          loadingText="正在加载项目任务表…"
          missingText="任务表不可用或你没有访问权限"
          {...host}
        />
      )}
    </div>
  );
}

/** 顶栏「+ 新建任务」：默认不关联项目（独立任务 TSK-*），也可直接选可写项目；创建后打开任务抽屉 */
export function NewTaskDialog({
  meId,
  people,
  orcaEnabled = false,
  trigger,
}: {
  meId: string;
  people: MemberOption[];
  orcaEnabled?: boolean;
  trigger: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<TaskQuickValue>(() => blankTaskQuickValue(meId));
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const projectCanManage = useTaskProjectCanManage(form.projectId, form.project?.canManage);
  // 项目任务且非项目管理者：负责人 / 协作人控件锁定；未手动改过的默认负责人（自己）在提交时丢弃
  const assignLocked = Boolean(form.projectId) && projectCanManage === false;
  const orcaOptions = useProjectOrcaDispatchOptions(open ? form.projectId : null, null, orcaEnabled);
  const [orcaConfigOverride, setOrcaConfigOverride] = useState<{ projectId: string | null; config: OrcaDraftDispatchConfig } | null>(null);
  const orcaConfig =
    orcaConfigOverride && orcaConfigOverride.projectId === form.projectId
      ? orcaConfigOverride.config
      : defaultOrcaDraftConfig(orcaOptions);
  const setOrcaConfig = (config: OrcaDraftDispatchConfig) => setOrcaConfigOverride({ projectId: form.projectId, config });
  const inlineImagesRef = useRef<PendingInlineImage[]>([]);

  const assigneesWithOrca = useMemo(() => {
    if (!orcaOptions?.enabled || !orcaOptions.canDispatch) return people;
    const extras: MemberOption[] = orcaOptions.bots.map((b) => ({
      id: b.virtualUserId,
      name: `Orca · ${b.name}`,
      avatarColor: b.avatarColor,
      title: b.isPrimary ? "Orca 主责编排" : "Orca 专职协办",
      department: "Orca 研发团队",
      isBot: true,
    }));
    return [...extras, ...people];
  }, [people, orcaOptions]);

  // 协作人候选：项目可派单时并入 Orca 专职 Bot（与负责人候选同一批，id 去重）
  const collabPeopleWithOrca = useMemo(() => {
    if (!orcaOptions?.enabled || !orcaOptions.canDispatch) return people;
    const seen = new Set(people.map((m) => m.id));
    const extras: MemberOption[] = orcaOptions.bots
      .filter((b) => !seen.has(b.virtualUserId))
      .map((b) => ({
        id: b.virtualUserId,
        name: `Orca · ${b.name}`,
        avatarColor: b.avatarColor,
        title: b.isPrimary ? "Orca 主责编排" : "Orca 专职协办",
        department: "Orca 研发团队",
        isBot: true,
      }));
    return [...people, ...extras];
  }, [people, orcaOptions]);

  const clearInlineBlobs = () => {
    for (const it of inlineImagesRef.current) {
      try {
        URL.revokeObjectURL(it.blobUrl);
      } catch {}
    }
    inlineImagesRef.current = [];
  };

  const stageInlineImage = (file: File) => {
    const blobUrl = URL.createObjectURL(file);
    inlineImagesRef.current.push({ blobUrl, file });
    return blobUrl;
  };

  const busy = pending;

  const submit = () => {
    if (!form.title.trim() || busy) return;
    const snapDesc = form.description;
    const snapDraft = form.attachments;
    const snapInline = [...inlineImagesRef.current];
    const submitAssigneeId = assignLocked ? (assigneeTouched && form.assigneeId === meId ? meId : null) : form.assigneeId;
    const snapOrcaBot = findOrcaBotByVirtualUserId(orcaOptions, submitAssigneeId);
    const snapOrcaConfig = { ...orcaConfig, workMode: resolveDispatchWorkMode(orcaOptions, orcaConfig.workMode) };
    // 未绑定仓库的项目只带负责人、不带仓库 / 分支配置，由服务端走评论交付
    const orcaDispatch: OrcaCreateDispatchConfig | undefined = snapOrcaBot && orcaOptions?.bound
      ? {
          targetRepoId: snapOrcaConfig.targetRepoId || undefined,
          baseBranch: snapOrcaConfig.baseBranch.trim() || undefined,
          executionMode: snapOrcaConfig.executionMode,
          acceptanceNotes: snapOrcaConfig.acceptanceNotes.trim() || null,
          hostSetupId: snapOrcaConfig.hostSetupId !== "auto" ? snapOrcaConfig.hostSetupId : undefined,
          workMode: snapOrcaConfig.workMode,
          pushRemoteName: orcaDraftPushRemoteOverride(snapOrcaConfig),
        }
      : undefined;
    // 附件与内联图片先暂存为本人令牌（任一失败即中止，不创建任务），再随 createTask 同一事务挂接，之后才入队 Orca 首轮接手指令
    run(
      async () => {
        const staged = await stageTaskDraftMedia({ description: snapDesc, draft: snapDraft, inlineImages: snapInline });
        if (!staged.ok) return { ok: false as const, error: staged.error };
        return createTask(form.projectId, {
          title: form.title.trim(),
          description: snapDesc.trim() || null,
          assigneeId: submitAssigneeId,
          collaboratorIds: form.collaboratorIds,
          priority: form.priority,
          dueDate: form.dueDate || null,
        }, { ...(orcaDispatch ? { orcaDispatch } : {}), ...(staged.media ? { media: staged.media } : {}) });
      },
      {
        refresh: false,
        onSuccess: (d) => {
          const outcome = describeTakeoverOutcome(d.takeover ?? [], { context: "create" });
          toast[outcome.tone](d.takeover?.length ? outcome.message : form.projectId ? "任务已创建" : "独立任务已创建");
          revokeInlineImages(snapInline);
          inlineImagesRef.current = [];
          setOpen(false);
          const next = new URLSearchParams(params.toString());
          next.set("task", d.id);
          router.replace(`${pathname}?${next}`, { scroll: false });
          router.refresh();
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (v) {
          clearInlineBlobs();
          setAssigneeTouched(false);
          setForm(blankTaskQuickValue(meId));
        } else {
          clearInlineBlobs();
        }
        setOpen(v);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        size="lg"
        title="新建任务"
        description="不选项目即创建独立任务，只有你、负责人与协作人可见"
        footer={
          <>
            <Button onClick={() => setOpen(false)} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" loading={busy} disabled={!form.title.trim()} onClick={submit}>
              创建任务
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <TaskQuickFields
            value={form}
            onChange={(next) => {
              if (next.assigneeId !== form.assigneeId) setAssigneeTouched(true);
              // 切换出原项目或改为独立任务时，若原负责人是 Orca 虚拟 Bot 则重置为自己
              if (next.projectId !== form.projectId && findOrcaBotByVirtualUserId(orcaOptions, next.assigneeId)) {
                setForm({ ...next, assigneeId: meId });
              } else if (next.projectId !== form.projectId && next.projectId && next.project?.canManage === false && !assigneeTouched) {
                setForm({ ...next, assigneeId: null });
              } else {
                setForm(next);
              }
            }}
            assignees={assigneesWithOrca}
            people={collabPeopleWithOrca}
            quickAssignees={[{ id: meId, label: "指派给我" }]}
            onStageInlineImage={stageInlineImage}
            disabled={busy}
            canAssign={!assignLocked}
            selfId={meId}
            canManageCollaborators={!assignLocked}
          />
          <div className="mt-2.5 space-y-2.5">
            <TaskOrcaQuickBotPicker
              orcaEnabled={orcaEnabled}
              projectId={form.projectId}
              options={orcaOptions}
              assigneeId={form.assigneeId}
              onSelectBotUser={(virtualUserId) => {
                setAssigneeTouched(true);
                setForm((f) => ({ ...f, assigneeId: virtualUserId }));
              }}
              disabled={busy || assignLocked}
            />
            <TaskOrcaConfigBar
              options={orcaOptions}
              assigneeId={form.assigneeId}
              value={orcaConfig}
              onChange={setOrcaConfig}
              disabled={busy}
            />
          </div>
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}
