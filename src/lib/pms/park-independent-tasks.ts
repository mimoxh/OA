/**
 * 把独立任务（projectId 为空）挂回创建人的「个人待办」项目。
 * 只在回滚到不支持独立任务的旧版本之前使用：旧版本假定每个任务都属于某个项目，遇到独立任务会出错。
 * 可重复执行：只处理当前仍没有项目的任务，已经挂回去的不会再动。
 * 不依赖 next/*，由 scripts/pms/park-independent-tasks.ts 与测试调用；需要整体成败一致时请传入事务客户端。
 */
import type { DbClient } from "@/lib/db";
import { ensurePersonalTodoProject, findPersonalTodoProject } from "@/lib/pms/personal";

export interface ParkOptions {
  /** 只统计、不写库（也不会新建「个人待办」项目） */
  dryRun?: boolean;
}

export interface ParkResult {
  /** 挂回项目的任务数 */
  parked: number;
  /** 新建的「个人待办」项目数（dryRun 时为将要新建的数量） */
  projectsCreated: number;
  /**
   * 挂回后只有创建人能看到的任务 id：旧版本的「个人待办」项目仅本人可见，
   * 这些任务原本还对负责人、协作人或来源会话成员可见。为了不泄露创建人的其他待办，不会把这些人加进项目。
   */
  narrowedTaskIds: string[];
  /** 因所属项目不同而被清空的任务类型 / 里程碑数量 */
  clearedRefs: number;
}

type Target = { projectId: string } | { ownerId: string };

const CHUNK = 500;

export async function parkIndependentTasks(client: DbClient, opts: ParkOptions = {}): Promise<ParkResult> {
  const result: ParkResult = { parked: 0, projectsCreated: 0, narrowedTaskIds: [], clearedRefs: 0 };
  const tasks = await client.task.findMany({
    where: { projectId: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      reporterId: true,
      assigneeId: true,
      parentId: true,
      typeId: true,
      milestoneId: true,
      sourceConversationId: true,
      sourceVisible: true,
      updatedAt: true,
      collaborators: { select: { userId: true } },
    },
  });
  if (!tasks.length) return result;

  const byId = new Map(tasks.map((t) => [t.id, t]));
  // 父任务在某个项目里的子任务跟随父任务，保证父子任务始终在同一个项目
  const outsideParentIds = [...new Set(tasks.flatMap((t) => (t.parentId && !byId.has(t.parentId) ? [t.parentId] : [])))];
  const parentProject = new Map<string, string>();
  for (let i = 0; i < outsideParentIds.length; i += CHUNK) {
    const parents = await client.task.findMany({ where: { id: { in: outsideParentIds.slice(i, i + CHUNK) } }, select: { id: true, projectId: true } });
    for (const p of parents) if (p.projectId) parentProject.set(p.id, p.projectId);
  }

  const targetOf = (task: (typeof tasks)[number]): Target => {
    const seen = new Set<string>();
    let cur = task;
    while (cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = byId.get(cur.parentId);
      if (!parent) {
        const projectId = parentProject.get(cur.parentId);
        return projectId ? { projectId } : { ownerId: cur.reporterId };
      }
      cur = parent;
    }
    return { ownerId: cur.reporterId };
  };

  const groups = new Map<string, { target: Target; tasks: typeof tasks }>();
  for (const t of tasks) {
    const target = targetOf(t);
    const key = "projectId" in target ? `p:${target.projectId}` : `u:${target.ownerId}`;
    const group = groups.get(key) ?? { target, tasks: [] };
    group.tasks.push(t);
    groups.set(key, group);
  }

  for (const { target, tasks: items } of groups.values()) {
    let projectId: string | null;
    if ("projectId" in target) {
      projectId = target.projectId;
    } else if (opts.dryRun) {
      projectId = (await findPersonalTodoProject(client, target.ownerId))?.id ?? null;
      if (!projectId) result.projectsCreated += 1;
    } else {
      const project = await ensurePersonalTodoProject(client, target.ownerId);
      projectId = project.id;
      if (project.created) result.projectsCreated += 1;
    }

    const [agg, types, milestones] = projectId
      ? await Promise.all([
          client.task.aggregate({ where: { projectId }, _max: { no: true } }),
          client.taskType.findMany({ where: { projectId }, select: { id: true } }),
          client.milestone.findMany({ where: { projectId }, select: { id: true } }),
        ])
      : [{ _max: { no: null } }, [], []];
    const typeIds = new Set(types.map((t) => t.id));
    const milestoneIds = new Set(milestones.map((m) => m.id));
    let no = agg._max.no ?? 0;

    for (const t of items) {
      no += 1;
      const typeId = t.typeId && typeIds.has(t.typeId) ? t.typeId : null;
      const milestoneId = t.milestoneId && milestoneIds.has(t.milestoneId) ? t.milestoneId : null;
      if (t.typeId && !typeId) result.clearedRefs += 1;
      if (t.milestoneId && !milestoneId) result.clearedRefs += 1;
      if ("ownerId" in target) {
        const owner = target.ownerId;
        const shared =
          t.reporterId !== owner ||
          (t.assigneeId !== null && t.assigneeId !== owner) ||
          t.collaborators.some((c) => c.userId !== owner) ||
          (t.sourceConversationId !== null && t.sourceVisible);
        if (shared) result.narrowedTaskIds.push(t.id);
      }
      result.parked += 1;
      if (opts.dryRun || !projectId) continue;
      // 挂回项目不算一次编辑，保留原来的更新时间
      await client.task.update({ where: { id: t.id }, data: { projectId, no, typeId, milestoneId, updatedAt: t.updatedAt } });
    }
  }
  return result;
}
