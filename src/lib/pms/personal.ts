import type { DbClient } from "@/lib/db";
import { nextTaskNo } from "@/lib/pms/task-no";
import { DEFAULT_TASK_TYPES } from "@/lib/pms/utils";

export const PERSONAL_TODO_PROJECT_NAME = "个人待办";
export const PERSONAL_TODO_CODE_PREFIX = "TODO-";
export const personalTodoCode = (userId: string) => `${PERSONAL_TODO_CODE_PREFIX}${userId}`;

export function isPersonalTodoProject(p: { code: string; ownerId: string }): boolean {
  return p.code === personalTodoCode(p.ownerId);
}

export async function findPersonalTodoProject(client: DbClient, userId: string): Promise<{ id: string; name: string } | null> {
  return client.project.findUnique({ where: { code: personalTodoCode(userId) }, select: { id: true, name: true } });
}

function isUniqueViolation(e: unknown) {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

/** 懒创建 / 复用当前用户的「个人待办」私有项目 */
export async function ensurePersonalTodoProject(client: DbClient, userId: string): Promise<{ id: string; name: string; created: boolean }> {
  const existing = await findPersonalTodoProject(client, userId);
  if (existing) return { ...existing, created: false };
  try {
    const project = await client.project.create({
      data: {
        code: personalTodoCode(userId),
        name: PERSONAL_TODO_PROJECT_NAME,
        description: "AI 助手创建的无项目待办，仅你自己可见",
        icon: "📝",
        visibility: "PRIVATE",
        status: "ACTIVE",
        ownerId: userId,
        taskTypesReady: true,
        taskTypes: { create: DEFAULT_TASK_TYPES.map((t, i) => ({ name: t.name, color: t.color, sortOrder: i })) },
        members: { create: { userId, role: "owner" } },
      },
      select: { id: true, name: true },
    });
    return { ...project, created: true };
  } catch (e) {
    // 并发创建时唯一 code 只会有一个成功，失败者重读同一个项目
    if (!isUniqueViolation(e)) throw e;
    const project = await client.project.findUniqueOrThrow({ where: { code: personalTodoCode(userId) }, select: { id: true, name: true } });
    return { ...project, created: false };
  }
}

/**
 * 把遗留的「个人待办」项目（TODO-<userId>）里的任务迁移为独立任务：id、父子关系、评论、工时、状态不变，
 * 重新按独立任务序列编号，清空项目内的类型 / 里程碑引用，updatedAt 保持原值。
 * 迁移后空项目（无文档空间）删除；带了文档空间的项目保留（仍被项目数据范围隐藏）。幂等，可在事务中执行。
 */
export async function migrateLegacyPersonalTodoProjects(client: DbClient): Promise<{ projects: number; tasks: number; removedProjects: number }> {
  const result = { projects: 0, tasks: 0, removedProjects: 0 };
  const rows = await client.project.findMany({
    where: { code: { startsWith: PERSONAL_TODO_CODE_PREFIX } },
    select: { id: true, code: true, ownerId: true, spaceId: true, documentId: true },
  });
  for (const project of rows.filter((p) => p.code === personalTodoCode(p.ownerId))) {
    const tasks = await client.task.findMany({
      where: { projectId: project.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, updatedAt: true },
    });
    let migrated = 0;
    for (const t of tasks) {
      const no = await nextTaskNo(client, null);
      const n = await client.task.updateMany({ where: { id: t.id, projectId: project.id }, data: { projectId: null, no, typeId: null, milestoneId: null, updatedAt: t.updatedAt } });
      migrated += n.count;
    }
    const left = await client.task.count({ where: { projectId: project.id } });
    let removed = false;
    if (!left && project.spaceId === null && project.documentId === null) {
      await client.project.delete({ where: { id: project.id } });
      removed = true;
      result.removedProjects += 1;
    }
    if (migrated || removed) {
      result.projects += 1;
      result.tasks += migrated;
    }
  }
  return result;
}
