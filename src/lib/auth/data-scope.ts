/**
 * 统一数据范围引擎（Data Scope）。
 * 角色为每个业务模块配置一个档位：ALL（全部）> DEPT_AND_CHILDREN（本部门及下级）> DEPT（本部门）> SELF（仅本人）。
 * 一人多角色时取最宽档位（见 auth/access.ts 的 mergeRoleAccess）。
 * 本文件不依赖 next/*，可被页面、Server Action、API 路由、协同服务与单元测试共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { PERSONAL_TODO_CODE_PREFIX } from "@/lib/pms/personal";

export const DATA_SCOPES = ["ALL", "DEPT_AND_CHILDREN", "DEPT", "SELF"] as const;
export type DataScope = (typeof DATA_SCOPES)[number];

export const DATA_SCOPE_LABELS: Record<DataScope, { label: string; description: string }> = {
  ALL: { label: "全部数据", description: "不限制，可见全公司数据" },
  DEPT_AND_CHILDREN: { label: "本部门及下级", description: "本人所在部门及其所有下级部门成员的数据" },
  DEPT: { label: "本部门", description: "本人所在部门成员的数据（不含下级部门）" },
  SELF: { label: "仅本人", description: "只看本人负责 / 创建 / 参与的数据" },
};

export const SCOPE_MODULES = [
  { key: "crm", label: "CRM 客户", basis: "按客户负责人；商机与跟进同时按其负责人 / 记录人", default: "ALL", suggest: "销售建议「仅本人」，销售主管建议「本部门及下级」" },
  { key: "erp", label: "ERP 订单", basis: "采购单、销售单按创建人", default: "ALL", suggest: "业务员建议「仅本人」，采购 / 销售主管建议「本部门及下级」" },
  { key: "oa", label: "OA 审批", basis: "审批单按申请人；本人申请、待我审批与抄送我的始终可见", default: "SELF", suggest: "部门主管建议「本部门及下级」；「全员审批查看」权限不受此限制" },
  { key: "pms", label: "PMS 项目", basis: "非「全部」时仅可见本人参与的项目、公开项目，以及范围内成员负责的项目", default: "ALL", suggest: "普通员工建议「仅本人」，项目经理建议「本部门及下级」" },
  { key: "tms", label: "TMS 运输", basis: "运输单按指派司机的账号", default: "ALL", suggest: "司机建议「仅本人」，调度建议「全部数据」" },
  { key: "wms", label: "WMS 仓储", basis: "出入库、调拨、盘点等写操作按仓库负责人限定可操作的仓库", default: "ALL", suggest: "单仓管理员建议「仅本人」（只能操作自己负责的仓库）" },
] as const satisfies readonly { key: string; label: string; basis: string; default: DataScope; suggest: string }[];

export type ScopeModule = (typeof SCOPE_MODULES)[number]["key"];
export type DataScopeMap = Record<ScopeModule, DataScope>;

export const SCOPE_MODULE_KEYS: ScopeModule[] = SCOPE_MODULES.map((m) => m.key);
export const DEFAULT_DATA_SCOPES: DataScopeMap = Object.fromEntries(SCOPE_MODULES.map((m) => [m.key, m.default])) as DataScopeMap;
export const ALL_DATA_SCOPES: DataScopeMap = Object.fromEntries(SCOPE_MODULES.map((m) => [m.key, "ALL"])) as DataScopeMap;

export function isDataScope(v: unknown): v is DataScope {
  return typeof v === "string" && (DATA_SCOPES as readonly string[]).includes(v);
}

/** 档位越宽数值越大 */
export function scopeRank(s: DataScope): number {
  return DATA_SCOPES.length - 1 - DATA_SCOPES.indexOf(s);
}

export function widerScope(a: DataScope, b: DataScope): DataScope {
  return scopeRank(a) >= scopeRank(b) ? a : b;
}

/** 解析 Role.dataScopes，丢弃未知模块与非法档位 */
export function parseDataScopes(json: string | null | undefined): Partial<DataScopeMap> {
  let raw: unknown;
  try {
    raw = JSON.parse(json ?? "{}");
  } catch {
    return {};
  }
  return normalizeDataScopes(raw);
}

export function normalizeDataScopes(raw: unknown): Partial<DataScopeMap> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Partial<DataScopeMap> = {};
  for (const m of SCOPE_MODULE_KEYS) {
    const v = (raw as Record<string, unknown>)[m];
    if (isDataScope(v)) out[m] = v;
  }
  return out;
}

/** 角色在某模块的生效档位（未配置时使用模块默认档位） */
export function roleScope(scopes: Partial<DataScopeMap>, m: ScopeModule): DataScope {
  return scopes[m] ?? DEFAULT_DATA_SCOPES[m];
}

/** 部门树展开：返回 rootId 本身及（includeChildren 时）其全部下级部门 id；对环形数据安全 */
export function expandDepartmentIds(depts: readonly { id: string; parentId: string | null }[], rootId: string, includeChildren = true): string[] {
  if (!includeChildren) return [rootId];
  const children = new Map<string, string[]>();
  for (const d of depts) {
    if (!d.parentId) continue;
    const list = children.get(d.parentId) ?? [];
    list.push(d.id);
    children.set(d.parentId, list);
  }
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (!seen.has(c)) {
        seen.add(c);
        queue.push(c);
      }
    }
  }
  return [...seen];
}

export type ScopeSubject = { id: string; departmentId: string | null; dataScopes: DataScopeMap };

/**
 * 某模块数据范围覆盖的用户 id 列表；返回 null 表示「全部」不做限制。
 * 未分配部门的成员在 DEPT / DEPT_AND_CHILDREN 档位下退化为仅本人。
 */
export async function scopeUserIds(client: DbClient, user: ScopeSubject, m: ScopeModule): Promise<string[] | null> {
  const scope = user.dataScopes[m] ?? DEFAULT_DATA_SCOPES[m];
  if (scope === "ALL") return null;
  if (scope === "SELF" || !user.departmentId) return [user.id];
  const deptIds =
    scope === "DEPT"
      ? [user.departmentId]
      : expandDepartmentIds(await client.department.findMany({ select: { id: true, parentId: true } }), user.departmentId, true);
  const users = await client.user.findMany({ where: { departmentId: { in: deptIds } }, select: { id: true } });
  return [...new Set([user.id, ...users.map((u) => u.id)])];
}

// ───────────── 各模块查询条件 ─────────────

export async function customerScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.CustomerWhereInput> {
  const ids = await scopeUserIds(client, user, "crm");
  return ids ? { ownerId: { in: ids } } : {};
}

export async function contactScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.ContactWhereInput> {
  const ids = await scopeUserIds(client, user, "crm");
  return ids ? { customer: { ownerId: { in: ids } } } : {};
}

export async function opportunityScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.OpportunityWhereInput> {
  const ids = await scopeUserIds(client, user, "crm");
  return ids ? { OR: [{ ownerId: { in: ids } }, { customer: { ownerId: { in: ids } } }] } : {};
}

export async function followUpScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.FollowUpWhereInput> {
  const ids = await scopeUserIds(client, user, "crm");
  return ids ? { OR: [{ userId: { in: ids } }, { customer: { ownerId: { in: ids } } }] } : {};
}

export async function purchaseScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.PurchaseOrderWhereInput> {
  const ids = await scopeUserIds(client, user, "erp");
  return ids ? { createdById: { in: ids } } : {};
}

export async function salesScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.SalesOrderWhereInput> {
  const ids = await scopeUserIds(client, user, "erp");
  return ids ? { createdById: { in: ids } } : {};
}

/**
 * 审批单可见范围：本人申请或本人参与审批的始终可见；
 * 有「全员审批查看」权限时不限制；否则按 OA 数据范围扩展到范围内成员的申请。
 */
export async function approvalScopeWhere(
  client: DbClient,
  user: ScopeSubject,
  opts: { all: boolean },
): Promise<Prisma.ApprovalInstanceWhereInput> {
  if (opts.all) return {};
  const ids = await scopeUserIds(client, user, "oa");
  const own: Prisma.ApprovalInstanceWhereInput[] = [{ applicantId: user.id }, { tasks: { some: { approverId: user.id } } }];
  if (ids === null) return {};
  return { OR: ids.length > 1 ? [...own, { applicantId: { in: ids } }] : own };
}

/** 项目可见范围：非「全部」时仅本人参与 / 负责、公开项目，以及范围内成员负责的项目；他人的个人待办任何档位都不可见 */
export async function projectScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.ProjectWhereInput> {
  const hidePersonal: Prisma.ProjectWhereInput = {
    OR: [{ NOT: { code: { startsWith: PERSONAL_TODO_CODE_PREFIX } } }, { ownerId: user.id }],
  };
  const ids = await scopeUserIds(client, user, "pms");
  if (!ids) return hidePersonal;
  return {
    AND: [
      hidePersonal,
      {
        OR: [{ visibility: "PUBLIC" }, { ownerId: { in: ids } }, { members: { some: { userId: user.id } } }],
      },
    ],
  };
}

/** 运输单：非「全部」时仅指派给范围内成员（司机账号）的运单 */
export async function transportScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.TransportOrderWhereInput> {
  const ids = await scopeUserIds(client, user, "tms");
  return ids ? { driver: { is: { userId: { in: ids } } } } : {};
}

/** 仓库写操作范围：非「全部」时仅范围内成员负责的仓库 */
export async function warehouseScopeWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.WarehouseWhereInput> {
  const ids = await scopeUserIds(client, user, "wms");
  return ids ? { managerId: { in: ids } } : {};
}

export async function assertWarehouseWritable(client: DbClient, user: ScopeSubject, warehouseIds: readonly (string | null | undefined)[]) {
  const ids = [...new Set(warehouseIds.filter((x): x is string => !!x))];
  if (!ids.length) return;
  const scope = await warehouseScopeWhere(client, user);
  if (!Object.keys(scope).length) return;
  const allowed = await client.warehouse.count({ where: { AND: [{ id: { in: ids } }, scope] } });
  if (allowed < ids.length) throw new Error("你只能操作自己负责（数据范围内）的仓库");
}
