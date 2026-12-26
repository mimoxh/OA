/**
 * 项目页的状态筛选：默认只看「进行中」，可以换成别的状态或全部（all）。地址栏 ?status= 优先，其次是本人在这个项目里上次的选择。
 * 筛选条、桌面表格、手机列表和新建任务都以这里为准。只含类型与纯函数，客户端与服务端共用。
 */
import type { ViewDefinition } from "@/lib/base/core/types";
import type { ViewFilterEntry } from "@/lib/docs/database/types";
import { TASK_STATUS_ORDER } from "./utils";

type TaskStatus = (typeof TASK_STATUS_ORDER)[number];
export type TaskStatusView = TaskStatus | "all";

export const DEFAULT_TASK_STATUS_VIEW: TaskStatusView = "IN_PROGRESS";

/** 筛选条的各项，按显示顺序 */
export const TASK_STATUS_VIEWS: readonly TaskStatusView[] = ["all", ...TASK_STATUS_ORDER];

export const isTaskStatusView = (v: unknown): v is TaskStatusView => TASK_STATUS_VIEWS.some((view) => view === v);

/** 实际生效的筛选：地址栏 > 上次的选择 > 默认；不认识的值当作没给 */
export function resolveTaskStatusView(param: unknown, saved?: string | null): TaskStatusView {
  return [param, saved].find(isTaskStatusView) ?? DEFAULT_TASK_STATUS_VIEW;
}

/** 上次的选择在 localStorage 里的键：换项目或换人就是另一份 */
export function taskStatusViewStorageKey(projectId: string, userId: string): string {
  return `oa.pms.taskStatus.${userId}.${projectId}`;
}

/** 新建任务带上的状态：正在看哪个就是哪个，看全部时是待办 */
export function newTaskStatus(status: TaskStatusView): TaskStatus {
  return status === "all" ? "TODO" : status;
}

/** 各项的任务数，子任务也算 */
export function countTaskStatuses(tasks: readonly { status: TaskStatus }[]): Record<TaskStatusView, number> {
  const counts = { all: tasks.length, TODO: 0, IN_PROGRESS: 0, REVIEW: 0, DONE: 0 };
  for (const t of tasks) counts[t.status] += 1;
  return counts;
}

/** 任务表格的某个视图要附加的状态筛选；按状态分列的看板不筛，否则只剩一列有内容 */
export function taskStatusFilters(status: TaskStatusView, view: Pick<ViewDefinition, "type" | "groupPropertyId">): ViewFilterEntry[] {
  const statusBoard = view.type === "board" && (view.groupPropertyId ?? "sys_status") === "sys_status";
  return status === "all" || statusBoard ? [] : [{ propertyId: "sys_status", operator: "equals", value: status }];
}
