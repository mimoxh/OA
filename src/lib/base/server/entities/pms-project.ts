/**
 * pms.project 实体适配器：项目表。可见性 = 数据范围（projectScopeWhere）且排除个人待办壳项目；
 * 本阶段仅支持新建（pms:write），编辑 / 删除在项目页进行（501）。
 */
import { format } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import type { ViewFilter } from "@/lib/docs/database/types";
import { hasPermission } from "@/lib/permissions";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import * as pms from "@/lib/pms/service";
import { asUnimplemented, dateFilterWhere, idFilterWhere, numberFilterWhere, textFilterWhere, type EntityAdapter } from "../sources/entity";
import { BaseError, type BaseContext } from "../source";

type Where = Prisma.ProjectWhereInput;

const day = (d: Date | null | undefined): string | undefined => (d ? format(d, "yyyy-MM-dd") : undefined);

function asBaseError(e: unknown): never {
  if (e instanceof BaseError) throw e;
  if (e instanceof Error) throw new BaseError(422, e.message);
  throw e;
}

const NO_SHELLS: Where = { NOT: { code: { startsWith: "TODO-" } } };

async function visibleWhere(ctx: BaseContext): Promise<Where> {
  return { AND: [await projectScopeWhere(ctx.client, ctx.user), NO_SHELLS] };
}

function compileFilter(_ctx: BaseContext, f: ViewFilter, field: FieldDefinition): Where | null {
  const v = f.value;
  switch (field.id) {
    case "sys_title":
      return textFilterWhere("name", f.operator, v);
    case "sys_description":
      return textFilterWhere("description", f.operator, v);
    case "sys_status":
      return idFilterWhere("status", f.operator, v);
    case "sys_owner":
      return idFilterWhere("ownerId", f.operator, v);
    case "sys_visibility":
      return idFilterWhere("visibility", f.operator, v);
    case "sys_startDate":
    case "sys_endDate":
    case "sys_createdAt":
    case "sys_updatedAt":
      return dateFilterWhere(field.system!.key, f.operator, v);
    case "sys_budget":
      return numberFilterWhere("budget", f.operator, v);
    default:
      return null;
  }
}

const SORTABLE: Record<string, string> = { sys_title: "name", sys_startDate: "startDate", sys_endDate: "endDate", sys_createdAt: "createdAt", sys_updatedAt: "updatedAt", sys_budget: "budget" };

function compileSort(s: { propertyId: string; direction: "asc" | "desc" }, field: FieldDefinition): object[] | null {
  const column = SORTABLE[field.id];
  if (!column) return null;
  if ((column === "startDate" || column === "endDate") && s.direction === "asc") return [{ [column]: { sort: "asc", nulls: "last" } }];
  return [{ [column]: s.direction }];
}

function slimRow(p: Prisma.ProjectGetPayload<{ select: { id: true; name: true; code: true; icon: true; status: true; ownerId: true; visibility: true; startDate: true; endDate: true; budget: true; description: true, createdAt: true, updatedAt: true } }>): RowDTO {
  return {
    id: p.id,
    title: p.name,
    icon: p.icon,
    cover: null,
    sortOrder: 0,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    properties: {
      sys_title: p.name,
      sys_code: p.code,
      sys_status: p.status,
      sys_owner: p.ownerId,
      sys_visibility: p.visibility,
      ...(p.startDate ? { sys_startDate: day(p.startDate) } : {}),
      ...(p.endDate ? { sys_endDate: day(p.endDate) } : {}),
      sys_budget: p.budget,
      ...(p.description ? { sys_description: p.description } : {}),
      sys_createdAt: p.createdAt.toISOString(),
      sys_updatedAt: p.updatedAt.toISOString(),
    },
  };
}

const SELECT = { id: true, name: true, code: true, icon: true, status: true, ownerId: true, visibility: true, startDate: true, endDate: true, budget: true, description: true, createdAt: true, updatedAt: true } as const;

export const pmsProjectAdapter: EntityAdapter = {
  entityKey: "pms.project",
  requiredPermission: "pms:view",
  writePermission: "pms:write",
  managePermission: "pms:manage",
  moduleKey: "pms",

  visibleWhere,
  compileFilter,
  compileSort,
  compileSearch: (_ctx, text) => ({ OR: [{ name: { contains: text } }, { code: { contains: text.toUpperCase() } }] }),

  count: (ctx, where) => ctx.client.project.count({ where: where as Where }),
  findIds: async (ctx, where, orderBy, skip, take) => {
    const rows = await ctx.client.project.findMany({ where: where as Where, orderBy: orderBy as never, skip, take, select: { id: true } });
    return rows.map((r) => r.id);
  },
  loadRows: async (ctx, _tableRef, ids) => {
    const rows = await ctx.client.project.findMany({ where: { id: { in: ids } }, select: SELECT });
    const byId = new Map(rows.map((p) => [p.id, p]));
    return ids.flatMap((id) => {
      const p = byId.get(id);
      if (!p) return [];
      return [{ ...slimRow(p), code: p.code, perms: { canEdit: false, canDelete: false } }];
    });
  },
  loadSlim: async (ctx, where, cap) => {
    const rows = await ctx.client.project.findMany({ where: where as Where, select: SELECT, take: cap, orderBy: [{ createdAt: "asc" }] });
    return rows.map(slimRow);
  },
  groupCounts: async (ctx, where, fieldId) => {
    const column: Record<string, string> = { sys_status: "status", sys_owner: "ownerId", sys_visibility: "visibility" };
    const col = column[fieldId];
    if (!col) return null;
    const rows = (await ctx.client.project.groupBy({ by: [col], where: where as Where, _count: { _all: true } } as never)) as Array<Record<string, string | null> & { _count: { _all: number } }>;
    return rows.map((r) => ({ key: r[col] ?? null, count: r._count._all }));
  },

  create: async (ctx, _tableRef, input) => {
    const title = (input.title ?? "").trim();
    if (!title) throw new BaseError(422, "请填写项目名称");
    if (!hasPermission(ctx.user.permissions, "pms:write")) throw new BaseError(403, "没有写入权限");
    const props = input.properties ?? {};
    try {
      const p = await pms.createProject(ctx.client, ctx.user, {
        name: title,
        ownerId: typeof props.sys_owner === "string" && props.sys_owner ? props.sys_owner : ctx.user.id,
        status: typeof props.sys_status === "string" ? (props.sys_status as never) : undefined,
        visibility: typeof props.sys_visibility === "string" ? (props.sys_visibility as never) : undefined,
        startDate: typeof props.sys_startDate === "string" ? props.sys_startDate : undefined,
        endDate: typeof props.sys_endDate === "string" ? props.sys_endDate : undefined,
        budget: typeof props.sys_budget === "number" ? props.sys_budget : undefined,
        description: typeof props.sys_description === "string" ? props.sys_description : undefined,
      } as pms.ProjectInput);
      return p.id;
    } catch (e) {
      asBaseError(e);
    }
  },
  update: () => asUnimplemented("update"),
  remove: () => asUnimplemented("remove"),
  rowHref: (row) => `/pms/projects/${row.id}`,
  relationTargets: () => Promise.resolve([]),
};


