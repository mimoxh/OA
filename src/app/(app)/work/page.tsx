import Link from "next/link";
import { cookies } from "next/headers";
import { endOfDay, format, isBefore, startOfDay, startOfMonth } from "date-fns";
import { zhCN } from "date-fns/locale";
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  FileText,
  GitBranch,
  Workflow,
  Inbox,
  ListTodo,
  Megaphone,
  Pin,
  Stamp,
} from "lucide-react";
import type { ReactNode } from "react";
import { db } from "@/lib/db";
import { can, getEnabledApps, requireUser } from "@/lib/auth/dal";
import { NAV_MODULES, workflowEntry } from "@/lib/nav";
import { MODULES, type ModuleKey } from "@/lib/permissions";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { formatMoney, formatRelative } from "@/lib/format";
import { approvalTabWhere } from "@/lib/oa/server";
import { visibleSpaceWhere } from "@/lib/docs/access";
import { customerScopeWhere, projectScopeWhere, purchaseScopeWhere, salesScopeWhere, transportScopeWhere } from "@/lib/auth/data-scope";
import type { Prisma } from "@/generated/prisma/client";
import { getTaskHref } from "@/lib/pms/links";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { STANDALONE_TASK_LABEL, taskCode } from "@/lib/pms/task-project";
import { CATEGORY_COLOR } from "@/lib/oa/types";
import { Page, TopBar } from "@/components/ui/page";
import { Avatar } from "@/components/ui/avatar";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { RailPinButton } from "./rail-pin-button";
import { AppTileMenu } from "./app-tile-menu";
import { TodoDeck } from "./todo-deck";
import { WebFullLink } from "./web-full-link";
import { DailyReportCard } from "./daily-report-card";
import { LegacyTodos } from "./daily-report-collapse";
import { loadToolContext } from "@/lib/ai/tools";
import { collectDailyReport } from "@/lib/ai/daily-report";
import { DAILY_REPORT_COLLAPSED_COOKIE, isDailyReportCollapsed } from "@/lib/ai/daily-report-prefs";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { countInbox } from "@/lib/inbox/pending";
import { WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { canShowOrcaNavEntry } from "@/lib/orca/guard";
import { countOrcaAttention } from "@/lib/orca/v3/overview";
import { myEventsWhere } from "@/lib/calendar/visibility";

function greeting(h: number) {
  if (h < 6) return "夜深了";
  if (h < 11) return "早上好";
  if (h < 13) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

function ApprovalEmptyIllustration() {
  return (
    <svg
      width="44"
      height="44"
      viewBox="0 0 44 44"
      fill="none"
      className="text-ink-4"
      aria-hidden
    >
      <circle cx="22" cy="22" r="17" stroke="currentColor" strokeWidth="1.25" strokeDasharray="3 3" />
      <circle cx="22" cy="22" r="11" stroke="currentColor" strokeWidth="1.25" opacity="0.6" />
      <path d="M17.5 22.3L20.6 25.3L26.8 18.8" stroke="var(--dot-teal)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Block({ title, href, count, children }: { title: string; href?: string; count?: number; children: ReactNode }) {
  return (
    <div className="flex min-h-[210px] flex-col max-md:h-full max-md:rounded-[10px] max-md:border max-md:border-line max-md:bg-canvas max-md:p-3">
      <div className="flex items-center justify-between border-b border-line pb-2.5">
        <span className="flex items-center gap-2 text-[14px] font-semibold tracking-[-0.01em] text-ink">
          {title}
          {count !== undefined && count > 0 && (
            <span className="oa-obsidian-badge rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none">
              {count}
            </span>
          )}
        </span>
        {href && (
          <Link
            href={href}
            className="group inline-flex items-center gap-0.5 text-[12.5px] text-ink-3 transition-colors duration-instant hover:text-ink"
          >
            全部
            <ArrowRight className="size-3.5 transition-transform duration-fast group-hover:translate-x-0.5" />
          </Link>
        )}
      </div>
      <div className="flex-1 divide-y divide-line">{children}</div>
    </div>
  );
}

function Empty({ icon, title, hint }: { icon?: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex h-full min-h-[150px] flex-col items-center justify-center gap-2 py-6 text-center">
      {icon}
      <div className="text-[13.5px] font-medium text-ink-2">{title}</div>
      {hint && <div className="max-w-[220px] text-[12px] text-ink-3">{hint}</div>}
    </div>
  );
}

function MobileEntry({
  href,
  icon,
  color,
  label,
  hint,
  badge,
}: {
  href: string;
  icon: ReactNode;
  color: string;
  label: string;
  hint: string;
  badge?: number;
}) {
  return (
    <Link href={href} className="flex items-center gap-3 rounded-[10px] border border-line bg-canvas p-3 active:bg-panel-soft">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft" style={{ color }}>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-medium text-ink">{label}</span>
        <span className="block truncate text-xs text-ink-3">{hint}</span>
      </span>
      {!!badge && badge > 0 && (
        <span className="oa-obsidian-badge rounded-full px-2 py-0.5 text-[11px] font-semibold">
          {badge > 99 ? "99+" : badge}
        </span>
      )}
      <ArrowRight className="size-4 text-ink-4" />
    </Link>
  );
}

function SectionHeading({
  title,
  hint,
  action,
  className,
}: {
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mb-3 mt-10 flex items-baseline justify-between gap-2 max-md:mt-6", className)}>
      <div className="flex min-w-0 items-baseline gap-2.5">
        <h2 className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink-3">{title}</h2>
        {hint && <span className="truncate text-[12px] text-ink-4 max-md:hidden">{hint}</span>}
      </div>
      {action}
    </div>
  );
}

function AppTile({
  href,
  color,
  icon,
  label,
  description,
  metricValue,
  metricHint,
  pin,
}: {
  href: string;
  color: string;
  icon: ReactNode;
  label: string;
  description: string;
  metricValue?: ReactNode;
  metricHint?: string;
  pin?: { appKey: string; pinned: boolean };
}) {
  return (
    <AppTileMenu href={href} label={label} pin={pin}>
      <Link
        href={href}
        className="oa-row-hover group flex items-center gap-3 rounded-[9px] border border-line bg-canvas px-3.5 py-3 transition-[background-color,border-color] duration-instant hover:border-line-strong"
      >
        <span
          className="relative flex size-9 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft"
          style={{ color }}
        >
          {icon}
          {pin?.pinned && (
            <span
              title="已添加到侧边栏"
              className="absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full border border-line bg-canvas text-ink shadow-xs"
            >
              <Pin className="size-2.5 fill-current" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-2">
            <span className="truncate text-[14px] font-medium text-ink">{label}</span>
            {metricValue !== undefined && (
              <span className="shrink-0 font-mono text-[13.5px] font-semibold tabular-nums text-ink max-md:hidden">
                {metricValue}
              </span>
            )}
          </span>
          <span className="mt-0.5 block truncate text-[12px] text-ink-3">{metricHint ?? description}</span>
        </span>
      </Link>
      {pin && <RailPinButton appKey={pin.appKey} label={label} pinned={pin.pinned} />}
    </AppTileMenu>
  );
}

export default async function WorkPage() {
  const user = await requireUser();
  const enabled = await getEnabledApps();
  const now = new Date();
  const greet = greeting(now.getHours());
  const perm = {
    docs: enabled.has("docs") && can(user, "docs:view"),
    oa: enabled.has("oa") && can(user, "oa:view"),
    crm: enabled.has("crm") && can(user, "crm:view"),
    erp: enabled.has("erp") && can(user, "erp:view"),
    finance: enabled.has("finance") && can(user, "finance:view"),
    wms: enabled.has("wms") && can(user, "wms:view"),
    tms: enabled.has("tms") && can(user, "tms:view"),
    pms: enabled.has("pms") && can(user, "pms:view"),
  };
  const visibleSpace = visibleSpaceWhere(user);
  const none = <T,>(v: T) => Promise.resolve(v);
  const myOpenTasks: Prisma.TaskWhereInput = perm.pms
    ? { AND: [await taskVisibleWhere(db, user), { assigneeId: user.id, status: { not: "DONE" } }] }
    : { id: { in: [] } };

  const [dailyReport, approvals, approvalCount, tasks, taskCount, events, docs, announcements, inbox, unreadAnnouncements] = await Promise.all([
    perm.oa || perm.pms
      ? loadToolContext(db, user.id).then((ctx) => (ctx ? collectDailyReport({ ...ctx, now }) : null))
      : none(null),
    perm.oa
      ? db.approvalInstance.findMany({
          where: approvalTabWhere("todo", user.id),
          include: { flow: { select: { icon: true, name: true } }, applicant: { select: { name: true, avatarColor: true } } },
          orderBy: { createdAt: "desc" },
          take: 5,
        })
      : none([]),
    perm.oa ? db.approvalInstance.count({ where: approvalTabWhere("todo", user.id) }) : none(0),
    perm.pms
      ? db.task.findMany({
          where: myOpenTasks,
          include: { project: { select: { name: true, icon: true, code: true } } },
          orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
          take: 6,
        })
      : none([]),
    perm.pms ? db.task.count({ where: myOpenTasks }) : none(0),
    perm.oa
      ? db.calendarEvent.findMany({
          where: {
            AND: [
              myEventsWhere(user.id),
              { startAt: { lte: endOfDay(now) } },
              { endAt: { gte: startOfDay(now) } },
            ],
          },
          orderBy: { startAt: "asc" },
          take: 6,
        })
      : none([]),
    perm.docs
      ? db.document.findMany({
          where: { deletedAt: null, isTemplate: false, kind: { not: "row" }, space: visibleSpace },
          select: {
            id: true,
            title: true,
            icon: true,
            text: true,
            updatedAt: true,
            space: { select: { name: true, icon: true } },
            updatedBy: { select: { name: true, avatarColor: true } },
          },
          orderBy: { updatedAt: "desc" },
          take: 8,
        })
      : none([]),
    perm.oa
      ? db.announcement.findMany({
          orderBy: [{ pinned: "desc" }, { publishedAt: "desc" }],
          include: { author: { select: { name: true, avatarColor: true } }, reads: { where: { userId: user.id }, select: { id: true } } },
          take: 4,
        })
      : none([]),
    countInbox(db, user),
    perm.oa ? db.announcement.count({ where: { reads: { none: { userId: user.id } } } }) : none(0),
  ]);

  const monthStart = startOfMonth(now);
  const [crmScope, salesScope, purchaseScope, tmsScope, pmsScope] = await Promise.all([
    customerScopeWhere(db, user),
    salesScopeWhere(db, user),
    purchaseScopeWhere(db, user),
    transportScopeWhere(db, user),
    projectScopeWhere(db, user),
  ]);
  const [newCustomers, pendingSales, pendingPurchase, receivables, lowStock, inTransit, activeProjects, docCount, showOrca] = await Promise.all([
    perm.crm ? db.customer.count({ where: { ...crmScope, createdAt: { gte: monthStart } } }) : none(0),
    perm.erp ? db.salesOrder.count({ where: { ...salesScope, status: { in: ["DRAFT", "CONFIRMED"] } } }) : none(0),
    perm.erp ? db.purchaseOrder.count({ where: { ...purchaseScope, status: { in: ["PENDING_APPROVAL", "APPROVED", "PARTIAL_RECEIVED"] } } }) : none(0),
    perm.finance
      ? db.invoice.findMany({ where: { type: "RECEIVABLE", status: { in: ["UNPAID", "PARTIAL"] } }, select: { amount: true, paidAmount: true } })
      : none([] as { amount: number; paidAmount: number }[]),
    perm.wms
      ? (async () => {
          const [products, sums] = await Promise.all([
            db.product.findMany({ where: { active: true, safetyStock: { gt: 0 } }, select: { id: true, safetyStock: true } }),
            db.inventory.groupBy({ by: ["productId"], _sum: { quantity: true } }),
          ]);
          const qty = new Map(sums.map((s) => [s.productId, s._sum.quantity ?? 0]));
          return products.filter((p) => (qty.get(p.id) ?? 0) < p.safetyStock).length;
        })()
      : none(0),
    perm.tms ? db.transportOrder.count({ where: { ...tmsScope, status: "IN_TRANSIT" } }) : none(0),
    perm.pms ? db.project.count({ where: { AND: [pmsScope, { status: "ACTIVE" }] } }) : none(0),
    perm.docs ? db.document.count({ where: { deletedAt: null, isTemplate: false, kind: { not: "row" }, space: visibleSpace } }) : none(0),
    canShowOrcaNavEntry(db, user, enabled),
  ]);
  const orcaMetric = showOrca
    ? await (async () => {
        const { loadOwnershipScope } = await import("@/lib/orca/ownership");
        const ownership = await loadOwnershipScope(db, user);
        if (ownership.ownedNodeIds.size > 0 || ownership.botIds.size > 0) {
          return countOrcaAttention(db, user)
            .then((n) => ({ value: n, hint: "待拍板与待合并事项" }))
            .catch(() => ({ value: 0, hint: "待拍板与待合并事项" }));
        }
        return db.project
          .count({ where: { AND: [pmsScope, { orcaBindings: { some: {} } }] } })
          .then((n) => ({ value: n, hint: "已绑定 Orca 的可见项目" }));
      })()
    : null;
  const receivable = receivables.reduce((s, i) => s + i.amount - i.paidAmount, 0);

  const metrics: Record<string, { value: ReactNode; hint: string; href?: string }> = {
    oa: { value: approvalCount, hint: "待我审批", href: `${WORKFLOW_TODO_HREF}&source=approval` },
    crm: { value: newCustomers, hint: "本月新增客户", href: "/crm/customers" },
    erp: { value: pendingSales + pendingPurchase, hint: `待处理订单（销售 ${pendingSales} · 采购 ${pendingPurchase}）`, href: "/erp" },
    finance: { value: formatMoney(receivable), hint: "未结清应收", href: "/finance/invoices" },
    wms: { value: lowStock, hint: "低于安全库存的产品", href: "/wms/inventory" },
    tms: { value: inTransit, hint: "运输中", href: "/tms/orders" },
    pms: { value: activeProjects, hint: "进行中的项目", href: "/pms" },
  };
  const workflows = workflowEntry(user.permissions);
  const modules = NAV_MODULES.filter((m) => enabled.has(m.key as ModuleKey) && can(user, m.perm));
  const todoTotal = approvalCount + taskCount;
  const today = startOfDay(now);

  const todoBlocks = [
    perm.pms && (
      <Block key="tasks" title="我的任务" href="/pms/tasks" count={taskCount}>
        {tasks.length === 0 ? (
          <Empty
            icon={<CheckCircle2 className="size-6 stroke-[1.4] text-ink-4" />}
            title="没有未完成的任务"
            hint="所有指派给你的任务均已收口"
          />
        ) : (
          tasks.map((t) => {
            const overdue = t.dueDate && isBefore(t.dueDate, today);
            return (
              <Link
                key={t.id}
                href={getTaskHref(t)}
                className="oa-row-hover group flex items-center gap-2.5 px-2 py-2.5"
              >
                <span data-task-code className="shrink-0 font-mono text-[12px] tabular-nums text-ink-3">
                  {taskCode(t)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium text-ink">{t.title}</span>
                  <span className="mt-0.5 block truncate text-[12px] text-ink-4">
                    {t.project?.name ?? STANDALONE_TASK_LABEL}
                  </span>
                </span>
                <StatusBadge map={TASK_STATUS} value={t.status} className="shrink-0 max-sm:hidden" />
                <StatusBadge map={TASK_PRIORITY} value={t.priority} className="shrink-0" />
                {t.dueDate && (
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[12px] tabular-nums",
                      overdue ? "font-medium text-danger" : "text-ink-3",
                    )}
                  >
                    {format(t.dueDate, "MM-dd")}
                  </span>
                )}
                <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-fast group-hover:translate-x-0.5 group-hover:opacity-100 max-md:hidden" />
              </Link>
            );
          })
        )}
      </Block>
    ),
    perm.oa && (
      <Block key="approvals" title="待我审批" href="/oa/approvals" count={approvalCount}>
        {approvals.length === 0 ? (
          <Empty
            icon={<ApprovalEmptyIllustration />}
            title="暂无待我审批事项"
            hint="所有审批流程已处理完毕，保持从容节奏"
          />
        ) : (
          approvals.map((a) => (
            <Link
              key={a.id}
              href={`/oa/approvals/${a.id}`}
              className="oa-row-hover group flex items-center gap-2.5 px-2 py-2.5"
            >
              <Avatar name={a.applicant.name} color={a.applicant.avatarColor} size={24} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-medium text-ink">{a.title}</span>
                <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-3">
                  <span>{a.applicant.name}</span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">{formatRelative(a.createdAt)}</span>
                </span>
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-fast group-hover:translate-x-0.5 group-hover:opacity-100 max-md:hidden" />
            </Link>
          ))
        )}
      </Block>
    ),
    perm.oa && (
      <Block key="events" title="今日日程" href="/oa/calendar?view=week">
        {events.length === 0 ? (
          <Empty
            icon={<CalendarDays className="size-6 stroke-[1.4] text-ink-4" />}
            title="今天没有日程安排"
            hint="适合专注处理核心事项"
          />
        ) : (
          events.map((e) => (
            <Link
              key={e.id}
              href={`/oa/calendar?date=${format(e.startAt, "yyyy-MM-dd")}&event=${e.id}`}
              className="oa-row-hover group flex items-center gap-2.5 px-2 py-2.5"
            >
              <span className="h-6 w-[3px] shrink-0 rounded-full" style={{ backgroundColor: e.color }} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-medium text-ink">{e.title}</span>
                <span className="mt-0.5 block truncate font-mono text-[12px] tabular-nums text-ink-3">
                  {e.allDay ? "全天" : `${format(e.startAt, "HH:mm")} – ${format(e.endAt, "HH:mm")}`}
                  {e.location ? ` · ${e.location}` : ""}
                </span>
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-fast group-hover:translate-x-0.5 group-hover:opacity-100 max-md:hidden" />
            </Link>
          ))
        )}
      </Block>
    ),
  ].filter(Boolean);

  const reportCollapsed = isDailyReportCollapsed((await cookies()).get(DAILY_REPORT_COLLAPSED_COOKIE)?.value);
  /** 有日报时，原有「待办」区与日报内容重复：只在日报收起时显示 */
  const legacyTodos = (node: ReactNode) => (dailyReport ? <LegacyTodos initialCollapsed={reportCollapsed}>{node}</LegacyTodos> : node);

  return (
    <>
      <RegisterPageContext entityType="workbench" />
      <TopBar crumbs={[{ label: "工作台" }]} />
      <Page wide>
        <header className="border-b border-line pt-8 pb-5 max-md:pt-4 max-md:pb-4">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.02em] text-ink max-md:text-[21px]">
                {greet}，{user.name}
              </h1>
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[14px] text-ink-3 max-md:text-[13px]">
                <span className="font-mono tabular-nums">{format(now, "yyyy-MM-dd")}</span>
                <span>{format(now, "EEEE", { locale: zhCN })}</span>
                {user.departmentName && (
                  <>
                    <span className="text-ink-4">·</span>
                    <span>{user.departmentName}</span>
                  </>
                )}
                <span className="text-ink-4">·</span>
                <span>
                  {todoTotal > 0 ? (
                    <>
                      当前 <span className="font-mono font-medium tabular-nums text-ink">{todoTotal}</span> 项待办
                    </>
                  ) : (
                    "今日待办已清零"
                  )}
                </span>
              </p>
            </div>
          </div>
        </header>

        {dailyReport && <DailyReportCard data={dailyReport} canUseAi={can(user, "ai:use")} initialCollapsed={reportCollapsed} />}

        {/* 手机：待办（任务、审批、日程）放在最上方，左右滑动切换 */}
        {todoBlocks.length > 0 &&
          legacyTodos(
            <div className="mt-5 md:hidden" data-mobile-todos>
              <TodoDeck>{todoBlocks}</TodoDeck>
            </div>,
          )}

        {/* 手机：收件箱、工作流、任务中心、审批、公告快捷入口 */}
        <div className="mt-4 space-y-2 md:hidden" data-mobile-work-entries>
          <Link
            href={WORKFLOW_TODO_HREF}
            className="flex items-center gap-3 rounded-[10px] border border-line bg-canvas p-3 active:bg-panel-soft"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft text-ink">
              <Inbox className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-medium text-ink">收件箱</span>
              <span className="block truncate text-xs text-ink-3">{inbox.pending > 0 ? `${inbox.pending} 件待你处理` : "审批、评论、@提及、任务等通知"}</span>
            </span>
            {inbox.total > 0 && (
              <span className="oa-obsidian-badge rounded-full px-2 py-0.5 text-[11px] font-semibold">
                {inbox.total > 99 ? "99+" : inbox.total}
              </span>
            )}
            <ArrowRight className="size-4 text-ink-4" />
          </Link>
          {workflows && <MobileEntry href={workflows} icon={<Workflow className="size-5" />} color="var(--dot-violet)" label="工作流" hint="流程的编辑、运行与发布" />}
          {showOrca && orcaMetric && (
            <MobileEntry
              href="/orca"
              icon={<GitBranch className="size-5" />}
              color="var(--brand)"
              label="Orca 研发"
              hint={orcaMetric.hint}
            />
          )}
          {perm.pms && (
            <MobileEntry
              href="/pms/tasks"
              icon={<ListTodo className="size-5" />}
              color="var(--dot-blue)"
              label="任务中心"
              hint={taskCount > 0 ? `${taskCount} 项任务待我处理（含独立任务）` : "独立任务与项目任务统一管理"}
              badge={taskCount}
            />
          )}
          {perm.oa && (
            <>
              <MobileEntry
                href="/oa/approvals"
                icon={<Stamp className="size-5" />}
                color="var(--dot-teal)"
                label="审批"
                hint={approvalCount > 0 ? `${approvalCount} 项待我审批` : "查看并处理审批"}
                badge={approvalCount}
              />
              <MobileEntry
                href="/oa/announcements"
                icon={<Megaphone className="size-5" />}
                color="var(--dot-amber)"
                label="公告"
                hint={unreadAnnouncements > 0 ? `${unreadAnnouncements} 条未读公告` : "公司动态、制度与通知"}
                badge={unreadAnnouncements}
              />
            </>
          )}
        </div>

        {/* 桌面待办三栏（日报收起或无日报时展示） */}
        {legacyTodos(
          <div data-legacy-todos>
            <div className="mt-8 grid grid-cols-1 gap-8 max-md:hidden lg:grid-cols-3">{todoBlocks}</div>
          </div>,
        )}

        {/* 最近编辑的文档：去盒化无渐变顶条清透细线列表 */}
        {perm.docs && (
          <section>
            <SectionHeading
              title="最近编辑的文档"
              action={
                <Link
                  href="/docs"
                  className="group inline-flex items-center gap-0.5 text-[12.5px] text-ink-3 transition-colors duration-instant hover:text-ink"
                >
                  全部文档
                  <ArrowRight className="size-3.5 transition-transform duration-fast group-hover:translate-x-0.5" />
                </Link>
              }
            />
            {docs.length === 0 ? (
              <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13.5px] text-ink-3">
                还没有文档
              </div>
            ) : (
              <div className="divide-y divide-line border-y border-line">
                {docs.map((d) => (
                  <Link
                    key={d.id}
                    href={`/docs/${d.id}`}
                    className="oa-row-hover group flex items-center gap-3 px-2 py-2.5"
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-line bg-panel-soft text-ink-3">
                      <FileText className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14.5px] font-medium text-ink">
                        {d.title || "无标题"}
                      </span>
                      {d.text && (
                        <span className="mt-0.5 block truncate text-[12.5px] text-ink-3">
                          {d.text.slice(0, 120)}
                        </span>
                      )}
                    </span>
                    <span className="hidden shrink-0 text-[12.5px] text-ink-3 sm:inline">
                      {d.space.name}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[12px] tabular-nums text-ink-4">
                      {d.updatedBy && <Avatar name={d.updatedBy.name} color={d.updatedBy.avatarColor} size={18} />}
                      <span>{formatRelative(d.updatedAt)}</span>
                    </span>
                    <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-fast group-hover:translate-x-0.5 group-hover:opacity-100 max-md:hidden" />
                  </Link>
                ))}
              </div>
            )}
          </section>
        )}

        {/* 应用入口（融合精简指标，去除冗余重复的「应用概览」大卡片墙） */}
        <section>
          <SectionHeading title="工作空间应用" hint="右键可将常用模块固定到左侧导航栏" />
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {perm.docs && (
              <AppTile
                href="/docs"
                color="var(--dot-blue)"
                icon={<BookOpen className="size-4.5" />}
                label="云文档"
                description={MODULES.find((m) => m.key === "docs")!.description}
                metricValue={docCount}
                metricHint="我可见的文档"
              />
            )}
            {modules.map((m) => {
              const Icon = m.icon;
              const metric = metrics[m.key];
              return (
                <AppTile
                  key={m.key}
                  href={metric?.href && can(user, m.perm) ? metric.href : m.href}
                  color={m.color}
                  icon={<Icon className="size-4.5" />}
                  label={m.label}
                  description={MODULES.find((x) => x.key === m.key)?.description ?? ""}
                  metricValue={metric?.value}
                  metricHint={metric?.hint}
                  pin={{ appKey: m.key, pinned: user.railPins.includes(m.key) }}
                />
              );
            })}
            {showOrca && orcaMetric && (
              <AppTile
                href="/orca"
                color="var(--brand)"
                icon={<GitBranch className="size-4.5" />}
                label="Orca 研发"
                description={MODULES.find((x) => x.key === "orca")?.description ?? ""}
                metricValue={orcaMetric.value}
                metricHint={orcaMetric.hint}
              />
            )}
          </div>
        </section>

        <div className="mt-4 md:hidden" data-mobile-web-full>
          <WebFullLink />
        </div>

        {perm.oa && announcements.length > 0 && (
          <section className="max-md:hidden">
            <SectionHeading
              title="最新公告"
              action={
                <Link
                  href="/oa/announcements"
                  className="group inline-flex items-center gap-0.5 text-[12.5px] text-ink-3 transition-colors duration-instant hover:text-ink"
                >
                  全部公告
                  <ArrowRight className="size-3.5 transition-transform duration-fast group-hover:translate-x-0.5" />
                </Link>
              }
            />
            <div className="divide-y divide-line border-y border-line">
              {announcements.map((a) => (
                <Link
                  key={a.id}
                  href={`/oa/announcements/${a.id}`}
                  className="oa-row-hover group flex items-center gap-3 px-2 py-2.5"
                >
                  <span className="flex w-2 shrink-0 justify-center">
                    {!a.reads.length && <span className="size-[7px] rounded-full bg-[var(--dot-blue)]" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("flex items-center gap-1.5 text-[14px]", a.reads.length ? "text-ink-2" : "font-medium text-ink")}>
                      {a.pinned && <Pin className="size-3.5 shrink-0 text-[var(--dot-amber)]" aria-label="置顶" />}
                      <span className="truncate">{a.title}</span>
                    </span>
                  </span>
                  <Badge color={CATEGORY_COLOR[a.category] ?? "gray"}>{a.category}</Badge>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[12px] tabular-nums text-ink-4">
                    <Avatar name={a.author.name} color={a.author.avatarColor} size={16} />
                    <span className="font-sans text-ink-3">{a.author.name}</span>
                    <span>·</span>
                    <span>{formatRelative(a.publishedAt)}</span>
                  </span>
                  <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-fast group-hover:translate-x-0.5 group-hover:opacity-100" />
                </Link>
              ))}
            </div>
          </section>
        )}
      </Page>
    </>
  );
}
