"use client";

import { useState } from "react";
import type { UserOption } from "@/lib/members";
import type { BoardTask, TaskTypeOption } from "./task-board";
import { MobileTaskList } from "./mobile-task-list";
import { EMPTY_TASK_FILTER, isTaskFilterActive, matchTask, TaskFilterBar } from "./task-filter";
import { TaskTypesDialog } from "./task-types-dialog";

/** 手机端的项目任务：筛选栏 + 按状态分组的任务列表（桌面端用任务多维表格 ProjectTaskTable） */
export function ProjectTasks({
  projectId,
  projectCode,
  tasks,
  members,
  types,
  typeUsage,
  milestones,
  canEdit,
  canManage,
  meId,
}: {
  projectId: string;
  projectCode: string;
  tasks: BoardTask[];
  members: UserOption[];
  types: TaskTypeOption[];
  /** 各任务类型的任务数（类型 id → 数量） */
  typeUsage: Record<string, number>;
  milestones: { id: string; name: string }[];
  canEdit: boolean;
  canManage: boolean;
  meId: string;
}) {
  const [filter, setFilter] = useState(EMPTY_TASK_FILTER);
  const active = isTaskFilterActive(filter);
  const matched = active ? tasks.filter((t) => matchTask(t, filter, meId)) : tasks;
  return (
    <>
      <TaskFilterBar
        value={filter}
        onChange={setFilter}
        members={members}
        types={types}
        milestones={milestones}
        summary={active ? `筛选出 ${matched.length} / ${tasks.length} 个任务` : `共 ${tasks.length} 个任务`}
        actions={canManage ? <TaskTypesDialog projectId={projectId} types={types} usage={typeUsage} /> : undefined}
      />
      <MobileTaskList
        projectId={projectId}
        projectCode={projectCode}
        tasks={matched}
        members={members}
        types={types}
        milestones={milestones}
        canEdit={canEdit}
        canAssign={canManage}
        meId={meId}
      />
    </>
  );
}
