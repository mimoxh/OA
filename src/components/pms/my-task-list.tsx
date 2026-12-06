"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { InlineSelect } from "@/components/crm/inline";
import { TASK_STATUS, type TASK_PRIORITY } from "@/lib/labels";
import { formatDate } from "@/lib/format";
import { getTaskHref } from "@/lib/pms/links";
import { isOverdue } from "@/lib/pms/utils";
import { cn } from "@/lib/utils";
import { updateTask } from "@/app/(app)/pms/actions";
import { statusOptions } from "@/components/pms/task-list";
import { PriorityTag } from "@/components/pms/task-board";
import { formatTaskCode, useTaskMenuController, type TaskMenuTarget } from "@/components/pms/task-actions";

export type MyTask = {
  id: string;
  no: number;
  title: string;
  status: keyof typeof TASK_STATUS;
  priority: keyof typeof TASK_PRIORITY;
  dueDate: Date | null;
  completedAt: Date | null;
  assigneeId: string | null;
  typeId: string | null;
  milestoneId: string | null;
  isSubtask: boolean;
  subtaskTotal: number;
  canEdit: boolean;
  parentTitle: string | null;
  project: { id: string; code: string; name: string; icon: string };
};

export function MyTaskList({ tasks, meId }: { tasks: MyTask[]; meId?: string }) {
  const router = useRouter();
  const canEditById = new Map(tasks.map((t) => [t.id, t.canEdit]));
  const menu = useTaskMenuController({
    canEdit: (t) => canEditById.get(t.id) ?? false,
    meId,
    onOpenTask: (t) => router.push(getTaskHref(t)),
  });

  const toTarget = (t: MyTask): TaskMenuTarget => ({
    id: t.id,
    no: t.no,
    projectId: t.project.id,
    projectCode: t.project.code,
    title: t.title,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assigneeId,
    dueDate: t.dueDate,
    typeId: t.typeId,
    milestoneId: t.milestoneId,
    isSubtask: t.isSubtask,
    subtaskTotal: t.subtaskTotal,
  });

  return (
    <div className="divide-y divide-line rounded-lg border border-line bg-white">
      {tasks.map((t) => {
        const overdue = isOverdue(t.dueDate, t.status);
        const target = toTarget(t);
        const code = formatTaskCode(t.project.code, t.no);
        return (
          <div
            key={t.id}
            data-my-task-row={t.id}
            onContextMenu={menu.handleContextMenu(target)}
            className="group flex items-center gap-3 px-3 py-2 hover:bg-sidebar max-md:gap-2"
          >
            <div className="w-28 shrink-0 max-md:w-24">
              <InlineSelect readOnly={!t.canEdit} value={t.status} options={statusOptions} onSave={(v) => updateTask(t.id, { status: v as "TODO" })} />
            </div>
            <div className="min-w-0 flex-1">
              <Link
                href={getTaskHref({ id: t.id, projectId: t.project.id })}
                className={cn("block truncate text-sm hover:text-accent hover:underline", t.status === "DONE" && "text-ink-2 line-through")}
              >
                {t.title}
              </Link>
              <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-ink-3">
                {code && <span className="shrink-0 font-mono">{code}</span>}
                <span className="truncate">
                  {t.project.icon} {t.project.name}
                </span>
                {t.parentTitle && <span className="truncate">· 父任务：{t.parentTitle}</span>}
              </div>
            </div>
            <PriorityTag priority={t.priority} />
            <div className={cn("w-24 shrink-0 text-right text-xs tabular-nums max-md:hidden", overdue ? "font-medium text-danger" : "text-ink-2")}>
              {t.status === "DONE" && t.completedAt ? `完成于 ${formatDate(t.completedAt)}` : t.dueDate ? formatDate(t.dueDate) : "—"}
            </div>
            {menu.renderTrigger(target)}
          </div>
        );
      })}
      {tasks.length === 0 && <div className="py-6 text-center text-xs text-ink-3">暂无任务</div>}
      {menu.overlays}
    </div>
  );
}
