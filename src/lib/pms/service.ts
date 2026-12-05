import { z } from "zod";
import type { Comment, Milestone, Prisma, Project, Task, TimeLog } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { MILESTONE_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { formatDate, parseDateInput } from "@/lib/format";
import { parseInput, pickProvided } from "@/lib/crm/validate";
import { audit, notify } from "@/lib/services/notify";
import { assertOwnerInScope } from "@/lib/auth/scope-guard";
import { assertEditTasks, assertManageProject } from "@/lib/pms/access";
import { DEFAULT_TASK_TYPES } from "@/lib/pms/utils";
import { nextCode } from "@/lib/sequence";

export type ServiceActor = ScopeSubject & { name: string; permissions: readonly string[] };

const optStr = (max = 500) =>
  z
    .string()
    .trim()
    .max(max, `内容不能超过 ${max} 个字符`)
    .nullish()
    .transform((v) => (v ? v : null));
const optDate = z
  .string()
  .nullish()
  .transform((v) => parseDateInput(v ?? null));

export const TASK_STATUSES = ["TODO", "IN_PROGRESS", "REVIEW", "DONE"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;

export const taskSchema = z.object({
  title: z.string().trim().min(1, "请填写任务标题").max(200, "标题过长"),
  description: optStr(5000),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(PRIORITIES),
  assigneeId: optStr(50),
  startDate: optDate,
  dueDate: optDate,
  estimateHours: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v, ctx) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 10000) {
        ctx.addIssue({ code: "custom", message: "预估工时必须是 0-10000 之间的数字" });
        return z.NEVER;
      }
      return n;
    }),
  milestoneId: optStr(50),
  parentId: optStr(50),
  typeId: optStr(50),
});
export type TaskInput = Partial<z.input<typeof taskSchema>>;

function taskLink(projectId: string, taskId: string) {
  return `/pms/projects/${projectId}?task=${taskId}`;
}

export async function checkTaskRefs(client: DbClient, projectId: string, data: Partial<z.output<typeof taskSchema>>, taskId?: string) {
  if (data.assigneeId) {
    const u = await client.user.findUnique({ where: { id: data.assigneeId } });
    if (!u || !u.active) throw new Error("负责人不存在或已停用");
  }
  if (data.milestoneId) {
    const m = await client.milestone.findUnique({ where: { id: data.milestoneId } });
    if (!m || m.projectId !== projectId) throw new Error("里程碑不属于该项目");
  }
  if (data.typeId) {
    const t = await client.taskType.findUnique({ where: { id: data.typeId } });
    if (!t || t.projectId !== projectId) throw new Error("任务类型不属于该项目");
  }
  if (data.parentId) {
    if (data.parentId === taskId) throw new Error("不能把任务设为自己的父任务");
    const p = await client.task.findUnique({ where: { id: data.parentId } });
    if (!p || p.projectId !== projectId) throw new Error("父任务不属于该项目");
    if (p.parentId) throw new Error("只支持两级任务，不能选择子任务作为父任务");
    if (taskId && (await client.task.count({ where: { parentId: taskId } })) > 0) throw new Error("该任务已有子任务，不能再设为子任务");
  }
}

export async function notifyAssignee(client: DbClient, user: ServiceActor, task: { id: string; projectId: string; title: string }, assigneeId: string | null) {
  if (!assigneeId) return;
  await notify(client, {
    userIds: [assigneeId],
    actorId: user.id,
    type: "task",
    title: `${user.name} 将任务「${task.title}」指派给你`,
    link: taskLink(task.projectId, task.id),
  });
}

export async function createTask(client: DbClient, user: ServiceActor, projectId: string, input: TaskInput): Promise<Task> {
  await assertEditTasks(user, projectId, client);
  const data = parseInput(taskSchema, { ...input, status: input.status ?? "TODO", priority: input.priority ?? "MEDIUM" });
  if (data.startDate && data.dueDate && data.startDate > data.dueDate) throw new Error("截止日期不能早于开始日期");
  const project = await client.project.findUnique({ where: { id: projectId } });
  if (!project) throw new Error("项目不存在");
  await checkTaskRefs(client, projectId, data);
  const agg = await client.task.aggregate({ where: { projectId }, _max: { no: true } });
  const last = await client.task.aggregate({ where: { projectId, status: data.status, parentId: data.parentId }, _max: { sortOrder: true } });
  const t = await client.task.create({
    data: {
      ...data,
      projectId,
      no: (agg._max.no ?? 0) + 1,
      reporterId: user.id,
      sortOrder: (last._max.sortOrder ?? 0) + 1000,
      completedAt: data.status === "DONE" ? new Date() : null,
    },
  });
  await audit(client, { entityType: "task", entityId: t.id, action: "created", detail: "创建了任务", userId: user.id });
  if (data.parentId) {
    await audit(client, { entityType: "task", entityId: data.parentId, action: "subtask", detail: `添加了子任务「${t.title}」`, userId: user.id });
  }
  await notifyAssignee(client, user, t, t.assigneeId);
  return t;
}

export async function updateTask(client: DbClient, user: ServiceActor, taskId: string, input: TaskInput): Promise<{ before: Task; after: Task }> {
  const before = await client.task.findUnique({ where: { id: taskId }, include: { project: true, assignee: true, milestone: true, type: true } });
  if (!before) throw new Error("任务不存在");
  await assertEditTasks(user, before.projectId, client);
  const data = parseInput(taskSchema.partial(), input);
  const patch = pickProvided(data, input);
  const start = patch.startDate !== undefined ? patch.startDate : before.startDate;
  const due = patch.dueDate !== undefined ? patch.dueDate : before.dueDate;
  if (start && due && start > due) throw new Error("截止日期不能早于开始日期");

  await checkTaskRefs(client, before.projectId, patch, taskId);
  const extra: Prisma.TaskUncheckedUpdateInput = {};
  if (patch.status && patch.status !== before.status) {
    extra.completedAt = patch.status === "DONE" ? new Date() : null;
    if (!("sortOrder" in input)) {
      const last = await client.task.aggregate({ where: { projectId: before.projectId, status: patch.status, parentId: before.parentId }, _max: { sortOrder: true } });
      extra.sortOrder = (last._max.sortOrder ?? 0) + 1000;
    }
  }
  const after = await client.task.update({ where: { id: taskId }, data: { ...patch, ...extra } });

  const changes: string[] = [];
  if (patch.title !== undefined && patch.title !== before.title) changes.push(`将标题改为「${patch.title}」`);
  if (patch.description !== undefined && patch.description !== before.description) changes.push("更新了描述");
  if (patch.status && patch.status !== before.status)
    changes.push(`将状态从「${TASK_STATUS[before.status].label}」改为「${TASK_STATUS[patch.status].label}」`);
  if (patch.priority && patch.priority !== before.priority) changes.push(`将优先级改为「${TASK_PRIORITY[patch.priority].label}」`);
  if (patch.assigneeId !== undefined && patch.assigneeId !== before.assigneeId) {
    const u = patch.assigneeId ? await client.user.findUnique({ where: { id: patch.assigneeId } }) : null;
    changes.push(u ? `将任务指派给 ${u.name}` : "取消了指派");
    if (u && u.id !== user.id) await notifyAssignee(client, user, before, u.id);
  }
  if (patch.startDate !== undefined && +(patch.startDate ?? 0) !== +(before.startDate ?? 0))
    changes.push(patch.startDate ? `将开始日期设为 ${formatDate(patch.startDate)}` : "清除了开始日期");
  if (patch.dueDate !== undefined && +(patch.dueDate ?? 0) !== +(before.dueDate ?? 0))
    changes.push(patch.dueDate ? `将截止日期设为 ${formatDate(patch.dueDate)}` : "清除了截止日期");
  if (patch.estimateHours !== undefined && patch.estimateHours !== before.estimateHours)
    changes.push(patch.estimateHours === null ? "清除了预估工时" : `将预估工时设为 ${patch.estimateHours} 小时`);
  if (patch.milestoneId !== undefined && patch.milestoneId !== before.milestoneId) {
    const m = patch.milestoneId ? await client.milestone.findUnique({ where: { id: patch.milestoneId } }) : null;
    changes.push(m ? `关联到里程碑「${m.name}」` : "移出了里程碑");
  }
  if (patch.parentId !== undefined && patch.parentId !== before.parentId) changes.push(patch.parentId ? "设置了父任务" : "移除了父任务");
  if (patch.typeId !== undefined && patch.typeId !== before.typeId) {
    const tt = patch.typeId ? await client.taskType.findUnique({ where: { id: patch.typeId } }) : null;
    changes.push(tt ? `将类型设为「${tt.name}」` : "清除了任务类型");
  }
  for (const detail of changes) await audit(client, { entityType: "task", entityId: taskId, action: "updated", detail, userId: user.id });

  if (patch.status === "DONE" && before.status !== "DONE" && before.reporterId !== user.id) {
    await notify(client, {
      userIds: [before.reporterId],
      actorId: user.id,
      type: "task",
      title: `${user.name} 完成了任务「${before.title}」`,
      link: taskLink(before.projectId, taskId),
    });
  }
  return { before, after };
}

export async function moveTask(client: DbClient, user: ServiceActor, taskId: string, status: (typeof TASK_STATUSES)[number], sortOrder: number): Promise<void> {
  const s = parseInput(z.enum(TASK_STATUSES), status);
  const order = parseInput(z.number().finite(), sortOrder);
  const t = await client.task.findUnique({ where: { id: taskId }, include: { project: true } });
  if (!t) throw new Error("任务不存在");
  await assertEditTasks(user, t.projectId, client);
  await client.task.update({
    where: { id: taskId },
    data: {
      status: s,
      sortOrder: order,
      ...(s !== t.status ? { completedAt: s === "DONE" ? new Date() : null } : {}),
    },
  });
  if (s !== t.status) {
    await audit(client, {
      entityType: "task",
      entityId: taskId,
      action: "updated",
      detail: `将状态从「${TASK_STATUS[t.status].label}」改为「${TASK_STATUS[s].label}」`,
      userId: user.id,
    });
    if (s === "DONE" && t.reporterId !== user.id) {
      await notify(client, {
        userIds: [t.reporterId],
        actorId: user.id,
        type: "task",
        title: `${user.name} 完成了任务「${t.title}」`,
        link: taskLink(t.projectId, taskId),
      });
    }
  }
}

export async function deleteTask(client: DbClient, user: ServiceActor, taskId: string): Promise<{ projectId: string; parentId: string | null }> {
  const t = await client.task.findUnique({ where: { id: taskId }, include: { subtasks: { select: { id: true } } } });
  if (!t) throw new Error("任务不存在");
  await assertEditTasks(user, t.projectId, client);
  const ids = [t.id, ...t.subtasks.map((s) => s.id)];
  await client.comment.deleteMany({ where: { targetType: "task", targetId: { in: ids } } });
  await client.task.delete({ where: { id: taskId } });
  if (t.parentId) await audit(client, { entityType: "task", entityId: t.parentId, action: "subtask", detail: `删除了子任务「${t.title}」`, userId: user.id });
  await audit(client, { entityType: "project", entityId: t.projectId, action: "task_deleted", detail: t.title, userId: user.id });
  return { projectId: t.projectId, parentId: t.parentId };
}

export async function addTaskComment(client: DbClient, user: ServiceActor, taskId: string, content: string): Promise<Comment> {
  const text = parseInput(z.string().trim().min(1, "请输入评论内容").max(5000, "评论过长"), content);
  const t = await client.task.findUnique({ where: { id: taskId }, include: { project: { include: { members: { include: { user: true } } } } } });
  if (!t) throw new Error("任务不存在");
  await assertEditTasks(user, t.projectId, client);
  const candidates = await client.user.findMany({ where: { active: true, isBot: false }, select: { id: true, name: true } });
  const mentioned = candidates.filter((u) => text.includes(`@${u.name}`)).map((u) => u.id);
  const comment = await client.comment.create({ data: { targetType: "task", targetId: taskId, authorId: user.id, content: text } });
  const link = taskLink(t.projectId, t.id);
  await notify(client, {
    userIds: mentioned,
    actorId: user.id,
    type: "mention",
    title: `${user.name} 在任务「${t.title}」中提到了你`,
    body: text.slice(0, 200),
    link,
  });
  await notify(client, {
    userIds: [t.assigneeId, t.reporterId].filter((id) => id && !mentioned.includes(id)),
    actorId: user.id,
    type: "comment",
    title: `${user.name} 评论了任务「${t.title}」`,
    body: text.slice(0, 200),
    link,
  });
  return comment;
}

export async function deleteTaskComment(client: DbClient, user: ServiceActor, commentId: string): Promise<void> {
  const c = await client.comment.findUnique({ where: { id: commentId } });
  if (!c || c.targetType !== "task") throw new Error("评论不存在");
  if (c.authorId !== user.id) {
    const t = await client.task.findUnique({ where: { id: c.targetId } });
    if (!t) throw new Error("任务不存在");
    await assertManageProject(user, t.projectId, client);
  }
  await client.comment.delete({ where: { id: commentId } });
}

// ── 项目（新建）：项目页与 AI 动作共用 ──

export const PROJECT_STATUSES = ["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"] as const;

export const projectFields = z.object({
  name: z.string().trim().min(1, "请填写项目名称").max(100, "项目名称过长"),
  description: optStr(2000),
  icon: z.string().trim().min(1).max(8).default("🚀"),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确").default("#2383e2"),
  status: z.enum(PROJECT_STATUSES).default("PLANNING"),
  ownerId: z.string().min(1, "请选择项目负责人"),
  customerId: optStr(50),
  startDate: optDate,
  endDate: optDate,
  budget: z.coerce.number({ error: "预算必须是数字" }).min(0, "预算不能为负数").default(0),
  visibility: z.enum(["PRIVATE", "PUBLIC"]).default("PRIVATE"),
});
// 带 refine 的 schema 不能再 .partial()，因此更新时用 projectFields.partial() 并手动校验日期
export const projectSchema = projectFields.refine((v) => !v.startDate || !v.endDate || v.startDate <= v.endDate, "结束日期不能早于开始日期");

export type ProjectInput = z.input<typeof projectSchema> & { memberIds?: string[]; createDoc?: boolean };

/** 新建项目（调用方校验 pms:write 并放在事务中）：负责人须在数据范围内，带默认任务类型与成员，可选同时建项目文档空间 */
export async function createProject(client: DbClient, user: ServiceActor, input: ProjectInput): Promise<Project> {
  const data = parseInput(projectSchema, input);
  await assertOwnerInScope(client, user, "pms", data.ownerId);
  const memberIds = [...new Set((input.memberIds ?? []).filter((id) => id && id !== data.ownerId))];
  if (memberIds.length && (await client.user.count({ where: { id: { in: memberIds }, active: true } })) !== memberIds.length) throw new Error("有成员不存在或已停用");
  const code = await nextCode(client, "PRJ", 3);
  const p = await client.project.create({
    data: {
      ...data,
      code,
      taskTypesReady: true,
      taskTypes: { create: DEFAULT_TASK_TYPES.map((t, i) => ({ name: t.name, color: t.color, sortOrder: i })) },
      members: { create: [{ userId: data.ownerId, role: "owner" }, ...memberIds.map((userId) => ({ userId, role: "member" }))] },
    },
  });
  if (input.createDoc) await (await import("@/lib/pms/space")).createProjectSpace(client as Tx, p, { actorId: user.id, createOverview: true });
  await audit(client, { entityType: "project", entityId: p.id, action: "created", detail: p.name, userId: user.id });
  await notify(client, { userIds: [data.ownerId, ...memberIds], actorId: user.id, type: "task", title: `${user.name} 邀请你加入项目「${p.name}」`, link: `/pms/projects/${p.id}` });
  return p;
}

// ── 里程碑 ──

export const milestoneSchema = z.object({
  name: z.string().trim().min(1, "请填写里程碑名称").max(100),
  description: optStr(1000),
  dueDate: optDate,
  status: z.enum(["OPEN", "DONE"]).optional(),
});
export type MilestoneInput = z.input<typeof milestoneSchema>;

/** 新建里程碑：项目负责人或项目管理员 */
export async function createMilestone(client: DbClient, user: ServiceActor, projectId: string, input: MilestoneInput): Promise<Milestone> {
  await assertManageProject(user, projectId, client);
  const data = parseInput(milestoneSchema, input);
  const m = await client.milestone.create({ data: { ...data, projectId } });
  await audit(client, { entityType: "project", entityId: projectId, action: "milestone", detail: `新建里程碑「${m.name}」`, userId: user.id });
  return m;
}

/** 修改里程碑（只改传入的字段）：项目负责人或项目管理员；状态变化写项目动态 */
export async function updateMilestone(client: DbClient, user: ServiceActor, id: string, input: Partial<MilestoneInput>): Promise<{ before: Milestone; after: Milestone }> {
  const before = await client.milestone.findUnique({ where: { id } });
  if (!before) throw new Error("里程碑不存在");
  await assertManageProject(user, before.projectId, client);
  const data = parseInput(milestoneSchema.partial(), input);
  const patch = pickProvided(data, input);
  const after = await client.milestone.update({ where: { id }, data: patch });
  if (patch.status && patch.status !== before.status) {
    await audit(client, { entityType: "project", entityId: before.projectId, action: "milestone", detail: `里程碑「${before.name}」${MILESTONE_STATUS[patch.status].label}`, userId: user.id });
  }
  return { before, after };
}

// ── 工时 ──

export const timeLogSchema = z.object({
  hours: z.coerce.number({ error: "请输入工时" }).positive("工时必须大于 0").max(24, "单次登记不能超过 24 小时"),
  date: z
    .string()
    .nullish()
    .transform((v) => parseDateInput(v ?? null) ?? new Date()),
  note: optStr(500),
});
export type TimeLogInput = z.input<typeof timeLogSchema>;

/** 登记工时：项目成员（只读成员除外）在任务上登记本人工时 */
export async function addTimeLog(client: DbClient, user: ServiceActor, taskId: string, input: TimeLogInput): Promise<TimeLog> {
  const t = await client.task.findUnique({ where: { id: taskId } });
  if (!t) throw new Error("任务不存在");
  await assertEditTasks(user, t.projectId, client);
  const data = parseInput(timeLogSchema, input);
  const log = await client.timeLog.create({ data: { ...data, taskId, userId: user.id } });
  await audit(client, { entityType: "task", entityId: taskId, action: "timelog", detail: `登记了 ${data.hours} 小时工时`, userId: user.id });
  return log;
}

/** 删除工时记录：本人登记的，或项目负责人 / 管理员 */
export async function deleteTimeLog(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  const log = await client.timeLog.findUnique({ where: { id }, include: { task: true } });
  if (!log) throw new Error("工时记录不存在");
  if (log.userId !== user.id) await assertManageProject(user, log.task.projectId, client);
  await client.timeLog.delete({ where: { id } });
}
