/**
 * 项目内任务与独立任务（projectId 为空）的区分。
 * 独立任务默认私密，有自己的可见规则。只面向项目内任务的入口（项目页、我的任务、搜索、AI 项目动作、任务服务）
 * 用这里的查询条件与守卫把独立任务排除在外，避免按项目权限误放行，或因取不到项目信息而出错。
 * 只含类型与纯函数，客户端与服务端共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { TableRef } from "@/lib/base/core/types";

/** 任务表在多维表格引擎里的表引用：交付物版本、Base 接口与实时事件都按它定位任务行 */
export const PMS_TASK_TABLE = { tableKind: "base", tableRef: "pms.task" } as const satisfies TableRef;

/** 只查项目内任务的查询条件 */
export const IN_PROJECT = { projectId: { not: null } } as const satisfies Prisma.TaskWhereInput;

type TaskProjectRef = { projectId: string | null } | { project: object | null };

export type InProject<T> = T &
  (T extends { projectId: string | null } ? { projectId: string } : unknown) &
  (T extends { project: infer P } ? { project: NonNullable<P> } : unknown);

/** 是否项目内任务；查询时没有选出的 projectId / project 不参与判断 */
export function isProjectTask<T extends TaskProjectRef>(task: T): task is InProject<T> {
  const t = task as { projectId?: string | null; project?: object | null };
  return t.projectId !== null && t.project !== null;
}

/** 取项目内任务：任务不存在，或是独立任务时，都按「任务不存在」处理 */
export function requireProjectTask<T extends TaskProjectRef>(task: T | null | undefined): InProject<T> {
  if (!task || !isProjectTask(task)) throw new Error("任务不存在");
  return task;
}

export const STANDALONE_TASK_LABEL = "独立任务";
export const STANDALONE_TASK_CODE_PREFIX = "TSK";

/** 任务编号展示：项目内任务用「项目编号-序号」，独立任务用「TSK-序号」 */
export function taskCode(t: { no: number; project?: { code: string } | null }): string {
  return t.project ? `${t.project.code}-${t.no}` : `${STANDALONE_TASK_CODE_PREFIX}-${t.no}`;
}
