import { loadHiddenOrcaVirtualUsers } from "@/lib/orca/bot-identity";
import { loadHiddenOrcaUserProjections } from "@/lib/orca/introducer";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Plus } from "lucide-react";
import { db } from "@/lib/db";
import { can, isAppEnabled, requirePermission } from "@/lib/auth/dal";
import { getProjectOrcaSummary, listWritableSpacesForUser } from "@/lib/orca/service";
import { resolveProjectOrcaTab } from "@/lib/orca/types";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { ProjectOrcaTab } from "@/components/pms/project-orca-tab";
import { TopBar, Page, PageHeader } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { getActiveUsers } from "@/lib/crm/queries";
import { canEditProjectTasks, canManageProject, canViewProject } from "@/lib/pms/access";
import { loadProjectMemberSummaries } from "@/lib/pms/project-members-view";
import { listProjectBotCandidates, listProjectBotMembers } from "@/lib/orca/project-bot-members";
import { ProjectBotMembersLive } from "@/components/pms/project-bot-members-live";
import { toDateInput } from "@/lib/format";
import { cn } from "@/lib/utils";
import { hrefWith } from "@/components/crm/view-switch";
import { ProjectActions, ProjectProperties, type HeaderProject } from "@/components/pms/project-header";
import type { BoardTask } from "@/components/pms/task-board";
import { ProjectTasks } from "@/components/pms/project-tasks";
import { ProjectPinButton } from "@/components/pms/project-pin-button";
import { upgradeProject } from "@/lib/pms/space";
import { Timeline } from "@/components/pms/timeline";
import { Milestones } from "@/components/pms/milestones";
import { Members } from "@/components/pms/members";
import { ProjectOverview } from "@/components/pms/project-overview";
import { TaskDialog } from "@/components/pms/task-dialog";
import { TaskDrawer } from "@/components/pms/task-drawer";
import { ProjectTaskTable } from "@/components/pms/task-center";
import { loadTaskDetail } from "../../tasks/load-task-detail";
import { BizGroupButton } from "@/components/im/biz-group-button";
import { ShareToChatButton } from "@/components/im/share-to-chat";
import { bizDirectKey } from "@/lib/im/biz";
import { RegisterPageContext } from "@/components/ai-studio/page-context";

const BASE_VIEWS = [
  { key: "board", label: "看板" },
  { key: "list", label: "列表" },
  { key: "timeline", label: "时间线" },
  { key: "milestones", label: "里程碑" },
  { key: "members", label: "成员" },
  { key: "overview", label: "统计" },
  // 决策 #6：锁定本项目作用域的任务多维表格（自定义扩展列、云文档智能链接、多版本交付物）
  { key: "base", label: "多维表格" },
] as const;
type View = (typeof BASE_VIEWS)[number]["key"] | "orca";
const TASK_VIEWS: View[] = ["board", "list", "timeline"];

export default async function ProjectPage({ params, searchParams }: PageProps<"/pms/projects/[id]">) {
  // 页面与布局并行渲染，下方 upgradeProject 会写库，所以权限必须在页面里先校验
  const user = await requirePermission("pms:view");
  const { id } = await params;
  const sp = await searchParams;
  const taskId = typeof sp.task === "string" ? sp.task : null;

  const found = await db.project.findUnique({ where: { id } });
  if (!found || !(await canViewProject(user, id))) notFound();
  await upgradeProject(found);

  // Orca 扩展插件：默认关闭时零查询、零页签渲染；启用后仅对已绑定仓库项目或具管理权的管理员挂载「代码与 Orca」页签
  const orcaEnabled = await isAppEnabled("orca");
  const orcaSummary = orcaEnabled ? await getProjectOrcaSummary(db, user, id) : null;
  const showOrcaTab = Boolean(orcaSummary?.showTab);
  const views: { key: View; label: string }[] = showOrcaTab
    ? [...BASE_VIEWS, { key: "orca", label: "代码与 Orca" }]
    : [...BASE_VIEWS];
  const view: View = views.some((v) => v.key === sp.view) ? (sp.view as View) : "board";
  const orcaWritableSpaces = view === "orca" && showOrcaTab ? await listWritableSpacesForUser(db, user) : [];

  const project = await db.project.findUnique({
    where: { id },
    include: {
      customer: { select: { id: true, name: true } },
      members: {
        include: { user: { select: { id: true, name: true, avatarColor: true, title: true, email: true } } },
        orderBy: { id: "asc" },
      },
      milestones: { orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }], include: { tasks: { select: { status: true } } } },
      taskTypes: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true, color: true } },
    },
  });
  if (!project) notFound();

  const [tasks, logs, users, customers, canEdit, canManage, bizGroup, orcaDispatchOptions] = await Promise.all([
    db.task.findMany({
      where: { projectId: id },
      orderBy: [{ sortOrder: "asc" }, { no: "asc" }],
      include: { assignee: { select: { name: true, avatarColor: true } }, milestone: { select: { name: true } }, type: { select: { id: true, name: true, color: true } } },
    }),
    db.timeLog.findMany({ where: { task: { projectId: id } }, select: { hours: true, userId: true, taskId: true } }),
    getActiveUsers(),
    db.customer.findMany({ select: { id: true, name: true }, orderBy: { code: "asc" } }),
    canEditProjectTasks(user, id),
    canManageProject(user, id),
    db.conversation.findUnique({ where: { directKey: bizDirectKey("project", id) }, select: { id: true } }),
    orcaEnabled ? getProjectOrcaDispatchOptions(db, user, id) : Promise.resolve(null),
  ]);
  const [projectBotMembers, projectBotCandidates, memberSummaries] = await Promise.all([
    orcaEnabled ? listProjectBotMembers(db, user, id) : Promise.resolve([]),
    orcaEnabled ? listProjectBotCandidates(db, user, id) : Promise.resolve([]),
    loadProjectMemberSummaries(db, user, [project]),
  ]);
  const headerMembers = memberSummaries.get(id)?.members ?? project.members.map((m) => ({ name: m.user.name, avatarColor: m.user.avatarColor }));
  const commentCounts = await db.comment.groupBy({
    by: ["targetId"],
    where: { targetType: "task", targetId: { in: tasks.map((t) => t.id) } },
    _count: { _all: true },
  });

  // 负责人是他人私有 Orca Bot 时，无权查看者看到的是引入人（v5 #6，不含 Bot 名称与虚拟用户 id）
  const projected = await loadHiddenOrcaUserProjections(db, user, tasks.map((t) => t.assigneeId), id);
  const hiddenAssignees = await loadHiddenOrcaVirtualUsers(db, user, tasks.map((t) => t.assigneeId));
  for (const t of tasks) {
    if (!t.assigneeId || !hiddenAssignees.has(t.assigneeId)) continue;
    const intro = projected.get(t.assigneeId);
    t.assigneeId = intro?.id ?? null;
    t.assignee = intro ? { name: intro.name, avatarColor: intro.avatarColor } : null;
  }
  const commentMap = new Map(commentCounts.map((c) => [c.targetId, c._count._all]));
  const top = tasks.filter((t) => !t.parentId);
  const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
  const childrenOf = (pid: string) => tasks.filter((t) => t.parentId === pid);
  const boardTasks: BoardTask[] = tasks.map((t) => {
    const subs = childrenOf(t.id);
    return {
      id: t.id,
      no: t.no,
      projectId: id,
      projectCode: project.code,
      title: t.title,
      parent: t.parentId ? { id: t.parentId, title: titleOf.get(t.parentId) ?? "" } : null,
      type: t.type,
      typeId: t.typeId,
      milestoneId: t.milestoneId,
      status: t.status,
      priority: t.priority,
      sortOrder: t.sortOrder,
      dueDate: t.dueDate,
      assignee: t.assignee,
      assigneeId: t.assigneeId,
      subtaskTotal: subs.length,
      subtaskDone: subs.filter((s) => s.status === "DONE").length,
      commentCount: commentMap.get(t.id) ?? 0,
      milestone: t.milestone?.name ?? null,
    };
  });

  const memberUsers = project.members.map((m) => ({ id: m.user.id, name: m.user.name, avatarColor: m.user.avatarColor }));
  const milestoneOptions = project.milestones.map((m) => ({ id: m.id, name: m.name }));
  const path = `/pms/projects/${id}`;
  const taskHref = (tid: string) => hrefWith(path, sp, { task: tid });
  const orcaTab = resolveProjectOrcaTab(orcaSummary);
  const orcaConnectedFirst = orcaSummary?.connected[0] ?? null;
  const orcaConnectedExtra = (orcaSummary?.connected.length ?? 0) - 1;

  const drawer = taskId ? await loadTaskDetail(user, taskId) : null;

  const header: HeaderProject = {
    id: project.id,
    name: project.name,
    icon: project.icon,
    status: project.status,
    ownerId: project.ownerId,
    spaceId: project.spaceId,
    customer: project.customer,
    startDate: project.startDate,
    endDate: project.endDate,
    budget: project.budget,
    visibility: project.visibility,
    members: headerMembers,
    total: top.length,
    done: top.filter((t) => t.status === "DONE").length,
    form: {
      name: project.name,
      description: project.description ?? "",
      icon: project.icon,
      color: project.color,
      status: project.status,
      ownerId: project.ownerId,
      customerId: project.customerId ?? "",
      startDate: toDateInput(project.startDate),
      endDate: toDateInput(project.endDate),
      budget: project.budget ? String(project.budget) : "",
      visibility: project.visibility,
    },
  };

  return (
    <>
      <RegisterPageContext entityType="project" entityId={id} />
      {orcaEnabled && <ProjectBotMembersLive projectId={id} />}
      <TopBar
        crumbs={[{ label: "PMS 项目", href: "/pms" }, { label: `${project.icon} ${project.name}` }]}
        mobileTitle={`${project.icon} ${project.name}`}
        mobileActions={
          canEdit && (
            <TaskDialog
              projectId={id}
              members={memberUsers}
              milestones={milestoneOptions}
              types={project.taskTypes}
              orcaDispatchOptions={orcaDispatchOptions}
              canAssign={canManage}
              currentUserId={user.id}
              trigger={
                <Button variant="primary" size="sm" aria-label="新建任务">
                  <Plus className="size-3.5" />
                  任务
                </Button>
              }
            />
          )
        }
        mobileMore={
          <>
            <BizGroupButton bizType="project" bizId={project.id} existingConversationId={bizGroup?.id} />
            <ShareToChatButton refType="project" refId={project.id} title={project.name} subtitle={project.customer?.name ?? "内部项目"} />
            <ProjectPinButton projectId={project.id} name={project.name} pinned={user.railPins.includes(`project:${project.id}`)} />
            <ProjectActions
              project={header}
              users={users}
              customers={customers}
              canManage={canManage}
              canDelete={can(user, "pms:manage")}
              currentUserId={user.id}
              labeled
            />
          </>
        }
        actions={
          <>
            <BizGroupButton bizType="project" bizId={project.id} existingConversationId={bizGroup?.id} />
            <ShareToChatButton refType="project" refId={project.id} title={project.name} subtitle={project.customer?.name ?? "内部项目"} />
            <ProjectPinButton projectId={project.id} name={project.name} pinned={user.railPins.includes(`project:${project.id}`)} />
            <ProjectActions
              project={header}
              users={users}
              customers={customers}
              canManage={canManage}
              canDelete={can(user, "pms:manage")}
              currentUserId={user.id}
            />
            {canEdit && (
              <TaskDialog
                projectId={id}
                members={memberUsers}
                milestones={milestoneOptions}
                types={project.taskTypes}
                orcaDispatchOptions={orcaDispatchOptions}
                canAssign={canManage}
                currentUserId={user.id}
                trigger={
                  <Button variant="primary">
                    <Plus className="size-3.5" />
                    新建任务
                  </Button>
                }
              />
            )}
          </>
        }
      />
      <Page wide>
        <PageHeader
          icon={
            <span className="inline-flex size-14 items-center justify-center rounded-xl text-[34px]" style={{ backgroundColor: `${project.color}1f` }}>
              {project.icon}
            </span>
          }
          title={project.name}
          description={project.description}
        />
        <ProjectProperties project={header} users={users} canManage={canManage} />
        {orcaTab.showTab && orcaTab.chipLabel && orcaConnectedFirst && (
          <div className="mt-2 flex min-w-0 items-center">
            <Link
              href={hrefWith(path, {}, { view: "orca" })}
              title={`已连接 Orca：${orcaTab.chipLabel}`}
              aria-label={`已连接 Orca：${orcaTab.chipLabel}`}
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[12.5px] text-ink-2 transition-colors hover:text-ink"
            >
              <span className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--dot-teal)]" aria-hidden />
              <span className="truncate">
                已连接 Orca：{orcaConnectedFirst.name}
                {orcaConnectedExtra > 0 && <span className="font-mono tabular-nums"> 等 {orcaConnectedExtra + 1} 个</span>}
              </span>
            </Link>
          </div>
        )}

        <div className="mt-6 mb-5 flex items-center gap-1 overflow-x-auto border-b border-line [scrollbar-width:none] max-md:mt-4 max-md:mb-3">
          {/* 手机上看板 / 列表 / 时间线合并为一个「任务」标签（按状态分组的列表） */}
          <Link
            href={hrefWith(path, {}, { view: null })}
            scroll={false}
            replace
            className={cn(
              "relative -mb-px flex h-9 shrink-0 items-center whitespace-nowrap px-2 text-sm transition-colors md:hidden",
              TASK_VIEWS.includes(view) ? "text-ink after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-ink" : "text-ink-2",
            )}
          >
            任务
          </Link>
          {views.map((v) => (
            <Link
              key={v.key}
              href={hrefWith(path, {}, { view: v.key === "board" ? null : v.key })}
              scroll={false}
              className={cn(
                "relative -mb-px flex h-9 shrink-0 items-center whitespace-nowrap px-2 text-sm transition-colors",
                view === v.key ? "text-ink after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-ink" : "text-ink-2 hover:text-ink",
                TASK_VIEWS.includes(v.key) && "max-md:hidden",
              )}
            >
              {v.label}
              {v.key === "milestones" && <span className="ml-1 rounded bg-hover px-1 font-mono text-[11px] tabular-nums text-ink-2">{project.milestones.length}</span>}
              {v.key === "members" && <span className="ml-1 rounded bg-hover px-1 font-mono text-[11px] tabular-nums text-ink-2">{project.members.length + projectBotMembers.length}</span>}
            </Link>
          ))}
          {!canEdit && <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-ink-3 max-md:hidden">只读：你不是该项目成员</span>}
        </div>

        {(view === "board" || view === "list") && (
          <ProjectTasks
            view={view}
            projectId={id}
            projectCode={project.code}
            tasks={boardTasks}
            members={memberUsers}
            types={project.taskTypes}
            milestones={milestoneOptions}
            canEdit={canEdit}
            canManage={canManage}
            meId={user.id}
          />
        )}
        {view === "timeline" && (
          <div className="md:hidden">
            <ProjectTasks
              view="mobile"
              projectId={id}
              projectCode={project.code}
              tasks={boardTasks}
              members={memberUsers}
              types={project.taskTypes}
              milestones={milestoneOptions}
              canEdit={canEdit}
              canManage={canManage}
              meId={user.id}
            />
          </div>
        )}
        {view === "timeline" && (
          <div className="max-md:hidden">
          <Timeline
            projectId={id}
            projectCode={project.code}
            tasks={top.map((t) => ({
              id: t.id,
              no: t.no,
              title: t.title,
              status: t.status,
              priority: t.priority,
              assigneeId: t.assigneeId,
              typeId: t.typeId,
              milestoneId: t.milestoneId,
              subtaskTotal: childrenOf(t.id).length,
              startDate: t.startDate,
              dueDate: t.dueDate,
              assignee: t.assignee,
            }))}
            milestones={project.milestones.map((m) => ({ id: m.id, name: m.name, dueDate: m.dueDate, status: m.status }))}
            members={memberUsers}
            types={project.taskTypes}
            canEdit={canEdit}
            canAssign={canManage}
            meId={user.id}
            projectStart={project.startDate}
            projectEnd={project.endDate}
          />
          </div>
        )}
        {view === "milestones" && (
          <Milestones
            projectId={id}
            canManage={canManage}
            milestones={project.milestones.map((m) => ({
              id: m.id,
              name: m.name,
              description: m.description,
              dueDate: m.dueDate,
              status: m.status,
              total: m.tasks.length,
              done: m.tasks.filter((t) => t.status === "DONE").length,
            }))}
          />
        )}
        {view === "members" && (
          <Members
            projectId={id}
            ownerId={project.ownerId}
            users={users}
            canManage={canManage}
            botMembers={projectBotMembers}
            botCandidates={projectBotCandidates}
            orcaEnabled={orcaEnabled}
            members={[...project.members]
              .sort((a, b) => (a.role === "owner" ? -1 : b.role === "owner" ? 1 : 0))
              .map((m) => ({
                id: m.id,
                role: m.role,
                user: m.user,
                open: tasks.filter((t) => t.assigneeId === m.user.id && t.status !== "DONE").length,
                done: tasks.filter((t) => t.assigneeId === m.user.id && t.status === "DONE").length,
                hours: logs.filter((l) => l.userId === m.user.id).reduce((s, l) => s + l.hours, 0),
              }))}
          />
        )}
        {view === "overview" && <ProjectOverview tasks={tasks} logs={logs} people={users} taskHref={taskHref} />}
        {view === "base" && <ProjectTaskTable projectId={id} />}
        {view === "orca" && showOrcaTab && orcaSummary && (
          <ProjectOrcaTab
            projectId={id}
            summary={orcaSummary}
            writableSpaces={orcaWritableSpaces}
            convertibleProjects={
              canEdit && orcaSummary.bindings.length > 0
                ? [
                    {
                      projectId: project.id,
                      code: project.code,
                      name: project.name,
                      repos: orcaSummary.bindings.map((b) => ({
                        id: b.repo.id,
                        displayName: b.repo.displayName,
                        targetBranch: b.targetBranch || b.repo.defaultBranch || b.repo.currentBranch || "main",
                        isPrimary: b.isPrimary,
                      })),
                      bots: orcaSummary.bots.map((pb) => ({
                        id: pb.bot.id,
                        name: pb.bot.name,
                        roleTag: pb.bot.roleTag,
                        isPrimary: pb.isPrimary,
                      })),
                    },
                  ]
                : []
            }
            initialSessionId={typeof sp.session === "string" ? sp.session : null}
          />
        )}
      </Page>

      {drawer && (
        <TaskDrawer
          key={drawer.task.id}
          detail={drawer}
          currentUserId={user.id}
          hostProjectId={id}
          focusDeliverableId={typeof sp.deliverable === "string" ? sp.deliverable : null}
        />
      )}
    </>
  );
}
