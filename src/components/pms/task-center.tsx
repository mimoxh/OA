"use client";

/**
 * 统一任务中心：基于 Base 引擎的任务多维表格（mode=server，对接 /api/base/pms/task）。
 * - TaskCenter：/pms/tasks 与 /pms/my-tasks，7 个预置视图（我的任务 / 我创建的 / 我协作的 / 独立任务 / 全部任务 / 状态看板 / 甘特）；
 * - ProjectTaskTable：项目详情页「多维表格」页签，锁定 projectId 作用域；
 * 行内可直接改状态、优先级、负责人、协作人、所属项目（下拉搜索 / 清空即独立任务）、截止日期与交付物；
 * 点行的「打开」或双击标题打开统一任务抽屉（?task=<id>）；实时事件到达时单行回读。
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { BaseWorkspace, type WorkspaceApi } from "@/components/base/base-workspace";
import { createBaseTableClient } from "@/components/base/lib/table-client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { subscribeRealtime } from "@/components/realtime/provider";
import { TaskSourceChip } from "@/components/im/task-source-chip";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import type { MemberOption } from "@/lib/oa/types";
import { PMS_TASK_TABLE, STANDALONE_TASK_LABEL } from "@/lib/pms/task-project";
import { isBaseChangedEvent } from "@/lib/realtime/events";
import { createTask } from "@/app/(app)/pms/actions";
import { blankTaskQuickValue, TaskQuickFields, type TaskQuickValue } from "./task-quick-form";
import { commitTaskDraftMedia, draftAttachmentCount, type PendingInlineImage } from "./task-draft-attachments";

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
      className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-white px-2 text-xs text-ink-2 hover:bg-hover hover:text-ink"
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

/** 项目详情页「多维表格」页签：任务表锁定当前项目作用域（新建的行默认属于该项目） */
export function ProjectTaskTable({ projectId }: { projectId: string }) {
  const client = useMemo(() => createBaseTableClient("pms", "task", { projectId }), [projectId]);
  const host = useTaskTableHost();
  return (
    <div data-project-task-table={projectId}>
      <BaseWorkspace
        client={client}
        initialViewId="preset_all"
        rowHref={(row) => taskPermalink(row.id)}
        openRowOnTitleDoubleClick
        toolbarExtra={extensionColumnButton}
        loadingText="正在加载项目任务表…"
        missingText="任务表不可用或你没有访问权限"
        {...host}
      />
    </div>
  );
}

/** 顶栏「+ 新建任务」：默认不关联项目（独立任务 TSK-*），也可直接选可写项目；创建后打开任务抽屉 */
export function NewTaskDialog({ meId, people, trigger }: { meId: string; people: MemberOption[]; trigger: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [form, setForm] = useState<TaskQuickValue>(() => blankTaskQuickValue(meId));
  const inlineImagesRef = useRef<PendingInlineImage[]>([]);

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

  const busy = pending || committing;

  const submit = () => {
    if (!form.title.trim() || busy) return;
    const snapDesc = form.description;
    const snapDraft = form.attachments;
    const snapInline = [...inlineImagesRef.current];
    run(
      () =>
        createTask(form.projectId, {
          title: form.title.trim(),
          description: snapDesc.trim() || null,
          assigneeId: form.assigneeId,
          collaboratorIds: form.collaboratorIds,
          priority: form.priority,
          dueDate: form.dueDate || null,
        }),
      {
        refresh: false,
        success: form.projectId ? "任务已创建" : "独立任务已创建",
        onSuccess: (d) => {
          inlineImagesRef.current = [];
          void (async () => {
            if (draftAttachmentCount(snapDraft) > 0 || snapInline.length > 0) {
              setCommitting(true);
              try {
                await commitTaskDraftMedia({ taskId: d.id, description: snapDesc, draft: snapDraft, inlineImages: snapInline });
              } finally {
                setCommitting(false);
              }
            }
            setOpen(false);
            const next = new URLSearchParams(params.toString());
            next.set("task", d.id);
            router.replace(`${pathname}?${next}`, { scroll: false });
            router.refresh();
          })();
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
            onChange={setForm}
            assignees={people}
            people={people}
            quickAssignees={[{ id: meId, label: "指派给我" }]}
            onStageInlineImage={stageInlineImage}
            disabled={busy}
          />
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}
