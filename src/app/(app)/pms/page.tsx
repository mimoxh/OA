import Link from "next/link";
import { ChevronRight, LayoutGrid, ListTodo, List, Plus, SquareKanban } from "lucide-react";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { TopBar, Page, PageHeader, EmptyState } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { FilterPills } from "@/components/ui/common";
import { PROJECT_STATUS } from "@/lib/labels";
import { getActiveUsers } from "@/lib/members";
import { ViewSwitch, hrefWith } from "@/components/ui/view-switch";
import { ProjectDialog } from "@/components/pms/project-dialog";
import { ProjectListSearch } from "@/components/pms/project-list-search";
import { ProjectListView, type ProjectListItem } from "@/components/pms/project-list-view";
import { loadProjectMemberSummaries } from "@/lib/pms/project-members-view";
import { loadProjectCustomerOptions } from "@/lib/pms/project-customer";
import { RegisterPageContext } from "@/components/ai-studio/page-context";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

export default async function ProjectsPage({ searchParams }: PageProps<"/pms">) {
  const user = await requireUser();
  const sp = await searchParams;
  const view = str(sp.view) === "list" ? "list" : "card";
  const status = str(sp.status);
  const q = str(sp.q).trim();

  const scope = await projectScopeWhere(db, user);
  const where: Prisma.ProjectWhereInput = {
    AND: [
      scope,
      status in PROJECT_STATUS ? { status: status as keyof typeof PROJECT_STATUS } : {},
      q ? { OR: [{ name: { contains: q } }, { code: { contains: q } }] } : {},
    ],
  };
  const [projects, statusCounts, taskCounts, users, customers] = await Promise.all([
    db.project.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      include: {
        owner: { select: { name: true, avatarColor: true } },
        customer: { select: { id: true, name: true } },
        members: { include: { user: { select: { name: true, avatarColor: true } } }, orderBy: { id: "asc" } },
      },
    }),
    db.project.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    db.task.groupBy({ by: ["projectId", "status"], where: { parentId: null, project: scope }, _count: { _all: true } }),
    getActiveUsers(),
    loadProjectCustomerOptions(db, user),
  ]);

  // Orca Bot 成员投影：仅对 Bot 所有者 / 被授权人追加可见成员与计数，其他人结果与今天完全一致
  const memberSummaries = await loadProjectMemberSummaries(db, user, projects);
  const progress = (pid: string) => {
    const rows = taskCounts.filter((t) => t.projectId === pid);
    return {
      total: rows.reduce((s, r) => s + r._count._all, 0),
      done: rows.filter((r) => r.status === "DONE").reduce((s, r) => s + r._count._all, 0),
    };
  };
  const total = statusCounts.reduce((s, r) => s + r._count._all, 0);
  const canCreate = can(user, "pms:write");
  const canDeleteProject = can(user, "pms:manage");
  const filtered = !!(status || q);
  const projectItems: ProjectListItem[] = projects.map((p) => {
    const pr = progress(p.id);
    const isOwner = p.ownerId === user.id || p.members.some((m) => m.userId === user.id && m.role === "owner");
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      description: p.description,
      icon: p.icon,
      color: p.color,
      status: p.status,
      spaceId: p.spaceId,
      startDate: p.startDate ? p.startDate.toISOString() : null,
      endDate: p.endDate ? p.endDate.toISOString() : null,
      owner: p.owner,
      customer: p.customer,
      members: memberSummaries.get(p.id)?.members ?? p.members.map((m) => m.user),
      done: pr.done,
      total: pr.total,
      pinned: user.railPins.includes(`project:${p.id}`),
      canManage: canDeleteProject || isOwner,
    };
  });
  const createButton = canCreate && (
    <ProjectDialog
      users={users}
      customers={customers}
      currentUserId={user.id}
      trigger={
        <Button variant="primary">
          <Plus className="size-3.5" />
          新建项目
        </Button>
      }
    />
  );

  return (
    <>
      <RegisterPageContext entityType="pms_home" />
      <TopBar mobileTitle="项目" crumbs={[{ label: "PMS 项目", href: "/pms" }, { label: "全部项目" }]} actions={createButton} />
      <Page wide>
        <div className="max-md:hidden">
          <PageHeader icon="🗂️" title="项目" description={`共 ${total} 个项目，跟踪任务、里程碑与工时`} />
        </div>
        {/* 手机上 /pms 直接是项目列表（模块菜单不显示），「任务中心」「我的任务」入口放在列表上方 */}
        <div className="mb-3 mt-2 grid grid-cols-2 gap-2 md:hidden" data-pms-mobile-entries>
          <Link href="/pms/tasks" className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-canvas p-3 active:bg-sidebar">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <SquareKanban className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-ink">任务中心</span>
              <span className="block truncate text-xs text-ink-3">含独立任务</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-ink-3" />
          </Link>
          <Link href="/pms/my-tasks" className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-canvas p-3 active:bg-sidebar">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <ListTodo className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-ink">我的任务</span>
              <span className="block truncate text-xs text-ink-3">指派给我</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-ink-3" />
          </Link>
        </div>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <FilterPills
            options={Object.entries(PROJECT_STATUS).map(([k, v]) => ({
              value: k,
              label: v.label,
              count: statusCounts.find((s) => s.status === k)?._count._all ?? 0,
            }))}
          />
          <ProjectListSearch className="h-[33px] w-60 max-md:w-full" />
          <div className="ml-auto max-md:hidden">
            <ViewSwitch
              items={[
                { href: hrefWith("/pms", sp, { view: null }), label: "卡片", icon: <LayoutGrid />, active: view === "card" },
                { href: hrefWith("/pms", sp, { view: "list" }), label: "列表", icon: <List />, active: view === "list" },
              ]}
            />
          </div>
        </div>

        {total === 0 ? (
          <EmptyState icon="🗂️" title="还没有项目" description="新建一个项目，开始用看板管理任务。" action={createButton} />
        ) : (
          <ProjectListView projects={projectItems} view={view} filtered={filtered} canDelete={canDeleteProject} />
        )}
      </Page>
    </>
  );
}
