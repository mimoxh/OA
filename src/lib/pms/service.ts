import { z } from "zod";
import type { Comment, Milestone, Prisma, Project, Task, TimeLog } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { MILESTONE_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { formatDate, parseDateInput, parseDayInput } from "@/lib/format";
import { parseInput, pickProvided } from "@/lib/validate";
import { audit, notify } from "@/lib/services/notify";
import { assertOwnerInScope } from "@/lib/auth/scope-guard";
import { CROSS_PROJECT_ORDER_MESSAGE, type RowPosition } from "@/lib/base/core/types";
import { purgeRowDeliverables } from "@/lib/base/server/deliverables";
import { BaseError } from "@/lib/base/server/source";
import { collectTaskUploadPaths, deleteCommentWithFiles, purgeTaskUploadFiles } from "@/lib/pms/task-attachments";
import { assertEditTasks, assertManageProject, canAssignTaskAssignee, canEditProjectTasks, PmsForbiddenError } from "@/lib/pms/access";
import { getTaskHref } from "@/lib/pms/links";
import { createProjectSpace } from "@/lib/pms/space";
import { nextTaskNo, nextTaskSortOrder, TASK_SORT_STEP } from "@/lib/pms/task-no";
import { assertEditTask, canDeleteTask, canEditTask, canViewTask } from "@/lib/pms/task-access";
import { PMS_TASK_TABLE } from "@/lib/pms/task-project";
import { DEFAULT_TASK_TYPES } from "@/lib/pms/utils";
import { nextCode } from "@/lib/sequence";
import { parseBudget } from "@/lib/pms/budget";
import { assertProjectCustomer } from "@/lib/pms/project-customer";
import { validateTaskAssigneeWithOrca } from "@/lib/orca/virtual-user";
import { acquireOrcaWriteLock, orcaRunWrites, runSqliteImmediateTx, type OrcaWriteTx } from "@/lib/orca/v3/tx";
import { reloadFreshUserForTx } from "@/lib/orca/guard";
import { resolveOrcaScope } from "@/lib/orca/ownership";
import { noteTaskBotRemoval, noteTaskBotTransition } from "@/lib/orca/task-takeover-scope";
import { TASK_ASSIGNEE_AUDIT, loadHiddenOrcaVirtualUsers, taskAssigneeAuditDetail } from "@/lib/orca/bot-identity";
import { loadHiddenOrcaUserProjections } from "@/lib/orca/introducer";
import { emitWorkflowEvent } from "@/lib/workflow/server/events";

export { nextTaskNo } from "@/lib/pms/task-no";

export type ServiceActor = ScopeSubject & { name: string; permissions: readonly string[] };

const viaSuffix = (opts: { via?: "Orca" }) => (opts.via === "Orca" ? "（来源：Orca）" : "");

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
  .transform((v) => parseDayInput(v));

export const TASK_STATUSES = ["TODO", "IN_PROGRESS", "REVIEW", "DONE"] as const;
export const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 50_000;

export const taskSchema = z.object({
  title: z.string().trim().min(1, "请填写任务标题").max(TASK_TITLE_MAX, "标题过长"),
  description: optStr(TASK_DESCRIPTION_MAX),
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
export type TaskInput = Partial<z.input<typeof taskSchema>> & {
  collaboratorIds?: string[];
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
  sourceVisible?: boolean;
  ext?: Record<string, unknown>;
};

/** schema 之外的附加字段（协作人、来源会话、自定义字段）的格式校验 */
function checkTaskExtras(input: TaskInput) {
  const ids = input.collaboratorIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 50 || ids.some((x) => typeof x !== "string" || !x.trim() || x.length > 50))) throw new Error("协作人不合法");
  for (const key of ["sourceConversationId", "sourceMessageId"] as const) {
    const v = input[key];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length > 50)) throw new Error("来源信息不合法");
  }
  if (input.ext !== undefined) {
    const e = input.ext;
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("自定义字段必须是对象");
    if (JSON.stringify(e).length > 50_000) throw new Error("自定义字段内容过长");
  }
}

/**
 * 协作人校验：人类在职非机器人；Orca 虚拟执行者仅在「新增」时经 validateTaskAssigneeWithOrca 校验
 * （已挂载的旧协作人随任务保留，不因操作者变更而被逐出）；其余机器人一律拒绝。
 * 返回去重后的 id 与其中 Orca Bot 的 userId → botId 映射。
 */
async function checkCollaborators(
  client: DbClient,
  actor: ServiceActor,
  projectId: string | null,
  ids: readonly string[],
  opts: { existingIds?: ReadonlySet<string> } = {},
): Promise<{ ids: string[]; orcaBots: Map<string, string> }> {
  const unique = [...new Set(ids)];
  const orcaBots = new Map<string, string>();
  if (!unique.length) return { ids: unique, orcaBots };
  const rows = await client.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, active: true, isBot: true, orcaVirtualBot: { select: { botId: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const humans: string[] = [];
  for (const id of unique) {
    const r = byId.get(id);
    if (r && r.active && !r.isBot) {
      humans.push(id);
      continue;
    }
    if (r?.active && r.isBot && r.orcaVirtualBot) {
      // 已是协作人的不重复校验（避免授权收回后无法编辑任务）；新增才走完整 Bot 授权链
      if (!opts.existingIds?.has(id)) {
        await validateTaskAssigneeWithOrca(client, actor, projectId, id, { role: "collaborator" });
      }
      orcaBots.set(id, r.orcaVirtualBot.botId);
      continue;
    }
    throw new Error("有协作人不存在或已停用");
  }
  return { ids: unique, orcaBots };
}

/** 显式提交的任务负责人 / 协作人必须是操作者可见主体：真人，或本人有权使用的 Orca 虚拟执行者。其余一律同形 403。 */
export async function assertNoInvisibleTaskPeople(client: DbClient, actor: ServiceActor, ids: readonly (string | null | undefined)[], entityId: string): Promise<void> {
  const submitted = [...new Set(ids.filter((x): x is string => typeof x === "string" && !!x))];
  if (!submitted.length) return;
  const rows = await client.user.findMany({
    where: { id: { in: submitted } },
    select: { id: true, active: true, isBot: true, orcaVirtualBot: { select: { botId: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  let scopeBotIds: Set<string> | null = null;
  for (const id of submitted) {
    const row = byId.get(id);
    let ok = !!row?.active && !row.isBot;
    if (!ok && row?.active && row.isBot && row.orcaVirtualBot) {
      scopeBotIds ??= new Set((await resolveOrcaScope(client, actor)).botIds);
      ok = scopeBotIds.has(row.orcaVirtualBot.botId);
    }
    if (!ok) {
      throw new PmsForbiddenError(id === ids[0] ? "负责人不存在或已停用" : "有协作人不存在或已停用", {
        entityId,
        detail: "越权拦截：提交了不存在、已停用或无权使用的任务成员",
      });
    }
  }
}

/** 输入涉及 Orca 虚拟执行者时：先占写锁并把操作者替换为事务内最新加载的 actor（防撤权 / 降级 / 停用竞态）；不涉及则原样返回 */
async function freshActorForBotWrite(client: DbClient, user: ServiceActor, input: TaskInput, entityId: string): Promise<ServiceActor> {
  const ids = [input.assigneeId, ...(input.collaboratorIds ?? [])].filter((x): x is string => typeof x === "string" && !!x);
  if (!ids.length) return user;
  const hits = await client.orcaBotVirtualUser.count({ where: { userId: { in: ids } } });
  if (!hits) return user;
  await acquireOrcaWriteLock(client);
  try {
    return (await reloadFreshUserForTx(client, user as never)) as ServiceActor;
  } catch {
    throw new PmsForbiddenError("账号已停用或不存在，无法执行该操作", {
      entityId,
      detail: "越权拦截：任务写入提交前账号已停用或不存在",
    });
  }
}

export async function checkTaskRefs(
  client: DbClient,
  projectId: string | null,
  data: Partial<z.output<typeof taskSchema>>,
  taskId?: string,
  actor?: ServiceActor,
  opts: { checkBotAccess?: boolean } = {},
) {
  if (data.assigneeId) {
    if (actor) {
      await validateTaskAssigneeWithOrca(client, actor, projectId, data.assigneeId, opts);
    } else {
      const u = await client.user.findUnique({ where: { id: data.assigneeId } });
      if (!u || !u.active || u.isBot) throw new Error("负责人不存在或已停用");
    }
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

async function latestTaskAssigneeAuditId(client: DbClient, taskId: string): Promise<string | null> {
  const row = await client.auditLog.findFirst({
    where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: taskId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  return row?.id ?? null;
}

/** 相邻两行的顺序值相差小于它时先重编号再插入 */
const MIN_SORT_GAP = 0.001;

/** 按手动顺序（sortOrder、创建时间、id），锚点在落点一侧的相邻任务；exceptId 是正在移动的任务 */
function taskBeside(client: DbClient, anchor: Task, place: RowPosition["place"], exceptId: string): Promise<Task | null> {
  const after = place === "after";
  const beyond = <T,>(value: T) => (after ? { gt: value } : { lt: value });
  const direction = after ? ("asc" as const) : ("desc" as const);
  return client.task.findFirst({
    where: {
      projectId: anchor.projectId,
      id: { not: exceptId },
      OR: [
        { sortOrder: beyond(anchor.sortOrder) },
        { sortOrder: anchor.sortOrder, createdAt: beyond(anchor.createdAt) },
        { sortOrder: anchor.sortOrder, createdAt: anchor.createdAt, id: beyond(anchor.id) },
      ],
    },
    orderBy: [{ sortOrder: direction }, { createdAt: direction }, { id: direction }],
  });
}

/**
 * 调整任务的手动顺序：同一项目（或同为可编辑的独立任务）内排到锚点的紧前 / 紧后，所有成员看到同一套顺序。
 * 只写 sortOrder：不改更新时间、不写动态、不发通知。需要在写锁内调用（runSqliteImmediateTx），否则并发移动会读到旧的相邻任务。
 * renumbered 为 true 时同组其他任务的顺序值也变了（先后不变），调用方要让客户端整表刷新。
 */
export async function placeTask(client: DbClient, user: ServiceActor, taskId: string, position: RowPosition): Promise<{ renumbered: boolean }> {
  const { anchorId, place } = position;
  if (anchorId === taskId) throw new BaseError(422, "不能以任务自身作为排序目标");
  const task = await client.task.findUnique({ where: { id: taskId } });
  if (!task || !(await canViewTask(client, user, taskId))) throw new BaseError(404, "任务不存在");
  if (!(await canEditTask(client, user, task))) throw new BaseError(403, "没有调整该任务顺序的权限");
  let anchor = await client.task.findUnique({ where: { id: anchorId } });
  if (!anchor || !(await canViewTask(client, user, anchorId))) throw new BaseError(409, "目标任务已被删除或移走，请刷新后重试", "ROW_ANCHOR_GONE");
  if (anchor.projectId !== task.projectId) throw new BaseError(422, CROSS_PROJECT_ORDER_MESSAGE, "CROSS_PROJECT_ORDER");
  if (!task.projectId && !(await canEditTask(client, user, anchor))) throw new BaseError(403, "只能在自己可编辑的独立任务之间调整顺序");

  let beside = await taskBeside(client, anchor, place, taskId);
  const renumbered = !!beside && Math.abs(beside.sortOrder - anchor.sortOrder) < MIN_SORT_GAP;
  if (renumbered) {
    await client.$executeRaw`
      UPDATE "Task" SET "sortOrder" = o."n" * ${TASK_SORT_STEP}
      FROM (SELECT "id", ROW_NUMBER() OVER (ORDER BY "sortOrder", "createdAt", "id") AS "n" FROM "Task" WHERE "projectId" IS ${task.projectId}) AS o
      WHERE o."id" = "Task"."id"`;
    anchor = await client.task.findUniqueOrThrow({ where: { id: anchorId } });
    beside = await taskBeside(client, anchor, place, taskId);
  } else {
    // 已经在锚点与相邻任务之间：不用写
    const other = beside?.sortOrder;
    const [low, high] = place === "after" ? [anchor.sortOrder, other ?? Infinity] : [other ?? -Infinity, anchor.sortOrder];
    if (low < task.sortOrder && task.sortOrder < high) return { renumbered };
  }
  const next = beside ? (anchor.sortOrder + beside.sortOrder) / 2 : anchor.sortOrder + (place === "after" ? TASK_SORT_STEP : -TASK_SORT_STEP);
  await client.$executeRaw`UPDATE "Task" SET "sortOrder" = ${next} WHERE "id" = ${taskId}`;
  return { renumbered };
}

export async function notifyAssignee(client: DbClient, user: ServiceActor, task: { id: string; projectId: string | null; title: string }, assigneeId: string | null) {
  if (!assigneeId) return;
  const target = await client.user.findUnique({ where: { id: assigneeId }, select: { isBot: true } });
  if (target?.isBot) return;
  await notify(client, {
    userIds: [assigneeId],
    actorId: user.id,
    type: "task",
    title: `${user.name} 将任务「${task.title}」指派给你`,
    link: getTaskHref(task),
  });
}

/** 新建任务：projectId 为空时创建独立任务（不需要项目权限，也不能设置里程碑 / 任务类型）；有父任务时项目跟随父任务 */
export async function createTask(client: DbClient, user: ServiceActor, projectId: string | null | undefined, input: TaskInput, opts: { via?: "Orca" } = {}): Promise<Task> {
  checkTaskExtras(input);
  // Orca Bot 写入：写锁先占 + 事务内最新操作者（防撤权竞态）；不涉及 Bot 的写入行为逐字节不变
  user = await freshActorForBotWrite(client, user, input, projectId ?? "standalone");
  const data = parseInput(taskSchema, { ...input, status: input.status ?? "TODO", priority: input.priority ?? "MEDIUM" });
  if (data.startDate && data.dueDate && data.startDate > data.dueDate) throw new Error("截止日期不能早于开始日期");
  let pid = projectId ?? null;
  if (data.parentId) {
    const parent = await client.task.findUnique({ where: { id: data.parentId } });
    if (!parent) throw new Error("父任务不属于该项目");
    if (parent.parentId) throw new Error("只支持两级任务，不能选择子任务作为父任务");
    if (pid && parent.projectId !== pid) throw new Error("父任务不属于该项目");
    if (!parent.projectId) await assertEditTask(client, user, parent);
    pid = parent.projectId;
  }
  await assertNoInvisibleTaskPeople(client, user, [data.assigneeId, ...(input.collaboratorIds ?? [])], pid ?? "standalone");
  if (pid) {
    await assertEditTasks(user, pid, client);
    // 项目任务：负责人 / 协作者指派仅项目管理者；普通成员新建任务时负责人只能是自己或留空
    if (!(await canAssignTaskAssignee(user, pid, client))) {
      if (data.assigneeId && data.assigneeId !== user.id) {
        throw new PmsForbiddenError("仅项目管理者可安排任务负责人", {
          entityId: pid,
          detail: `越权拦截：非项目管理者尝试在创建任务时指派他人为负责人（projectId: ${pid}）`,
        });
      }
      if ((input.collaboratorIds ?? []).length > 0) {
        throw new PmsForbiddenError("仅任务负责人或项目管理者可管理协作者", {
          entityId: pid,
          detail: `越权拦截：非项目管理者尝试在创建任务时设置协作者（projectId: ${pid}）`,
        });
      }
    }
    const project = await client.project.findUnique({ where: { id: pid } });
    if (!project) throw new Error("项目不存在");
    await checkTaskRefs(client, pid, data, undefined, user);
  } else {
    if (data.milestoneId || data.typeId) throw new Error("独立任务不能设置里程碑或任务类型");
    if (data.assigneeId) {
      await validateTaskAssigneeWithOrca(client, user, null, data.assigneeId);
    }
  }
  const collab = await checkCollaborators(client, user, pid, input.collaboratorIds ?? []);
  const collaboratorIds = collab.ids;
  if (input.sourceConversationId) {
    const member = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: input.sourceConversationId, userId: user.id } } });
    if (!member) throw new Error("你不在来源会话中");
  }
  const no = await nextTaskNo(client, pid);
  const sortOrder = await nextTaskSortOrder(client, { projectId: pid, status: data.status, parentId: data.parentId });
  const t = await client.task.create({
    data: {
      ...data,
      projectId: pid,
      no,
      reporterId: user.id,
      sortOrder,
      completedAt: data.status === "DONE" ? new Date() : null,
      ext: input.ext ? JSON.stringify(input.ext) : "{}",
      sourceConversationId: input.sourceConversationId ?? null,
      sourceMessageId: input.sourceMessageId ?? null,
      sourceVisible: input.sourceVisible ?? true,
      collaborators: collaboratorIds.length ? { create: collaboratorIds.map((userId) => ({ userId })) } : undefined,
    },
  });
  await emitWorkflowEvent(client, { type: "task.created", entityId: t.id, actorId: user.id });
  await audit(client, { entityType: "task", entityId: t.id, action: "created", detail: `创建了任务${viaSuffix(opts)}`, userId: user.id });
  let assignmentVersion: string | null = null;
  if (t.assigneeId) {
    const to = await client.user.findUnique({ where: { id: t.assigneeId }, select: { id: true, name: true } });
    await audit(client, { entityType: TASK_ASSIGNEE_AUDIT, entityId: t.id, action: "changed", detail: taskAssigneeAuditDetail(null, to), userId: user.id });
    assignmentVersion = await latestTaskAssigneeAuditId(client, t.id);
  }
  if (data.parentId) {
    await audit(client, { entityType: "task", entityId: data.parentId, action: "subtask", detail: `添加了子任务「${t.title}」`, userId: user.id });
  }
  await notifyAssignee(client, user, t, t.assigneeId);
  const botUserIds = new Set(collab.orcaBots.keys());
  const invited = collaboratorIds.filter((id) => id !== user.id && !botUserIds.has(id));
  if (invited.length) {
    await notify(client, { userIds: invited, actorId: user.id, type: "task", title: `${user.name} 邀请你协作任务「${t.title}」`, link: getTaskHref(t) });
  }
  // Bot 接手转移点：新建即指派 / 新建即协作（读取方在事务提交后才派单；回滚则随作用域丢弃）
  if (t.assigneeId) {
    const vu = await client.orcaBotVirtualUser.findUnique({ where: { userId: t.assigneeId }, select: { botId: true } });
    if (vu) noteTaskBotTransition({ taskId: t.id, botId: vu.botId, virtualUserId: t.assigneeId, role: "assignee", assignmentVersion });
  }
  for (const id of collaboratorIds) {
    const botId = collab.orcaBots.get(id);
    if (botId) noteTaskBotTransition({ taskId: t.id, botId, virtualUserId: id, role: "collaborator", assignmentVersion: null });
  }
  return t;
}

export async function updateTask(client: DbClient, user: ServiceActor, taskId: string, input: TaskInput, opts: { via?: "Orca" } = {}): Promise<{ before: Task; after: Task }> {
  checkTaskExtras(input);
  // Orca Bot 写入：写锁先占 + 事务内最新操作者（防撤权竞态）；不涉及 Bot 的写入行为逐字节不变
  user = await freshActorForBotWrite(client, user, input, taskId);
  const before = await client.task.findUnique({ where: { id: taskId }, include: { project: true, assignee: true, milestone: true, type: true } });
  if (!before) throw new Error("任务不存在");
  await assertEditTask(client, user, before);
  // 无权查看的 Orca Bot 负责人在读侧投影为引入人 id（v5 #6）：表单原样回传它等于「负责人未改动」
  if (input.assigneeId && before.assigneeId && input.assigneeId !== before.assigneeId) {
    const projected = (await loadHiddenOrcaUserProjections(client, user, [before.assigneeId], before.projectId)).get(before.assigneeId);
    if (projected && projected.id === input.assigneeId) {
      input = { ...input };
      delete input.assigneeId;
    }
  }
  await assertNoInvisibleTaskPeople(client, user, [input.assigneeId, ...(input.collaboratorIds ?? [])], taskId);
  const data = parseInput(taskSchema.partial(), input);
  const patch = pickProvided(data, input);
  if (!before.projectId && ((patch.milestoneId !== undefined && patch.milestoneId !== null) || (patch.typeId !== undefined && patch.typeId !== null)))
    throw new Error("独立任务不能设置里程碑或任务类型");
  const start = patch.startDate !== undefined ? patch.startDate : before.startDate;
  const due = patch.dueDate !== undefined ? patch.dueDate : before.dueDate;
  // 按日比较：同一天的开始和截止可能带着不同的时刻（表单存 08:00，AI 草稿存 00:00）
  if (start && due && formatDate(start) > formatDate(due)) throw new Error("截止日期不能早于开始日期");

  // 操作者无权查看的 Bot 协作人：对比较与移除而言完全不存在（R8 隐匿保留）
  const existingCollabRows = input.collaboratorIds !== undefined
    ? await client.taskCollaborator.findMany({ where: { taskId }, select: { userId: true } })
    : [];
  const existingCollabIds = new Set(existingCollabRows.map((c) => c.userId));
  const hiddenCollabs = input.collaboratorIds !== undefined
    ? await loadHiddenOrcaVirtualUsers(client, user, [...existingCollabIds])
    : new Map();
  // 隐匿 Bot 协作人在读侧投影为引入人 id：表单回传的投影 id（并非真实协作人时）就是那只 Bot，不当成新增真人协作人
  if (input.collaboratorIds !== undefined && hiddenCollabs.size) {
    const projected = await loadHiddenOrcaUserProjections(client, user, [...hiddenCollabs.keys()], before.projectId);
    const projectedIds = new Set([...projected.values()].map((p) => p.id));
    input = { ...input, collaboratorIds: input.collaboratorIds.filter((id) => !projectedIds.has(id) || existingCollabIds.has(id)) };
  }

  // 项目任务：负责人变更仅项目管理者；协作者变更仅任务负责人或项目管理者（与现状相同的提交视为无操作放行）
  if (before.projectId) {
    const manager = await canAssignTaskAssignee(user, before.projectId, client);
    if (!manager && patch.assigneeId !== undefined && patch.assigneeId !== before.assigneeId) {
      throw new PmsForbiddenError("仅项目管理者可安排任务负责人", {
        entityId: taskId,
        detail: `越权拦截：非项目管理者尝试变更任务负责人（taskId: ${taskId}）`,
      });
    }
    if (input.collaboratorIds !== undefined) {
      const collabAllowed = manager || before.assigneeId === user.id;
      if (!collabAllowed) {
        // 比较只针对操作者可见部分：隐匿 Bot 协作人既不计入既有集合，也不因输入缺失而视为变更
        const incoming = new Set(input.collaboratorIds.filter((id) => !hiddenCollabs.has(id)));
        const visibleExisting = new Set([...existingCollabIds].filter((id) => !hiddenCollabs.has(id)));
        const differs = incoming.size !== visibleExisting.size || [...incoming].some((id) => !visibleExisting.has(id));
        if (differs) {
          throw new PmsForbiddenError("仅任务负责人或项目管理者可管理协作者", {
            entityId: taskId,
            detail: `越权拦截：非负责人/非项目管理者尝试变更任务协作者（taskId: ${taskId}）`,
          });
        }
      }
    }
  }

  await checkTaskRefs(client, before.projectId, patch, taskId, user, {
    checkBotAccess: patch.assigneeId !== undefined && patch.assigneeId !== before.assigneeId,
  });
  const extra: Prisma.TaskUncheckedUpdateInput = {};
  if (patch.status && patch.status !== before.status) {
    extra.completedAt = patch.status === "DONE" ? new Date() : null;
    extra.sortOrder = await nextTaskSortOrder(client, { projectId: before.projectId, status: patch.status, parentId: before.parentId });
  }
  if (input.ext !== undefined) {
    const merged: Record<string, unknown> = JSON.parse(before.ext || "{}");
    for (const [k, v] of Object.entries(input.ext)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    extra.ext = JSON.stringify(merged);
  }
  if (input.sourceVisible !== undefined && input.sourceVisible !== before.sourceVisible) {
    if (before.reporterId !== user.id) throw new Error("只有创建人可以修改来源会话可见性");
    extra.sourceVisible = input.sourceVisible;
  }
  // 协作者校验必须在首次写入之前全部完成：被拒的调用即使以根 client 调用也不留任何写入
  let collabWrite: { ids: string[]; added: string[]; removed: string[]; orcaBots: Map<string, string> } | null = null;
  if (input.collaboratorIds !== undefined) {
    const collab = await checkCollaborators(client, user, before.projectId, input.collaboratorIds, { existingIds: existingCollabIds });
    const added = collab.ids.filter((id) => !existingCollabIds.has(id));
    // 隐匿 Bot 协作人绝不因输入缺失而被移除
    const removed = [...existingCollabIds].filter((id) => !collab.ids.includes(id) && !hiddenCollabs.has(id));
    collabWrite = { ids: collab.ids, added, removed, orcaBots: collab.orcaBots };
  }

  const after = await client.task.update({ where: { id: taskId }, data: { ...patch, ...extra } });
  await emitWorkflowEvent(client, { type: "task.status_changed", entityId: taskId, from: before.status, to: after.status, actorId: user.id });
  await emitWorkflowEvent(client, { type: "task.assignee_changed", entityId: taskId, from: before.assigneeId, to: after.assigneeId, actorId: user.id });

  let collaboratorsChanged = false;
  if (collabWrite) {
    if (collabWrite.removed.length) await client.taskCollaborator.deleteMany({ where: { taskId, userId: { in: collabWrite.removed } } });
    if (collabWrite.added.length) await client.taskCollaborator.createMany({ data: collabWrite.added.map((userId) => ({ taskId, userId })) });
    collaboratorsChanged = true;
    const invited = collabWrite.added.filter((id) => id !== user.id && !collabWrite!.orcaBots.has(id));
    if (invited.length) {
      await notify(client, { userIds: invited, actorId: user.id, type: "task", title: `${user.name} 邀请你协作任务「${before.title}」`, link: getTaskHref(before) });
    }
  }

  const changes: string[] = [];
  if (input.ext !== undefined) changes.push("更新了自定义字段");
  if (collaboratorsChanged) changes.push("更新了协作人");
  if (patch.title !== undefined && patch.title !== before.title) changes.push(`将标题改为「${patch.title}」`);
  if (patch.description !== undefined && patch.description !== before.description) changes.push("更新了描述");
  if (patch.status && patch.status !== before.status)
    changes.push(`将状态从「${TASK_STATUS[before.status].label}」改为「${TASK_STATUS[patch.status].label}」`);
  if (patch.priority && patch.priority !== before.priority) changes.push(`将优先级改为「${TASK_PRIORITY[patch.priority].label}」`);
  let assignmentVersion: string | null = null;
  if (patch.assigneeId !== undefined && patch.assigneeId !== before.assigneeId) {
    const u = patch.assigneeId ? await client.user.findUnique({ where: { id: patch.assigneeId } }) : null;
    changes.push(u ? `将任务指派给 ${u.name}` : "取消了指派");
    // 结构化留痕负责人变更涉及的用户 id 与当时的显示名：动态文案只有名字，读取侧据此精确识别历史负责人，
    // Bot 事后更名也能对上旧名（不进任务动态列表）
    const prev = before.assigneeId ? await client.user.findUnique({ where: { id: before.assigneeId }, select: { id: true, name: true } }) : null;
    await audit(client, { entityType: TASK_ASSIGNEE_AUDIT, entityId: taskId, action: "changed", detail: taskAssigneeAuditDetail(prev, u), userId: user.id });
    assignmentVersion = await latestTaskAssigneeAuditId(client, taskId);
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
  for (const detail of changes) {
    // 「将任务指派给 <名>」的名字槽位必须保持原格式，Bot 身份脱敏依赖它精确匹配
    const suffix = detail.startsWith("将任务指派给 ") ? "" : viaSuffix(opts);
    await audit(client, { entityType: "task", entityId: taskId, action: "updated", detail: `${detail}${suffix}`, userId: user.id });
  }

  if (patch.status === "DONE" && before.status !== "DONE" && before.reporterId !== user.id) {
    await notify(client, {
      userIds: [before.reporterId],
      actorId: user.id,
      type: "task",
      title: `${user.name} 完成了任务「${before.title}」`,
      link: getTaskHref(before),
    });
  }
  // Bot 接手转移点：负责人新变为 Orca 虚拟执行者 / 新增协作人中的 Orca 虚拟执行者（按输入顺序）
  if (patch.assigneeId && patch.assigneeId !== before.assigneeId) {
    const vu = await client.orcaBotVirtualUser.findUnique({ where: { userId: patch.assigneeId }, select: { botId: true } });
    if (vu) noteTaskBotTransition({ taskId, botId: vu.botId, virtualUserId: patch.assigneeId, role: "assignee", assignmentVersion });
  }
  if (collabWrite) {
    for (const id of collabWrite.ids) {
      if (!collabWrite.added.includes(id)) continue;
      const botId = collabWrite.orcaBots.get(id);
      if (botId) noteTaskBotTransition({ taskId, botId, virtualUserId: id, role: "collaborator", assignmentVersion: null });
    }
  }
  // v5 #8 移出即停：原负责人 / 被移除的协作人是 Orca 虚拟执行者时，提交后立即停止它在本任务上的运行
  if (patch.assigneeId !== undefined && before.assigneeId && patch.assigneeId !== before.assigneeId) {
    const vu = await client.orcaBotVirtualUser.findUnique({ where: { userId: before.assigneeId }, select: { botId: true } });
    if (vu) noteTaskBotRemoval({ taskId, botId: vu.botId, role: "assignee" });
  }
  if (collabWrite?.removed.length) {
    for (const vu of await client.orcaBotVirtualUser.findMany({ where: { userId: { in: collabWrite.removed } }, select: { botId: true } })) {
      noteTaskBotRemoval({ taskId, botId: vu.botId, role: "collaborator" });
    }
  }
  return { before, after };
}

export async function deleteTask(client: DbClient, user: ServiceActor, taskId: string): Promise<{ projectId: string | null; parentId: string | null }> {
  const t = await client.task.findUnique({ where: { id: taskId }, include: { subtasks: { select: { id: true } } } });
  if (!t || !(await canViewTask(client, user, taskId))) throw new Error("任务不存在");
  if (!(await canDeleteTask(client, user, t))) {
    if (!t.projectId) throw new Error("只有创建人可以删除独立任务");
    throw new Error("只有项目成员可以编辑该项目的任务");
  }
  const ids = [t.id, ...t.subtasks.map((s) => s.id)];
  const uploadPaths = await collectTaskUploadPaths(client, ids);
  await client.comment.deleteMany({ where: { targetType: "task", targetId: { in: ids } } });
  await client.task.delete({ where: { id: taskId } });
  if (t.parentId) await audit(client, { entityType: "task", entityId: t.parentId, action: "subtask", detail: `删除了子任务「${t.title}」`, userId: user.id });
  if (t.projectId) await audit(client, { entityType: "project", entityId: t.projectId, action: "task_deleted", detail: t.title, userId: user.id });
  else await audit(client, { entityType: "task", entityId: t.id, action: "task_deleted", detail: t.title, userId: user.id });
  // 任务没有回收站：连同子任务的交付物版本与本地上传附件（含内联插图）一起彻底清除
  await purgeRowDeliverables(client, PMS_TASK_TABLE, ids);
  await purgeTaskUploadFiles(uploadPaths);
  return { projectId: t.projectId, parentId: t.parentId };
}

export async function addTaskComment(client: DbClient, user: ServiceActor, taskId: string, content: string, opts: { via?: "Orca" } = {}): Promise<Comment> {
  const text = parseInput(z.string().trim().min(1, "请输入评论内容").max(20000, "评论过长"), content);
  const t = await client.task.findUnique({ where: { id: taskId }, include: { project: { include: { members: { include: { user: true } } } } } });
  if (!t) throw new Error("任务不存在");
  await assertEditTask(client, user, t);
  const candidates = await client.user.findMany({ where: { active: true, isBot: false }, select: { id: true, name: true } });
  const mentioned = candidates.filter((u) => text.includes(`@${u.name}`)).map((u) => u.id);
  const comment = await client.comment.create({ data: { targetType: "task", targetId: taskId, authorId: user.id, content: text } });
  if (opts.via === "Orca") await audit(client, { entityType: "task", entityId: taskId, action: "commented", detail: `添加了评论${viaSuffix(opts)}`, userId: user.id });
  const link = getTaskHref(t);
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
    if (t.projectId) await assertManageProject(user, t.projectId, client);
    else if (t.reporterId !== user.id) throw new Error("只有评论作者或任务创建人可以删除评论");
  }
  await deleteCommentWithFiles(client, user.id, c);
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
  budget: z
    .union([z.number(), z.string(), z.null()])
    .default(0)
    .transform((value, ctx) => {
      const parsed = parseBudget(value);
      if (!parsed.ok) {
        ctx.addIssue({ code: "custom", message: parsed.error });
        return z.NEVER;
      }
      return parsed.value;
    }),
  visibility: z.enum(["PRIVATE", "PUBLIC"]).default("PRIVATE"),
});
// 带 refine 的 schema 不能再 .partial()，因此更新时用 projectFields.partial() 并手动校验日期
export const projectSchema = projectFields.refine((v) => !v.startDate || !v.endDate || v.startDate <= v.endDate, "结束日期不能早于开始日期");

export type ProjectInput = z.input<typeof projectSchema> & { memberIds?: string[]; createDoc?: boolean };

/** 新建项目（调用方校验 pms:write 并放在事务中）：负责人须在数据范围内，带默认任务类型与成员，可选同时建项目文档空间 */
export async function createProject(client: DbClient, user: ServiceActor, input: ProjectInput): Promise<Project> {
  const data = parseInput(projectSchema, input);
  await assertOwnerInScope(client, user, "pms", data.ownerId);
  if (data.customerId) await assertProjectCustomer(client, user, data.customerId);
  const ownerUser = await client.user.findUnique({ where: { id: data.ownerId }, select: { isBot: true, active: true } });
  if (!ownerUser || !ownerUser.active || ownerUser.isBot) throw new Error("负责人不存在或已停用");
  const memberIds = [...new Set((input.memberIds ?? []).filter((id) => id && id !== data.ownerId))];
  if (memberIds.length && (await client.user.count({ where: { id: { in: memberIds }, active: true, isBot: false } })) !== memberIds.length) throw new Error("有成员不存在或已停用");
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
  if (input.createDoc) await createProjectSpace(client as Tx, p, { actorId: user.id, createOverview: true });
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
  await assertEditTask(client, user, t);
  const data = parseInput(timeLogSchema, input);
  const log = await client.timeLog.create({ data: { ...data, taskId, userId: user.id } });
  await audit(client, { entityType: "task", entityId: taskId, action: "timelog", detail: `登记了 ${data.hours} 小时工时`, userId: user.id });
  return log;
}

/** 删除工时记录：本人登记的，或项目负责人 / 管理员 */
export async function deleteTimeLog(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  const log = await client.timeLog.findUnique({ where: { id }, include: { task: true } });
  if (!log) throw new Error("工时记录不存在");
  if (log.userId !== user.id) {
    const t = log.task;
    if (!t) throw new Error("任务不存在");
    if (t.projectId) await assertManageProject(user, t.projectId, client);
    else if (t.reporterId !== user.id) throw new Error("只有登记人或任务创建人可以删除工时记录");
  }
  await client.timeLog.delete({ where: { id } });
}

/** 把任务（连同子任务）移入 / 移出项目：重新编号，里程碑与任务类型清空；子任务跟随父任务 */
/** 移动会删掉任务上非活跃的 Orca 研发运行：先拿写锁再读运行状态，期间新派的单不会被当成旧运行删掉 */
export function moveTaskToProject(client: DbClient, user: ServiceActor, taskId: string, targetProjectId: string | null): Promise<{ before: Task; after: Task }> {
  return runSqliteImmediateTx(client, (tx) => moveTaskToProjectLocked(tx, user, taskId, targetProjectId));
}

async function moveTaskToProjectLocked(client: OrcaWriteTx, user: ServiceActor, taskId: string, targetProjectId: string | null): Promise<{ before: Task; after: Task }> {
  const before = await client.task.findUnique({
    where: { id: taskId },
    include: {
      project: { select: { id: true, name: true } },
      subtasks: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          assigneeId: true,
          orcaRun: { select: { id: true, status: true } },
          assignee: { select: { id: true, isBot: true, orcaVirtualBot: { select: { botId: true } } } },
          collaborators: { select: { userId: true } },
        },
      },
      orcaRun: { select: { id: true, status: true } },
      assignee: { select: { id: true, isBot: true, orcaVirtualBot: { select: { botId: true } } } },
      collaborators: { select: { userId: true } },
    },
  });
  if (!before) throw new Error("任务不存在");
  if (before.parentId) throw new Error("子任务跟随父任务，请移动父任务");
  if (before.projectId === targetProjectId) return { before, after: before };
  const activeRunBlocking = [before.orcaRun, ...before.subtasks.map((s) => s.orcaRun)].some(
    (r) => r && !["DRAFT", "HANDED_OFF", "MERGED", "FAILED", "CANCELED"].includes(r.status),
  );
  if (activeRunBlocking) {
    throw new Error("该任务或子任务有正在进行的 Orca 自动研发流程，请先中止后再移动项目");
  }
  await assertEditTask(client, user, before);
  if (targetProjectId) {
    const movingNodes = [
      { id: before.id, assigneeId: before.assigneeId, collaborators: before.collaborators },
      ...before.subtasks.map((st) => ({ id: st.id, assigneeId: st.assigneeId, collaborators: st.collaborators })),
    ];
    const cannotAssignInTarget = !(await canAssignTaskAssignee(user, targetProjectId, client));
    if (cannotAssignInTarget && movingNodes.some((n) => n.assigneeId)) {
      throw new PmsForbiddenError("仅项目管理者可安排任务负责人", {
        entityId: taskId,
        detail: `越权拦截：非目标项目管理者尝试把已指派负责人的任务移入项目（taskId: ${taskId}, projectId: ${targetProjectId}）`,
      });
    }
    if (cannotAssignInTarget && movingNodes.some((n) => n.collaborators.length > 0)) {
      throw new PmsForbiddenError("仅任务负责人或项目管理者可管理协作者", {
        entityId: taskId,
        detail: `越权拦截：非目标项目管理者尝试把已指派协作者的任务移入项目（taskId: ${taskId}, projectId: ${targetProjectId}）`,
      });
    }
  }
  let target: { id: string; name: string } | null = null;
  if (targetProjectId) {
    target = await client.project.findUnique({ where: { id: targetProjectId }, select: { id: true, name: true, ownerId: true } });
    if (!target) throw new Error("项目不存在");
    if (!(await canEditProjectTasks(user, targetProjectId, client))) throw new Error("只有目标项目的成员可以把任务移入该项目");
  }

  // Minor 14：校验父任务与全部子任务上的 Orca 虚拟执行者；移出项目或目标项目未挂载该 Bot 时自动清空，防止越权残留
  const targetMountedBotIds = targetProjectId
    ? new Set(
        (await client.projectOrcaBot.findMany({ where: { projectId: targetProjectId }, select: { botId: true } })).map((x) => x.botId),
      )
    : new Set<string>();
  const clearAssigneeTaskIds = new Set<string>();
  for (const node of [
    { id: before.id, assignee: before.assignee },
    ...before.subtasks.map((s) => ({ id: s.id, assignee: s.assignee })),
  ]) {
    const botId = node.assignee?.isBot ? node.assignee.orcaVirtualBot?.botId : null;
    if (botId && (!targetProjectId || !targetMountedBotIds.has(botId))) {
      clearAssigneeTaskIds.add(node.id);
    }
  }

  const nodes = [before, ...before.subtasks];
  // Minor 14：清理旧项目上的非活跃 TaskOrcaRun（含 MERGED/DRAFT/FAILED/CANCELED），彻底杜绝 projectId 漂移
  const staleRunIds = [before.orcaRun?.id, ...before.subtasks.map((s) => s.orcaRun?.id)].filter((x): x is string => !!x);
  if (staleRunIds.length > 0) {
    await orcaRunWrites(client).deleteMany({ where: { id: { in: staleRunIds } } });
  }

  for (const { id, assigneeId } of nodes) {
    const no = await nextTaskNo(client, targetProjectId);
    const moved = await client.task.update({
      where: { id },
      data: {
        projectId: targetProjectId,
        no,
        milestoneId: null,
        typeId: null,
        ...(clearAssigneeTaskIds.has(id) ? { assigneeId: null } : {}),
      },
    });
    await emitWorkflowEvent(client, { type: "task.assignee_changed", entityId: id, from: assigneeId, to: moved.assigneeId, actorId: user.id });
  }
  const sourceName = before.project?.name ?? null;
  const detail = target
    ? sourceName
      ? `从项目「${sourceName}」移到项目「${target.name}」`
      : `移入项目「${target.name}」`
    : `移出项目「${sourceName ?? ""}」，成为独立任务`;
  await audit(client, { entityType: "task", entityId: taskId, action: "updated", detail, userId: user.id });
  if (before.projectId) await audit(client, { entityType: "project", entityId: before.projectId, action: "task_moved", detail: before.title, userId: user.id });
  if (targetProjectId) await audit(client, { entityType: "project", entityId: targetProjectId, action: "task_moved", detail: before.title, userId: user.id });
  const after = (await client.task.findUniqueOrThrow({ where: { id: taskId } })) as Task;
  return { before: before as unknown as Task, after };
}

/**
 * 事务外落越权审计：PmsForbiddenError 在服务内抛出时事务会回滚，
 * 调用方必须用本助手包裹（事务）调用，确保 denied 审计用根连接写入且不重复。
 */
export async function withPmsDenialAudit<T>(user: { id: string }, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PmsForbiddenError && !(err as PmsForbiddenError & { denialRecorded?: boolean }).denialRecorded) {
      (err as PmsForbiddenError & { denialRecorded?: boolean }).denialRecorded = true;
      const { db: rootDb } = await import("@/lib/db");
      await audit(rootDb, {
        entityType: "task",
        entityId: err.deniedAudit.entityId,
        action: "denied",
        detail: err.deniedAudit.detail,
        userId: user.id,
      });
    }
    throw err;
  }
}
