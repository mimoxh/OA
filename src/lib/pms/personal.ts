import type { DbClient } from "@/lib/db";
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
