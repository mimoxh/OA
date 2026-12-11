"use client";

import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  CalendarClock,
  CalendarX2,
  CircleDot,
  Copy,
  Diamond,
  ExternalLink,
  Flag,
  FolderOpen,
  Link2,
  MoreHorizontal,
  Plus,
  Sparkles,
  Tag,
  Trash2,
  UserCheck,
  UserRound,
  UserX,
} from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { Avatar } from "@/components/ui/avatar";
import { Dot } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { asTagColor, TASK_STATUS_ORDER } from "@/lib/pms/utils";
import { cn } from "@/lib/utils";
import { createTask, deleteTask, updateTask } from "@/app/(app)/pms/actions";
import {
  buildTaskMenuItems,
  formatTaskCode,
  type TaskMenuIcons,
  type TaskMenuMember,
  type TaskMenuMilestone,
  type TaskMenuPatch,
  type TaskMenuTarget,
  type TaskMenuType,
  type TaskStatusKey,
} from "./task-menu-model";

export {
  buildTaskAiPrompt,
  buildTaskMenuItems,
  computeQuickDueDates,
  formatTaskCode,
  normalizeDueDateStr,
  taskDetailPath,
  type TaskMenuHandlers,
  type TaskMenuMember,
  type TaskMenuMilestone,
  type TaskMenuOptions,
  type TaskMenuPatch,
  type TaskMenuTarget,
  type TaskMenuType,
} from "./task-menu-model";

const TASK_ICONS: TaskMenuIcons = {
  open: <FolderOpen />,
  openNewTab: <ExternalLink />,
  status: <CircleDot />,
  statusItem: (s) => <Dot color={TASK_STATUS[s].color} />,
  priority: <Flag />,
  priorityItem: (p) => <Dot color={TASK_PRIORITY[p].color} />,
  assignee: <UserRound />,
  assigneeMe: <UserCheck />,
  assigneeItem: (m) => <Avatar name={m.name} color={m.avatarColor ?? "#787774"} size={16} />,
  assigneeClear: <UserX />,
  due: <CalendarClock />,
  dueClear: <CalendarX2 />,
  type: <Tag />,
  typeItem: (ty) => <Dot color={asTagColor(ty.color)} />,
  milestone: <Diamond />,
  addSubtask: <Plus />,
  copyCode: <Copy />,
  copyLink: <Link2 />,
  ai: <Sparkles />,
  delete: <Trash2 />,
};

export function useTaskMenuController({
  canEdit,
  canAssign,
  meId,
  members,
  types,
  milestones,
  onOpenTask,
  onStatusChange,
  onAfterDelete,
}: {
  canEdit: boolean | ((task: TaskMenuTarget) => boolean);
  /** 负责人指派权（项目任务仅项目管理者）；缺省 true，越权时服务端 403 提示兜底 */
  canAssign?: boolean | ((task: TaskMenuTarget) => boolean);
  meId?: string;
  members?: TaskMenuMember[];
  types?: TaskMenuType[];
  milestones?: TaskMenuMilestone[];
  onOpenTask: (task: TaskMenuTarget) => void;
  onStatusChange?: (task: TaskMenuTarget, status: TaskStatusKey) => void;
  onAfterDelete?: (task: TaskMenuTarget, result: { parentId: string | null }) => void;
}) {
  const { run, pending } = useAction();
  const studio = useAiStudio();
  const mobile = useIsMobileLayout();
  const [deleteTarget, setDeleteTarget] = useState<TaskMenuTarget | null>(null);
  const [subtaskParent, setSubtaskParent] = useState<TaskMenuTarget | null>(null);
  const [subtaskTitle, setSubtaskTitle] = useState("");
  const [sheetTarget, setSheetTarget] = useState<TaskMenuTarget | null>(null);

  const canEditTask = (task: TaskMenuTarget) => (typeof canEdit === "function" ? canEdit(task) : canEdit);
  const canAssignTask = (task: TaskMenuTarget) => (typeof canAssign === "function" ? canAssign(task) : canAssign !== false);

  const applyPatch = (task: TaskMenuTarget, patch: TaskMenuPatch, successMessage: string) => {
    if (patch.status && Object.keys(patch).length === 1 && onStatusChange) {
      onStatusChange(task, patch.status);
      return;
    }
    void run(() => updateTask(task.id, patch), { success: successMessage });
  };

  const getItems = (task: TaskMenuTarget): ActionMenuItem[] =>
    buildTaskMenuItems(
      task,
      {
        canEdit: canEditTask(task),
        canAssign: canAssignTask(task),
        meId,
        members,
        types,
        milestones,
        aiEnabled: !!studio?.enabled,
      },
      {
        onOpen: () => onOpenTask(task),
        onUpdate: (patch, msg) => applyPatch(task, patch, msg),
        onAddSubtask: () => {
          setSubtaskTitle("");
          setSubtaskParent(task);
        },
        onCopyCode: (code) => {
          void copyWithToast(code, `已复制任务编号 ${code}`, { label: "任务编号" });
        },
        onCopyLink: (href) => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "任务链接已复制", { label: "任务链接" });
        },
        onRunAi: studio?.enabled ? (prompt) => studio.run(prompt) : undefined,
        onDelete: () => setDeleteTarget(task),
      },
      TASK_ICONS,
    );

  const handleContextMenu = (task: TaskMenuTarget) => (event: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(event)) return;
    const normalized = normalizeActionItems(getItems(task));
    if (normalized.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    openGlobalContextMenu({
      x: event.clientX,
      y: event.clientY,
      items: normalized,
      preventCloseAutoFocus: true,
    });
  };

  const renderTrigger = (
    task: TaskMenuTarget,
    opts?: {
      className?: string;
      alwaysVisible?: boolean;
      ariaLabel?: string;
    },
  ): ReactNode => {
    const label = opts?.ariaLabel ?? `任务「${task.title}」更多操作`;
    if (mobile) {
      return (
        <button
          type="button"
          aria-label={label}
          data-task-more={task.id}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSheetTarget(task);
          }}
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink",
            opts?.className,
          )}
        >
          <MoreHorizontal className="size-4" />
        </button>
      );
    }
    return (
      <ActionDropdownMenu
        items={() => getItems(task)}
        align="end"
        preventCloseAutoFocus
        trigger={
          <IconButton
            aria-label={label}
            data-task-more={task.id}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            className={cn(
              !opts?.alwaysVisible && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100",
              opts?.className,
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </IconButton>
        }
      />
    );
  };

  const submitSubtask = () => {
    if (!subtaskParent) return;
    const title = subtaskTitle.trim();
    if (!title) return;
    void run(
      () =>
        createTask(subtaskParent.projectId, {
          title,
          parentId: subtaskParent.id,
          ...(canAssignTask(subtaskParent) ? { assigneeId: subtaskParent.assigneeId ?? null } : {}),
          typeId: subtaskParent.typeId ?? null,
        }),
      {
        success: "子任务已添加",
        onSuccess: () => {
          setSubtaskTitle("");
          setSubtaskParent(null);
        },
      },
    );
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    void run(() => deleteTask(target.id), {
      success: "任务已删除",
      onSuccess: (res) => {
        setDeleteTarget(null);
        onAfterDelete?.(target, res);
      },
    });
  };

  const sheetItems = sheetTarget ? toSheetActions(getItems(sheetTarget), () => setSheetTarget(null)).actions : [];
  const sheetEditable = sheetTarget ? canEditTask(sheetTarget) : false;
  const sheetCode = sheetTarget ? formatTaskCode(sheetTarget.projectCode, sheetTarget.no) : null;

  const overlays = (
    <>
      <Dialog
        open={subtaskParent !== null}
        onOpenChange={(open) => {
          if (!open) setSubtaskParent(null);
        }}
      >
        <DialogContent
          size="sm"
          title="添加子任务"
          description={subtaskParent ? `父任务：${subtaskParent.title}` : undefined}
          footer={
            <>
              <Button onClick={() => setSubtaskParent(null)}>取消</Button>
              <Button variant="primary" loading={pending} disabled={!subtaskTitle.trim()} onClick={submitSubtask}>
                创建子任务
              </Button>
            </>
          }
        >
          <form
            className="pb-2"
            onSubmit={(e) => {
              e.preventDefault();
              submitSubtask();
            }}
          >
            <Field label="子任务标题" required>
              <Input
                autoFocus
                value={subtaskTitle}
                onChange={(e) => setSubtaskTitle(e.target.value)}
                placeholder="输入子任务标题…"
              />
            </Field>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent
          size="sm"
          title="删除任务"
          description={
            deleteTarget
              ? deleteTarget.subtaskTotal
                ? `确定删除任务「${deleteTarget.title}」吗？其下 ${deleteTarget.subtaskTotal} 个子任务将一并删除，此操作不可恢复。`
                : `确定删除任务「${deleteTarget.title}」吗？此操作不可恢复。`
              : undefined
          }
          footer={
            <>
              <Button onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button variant="danger" loading={pending} onClick={confirmDelete}>
                确认删除
              </Button>
            </>
          }
        />
      </Dialog>

      <ActionSheet
        open={sheetTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSheetTarget(null);
        }}
        title={sheetTarget ? `任务操作：${sheetTarget.title}` : "任务操作"}
        header={
          sheetTarget ? (
            <div className="space-y-2.5">
              <div className="min-w-0">
                {sheetCode && <span className="mr-1.5 font-mono text-xs text-ink-3">{sheetCode}</span>}
                <span className="text-sm font-medium text-ink">{sheetTarget.title}</span>
              </div>
              {sheetEditable && (
                <div className="flex flex-wrap gap-1.5">
                  {TASK_STATUS_ORDER.map((s) => {
                    const active = sheetTarget.status === s;
                    return (
                      <button
                        key={s}
                        type="button"
                        onClick={() => {
                          const target = sheetTarget;
                          setSheetTarget(null);
                          if (target.status !== s) {
                            applyPatch(target, { status: s }, `状态已改为「${TASK_STATUS[s].label}」`);
                          }
                        }}
                        className={cn(
                          "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs",
                          active ? "border-accent bg-accent-soft font-medium text-accent" : "border-line bg-sidebar text-ink-2 active:bg-hover",
                        )}
                      >
                        <Dot color={TASK_STATUS[s].color} />
                        {TASK_STATUS[s].label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : undefined
        }
        actions={sheetItems}
      />
    </>
  );

  return {
    getItems,
    handleContextMenu,
    renderTrigger,
    overlays,
    openSheet: (task: TaskMenuTarget) => setSheetTarget(task),
  };
}
