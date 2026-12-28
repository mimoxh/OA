import type { ProjectStatus, TaskStatus } from "@/generated/prisma/enums";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { hasPermission } from "@/lib/permissions";
import { getTaskHref } from "./links";
import { taskVisibleWhere } from "./task-access";
import { taskCode } from "./task-project";

const PROJECT_LIMIT = 8;
const TASK_LIMIT = 12;

export type ContactCollab = {
  projects: { id: string; code: string; name: string; status: ProjectStatus; href: string }[];
  projectTotal: number;
  tasks: { id: string; code: string; title: string; status: TaskStatus; dueDate: string | null; projectName: string | null; href: string }[];
  taskTotal: number;
};

/**
 * 通讯录资料面板的「共同项目与在办任务」（只读）。
 * 一切以查看者的权限为准：项目要双方都参与且在查看者的项目范围内；任务是对方负责或协作、还没完成、且查看者本来就能看到的。
 * 数量也只数看得见的，所以不会透露「还有几个你没权限的」。没有项目权限、项目应用停用、对方是机器人或已停用时返回 null。
 */
export async function loadContactCollab(
  client: DbClient,
  viewer: ScopeSubject & { permissions: string[] },
  targetId: string,
): Promise<ContactCollab | null> {
  if (!hasPermission(viewer.permissions, "pms:view") || !(await getEnabledAppKeys(client)).has("pms")) return null;
  if (!(await client.user.count({ where: { id: targetId, active: true, isBot: false } }))) return null;

  const participates = (userId: string) => ({ OR: [{ ownerId: userId }, { members: { some: { userId } } }] });
  const [projectScope, taskScope] = await Promise.all([projectScopeWhere(client, viewer), taskVisibleWhere(client, viewer)]);
  const projectWhere = { AND: [projectScope, participates(viewer.id), participates(targetId)] };
  const taskWhere = {
    AND: [
      taskScope,
      { status: { in: ["TODO", "IN_PROGRESS", "REVIEW"] satisfies TaskStatus[] } },
      { OR: [{ assigneeId: targetId }, { collaborators: { some: { userId: targetId } } }] },
    ],
  };
  const [projects, projectTotal, tasks, taskTotal] = await Promise.all([
    client.project.findMany({ where: projectWhere, select: { id: true, code: true, name: true, status: true }, orderBy: { updatedAt: "desc" }, take: PROJECT_LIMIT }),
    client.project.count({ where: projectWhere }),
    client.task.findMany({
      where: taskWhere,
      select: { id: true, no: true, title: true, status: true, dueDate: true, projectId: true, project: { select: { code: true, name: true } } },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { updatedAt: "desc" }],
      take: TASK_LIMIT,
    }),
    client.task.count({ where: taskWhere }),
  ]);
  return {
    projects: projects.map((p) => ({ ...p, href: `/pms/projects/${p.id}` })),
    projectTotal,
    tasks: tasks.map((t) => ({
      id: t.id,
      code: taskCode(t),
      title: t.title,
      status: t.status,
      dueDate: t.dueDate?.toISOString() ?? null,
      projectName: t.project?.name ?? null,
      href: getTaskHref(t),
    })),
    taskTotal,
  };
}
