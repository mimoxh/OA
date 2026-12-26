"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Dot } from "@/components/ui/badge";
import { TASK_STATUS } from "@/lib/labels";
import { formatDate } from "@/lib/format";
import { isOverdue } from "@/lib/pms/utils";
import type { UserOption } from "@/lib/members";
import type { TaskStatusView } from "@/lib/pms/task-status-view";
import { cn } from "@/lib/utils";
import { PriorityTag, TaskTypeTag, useOpenTask, type BoardTask, type TaskTypeOption } from "./task-board";
import { useTaskMenuController, type TaskMenuTarget } from "./task-actions";

const STATUS_ORDER = Object.keys(TASK_STATUS) as (keyof typeof TASK_STATUS)[];

/** 手机端项目任务：按状态分组的列表，子任务单独成行并注明父任务，点任务进入全屏详情 */
export function MobileTaskList({
  projectId,
  projectCode,
  status,
  tasks,
  emptyState,
  members = [],
  types = [],
  milestones = [],
  canEdit = false,
  canAssign = true,
  meId,
}: {
  projectId: string;
  projectCode: string;
  /** 正在看的状态：看「全部」时已完成的一组先收起，单独看它时直接展开 */
  status: TaskStatusView;
  tasks: BoardTask[];
  /** 没有任务时的说明，缺省为「没有任务」 */
  emptyState?: ReactNode;
  members?: UserOption[];
  types?: TaskTypeOption[];
  milestones?: { id: string; name: string }[];
  canEdit?: boolean;
  /** 负责人指派权（项目任务仅项目管理者） */
  canAssign?: boolean;
  meId?: string;
}) {
  const open = useOpenTask();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(status === "all" ? ["DONE"] : []));
  const toggle = (s: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });

  const menu = useTaskMenuController({
    canEdit,
    canAssign,
    meId,
    members,
    types,
    milestones,
    onOpenTask: (t) => open(t.id),
  });

  const toTarget = (t: BoardTask): TaskMenuTarget => ({
    id: t.id,
    no: t.no,
    projectId: t.projectId || projectId,
    projectCode: t.projectCode || projectCode,
    title: t.title,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assigneeId,
    dueDate: t.dueDate,
    typeId: t.typeId,
    milestoneId: t.milestoneId,
    isSubtask: !!t.parent,
    subtaskTotal: t.subtaskTotal,
  });

  return (
    <div className="space-y-3" data-mobile-task-list>
      {tasks.length === 0 && (emptyState || <div className="rounded-lg border border-dashed border-line-strong py-10 text-center text-sm text-ink-3">没有任务</div>)}
      {STATUS_ORDER.map((s) => {
        const list = tasks.filter((t) => t.status === s);
        if (!list.length) return null;
        const isCollapsed = collapsed.has(s);
        return (
          <section key={s} className="overflow-hidden rounded-lg border border-line bg-canvas">
            <button type="button" onClick={() => toggle(s)} className="flex h-10 w-full items-center gap-2 bg-sidebar px-3 text-left text-[13px] font-medium text-ink-2">
              {isCollapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
              <Dot color={TASK_STATUS[s].color} />
              {TASK_STATUS[s].label}
              <span className="text-xs font-normal text-ink-3">{list.length}</span>
            </button>
            {!isCollapsed && (
              <ul className="divide-y divide-line">
                {list.map((t) => {
                  const overdue = isOverdue(t.dueDate, t.status);
                  const target = toTarget(t);
                  return (
                    <li key={t.id} className="flex items-center gap-1 pr-1.5">
                      <button type="button" onClick={() => open(t.id)} className="flex min-w-0 flex-1 items-start gap-3 py-2.5 pl-3 pr-1 text-left active:bg-hover">
                        <span className="min-w-0 flex-1">
                          <span className={cn("block text-[15px] leading-snug text-ink", t.status === "DONE" && "text-ink-3 line-through")}>{t.title}</span>
                          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                            {t.parent && <span className="max-w-full truncate">父任务：{t.parent.title}</span>}
                            <TaskTypeTag type={t.type} />
                            <PriorityTag priority={t.priority} />
                            {t.dueDate && <span className={cn(overdue && "text-danger")}>{overdue ? "已逾期 · " : ""}{formatDate(t.dueDate, "MM-dd")} 截止</span>}
                            {t.subtaskTotal > 0 && (
                              <span>
                                子任务 {t.subtaskDone}/{t.subtaskTotal}
                              </span>
                            )}
                            {t.commentCount > 0 && (
                              <span className="inline-flex items-center gap-0.5">
                                <MessageSquare className="size-3" />
                                {t.commentCount}
                              </span>
                            )}
                          </span>
                        </span>
                        {t.assignee ? (
                          <Avatar name={t.assignee.name} color={t.assignee.avatarColor} size={24} className="mt-0.5 shrink-0" />
                        ) : (
                          <span className="mt-1 shrink-0 text-xs text-ink-3">未指派</span>
                        )}
                      </button>
                      {menu.renderTrigger(target, { alwaysVisible: true })}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
      {menu.overlays}
    </div>
  );
}
