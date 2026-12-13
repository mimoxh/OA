/** 设置 › 操作审计的查看者感知查询服务（不依赖 next/*）。 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import {
  HIDDEN_ORCA_BOT_NAME,
  loadAuditVisibilityWhere,
  loadHiddenOrcaVirtualUsers,
  redactAuditDetailsForViewer,
  searchAuditForViewer,
} from "@/lib/orca/bot-identity";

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

/** 审计列表查询：可见性 where 先作用于关键字搜索、总数、分页与类型 / 动作计数，再对行做身份脱敏。 */
export async function loadAuditListForViewer(client: DbClient, viewer: { id: string }, filters: AuditListFilters) {
  const page = Math.max(1, Math.floor(filters.page || 1));
  const pageSize = Math.max(1, Math.floor(filters.pageSize || 30));
  const q = (filters.q ?? "").trim();
  const visibility = await loadAuditVisibilityWhere(client, viewer);
  const filtered: Prisma.AuditLogWhereInput = {
    ...(filters.operator ? { userId: filters.operator === "system" ? null : filters.operator } : {}),
    ...(filters.entityType ? { entityType: filters.entityType } : {}),
    ...(filters.action ? { action: filters.action } : {}),
    ...(filters.from || filters.to ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
  };
  const where: Prisma.AuditLogWhereInput = { AND: [visibility, filtered] };
  const hit = q ? await searchAuditForViewer(client, viewer, where, q, { skip: (page - 1) * pageSize, take: pageSize }) : null;

  const [rawRows, total, types, actions, operators] = await Promise.all([
    client.auditLog.findMany({
      where: hit ? { id: { in: hit.ids } } : where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(hit ? {} : { skip: (page - 1) * pageSize, take: pageSize }),
      include: { user: { select: { id: true, name: true, avatarColor: true } } },
    }),
    hit ? hit.total : client.auditLog.count({ where }),
    client.auditLog.groupBy({ by: ["entityType"], where: visibility, _count: { _all: true }, orderBy: { entityType: "asc" } }),
    client.auditLog.groupBy({ by: ["action"], where: filters.entityType ? { AND: [visibility, { entityType: filters.entityType }] } : visibility, _count: { _all: true }, orderBy: { action: "asc" } }),
    client.user.findMany({ where: { isBot: false, auditLogs: { some: {} } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const [redacted, hiddenOperators] = await Promise.all([
    redactAuditDetailsForViewer(client, viewer, rawRows),
    loadHiddenOrcaVirtualUsers(client, viewer, rawRows.map((r) => r.userId)),
  ]);
  const rows = redacted.map((r) => (r.user && hiddenOperators.has(r.user.id) ? { ...r, user: { ...r.user, name: HIDDEN_ORCA_BOT_NAME } } : r));
  return { rows, total, types, actions, operators };
}
