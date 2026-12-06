/**
 * 项目与任务域动作：查询任务 / 项目，创建、更新、评论任务（业务规则与审计复用 @/lib/pms/service）。
 * 动态判级：落入本人私有「个人待办」且指派本人的单条待办、修改本人负责任务的非跨人字段、本人参与项目中的评论为 L1；
 * 团队项目 / 指派他人 / 批量创建 / 修改他人任务为 L2。
 */
import { startOfDay } from "date-fns";
import { z } from "zod";
import type { Prisma, Task } from "@/generated/prisma/client";
import { customerScopeWhere, projectScopeWhere } from "@/lib/auth/data-scope";
import { canEditProjectTasks, canManageProject, canViewProject } from "@/lib/pms/access";
import { getTaskHref } from "@/lib/pms/links";
import * as pms from "@/lib/pms/service";
import { isProjectTask } from "@/lib/pms/task-project";
import { ensurePersonalTodoProject, findPersonalTodoProject, isPersonalTodoProject, PERSONAL_TODO_PROJECT_NAME } from "@/lib/pms/personal";
import { MILESTONE_STATUS, PROJECT_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { defineReadAction, defineWriteAction, type DiffRow, type TaskSnapshot } from "../types";
import { actorOf, allowed, asDenied, clip, dateInput, dateText, inChat, iso, limitField, limitOf, names, pickOne, requireAccess, resolveUser, ToolDenied } from "./common";
import type { ActionContext } from "../types";

const STATUSES = pms.TASK_STATUSES;
const PRIORITIES = pms.PRIORITIES;
const PROJECT_STATUSES = ["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"] as const;

const taskHref = (projectId: string, taskId: string) => getTaskHref({ id: taskId, projectId });
const canView = (ctx: ActionContext) => allowed(ctx, "pms:view", "pms");
const need = (ctx: ActionContext) => requireAccess(ctx, "pms:view", "pms", "项目管理");

async function findProject(ctx: ActionContext, q: string) {
  const scope = await projectScopeWhere(ctx.client, ctx.user);
  const rows = await ctx.client.project.findMany({
    where: { AND: [scope, { OR: [{ id: q }, { code: q }, { name: { contains: q } }] }] },
    take: 8,
    select: { id: true, code: true, name: true, ownerId: true },
  });
  const hint = async () => {
    const list = await ctx.client.project.findMany({ where: { AND: [scope, { status: { in: ["PLANNING", "ACTIVE"] } }] }, orderBy: { updatedAt: "desc" }, take: 10, select: { name: true } });
    return `可选项目：${names(list.map((p) => p.name))}`;
  };
  if (!rows.length) throw new ToolDenied(`没有找到你可见的项目「${q}」。${await hint()}`);
  return pickOne(rows, q, "项目");
}

/** 任务引用：任务 id，或「项目编号-序号」（如 P-A-12） */
async function findTask(ctx: ActionContext, ref: string) {
  const q = ref.trim();
  const include = { project: { select: { id: true, code: true, name: true, ownerId: true } }, assignee: { select: { id: true, name: true } }, milestone: { select: { id: true, name: true } } } as const;
  let task = q ? await ctx.client.task.findUnique({ where: { id: q }, include }) : null;
  const m = !task ? /^(.+)-(\d+)$/.exec(q) : null;
  if (m) task = await ctx.client.task.findFirst({ where: { project: { code: m[1] }, no: Number(m[2]) }, include });
  // 不存在、独立任务（不属于任何项目）与无权查看返回同一结果，避免探测
  if (!task || !isProjectTask(task) || !(await canViewProject(ctx.user, task.projectId, ctx.client))) throw new ToolDenied("任务不存在或当前用户无权查看");
  return task;
}

async function requireEdit(ctx: ActionContext, projectId: string, projectName: string) {
  if (!(await canEditProjectTasks(ctx.user, projectId, ctx.client))) throw new ToolDenied(`只有项目「${projectName}」的成员可以编辑任务`);
}

/** 是否本人参与的项目（负责人或非只读成员） */
async function isOwnProject(ctx: ActionContext, project: { id: string; ownerId: string }) {
  if (project.ownerId === ctx.user.id) return true;
  const m = await ctx.client.projectMember.findUnique({ where: { projectId_userId: { projectId: project.id, userId: ctx.user.id } }, select: { role: true } });
  return !!m && m.role !== "viewer";
}

function snapshot(t: Pick<Task, "title" | "description" | "status" | "priority" | "assigneeId" | "startDate" | "dueDate" | "milestoneId">, keys: (keyof TaskSnapshot)[]): TaskSnapshot {
  const full: Required<TaskSnapshot> = {
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assigneeId,
    startDate: iso(t.startDate),
    dueDate: iso(t.dueDate),
    milestoneId: t.milestoneId,
  };
  return Object.fromEntries(keys.map((k) => [k, full[k]])) as TaskSnapshot;
}

/** 当前任务的这些字段是否仍等于快照（撤销 / 延迟确认前防止覆盖他人后续修改） */
export function taskMatches(t: Parameters<typeof snapshot>[0], snap: TaskSnapshot): boolean {
  const now = snapshot(t, Object.keys(snap) as (keyof TaskSnapshot)[]);
  return (Object.keys(snap) as (keyof TaskSnapshot)[]).every((k) => (now[k] ?? null) === (snap[k] ?? null));
}

const statusLabel = (s: string) => TASK_STATUS[s as keyof typeof TASK_STATUS]?.label ?? s;
const priorityLabel = (s: string) => TASK_PRIORITY[s as keyof typeof TASK_PRIORITY]?.label ?? s;

// ── 查询 ──

const listTasks = defineReadAction({
  name: "pms_list_tasks",
  access: "read",
  schema: z
    .object({
      project: z.string().max(100).optional().describe("项目名称 / 编号 / id；不填为所有可见项目"),
      assignee: z.string().max(100).optional().describe("负责人姓名，「我」为自己；不填且没有其他条件时默认查我的待办"),
      status: z.enum(STATUSES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      overdue: z.boolean().optional().describe("true 只看已逾期未完成的任务"),
      includeDone: z.boolean().optional().describe("是否包含已完成任务，默认不包含"),
      keyword: z.string().max(100).optional().describe("按任务标题过滤"),
      limit: limitField(20),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    need(ctx);
    const now = ctx.now ?? new Date();
    const and: Prisma.TaskWhereInput[] = [{ project: await projectScopeWhere(ctx.client, ctx.user) }];
    if (input.project) and.push({ projectId: (await findProject(ctx, input.project.trim())).id });
    if (input.assignee) and.push({ assigneeId: (await resolveUser(ctx, input.assignee, "负责人")).id });
    else if (!input.project && !input.keyword) and.push({ assigneeId: ctx.user.id });
    if (input.status) and.push({ status: input.status });
    else if (!input.includeDone) and.push({ status: { not: "DONE" } });
    if (input.priority) and.push({ priority: input.priority });
    if (input.overdue) and.push({ dueDate: { lt: startOfDay(now) }, status: { not: "DONE" } });
    if (input.keyword) and.push({ title: { contains: input.keyword.trim() } });
    const where = { AND: and };
    const [count, rows] = await Promise.all([
      ctx.client.task.count({ where }),
      ctx.client.task.findMany({
        where,
        orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
        take: limitOf(input.limit, 20),
        select: {
          id: true,
          no: true,
          title: true,
          status: true,
          priority: true,
          dueDate: true,
          parentId: true,
          projectId: true,
          project: { select: { code: true, name: true, ownerId: true } },
          assignee: { select: { name: true } },
        },
      }),
    ]);
    return {
      count,
      items: rows.filter(isProjectTask).map((t) => ({
        id: t.id,
        ref: `${t.project.code}-${t.no}`,
        title: t.title,
        status: t.status,
        statusLabel: statusLabel(t.status),
        priority: t.priority,
        dueDate: dateText(t.dueDate),
        overdue: !!t.dueDate && t.dueDate < startOfDay(now) && t.status !== "DONE",
        assignee: t.assignee?.name ?? null,
        project: isPersonalTodoProject({ code: t.project.code, ownerId: t.project.ownerId }) ? PERSONAL_TODO_PROJECT_NAME : t.project.name,
        isSubtask: !!t.parentId,
        href: taskHref(t.projectId, t.id),
      })),
    };
  },
});

const projectDetail = defineReadAction({
  name: "pms_get_project_detail",
  access: "read",
  schema: z
    .object({
      project: z.string().max(100).optional().describe("项目名称 / 编号 / id：返回单个项目的成员、里程碑与任务统计；不填则列出项目"),
      keyword: z.string().max(100).optional().describe("列出项目时按名称或编号过滤"),
      status: z.enum(PROJECT_STATUSES).optional(),
      limit: limitField(10),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    need(ctx);
    const { client } = ctx;
    if (input.project) {
      const hit = await findProject(ctx, input.project.trim());
      const p = await client.project.findUniqueOrThrow({
        where: { id: hit.id },
        include: {
          owner: { select: { name: true } },
          members: { include: { user: { select: { name: true } } } },
          milestones: { orderBy: { dueDate: "asc" }, select: { id: true, name: true, status: true, dueDate: true } },
        },
      });
      const now = ctx.now ?? new Date();
      const [byStatus, overdue] = await Promise.all([
        client.task.groupBy({ by: ["status"], where: { projectId: p.id }, _count: { _all: true } }),
        client.task.count({ where: { projectId: p.id, status: { not: "DONE" }, dueDate: { lt: startOfDay(now) } } }),
      ]);
      return {
        id: p.id,
        code: p.code,
        name: isPersonalTodoProject(p) ? PERSONAL_TODO_PROJECT_NAME : p.name,
        personal: isPersonalTodoProject(p),
        status: p.status,
        statusLabel: PROJECT_STATUS[p.status]?.label ?? p.status,
        description: p.description,
        owner: p.owner.name,
        visibility: p.visibility,
        startDate: dateText(p.startDate),
        endDate: dateText(p.endDate),
        members: p.members.map((m) => ({ name: m.user.name, role: m.role })),
        milestones: p.milestones.map((m) => ({ id: m.id, name: m.name, status: m.status, dueDate: dateText(m.dueDate) })),
        taskStats: Object.fromEntries(STATUSES.map((s) => [s, byStatus.find((b) => b.status === s)?._count._all ?? 0])),
        overdueTasks: overdue,
        href: `/pms/projects/${p.id}`,
      };
    }
    const and: Prisma.ProjectWhereInput[] = [await projectScopeWhere(client, ctx.user)];
    if (input.keyword) and.push({ OR: [{ name: { contains: input.keyword.trim() } }, { code: { contains: input.keyword.trim() } }] });
    if (input.status) and.push({ status: input.status });
    const where = { AND: and };
    const [count, rows] = await Promise.all([
      client.project.count({ where }),
      client.project.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        take: limitOf(input.limit),
        select: { id: true, code: true, name: true, status: true, endDate: true, ownerId: true, owner: { select: { name: true } }, _count: { select: { tasks: true } } },
      }),
    ]);
    return {
      count,
      items: rows.map((p) => ({
        id: p.id,
        code: p.code,
        name: isPersonalTodoProject(p) ? PERSONAL_TODO_PROJECT_NAME : p.name,
        status: p.status,
        owner: p.owner.name,
        endDate: dateText(p.endDate),
        taskCount: p._count.tasks,
        href: `/pms/projects/${p.id}`,
      })),
    };
  },
});

// ── 创建任务 ──

const subtaskSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(5000).optional(),
    priority: z.enum(PRIORITIES).optional(),
    dueDate: z.string().max(10).optional().describe("YYYY-MM-DD"),
    assignee: z.string().max(100).optional().describe("负责人姓名；不填为自己"),
  })
  .strict();

type NewTask = { title: string; description: string | null; priority: (typeof PRIORITIES)[number]; dueDate: string | null; startDate: string | null; assigneeId: string; assigneeName: string };
type CreatePayload = {
  projectId: string | null;
  personal: boolean;
  projectName: string;
  parentId: string | null;
  parentTitle: string | null;
  milestoneId: string | null;
  milestoneName: string | null;
  main: NewTask;
  subtasks: NewTask[];
};

const createTask = defineWriteAction({
  name: "pms_create_task",
  access: "write",
  schema: z
    .object({
      title: z.string().trim().min(1).max(200).describe("任务标题"),
      project: z.string().max(100).optional().describe("项目名称 / 编号 / id；不填则放入你的私有「个人待办」"),
      description: z.string().max(5000).optional(),
      priority: z.enum(PRIORITIES).optional().describe("默认 MEDIUM"),
      dueDate: z.string().max(10).optional().describe("截止日期 YYYY-MM-DD"),
      startDate: z.string().max(10).optional().describe("开始日期 YYYY-MM-DD"),
      assignee: z.string().max(100).optional().describe("负责人姓名；不填为自己"),
      milestone: z.string().max(100).optional().describe("里程碑名称或 id（须属于该项目）"),
      parentId: z.string().max(100).optional().describe("父任务 id 或「项目编号-序号」：创建为该任务的子任务"),
      subtasks: z.array(subtaskSchema).max(20).optional().describe("一次拆解的子任务（批量创建，需用户确认）"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const { client, user } = ctx;
    let project: { id: string; name: string; ownerId: string; code: string } | null = null;
    let parent: { id: string; title: string } | null = null;
    if (input.parentId) {
      const t = await findTask(ctx, input.parentId);
      if (t.parentId) throw new ToolDenied("只支持两级任务，不能在子任务下再建子任务");
      parent = { id: t.id, title: t.title };
      project = t.project;
      if (input.project) {
        const p = await findProject(ctx, input.project.trim());
        if (p.id !== t.projectId) throw new ToolDenied("父任务不属于指定的项目");
      }
    } else if (input.project) {
      project = await findProject(ctx, input.project.trim());
    }
    const personal = !project || isPersonalTodoProject(project);
    if (project && !personal) await requireEdit(ctx, project.id, project.name);
    if (!project) {
      const existing = await findPersonalTodoProject(client, user.id);
      project = existing ? { ...existing, ownerId: user.id, code: "" } : null;
    }
    const toTask = async (t: { title: string; description?: string; priority?: (typeof PRIORITIES)[number]; dueDate?: string; startDate?: string; assignee?: string }): Promise<NewTask> => {
      const who = t.assignee ? await resolveUser(ctx, t.assignee, "负责人") : { id: user.id, name: user.name };
      if (personal && who.id !== user.id) throw new ToolDenied(`「${PERSONAL_TODO_PROJECT_NAME}」只对你自己可见，只能指派给自己；指派他人请指定团队项目`);
      const dueDate = dateInput(t.dueDate, "截止日期") ?? null;
      const startDate = dateInput(t.startDate, "开始日期") ?? null;
      if (dueDate && startDate && startDate > dueDate) throw new ToolDenied("截止日期不能早于开始日期");
      return { title: t.title.trim(), description: t.description?.trim() || null, priority: t.priority ?? "MEDIUM", dueDate, startDate, assigneeId: who.id, assigneeName: who.name };
    };
    const main = await toTask(input);
    const subtasks = [];
    for (const s of input.subtasks ?? []) subtasks.push(await toTask(s));
    let milestone: { id: string; name: string } | null = null;
    if (input.milestone) {
      if (!project) throw new ToolDenied("「个人待办」没有里程碑");
      const q = input.milestone.trim();
      const rows = await client.milestone.findMany({ where: { projectId: project.id, OR: [{ id: q }, { name: { contains: q } }] }, take: 6, select: { id: true, name: true } });
      milestone = pickOne(rows, q, "里程碑");
    }
    const payload: CreatePayload = {
      projectId: personal ? null : project!.id,
      personal,
      projectName: personal ? PERSONAL_TODO_PROJECT_NAME : project!.name,
      parentId: parent?.id ?? null,
      parentTitle: parent?.title ?? null,
      milestoneId: milestone?.id ?? null,
      milestoneName: milestone?.name ?? null,
      main,
      subtasks,
    };
    const risk = personal && !subtasks.length && main.assigneeId === user.id ? "L1" : "L2";
    return {
      risk,
      payload,
      preview: {
        title: main.title,
        summary: main.description,
        fields: [
          { label: "项目", value: payload.projectName + (personal ? "（仅自己可见）" : "") },
          { label: "负责人", value: main.assigneeName },
          { label: "优先级", value: priorityLabel(main.priority) },
          ...(main.dueDate ? [{ label: "截止日期", value: main.dueDate }] : []),
          ...(milestone ? [{ label: "里程碑", value: milestone.name }] : []),
          ...(parent ? [{ label: "父任务", value: parent.title }] : []),
          ...(subtasks.length ? [{ label: "子任务", value: `${subtasks.length} 条：${subtasks.map((s) => s.title).join("、")}` }] : []),
        ],
        confirmLabel: subtasks.length ? `确认创建 ${subtasks.length + 1} 个任务` : "确认创建",
      },
      context: { entityType: "project", entityId: payload.projectId },
    };
  },
  async execute(ctx, p) {
    const actor = actorOf(ctx);
    const projectId = p.personal ? (await ensurePersonalTodoProject(ctx.client, ctx.user.id)).id : p.projectId!;
    const make = (t: NewTask, parentId: string | null) =>
      pms.createTask(ctx.client, actor, projectId, {
        title: t.title,
        description: t.description,
        status: "TODO",
        priority: t.priority,
        assigneeId: t.assigneeId,
        dueDate: t.dueDate,
        startDate: t.startDate,
        milestoneId: p.milestoneId,
        parentId,
      });
    const main = await make(p.main, p.parentId);
    const subs = [];
    for (const s of p.subtasks) subs.push(await make(s, main.id));
    return {
      result: {
        title: main.title,
        href: taskHref(projectId, main.id),
        summary: p.personal ? `已放入「${PERSONAL_TODO_PROJECT_NAME}」` : subs.length ? `含 ${subs.length} 个子任务` : null,
        data: { id: main.id, taskId: main.id, projectId },
      },
      undo: { type: "task_delete", taskIds: [main.id], projectId },
    };
  },
});

// ── 更新任务 ──

type UpdatePayload = { taskId: string; projectId: string; patch: pms.TaskInput; before: TaskSnapshot; after: TaskSnapshot; title: string };

const updateTask = defineWriteAction({
  name: "pms_update_task",
  access: "write",
  schema: z
    .object({
      taskId: z.string().min(1).max(100).describe("任务 id 或「项目编号-序号」（先用 pms_list_tasks 获取）"),
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(5000).optional().describe("新的任务描述；空字符串清除"),
      status: z.enum(STATUSES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      dueDate: z.string().max(10).optional().describe("截止日期 YYYY-MM-DD；空字符串清除"),
      startDate: z.string().max(10).optional().describe("开始日期 YYYY-MM-DD；空字符串清除"),
      assignee: z.string().max(100).optional().describe("新的负责人姓名（「我」为自己）；空字符串取消指派"),
      milestone: z.string().max(100).optional().describe("里程碑名称或 id；空字符串移出里程碑"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const t = await findTask(ctx, input.taskId);
    await requireEdit(ctx, t.projectId, t.project.name);
    const patch: pms.TaskInput = {};
    const diff: DiffRow[] = [];
    const keys: (keyof TaskSnapshot)[] = [];
    const set = (key: keyof TaskSnapshot, label: string, before: string | null, after: string | null, value: pms.TaskInput[keyof pms.TaskInput]) => {
      if ((before ?? "") === (after ?? "")) return;
      (patch as Record<string, unknown>)[key] = value;
      keys.push(key);
      diff.push({ label, before, after });
    };
    if (input.title !== undefined) set("title", "标题", t.title, input.title.trim(), input.title.trim());
    if (input.description !== undefined) set("description", "描述", t.description, input.description.trim() || null, input.description.trim() || null);
    if (input.status) set("status", "状态", statusLabel(t.status), statusLabel(input.status), input.status);
    if (input.priority) set("priority", "优先级", priorityLabel(t.priority), priorityLabel(input.priority), input.priority);
    if (input.dueDate !== undefined) {
      const v = dateInput(input.dueDate, "截止日期") ?? null;
      set("dueDate", "截止日期", dateText(t.dueDate), v, v);
    }
    if (input.startDate !== undefined) {
      const v = dateInput(input.startDate, "开始日期") ?? null;
      set("startDate", "开始日期", dateText(t.startDate), v, v);
    }
    let assigneeId: string | null | undefined;
    if (input.assignee !== undefined) {
      const who = input.assignee.trim() ? await resolveUser(ctx, input.assignee, "负责人") : null;
      assigneeId = who?.id ?? null;
      if (assigneeId !== t.assigneeId) set("assigneeId", "负责人", t.assignee?.name ?? "未指派", who?.name ?? "未指派", assigneeId);
    }
    if (input.milestone !== undefined) {
      const q = input.milestone.trim();
      let m: { id: string; name: string } | null = null;
      if (q) {
        const rows = await ctx.client.milestone.findMany({ where: { projectId: t.projectId, OR: [{ id: q }, { name: { contains: q } }] }, take: 6, select: { id: true, name: true } });
        m = pickOne(rows, q, "里程碑");
      }
      if ((m?.id ?? null) !== t.milestoneId) set("milestoneId", "里程碑", t.milestone?.name ?? "无", m?.name ?? "无", m?.id ?? null);
    }
    if (!keys.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    if (isPersonalTodoProject(t.project) && assigneeId && assigneeId !== ctx.user.id) throw new ToolDenied(`「${PERSONAL_TODO_PROJECT_NAME}」中的任务只能指派给自己`);
    const own = t.assigneeId === ctx.user.id;
    const crossPerson = "assigneeId" in patch && patch.assigneeId !== ctx.user.id;
    const before = snapshot(t, keys);
    const after: TaskSnapshot = { ...before };
    for (const k of keys) {
      const v = (patch as Record<string, unknown>)[k] as string | null;
      (after as Record<string, unknown>)[k] = (k === "dueDate" || k === "startDate") && v ? new Date(v).toISOString() : v;
    }
    return {
      risk: own && !crossPerson ? "L1" : "L2",
      payload: { taskId: t.id, projectId: t.projectId, patch, before, after, title: t.title } satisfies UpdatePayload,
      preview: {
        title: t.title,
        summary: `${t.project.code}-${t.no} · ${isPersonalTodoProject(t.project) ? PERSONAL_TODO_PROJECT_NAME : t.project.name}`,
        diff,
        href: taskHref(t.projectId, t.id),
        confirmLabel: "确认修改",
      },
      context: { entityType: "task", entityId: t.id },
    };
  },
  async execute(ctx, p) {
    const current = await ctx.client.task.findUnique({ where: { id: p.taskId } });
    if (!current) throw new ToolDenied("任务不存在或已删除");
    if (!taskMatches(current, p.before)) throw new ToolDenied("任务在生成卡片后已被修改，请重新生成");
    const { after } = await pms.updateTask(ctx.client, actorOf(ctx), p.taskId, p.patch);
    return {
      result: { title: after.title, href: taskHref(p.projectId, p.taskId), data: { id: p.taskId, taskId: p.taskId, projectId: p.projectId } },
      undo: { type: "task_snapshot", taskId: p.taskId, before: p.before, after: p.after },
    };
  },
});

// ── 评论 ──

const addComment = defineWriteAction({
  name: "pms_add_task_comment",
  access: "write",
  schema: z
    .object({
      taskId: z.string().min(1).max(100).describe("任务 id 或「项目编号-序号」"),
      content: z.string().trim().min(1).max(5000).describe("评论内容，可用 @姓名 提及同事"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const t = await findTask(ctx, input.taskId);
    await requireEdit(ctx, t.projectId, t.project.name);
    return {
      risk: (await isOwnProject(ctx, t.project)) ? "L1" : "L2",
      payload: { taskId: t.id, projectId: t.projectId, content: input.content.trim(), title: t.title },
      preview: {
        title: `评论任务「${t.title}」`,
        summary: input.content.trim(),
        fields: [{ label: "项目", value: isPersonalTodoProject(t.project) ? PERSONAL_TODO_PROJECT_NAME : t.project.name }],
        href: taskHref(t.projectId, t.id),
        confirmLabel: "确认发表",
      },
      context: { entityType: "task", entityId: t.id },
    };
  },
  async execute(ctx, p) {
    const c = await pms.addTaskComment(ctx.client, actorOf(ctx), p.taskId, p.content);
    return {
      result: { title: `评论任务「${p.title}」`, href: taskHref(p.projectId, p.taskId), data: { id: c.id, commentId: c.id, taskId: p.taskId, projectId: p.projectId } },
      undo: { type: "comment_delete", commentId: c.id },
    };
  },
});

// ── 新建项目（L2，需要「新建项目」权限） ──

const canCreateProject = (ctx: ActionContext) => allowed(ctx, "pms:write", "pms");
const projectGuard = (ctx: ActionContext) => requireAccess(ctx, "pms:write", "pms", "项目管理", "新建项目");
const projectHref = (id: string) => `/pms/projects/${id}`;

type ProjectPayload = { input: pms.ProjectInput; ownerName: string; memberNames: string[]; customerName: string | null };

const createProject = defineWriteAction({
  name: "pms_create_project",
  access: "write",
  schema: z
    .object({
      name: z.string().trim().min(1).max(100).describe("项目名称"),
      description: z.string().max(2000).optional(),
      owner: z.string().max(100).optional().describe("项目负责人姓名；不填为自己"),
      members: z.array(z.string().max(100)).max(50).optional().describe("项目成员姓名"),
      status: z.enum(["PLANNING", "ACTIVE"]).optional().describe("PLANNING 规划中（默认）/ ACTIVE 进行中"),
      visibility: z.enum(["PRIVATE", "PUBLIC"]).optional().describe("PRIVATE 仅成员可见（默认）/ PUBLIC 公开"),
      startDate: z.string().max(10).optional().describe("开始日期 YYYY-MM-DD"),
      endDate: z.string().max(10).optional().describe("结束日期 YYYY-MM-DD"),
      customer: z.string().max(100).optional().describe("关联客户名称（须在你的 CRM 数据范围内）"),
      budget: z.number().min(0).optional().describe("预算（元）"),
      createDocSpace: z.boolean().optional().describe("同时创建项目文档空间"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canCreateProject(ctx),
  guard: projectGuard,
  async prepare(ctx, input) {
    projectGuard(ctx);
    const owner = input.owner ? await resolveUser(ctx, input.owner, "项目负责人") : { id: ctx.user.id, name: ctx.user.name };
    const members: { id: string; name: string }[] = [];
    for (const m of input.members ?? []) {
      const u = await resolveUser(ctx, m, "项目成员");
      if (u.id !== owner.id && !members.some((x) => x.id === u.id)) members.push(u);
    }
    const startDate = dateInput(input.startDate, "开始日期") ?? null;
    const endDate = dateInput(input.endDate, "结束日期") ?? null;
    if (startDate && endDate && startDate > endDate) throw new ToolDenied("结束日期不能早于开始日期");
    let customer: { id: string; name: string } | null = null;
    if (input.customer) {
      if (!allowed(ctx, "crm:view", "crm")) throw new ToolDenied("你没有 CRM 查看权限，不能关联客户");
      const rows = await ctx.client.customer.findMany({ where: { AND: [await customerScopeWhere(ctx.client, ctx.user), { OR: [{ id: input.customer }, { name: { contains: input.customer.trim() } }] }] }, take: 8, select: { id: true, name: true } });
      customer = pickOne(rows, input.customer.trim(), "客户");
    }
    const status = input.status ?? "PLANNING";
    const visibility = input.visibility ?? "PRIVATE";
    const data: pms.ProjectInput = {
      name: input.name.trim(),
      description: input.description?.trim() || null,
      ownerId: owner.id,
      memberIds: members.map((m) => m.id),
      status,
      visibility,
      startDate,
      endDate,
      customerId: customer?.id ?? null,
      budget: input.budget ?? 0,
      createDoc: !!input.createDocSpace,
    };
    return {
      risk: "L2",
      payload: { input: data, ownerName: owner.name, memberNames: members.map((m) => m.name), customerName: customer?.name ?? null } satisfies ProjectPayload,
      preview: {
        title: `新建项目「${data.name}」`,
        summary: data.description ? clip(data.description, 200) : null,
        fields: [
          { label: "负责人", value: owner.name },
          { label: "成员", value: members.length ? names(members.map((m) => m.name)) : "（仅负责人）" },
          { label: "状态", value: PROJECT_STATUS[status].label },
          { label: "可见范围", value: visibility === "PUBLIC" ? "公开" : "仅成员可见" },
          ...(startDate || endDate ? [{ label: "起止日期", value: `${startDate ?? "未定"} ~ ${endDate ?? "未定"}` }] : []),
          ...(customer ? [{ label: "关联客户", value: customer.name }] : []),
          ...(data.createDoc ? [{ label: "文档空间", value: "同时创建项目文档空间" }] : []),
        ],
        confirmLabel: "确认新建项目",
      },
      context: { entityType: "project", entityId: null },
    };
  },
  async execute(ctx, p: ProjectPayload) {
    const project = await asDenied(() => pms.createProject(ctx.client, actorOf(ctx), p.input));
    return { result: { title: project.name, href: projectHref(project.id), summary: `已新建项目 ${project.code}`, data: { id: project.id, projectId: project.id, code: project.code } } };
  },
});

// ── 里程碑（L2，项目负责人 / 项目管理员） ──

async function requireManage(ctx: ActionContext, projectId: string, projectName: string) {
  if (!(await canManageProject(ctx.user, projectId, ctx.client))) throw new ToolDenied(`只有项目「${projectName}」的负责人或项目管理员可以管理里程碑`);
}

const milestoneLabel = (s: string) => MILESTONE_STATUS[s as keyof typeof MILESTONE_STATUS]?.label ?? s;

const createMilestone = defineWriteAction({
  name: "pms_create_milestone",
  access: "write",
  schema: z
    .object({
      project: z.string().min(1).max(100).describe("项目名称 / 编号 / id"),
      name: z.string().trim().min(1).max(100).describe("里程碑名称"),
      description: z.string().max(1000).optional(),
      dueDate: z.string().max(10).optional().describe("截止日期 YYYY-MM-DD"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const project = await findProject(ctx, input.project.trim());
    if (isPersonalTodoProject(project)) throw new ToolDenied(`「${PERSONAL_TODO_PROJECT_NAME}」不支持里程碑`);
    await requireManage(ctx, project.id, project.name);
    const dueDate = dateInput(input.dueDate, "截止日期") ?? null;
    return {
      risk: "L2",
      payload: { projectId: project.id, projectName: project.name, input: { name: input.name.trim(), description: input.description?.trim() || null, dueDate } satisfies pms.MilestoneInput },
      preview: {
        title: `新建里程碑「${input.name.trim()}」`,
        fields: [{ label: "项目", value: project.name }, { label: "截止日期", value: dueDate ?? "未设置" }, ...(input.description?.trim() ? [{ label: "说明", value: clip(input.description, 120) }] : [])],
        href: projectHref(project.id),
        confirmLabel: "确认新建",
      },
      context: { entityType: "project", entityId: project.id },
    };
  },
  async execute(ctx, p: { projectId: string; projectName: string; input: pms.MilestoneInput }) {
    const m = await asDenied(() => pms.createMilestone(ctx.client, actorOf(ctx), p.projectId, p.input));
    return { result: { title: m.name, href: projectHref(p.projectId), summary: `已在「${p.projectName}」新建里程碑`, data: { id: m.id, milestoneId: m.id, projectId: p.projectId } } };
  },
});

type MilestoneSnap = { name?: string; description?: string | null; dueDate?: string | null; status?: string };
type MilestonePayload = { milestoneId: string; projectId: string; name: string; patch: Partial<pms.MilestoneInput>; before: MilestoneSnap };

const updateMilestone = defineWriteAction({
  name: "pms_update_milestone",
  access: "write",
  schema: z
    .object({
      milestone: z.string().min(1).max(100).describe("里程碑名称或 id"),
      project: z.string().max(100).optional().describe("所属项目（里程碑重名时用于区分）"),
      name: z.string().trim().min(1).max(100).optional().describe("新的里程碑名称"),
      description: z.string().max(1000).optional().describe("新的说明；空字符串清除"),
      dueDate: z.string().max(10).optional().describe("新的截止日期 YYYY-MM-DD；空字符串清除"),
      status: z.enum(["OPEN", "DONE"]).optional().describe("OPEN 进行中 / DONE 已完成"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const q = input.milestone.trim();
    const project = input.project ? await findProject(ctx, input.project.trim()) : null;
    const scope = await projectScopeWhere(ctx.client, ctx.user);
    const rows = await ctx.client.milestone.findMany({
      where: { AND: [{ project: scope }, project ? { projectId: project.id } : {}, { OR: [{ id: q }, { name: { contains: q } }] }] },
      take: 8,
      include: { project: { select: { id: true, name: true } } },
    });
    const m = pickOne(rows.map((r) => ({ ...r, name: r.name })), q, "里程碑", "可用 project 参数指定所属项目");
    await requireManage(ctx, m.projectId, m.project.name);
    const patch: Partial<pms.MilestoneInput> = {};
    const before: MilestoneSnap = {};
    const diff: DiffRow[] = [];
    if (input.name !== undefined && input.name.trim() !== m.name) {
      patch.name = input.name.trim();
      before.name = m.name;
      diff.push({ label: "名称", before: m.name, after: patch.name });
    }
    if (input.description !== undefined && (input.description.trim() || null) !== m.description) {
      patch.description = input.description.trim() || null;
      before.description = m.description;
      diff.push({ label: "说明", before: m.description ? clip(m.description, 80) : "无", after: patch.description ? clip(patch.description, 80) : "（清除）" });
    }
    if (input.dueDate !== undefined) {
      const v = dateInput(input.dueDate, "截止日期") ?? null;
      if (v !== dateText(m.dueDate)) {
        patch.dueDate = v;
        before.dueDate = iso(m.dueDate);
        diff.push({ label: "截止日期", before: dateText(m.dueDate) ?? "未设置", after: v ?? "（清除）" });
      }
    }
    if (input.status && input.status !== m.status) {
      patch.status = input.status;
      before.status = m.status;
      diff.push({ label: "状态", before: milestoneLabel(m.status), after: milestoneLabel(input.status) });
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    return {
      risk: "L2",
      payload: { milestoneId: m.id, projectId: m.projectId, name: m.name, patch, before } satisfies MilestonePayload,
      preview: { title: `更新里程碑「${m.name}」`, summary: m.project.name, diff, href: projectHref(m.projectId), confirmLabel: "确认更新" },
      context: { entityType: "project", entityId: m.projectId },
    };
  },
  async execute(ctx, p: MilestonePayload) {
    const cur = await ctx.client.milestone.findUnique({ where: { id: p.milestoneId } });
    if (!cur) throw new ToolDenied("里程碑不存在或已删除");
    const same =
      (p.before.name === undefined || cur.name === p.before.name) &&
      (p.before.description === undefined || cur.description === p.before.description) &&
      (p.before.dueDate === undefined || iso(cur.dueDate) === p.before.dueDate) &&
      (p.before.status === undefined || cur.status === p.before.status);
    if (!same) throw new ToolDenied("里程碑在生成卡片后已被修改，请重新生成");
    const { after } = await asDenied(() => pms.updateMilestone(ctx.client, actorOf(ctx), p.milestoneId, p.patch));
    return { result: { title: after.name, href: projectHref(p.projectId), summary: "已更新里程碑", data: { id: after.id, milestoneId: after.id, projectId: p.projectId } } };
  },
});

// ── 登记工时（本人负责的任务 L1 可撤销，其他 L2） ──

type HoursPayload = { taskId: string; projectId: string; title: string; hours: number; date: string; note: string | null };

const logHours = defineWriteAction({
  name: "pms_log_work_hours",
  access: "write",
  schema: z
    .object({
      taskId: z.string().min(1).max(100).describe("任务 id 或「项目编号-序号」"),
      hours: z.number().positive().max(24).describe("工时（小时），单次最多 24"),
      date: z.string().max(10).optional().describe("工作日期 YYYY-MM-DD，默认今天"),
      note: z.string().max(500).optional().describe("工作说明"),
    })
    .strict(),
  available: (ctx) => inChat(ctx) && canView(ctx),
  guard: need,
  async prepare(ctx, input) {
    need(ctx);
    const t = await findTask(ctx, input.taskId);
    await requireEdit(ctx, t.projectId, t.project.name);
    const now = ctx.now ?? new Date();
    const date = dateInput(input.date, "工作日期") ?? dateText(now)!;
    if (date > dateText(new Date(now.getTime() + 86_400_000))!) throw new ToolDenied("工作日期不能晚于今天");
    const hours = Math.round(input.hours * 100) / 100;
    const own = t.assigneeId === ctx.user.id;
    return {
      risk: own ? "L1" : "L2",
      payload: { taskId: t.id, projectId: t.projectId, title: t.title, hours, date, note: input.note?.trim() || null } satisfies HoursPayload,
      preview: {
        title: `登记工时：${hours} 小时`,
        summary: input.note?.trim() ? clip(input.note, 200) : null,
        fields: [
          { label: "任务", value: `${t.project.code}-${t.no} ${t.title}` },
          { label: "负责人", value: t.assignee?.name ?? "未指派" },
          { label: "日期", value: date },
        ],
        href: taskHref(t.projectId, t.id),
        confirmLabel: "确认登记",
      },
      context: { entityType: "task", entityId: t.id },
    };
  },
  async execute(ctx, p: HoursPayload) {
    const log = await asDenied(() => pms.addTimeLog(ctx.client, actorOf(ctx), p.taskId, { hours: p.hours, date: p.date, note: p.note }));
    return {
      result: { title: `已登记 ${p.hours} 小时工时`, href: taskHref(p.projectId, p.taskId), summary: `「${p.title}」${p.date}`, data: { id: log.id, timeLogId: log.id, taskId: p.taskId, projectId: p.projectId } },
      undo: { type: "timelog_delete", timeLogId: log.id },
    };
  },
});

export const pmsActions = [listTasks, projectDetail, createTask, updateTask, addComment, createProject, createMilestone, updateMilestone, logHours];
