/**
 * 项目内任务与独立任务（projectId 为空）共用的常量与纯函数：任务表引用、编号展示与按编号检索。
 * 两类任务走同一套入口（项目页、任务中心、工作台、全站搜索、AI 与任务服务），可见范围统一由 task-access.ts 的
 * taskVisibleWhere 决定。只含类型与纯函数，客户端与服务端共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { TableRef } from "@/lib/base/core/types";

/** 任务表在多维表格引擎里的表引用：交付物版本、Base 接口与实时事件都按它定位任务行 */
export const PMS_TASK_TABLE = { tableKind: "base", tableRef: "pms.task" } as const satisfies TableRef;

export const STANDALONE_TASK_LABEL = "独立任务";
export const STANDALONE_TASK_CODE_PREFIX = "TSK";

/** 项目页在顶部搜索栏里登记的范围 id：页面登记、任务表按它取关键词 */
export const projectSearchId = (projectId: string) => `project:${projectId}`;

/** 任务编号展示：项目内任务用「项目编号-序号」，独立任务用「TSK-序号」 */
export function taskCode(t: { no: number; project?: { code: string } | null }): string {
  return t.project ? `${t.project.code}-${t.no}` : `${STANDALONE_TASK_CODE_PREFIX}-${t.no}`;
}

/** 任务关键词检索：标题包含查询词；查询词形如「TSK-12」「PRJ001-3」时同时按编号精确命中 */
export function taskSearchWhere(text: string): Prisma.TaskWhereInput {
  const q = text.trim();
  const or: Prisma.TaskWhereInput[] = [{ title: { contains: q } }];
  const m = /^([A-Za-z0-9][A-Za-z0-9-]*)-(\d{1,9})$/.exec(q);
  if (m) {
    const no = Number(m[2]);
    const prefix = m[1].toUpperCase();
    or.push(prefix === STANDALONE_TASK_CODE_PREFIX ? { projectId: null, no } : { project: { code: prefix }, no });
  }
  return { OR: or };
}
