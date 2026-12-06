/**
 * pms.milestone 实体适配器：里程碑表。可见性跟随项目数据范围（排除个人待办壳）；
 * 新建 / 编辑走 pms 服务（项目负责人或项目管理员），删除本阶段不开放（501）。
 */
import { format } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import type { ViewFilter } from "@/lib/docs/database/types";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { canManageProject } from "@/lib/pms/access";
import * as pms from "@/lib/pms/service";
import { asUnimplemented, dateFilterWhere, idFilterWhere, textFilterWhere, type EntityAdapter } from "../sources/entity";
import { BaseError, type BaseContext } from "../source";

type Where = Prisma.MilestoneWhereInput;

const day = (d: Date | null | undefined): string | undefined => (d ? format(d, "yyyy-MM-dd") : undefined);

function asBaseError(e: unknown): never {
  if (e instanceof BaseError) throw e;
  if (e instanceof Error) throw new BaseError(422, e.message);
  throw e;
}

async function visibleWhere(ctx: BaseContext): Promise<Where> {
  return { project: { AND: [await projectScopeWhere(ctx.client, ctx.user), { NOT: { code: { startsWith: "TODO-" } } }] } };
}

function compileFilter(_ctx: BaseContext, f: ViewFilter, field: FieldDefinition): Where | null {
  const v = f.value;
  switch (field.id) {
    case "sys_title":
      return textFilterWhere("name", f.operator, v);
    case "sys_description":
      return textFilterWhere("description", f.operator, v);
    case "sys_project":
      return idFilterWhere("projectId", f.operator, v);
    case "sys_status":
      return idFilterWhere("status", f.operator, v);
    case "sys_dueDate":
    case "sys_createdAt":
      return dateFilterWhere(field.system!.key, f.operator, v);
    default:
      return null;
  }
}

const SORTABLE: Record<string, string> = { sys_title: "name", sys_dueDate: "dueDate", sys_createdAt: "createdAt" };

function compileSort(s: { propertyId: string; direction: "asc" | "desc" }, field: FieldDefinition): object[] | null {
  const column = SORTABLE[field.id];
  if (!column) return null;
  if (column === "dueDate" && s.direction === "asc") return [{ [column]: { sort: "asc", nulls: "last" } }];
  return [{ [column]: s.direction }];
}

const INCLUDE = { project: { select: { id: true, name: true, icon: true } } } as const;
type MilestoneRow = Prisma.MilestoneGetPayload<{ include: typeof INCLUDE }>;

function slimRow(m: MilestoneRow): RowDTO {
  return {
    id: m.id,
    title: m.name,
    icon: null,
    cover: null,
    sortOrder: 0,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.createdAt.toISOString(),
    properties: {
      sys_title: m.name,
      sys_project: [m.projectId],
      sys_status: m.status,
      ...(m.dueDate ? { sys_dueDate: day(m.dueDate) } : {}),
      ...(m.description ? { sys_description: m.description } : {}),
      sys_createdAt: m.createdAt.toISOString(),
    },
  };
}

export const pmsMilestoneAdapter: EntityAdapter = {
  entityKey: "pms.milestone",
  requiredPermission: "pms:view",
  writePermission: "pms:view",
  managePermission: "pms:manage",
  moduleKey: "pms",

  visibleWhere,
  compileFilter,
  compileSort,
  compileSearch: (_ctx, text) => ({ name: { contains: text } }),
  compileScope: (_ctx, scope) => (scope.projectId ? { projectId: scope.projectId } : {}),

  count: (ctx, where) => ctx.client.milestone.count({ where: where as Where }),
  findIds: async (ctx, where, orderBy, skip, take) => {
    const rows = await ctx.client.milestone.findMany({ where: where as Where, orderBy: orderBy as never, skip, take, select: { id: true } });
    return rows.map((r) => r.id);
  },
  loadRows: async (ctx, _tableRef, ids) => {
    const rows = await ctx.client.milestone.findMany({ where: { id: { in: ids } }, include: INCLUDE });
    const byId = new Map(rows.map((m) => [m.id, m]));
    const projectIds = [...new Set(rows.map((m) => m.projectId))];
    const manage = new Map<string, boolean>();
    for (const pid of projectIds) manage.set(pid, await canManageProject(ctx.user, pid, ctx.client));
    return ids.flatMap((id) => {
      const m = byId.get(id);
      if (!m) return [];
      const can = manage.get(m.projectId) ?? false;
      return [
        {
          ...slimRow(m),
          relations: {
            sys_project: { items: m.project ? [{ id: m.project.id, title: m.project.name, icon: m.project.icon }] : [], total: m.project ? 1 : 0 },
          },
          perms: { canEdit: can, canDelete: false },
        },
      ];
    });
  },
  loadSlim: async (ctx, where, cap) => {
    const rows = await ctx.client.milestone.findMany({ where: where as Where, include: INCLUDE, take: cap, orderBy: [{ createdAt: "asc" }] });
    return rows.map(slimRow);
  },
  groupCounts: async (ctx, where, fieldId) => {
    const column: Record<string, string> = { sys_status: "status", sys_project: "projectId" };
    const col = column[fieldId];
    if (!col) return null;
    const rows = (await ctx.client.milestone.groupBy({ by: [col], where: where as Where, _count: { _all: true } } as never)) as Array<Record<string, string | null> & { _count: { _all: number } }>;
    return rows.map((r) => ({ key: r[col] ?? null, count: r._count._all }));
  },

  create: async (ctx, _tableRef, input) => {
    const title = (input.title ?? "").trim();
    if (!title) throw new BaseError(422, "请填写里程碑名称");
    const projectId = input.relations?.sys_project?.[0];
    if (!projectId) throw new BaseError(422, "请选择所属项目");
    const props = input.properties ?? {};
    try {
      const m = await pms.createMilestone(ctx.client, ctx.user, projectId, {
        name: title,
        description: typeof props.sys_description === "string" ? props.sys_description : undefined,
        dueDate: typeof props.sys_dueDate === "string" ? props.sys_dueDate : undefined,
      });
      return m.id;
    } catch (e) {
      asBaseError(e);
    }
  },
  update: async (ctx, _tableRef, rowId, patch) => {
    const input: Partial<pms.MilestoneInput> = {};
    if (patch.title !== undefined) input.name = patch.title;
    const props = patch.properties ?? {};
    if (typeof props.sys_status === "string") input.status = props.sys_status as never;
    if (props.sys_dueDate !== undefined) input.dueDate = typeof props.sys_dueDate === "string" ? props.sys_dueDate : null;
    if (props.sys_description !== undefined) input.description = typeof props.sys_description === "string" ? props.sys_description : null;
    if (!Object.keys(input).length) return;
    try {
      await pms.updateMilestone(ctx.client, ctx.user, rowId, input);
    } catch (e) {
      asBaseError(e);
    }
  },
  remove: () => asUnimplemented("remove"),
  rowHref: (row) => {
    const pid = Array.isArray(row.properties?.sys_project) ? (row.properties!.sys_project as string[])[0] : undefined;
    return pid ? `/pms/projects/${pid}` : "/pms";
  },
  relationTargets: () => Promise.resolve([]),
};
