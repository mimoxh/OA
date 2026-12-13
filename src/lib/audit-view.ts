/** 设置 › 操作审计的查看者感知查询服务（不依赖 next/*）。 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { likeSafeRuns, loadAuditVisibilityWhere, loadHiddenAuditRowIds } from "@/lib/orca/bot-identity";

export type AuditListFilters = {
  operator?: string;
  entityType?: string;
  action?: string;
  from?: Date | null;
  to?: Date | null;
  q?: string;
  page: number;
  pageSize: number;
};

/** 单条查询里 id 列表的批量（SQLite 绑定参数上限 999，留出其他条件的余量） */
const ID_BATCH = 500;
const SCAN_BATCH = 1000;
const ORDER: Prisma.AuditLogOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];

const chunks = <T,>(list: readonly T[], size = ID_BATCH): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** 按列表顺序游标扫描 where 命中的行，跳过整条不可见的行，返回可见命中总数与当前页的行 id */
async function pageVisibleIds(
  client: DbClient,
  where: Prisma.AuditLogWhereInput,
  hidden: ReadonlySet<string>,
  page: { skip: number; take: number },
  match?: (row: { detail: string | null; entityId: string }) => boolean,
): Promise<{ total: number; ids: string[] }> {
  if (!match && !hidden.size) {
    const [total, rows] = await Promise.all([client.auditLog.count({ where }), client.auditLog.findMany({ where, orderBy: ORDER, skip: page.skip, take: page.take, select: { id: true } })]);
    return { total, ids: rows.map((r) => r.id) };
  }
  if (!match) {
    // 总数 = where 命中数 − 其中整条不可见的行数（不可见行 id 分批求交，绕开绑定参数上限）
    let hiddenInWhere = 0;
    for (const ids of chunks([...hidden])) hiddenInWhere += await client.auditLog.count({ where: { AND: [where, { id: { in: ids } }] } });
    const total = (await client.auditLog.count({ where })) - hiddenInWhere;
    const ids: string[] = [];
    let seen = 0;
    for (let cursor: string | null = null; ids.length < page.take; ) {
      const rows: { id: string }[] = await client.auditLog.findMany({ where, orderBy: ORDER, take: SCAN_BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true } });
      for (const r of rows) {
        if (hidden.has(r.id)) continue;
        if (seen++ >= page.skip && ids.length < page.take) ids.push(r.id);
      }
      if (rows.length < SCAN_BATCH) break;
      cursor = rows[rows.length - 1].id;
    }
    return { total, ids };
  }
  const ids: string[] = [];
  let total = 0;
  for (let cursor: string | null = null; ; ) {
    const rows: { id: string; detail: string | null; entityId: string }[] = await client.auditLog.findMany({
      where,
      orderBy: ORDER,
      take: SCAN_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, detail: true, entityId: true },
    });
    for (const r of rows) {
      if (hidden.has(r.id) || !match(r)) continue;
      if (total++ >= page.skip && ids.length < page.take) ids.push(r.id);
    }
    if (rows.length < SCAN_BATCH) break;
    cursor = rows[rows.length - 1].id;
  }
  return { total, ids };
}

/** 分组计数（类型 / 动作 / 操作人分面）：where 命中的计数减去其中整条不可见的行 */
async function visibleGroupCounts(client: DbClient, by: "entityType" | "action" | "userId", where: Prisma.AuditLogWhereInput, hidden: ReadonlySet<string>) {
  const counts = new Map<string | null, number>();
  for (const g of await client.auditLog.groupBy({ by: [by], where, _count: { _all: true } })) counts.set(g[by], g._count._all);
  for (const ids of chunks([...hidden])) {
    for (const g of await client.auditLog.groupBy({ by: [by], where: { AND: [where, { id: { in: ids } }] }, _count: { _all: true } })) {
      counts.set(g[by], (counts.get(g[by]) ?? 0) - g._count._all);
    }
  }
  return [...counts].filter(([, n]) => n > 0);
}

/**
 * 审计列表查询（v5 #4 整条过滤）：固定可见性 where（内部留痕）与查看者不可见的私有 Bot 涉及的整条行（loadHiddenAuditRowIds）
 * 同时作用于关键字搜索、总数、分页与类型 / 动作 / 操作人三个分面；返回的行原样展示，不做逐字遮挡。
 * 关键字只在可见行上按 JS 不分大小写匹配详情与对象 id（先按 LIKE 安全片段预筛，没有安全片段时扫描全部可见行）。
 */
export async function loadAuditListForViewer(client: DbClient, viewer: { id: string }, filters: AuditListFilters) {
  const page = Math.max(1, Math.floor(filters.page || 1));
  const pageSize = Math.max(1, Math.floor(filters.pageSize || 30));
  const q = (filters.q ?? "").trim();
  const visibility = loadAuditVisibilityWhere();
  const hidden = await loadHiddenAuditRowIds(client, viewer);
  const filtered: Prisma.AuditLogWhereInput = {
    ...(filters.operator ? { userId: filters.operator === "system" ? null : filters.operator } : {}),
    ...(filters.entityType ? { entityType: filters.entityType } : {}),
    ...(filters.action ? { action: filters.action } : {}),
    ...(filters.from || filters.to ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
  };
  const where: Prisma.AuditLogWhereInput = { AND: [visibility, filtered] };
  const needle = q.toLowerCase();
  const runs = likeSafeRuns(needle);
  const searchWhere: Prisma.AuditLogWhereInput = runs.length
    ? { AND: [where, { OR: [{ AND: runs.map((run) => ({ detail: { contains: run } })) }, { AND: runs.map((run) => ({ entityId: { contains: run } })) }] }] }
    : where;
  const { total, ids } = await pageVisibleIds(
    client,
    q ? searchWhere : where,
    hidden,
    { skip: (page - 1) * pageSize, take: pageSize },
    q ? (r) => (r.detail ?? "").toLowerCase().includes(needle) || r.entityId.toLowerCase().includes(needle) : undefined,
  );

  const [pageRows, types, actions, operatorCounts] = await Promise.all([
    Promise.all(chunks(ids).map((batch) => client.auditLog.findMany({ where: { id: { in: batch } }, include: { user: { select: { id: true, name: true, avatarColor: true } } } }))),
    visibleGroupCounts(client, "entityType", visibility, hidden),
    visibleGroupCounts(client, "action", filters.entityType ? { AND: [visibility, { entityType: filters.entityType }] } : visibility, hidden),
    // 操作人分面同样只认查看者可见的审计行：只在不可见行里出现过的操作人不进候选
    visibleGroupCounts(client, "userId", visibility, hidden),
  ]);
  const byId = new Map(pageRows.flat().map((r) => [r.id, r]));
  const rows = ids.map((id) => byId.get(id)!).filter(Boolean);
  const operatorIds = operatorCounts.map(([id]) => id).filter((id): id is string => !!id);
  const operators = (await Promise.all(chunks(operatorIds).map((batch) => client.user.findMany({ where: { id: { in: batch }, isBot: false }, select: { id: true, name: true } }))))
    .flat()
    .sort((a, b) => a.name.localeCompare(b.name));
  const sorted = (list: [string | null, number][]) => list.filter((x): x is [string, number] => x[0] !== null).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    rows,
    total,
    types: sorted(types).map(([entityType, n]) => ({ entityType, _count: { _all: n } })),
    actions: sorted(actions).map(([action, n]) => ({ action, _count: { _all: n } })),
    operators,
  };
}
