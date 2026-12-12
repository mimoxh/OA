import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth/dal";
import { formatDateTime } from "@/lib/format";
import { pageNum, str } from "@/lib/wms/params";
import { auditActionLabel, auditEntityLabel, SENSITIVE_AUDIT_ACTIONS } from "@/lib/audit-labels";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { Pagination } from "@/components/wms/pagination";
import { HIDDEN_ORCA_BOT_NAME, loadHiddenOrcaVirtualUsers, redactAuditDetailsForViewer, searchAuditForViewer, INTERNAL_AUDIT_ENTITY_TYPES } from "@/lib/orca/bot-identity";

export const metadata = { title: "操作审计" };

const PAGE_SIZE = 30;

function parseDay(v: string, endOfDay: boolean): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
  return Number.isNaN(+d) ? null : d;
}

export default async function AuditPage({ searchParams }: PageProps<"/settings/audit">) {
  const viewer = await requirePermission("settings:audit");
  const sp = await searchParams;
  const operator = str(sp.operator);
  const entityType = str(sp.entityType);
  const action = str(sp.action);
  const fromStr = str(sp.from);
  const toStr = str(sp.to);
  const q = str(sp.q).trim();
  const page = pageNum(sp.page);
  const from = parseDay(fromStr, false);
  const to = parseDay(toStr, true);

  // 负责人变更、Bot 更名的结构化留痕只供脱敏读取历史名称，不在审计列表展示
  const visible: Prisma.AuditLogWhereInput = { NOT: { entityType: { in: [...INTERNAL_AUDIT_ENTITY_TYPES] } } };
  const where: Prisma.AuditLogWhereInput = {
    ...visible,
    ...(operator ? { userId: operator === "system" ? null : operator } : {}),
    ...(entityType ? { entityType } : {}),
    ...(action ? { action } : {}),
    ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };
  // 关键字按「查看者看到的详情」筛选：先脱敏再匹配、计数、分页，拿无权 Bot 的名字筛不出被脱敏的行
  const hit = q ? await searchAuditForViewer(db, viewer, where, q, { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }) : null;

  const [rawRows, total, types, actions, operators] = await Promise.all([
    db.auditLog.findMany({
      where: hit ? { id: { in: hit.ids } } : where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(hit ? {} : { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
      include: { user: { select: { id: true, name: true, avatarColor: true } } },
    }),
    hit ? hit.total : db.auditLog.count({ where }),
    db.auditLog.groupBy({ by: ["entityType"], where: visible, _count: { _all: true }, orderBy: { entityType: "asc" } }),
    db.auditLog.groupBy({ by: ["action"], where: entityType ? { ...visible, entityType } : visible, _count: { _all: true }, orderBy: { action: "asc" } }),
    db.user.findMany({ where: { isBot: false, auditLogs: { some: {} } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  // 审计详情里的他人私有 Orca Bot 名称对无权查看者（含超级管理员）统一显示为通用占位
  const [redacted, hiddenOperators] = await Promise.all([
    redactAuditDetailsForViewer(db, viewer, rawRows),
    loadHiddenOrcaVirtualUsers(db, viewer, rawRows.map((r) => r.userId)),
  ]);
  const rows = redacted.map((r) => (r.user && hiddenOperators.has(r.user.id) ? { ...r, user: { ...r.user, name: HIDDEN_ORCA_BOT_NAME } } : r));
  const filtered = !!(operator || entityType || action || fromStr || toStr || q);

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "操作审计" }]} mobileTitle="操作审计" />
      <Page wide>
        <PageHeader icon="📜" title="操作审计" description="记录成员、角色、权限、数据范围、应用开关等后台变更以及业务单据的关键操作，仅可查看不可修改" />
        <form method="get" className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(3,minmax(0,1fr))_auto_auto_auto] lg:items-end" aria-label="审计筛选">
          <label className="min-w-0">
            <span className="mb-1 block text-xs text-ink-2">操作人</span>
            <Select name="operator" defaultValue={operator} className="h-8 w-full text-[13px]">
              <option value="">全部操作人</option>
              <option value="system">系统</option>
              {operators.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="min-w-0">
            <span className="mb-1 block text-xs text-ink-2">对象类型</span>
            <Select name="entityType" defaultValue={entityType} className="h-8 w-full text-[13px]">
              <option value="">全部类型</option>
              {types.map((t) => (
                <option key={t.entityType} value={t.entityType}>
                  {auditEntityLabel(t.entityType)}（{t._count._all}）
                </option>
              ))}
            </Select>
          </label>
          <label className="min-w-0">
            <span className="mb-1 block text-xs text-ink-2">动作</span>
            <Select name="action" defaultValue={action} className="h-8 w-full text-[13px]">
              <option value="">全部动作</option>
              {actions.map((a) => (
                <option key={a.action} value={a.action}>
                  {auditActionLabel(a.action)}（{a._count._all}）
                </option>
              ))}
            </Select>
          </label>
          <label className="min-w-0">
            <span className="mb-1 block text-xs text-ink-2">开始日期</span>
            <Input type="date" name="from" defaultValue={fromStr} className="h-8 w-full text-[13px]" />
          </label>
          <label className="min-w-0">
            <span className="mb-1 block text-xs text-ink-2">结束日期</span>
            <Input type="date" name="to" defaultValue={toStr} className="h-8 w-full text-[13px]" />
          </label>
          <div className="flex items-end gap-2">
            <Input name="q" defaultValue={q} placeholder="详情关键字" className="h-8 w-full min-w-0 text-[13px] lg:w-36" aria-label="详情关键字" />
            <Button type="submit" variant="primary" className="shrink-0">
              筛选
            </Button>
            {filtered && (
              <LinkButton href="/settings/audit" variant="ghost" className="shrink-0">
                重置
              </LinkButton>
            )}
          </div>
        </form>

        {rows.length === 0 ? (
          <EmptyState icon="📜" title={filtered ? "没有符合条件的记录" : "暂无审计记录"} description="后台与业务关键操作会自动记录在这里" />
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <div className="hidden grid-cols-[160px_140px_120px_130px_minmax(0,1fr)] gap-3 border-b border-line bg-sidebar px-4 py-2 text-xs text-ink-2 md:grid">
              <span>时间</span>
              <span>操作人</span>
              <span>对象</span>
              <span>动作</span>
              <span>详情</span>
            </div>
            {rows.map((r) => (
              <div
                key={r.id}
                className="grid grid-cols-1 gap-1 border-b border-line px-4 py-2.5 text-[13px] last:border-0 md:grid-cols-[160px_140px_120px_130px_minmax(0,1fr)] md:items-center md:gap-3"
              >
                <span className="tabular-nums text-ink-3">{formatDateTime(r.createdAt)}</span>
                <span className="flex min-w-0 items-center gap-1.5 text-ink">
                  {r.user ? (
                    <>
                      <Avatar name={r.user.name} color={r.user.avatarColor} size={18} />
                      <span className="truncate">{r.user.name}</span>
                    </>
                  ) : (
                    <span className="text-ink-3">系统</span>
                  )}
                </span>
                <span className="min-w-0 truncate text-ink-2" title={r.entityId}>
                  {auditEntityLabel(r.entityType)}
                </span>
                <span>
                  <Badge color={SENSITIVE_AUDIT_ACTIONS.has(r.action) ? "orange" : "gray"}>{auditActionLabel(r.action)}</Badge>
                </span>
                <span className="min-w-0 break-words text-ink-2">{r.detail ?? <span className="text-ink-3">—</span>}</span>
              </div>
            ))}
          </div>
        )}
        <Pagination basePath="/settings/audit" searchParams={sp} page={page} pageSize={PAGE_SIZE} total={total} />
      </Page>
    </>
  );
}
