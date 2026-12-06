/**
 * pms.timelog 实体适配器：工时表。可见性跟随任务可见性（独立任务的工时管理员也看不到）；
 * 登记走 pms.addTimeLog（任务可编辑者），删除走 pms.deleteTimeLog（本人或任务创建人 / 项目管理），编辑不开放（501）。
 */
import { format } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import type { ViewFilter } from "@/lib/docs/database/types";
import * as pms from "@/lib/pms/service";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { asUnimplemented, dateFilterWhere, idFilterWhere, numberFilterWhere, type EntityAdapter } from "../sources/entity";
import { BaseError, type BaseContext } from "../source";

type Where = Prisma.TimeLogWhereInput;

const day = (d: Date | null | undefined): string | undefined => (d ? format(d, "yyyy-MM-dd") : undefined);

function asBaseError(e: unknown): never {
  if (e instanceof BaseError) throw e;
  if (e instanceof Error) throw new BaseError(422, e.message);
  throw e;
}

async function visibleWhere(ctx: BaseContext): Promise<Where> {
  return { task: ((await taskVisibleWhere(ctx.client, ctx.user)) as Prisma.TaskWhereInput) };
}

function compileFilter(_ctx: BaseContext, f: ViewFilter, field: FieldDefinition): Where | null {
  const v = f.value;
  switch (field.id) {
    case "sys_task":
      return idFilterWhere("taskId", f.operator, v);
    case "sys_user":
      return idFilterWhere("userId", f.operator, v);
    case "sys_hours":
      return numberFilterWhere("hours", f.operator, v);
    case "sys_date":
    case "sys_createdAt":
      return dateFilterWhere(field.system!.key, f.operator, v);
    default:
      return null;
  }
}

const SORTABLE: Record<string, string> = { sys_hours: "hours", sys_date: "date", sys_createdAt: "createdAt" };

function compileSort(s: { propertyId: string; direction: "asc" | "desc" }, field: FieldDefinition): object[] | null {
  const column = SORTABLE[field.id];
  return column ? [{ [column]: s.direction }] : null;
}

const INCLUDE = { task: { select: { id: true, title: true, projectId: true } } } as const;
type TimeLogRow = Prisma.TimeLogGetPayload<{ include: typeof INCLUDE }>;

function slimRow(log: TimeLogRow): RowDTO {
  return {
    id: log.id,
    title: `${log.hours}h ${log.task?.title ?? ""}`.trim(),
    icon: null,
    cover: null,
    sortOrder: 0,
    createdAt: log.createdAt.toISOString(),
    updatedAt: log.createdAt.toISOString(),
    properties: {
      sys_title: `${log.hours}h ${log.task?.title ?? ""}`.trim(),
      sys_task: [log.taskId],
      sys_user: log.userId,
      sys_hours: log.hours,
      ...(log.date ? { sys_date: day(log.date) } : {}),
      ...(log.note ? { sys_note: log.note } : {}),
      sys_createdAt: log.createdAt.toISOString(),
    },
  };
}

export const pmsTimelogAdapter: EntityAdapter = {
  entityKey: "pms.timelog",
  requiredPermission: "pms:view",
  writePermission: "pms:view",
  managePermission: "pms:manage",
  moduleKey: "pms",

  visibleWhere,
  compileFilter,
  compileSort,
  compileSearch: (_ctx, text) => ({ note: { contains: text } }),
  compileScope: (_ctx, scope) => (scope.taskId ? { taskId: scope.taskId } : {}),

  count: (ctx, where) => ctx.client.timeLog.count({ where: where as Where }),
  findIds: async (ctx, where, orderBy, skip, take) => {
    const rows = await ctx.client.timeLog.findMany({ where: where as Where, orderBy: orderBy as never, skip, take, select: { id: true } });
    return rows.map((r) => r.id);
  },
  loadRows: async (ctx, _tableRef, ids) => {
    const rows = await ctx.client.timeLog.findMany({ where: { id: { in: ids } }, include: INCLUDE });
    const byId = new Map(rows.map((l) => [l.id, l]));
    return ids.flatMap((id) => {
      const log = byId.get(id);
      if (!log) return [];
      return [
        {
          ...slimRow(log),
          relations: {
            sys_task: { items: log.task ? [{ id: log.task.id, title: log.task.title, icon: null }] : [], total: log.task ? 1 : 0 },
          },
          perms: { canEdit: false, canDelete: log.userId === ctx.user.id },
        },
      ];
    });
  },
  loadSlim: async (ctx, where, cap) => {
    const rows = await ctx.client.timeLog.findMany({ where: where as Where, include: INCLUDE, take: cap, orderBy: [{ createdAt: "desc" }] });
    return rows.map(slimRow);
  },

  create: async (ctx, _tableRef, input) => {
    const taskId = input.relations?.sys_task?.[0];
    if (!taskId) throw new BaseError(422, "请选择任务");
    const props = input.properties ?? {};
    const hours = typeof props.sys_hours === "number" ? props.sys_hours : Number(props.sys_hours);
    if (!Number.isFinite(hours)) throw new BaseError(422, "请输入工时");
    try {
      const log = await pms.addTimeLog(ctx.client, ctx.user, taskId, {
        hours,
        date: typeof props.sys_date === "string" ? props.sys_date : undefined,
        note: typeof props.sys_note === "string" ? props.sys_note : undefined,
      });
      return log.id;
    } catch (e) {
      asBaseError(e);
    }
  },
  update: () => asUnimplemented("update"),
  remove: async (ctx, _tableRef, rowIds) => {
    const unique = [...new Set(rowIds)];
    const visible = await visibleWhere(ctx);
    const rows = await ctx.client.timeLog.findMany({ where: { AND: [visible, { id: { in: unique } }] }, select: { id: true } });
    const deleted: string[] = [];
    let forbidden = 0;
    for (const row of rows) {
      try {
        await pms.deleteTimeLog(ctx.client, ctx.user, row.id);
        deleted.push(row.id);
      } catch {
        forbidden += 1;
      }
    }
    if (!deleted.length && forbidden) throw new BaseError(403, "没有删除权限");
    return deleted;
  },
  rowHref: (row) => {
    const taskId = Array.isArray(row.properties?.sys_task) ? (row.properties!.sys_task as string[])[0] : undefined;
    return taskId ? `/pms/tasks/${taskId}` : "/pms";
  },
  relationTargets: () => Promise.resolve([]),
};
