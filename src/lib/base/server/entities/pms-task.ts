/**
 * pms.task 实体适配器：任务表的可见性（参与人规则）、筛选 / 排序下推、行 hydration（关联、交付物、行级权限）与读写。
 * 写操作复用 pms 服务（编号、审计、通知、移动项目），业务校验错误统一转成 BaseError(422)。
 */
import { format } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import type { DeliverableSummary, FieldDefinition, RowDTO, RowInput, RowPatch } from "@/lib/base/core/types";
import { isSystemFieldId } from "@/lib/base/templates";
import { validatePropertyValue } from "@/lib/docs/database/engine";
import { isReadonlyFieldType } from "@/lib/base/core/types";
import type { ViewFilter } from "@/lib/docs/database/types";
import { hasPermission } from "@/lib/permissions";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import * as pms from "@/lib/pms/service";
import { PmsForbiddenError } from "@/lib/pms/access";
import { canEditTask, canViewTask, standaloneAudienceIds, taskAudienceIds, taskVisibleWhere } from "@/lib/pms/task-access";
import { loadTaskAttachmentSummaries } from "@/lib/pms/task-attachments";
import { formatTaskAttachmentSummaryText } from "@/lib/pms/task-attachment-types";
import { taskCode, taskSearchWhere } from "@/lib/pms/task-project";
import { listAccessibleOrcaVirtualUsersForBase } from "@/lib/orca/virtual-user";
import { loadHiddenOrcaVirtualUsers } from "@/lib/orca/bot-identity";
import { loadBotIntroducers } from "@/lib/orca/introducer";
import { accessibleBotWhere } from "@/lib/orca/ownership";
import { loadLatestDeliverableSummaries } from "../deliverables";
import type { EntityAdapter } from "../sources/entity";
import { dateFilterWhere, idFilterWhere, numberFilterWhere, textFilterWhere } from "../sources/entity";
import { BaseError, type BaseContext } from "../source";
import { ORCA_TASK_EXT_KEY } from "@/lib/orca/task-origin";

type Where = Prisma.TaskWhereInput;

const day = (d: Date | null | undefined): string | undefined => (d ? format(d, "yyyy-MM-dd") : undefined);

function asBaseError(e: unknown): never {
  if (e instanceof BaseError) throw e;
  if (e instanceof PmsForbiddenError) throw e;
  if (e instanceof Error) throw new BaseError(422, e.message);
  throw e;
}

// ── 筛选 / 排序下推 ──

/** 用户行对查看者的可见性：人类全员可见；Orca 虚拟执行者仅 Bot 所有者 / 被授权人可见（防过滤探针） */
function visibleUserPredicate(viewerId: string) {
  return { OR: [{ isBot: false }, { orcaVirtualBot: { bot: accessibleBotWhere(viewerId) } }] };
}

function compileFilter(ctx: BaseContext, f: ViewFilter, field: FieldDefinition): Where | null {
  if (!isSystemFieldId(field.id)) return null; // 扩展列进内存评估
  const v = f.value;
  switch (field.id) {
    case "sys_title":
      return textFilterWhere("title", f.operator, v);
    case "sys_description":
      return textFilterWhere("description", f.operator, v);
    case "sys_status":
    case "sys_priority": {
      const column = field.system!.key;
      return idFilterWhere(column, f.operator, v);
    }
    case "sys_assignee": {
      // 正向匹配需同步满足「该用户行对查看者可见」：隐藏的 Bot 负责人过滤恒不命中，无法被探针确认
      if ((f.operator === "equals" || f.operator === "contains") && typeof v === "string" && v) {
        return { assigneeId: v, assignee: visibleUserPredicate(ctx.user.id) } as Where;
      }
      // 负向匹配同理：对查看者隐藏的 id 等价于不存在的 id——所有行都命中，不能反向确认「哪一行有该 Bot」
      if ((f.operator === "not_equals" || f.operator === "not_contains") && typeof v === "string" && v) {
        return { NOT: { assigneeId: v, assignee: visibleUserPredicate(ctx.user.id) } } as Where;
      }
      return idFilterWhere("assigneeId", f.operator, v);
    }
    case "sys_reporter":
      return idFilterWhere("reporterId", f.operator, v);
    case "sys_collaborators": {
      const id = typeof v === "string" ? v : "";
      switch (f.operator) {
        case "contains":
          // 与 sys_assignee 同理：隐藏 Bot 协作人过滤恒不命中
          return id ? { collaborators: { some: { userId: id, user: visibleUserPredicate(ctx.user.id) } } } : null;
        case "not_contains":
          // 与正向同理：隐藏 id 等价于不存在的 id，负向过滤不得反向暴露「哪一行有该 Bot」
          return id ? { NOT: { collaborators: { some: { userId: id, user: visibleUserPredicate(ctx.user.id) } } } } : null;
        case "is_empty":
          // 「可见协作人」为空：隐藏 Bot 协作人对查看者不计数
          return { collaborators: { none: { user: visibleUserPredicate(ctx.user.id) } } };
        case "is_not_empty":
          return { collaborators: { some: { user: visibleUserPredicate(ctx.user.id) } } };
        default:
          return null;
      }
    }
    case "sys_project":
      return idFilterWhere("projectId", f.operator, v);
    case "sys_milestone":
      return idFilterWhere("milestoneId", f.operator, v);
    case "sys_parent":
      return idFilterWhere("parentId", f.operator, v);
    case "sys_startDate":
    case "sys_dueDate":
    case "sys_completedAt":
    case "sys_createdAt":
    case "sys_updatedAt":
      return dateFilterWhere(field.system!.key, f.operator, v);
    case "sys_estimateHours":
      return numberFilterWhere("estimateHours", f.operator, v);
    case "sys_attachments":
      if (f.operator === "is_empty") return { attachments: { none: { scope: "ATTACHMENT" } } };
      if (f.operator === "is_not_empty") return { attachments: { some: { scope: "ATTACHMENT" } } };
      return null;
    default:
      return null;
  }
}

const SORTABLE: Record<string, string> = {
  sys_title: "title",
  sys_startDate: "startDate",
  sys_dueDate: "dueDate",
  sys_completedAt: "completedAt",
  sys_createdAt: "createdAt",
  sys_updatedAt: "updatedAt",
  sys_estimateHours: "estimateHours",
};
const DATE_COLUMNS = new Set(["startDate", "dueDate", "completedAt"]);

function compileSort(s: { propertyId: string; direction: "asc" | "desc" }, field: FieldDefinition): object[] | null {
  if (!isSystemFieldId(field.id)) return null;
  const column = SORTABLE[field.id];
  if (!column) return null;
  if (DATE_COLUMNS.has(column) && s.direction === "asc") return [{ [column]: { sort: "asc", nulls: "last" } }];
  return [{ [column]: s.direction }];
}

function compileSearch(_ctx: BaseContext, text: string): Where {
  return taskSearchWhere(text);
}

function compileScope(_ctx: BaseContext, scope: Record<string, string>): Where {
  const and: Where[] = [];
  if (scope.projectId) and.push({ projectId: scope.projectId });
  if (scope.parentId) and.push({ parentId: scope.parentId });
  if (scope.standalone === "1") and.push({ projectId: null });
  return and.length ? (and.length === 1 ? and[0] : { AND: and }) : {};
}

// ── 行 hydration ──

type TaskRow = Prisma.TaskGetPayload<{
  include: { project: { select: { id: true; name: true; code: true; icon: true } }; milestone: { select: { id: true; name: true } }; parent: { select: { id: true; title: true } }; collaborators: true };
}>;

const ROW_INCLUDE = {
  project: { select: { id: true, name: true, code: true, icon: true } },
  milestone: { select: { id: true, name: true } },
  parent: { select: { id: true, title: true } },
  collaborators: true,
} as const;

function slimRow(t: TaskRow): RowDTO {
  const ext = parseExt(t.ext);
  return {
    id: t.id,
    title: t.title,
    icon: null,
    cover: null,
    sortOrder: t.sortOrder,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    properties: {
      sys_status: t.status,
      sys_priority: t.priority,
      ...(t.assigneeId ? { sys_assignee: t.assigneeId } : {}),
      sys_collaborators: t.collaborators.map((c) => c.userId),
      sys_reporter: t.reporterId,
      sys_project: t.projectId ? [t.projectId] : [],
      sys_milestone: t.milestoneId ? [t.milestoneId] : [],
      sys_parent: t.parentId ? [t.parentId] : [],
      ...(t.startDate ? { sys_startDate: day(t.startDate) } : {}),
      ...(t.dueDate ? { sys_dueDate: day(t.dueDate) } : {}),
      ...(t.completedAt ? { sys_completedAt: day(t.completedAt) } : {}),
      sys_createdAt: t.createdAt.toISOString(),
      sys_updatedAt: t.updatedAt.toISOString(),
      ...(t.estimateHours != null ? { sys_estimateHours: t.estimateHours } : {}),
      ...(t.description ? { sys_description: t.description } : {}),
      sys_title: t.title,
      sys_code: taskCode(t),
      ...ext,
    },
  };
}

function parseExt(json: string): Record<string, string | number | boolean | string[]> {
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string | number | boolean | string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k === ORCA_TASK_EXT_KEY) continue; // Orca 同步溯源保留键，不作为自定义列泄露
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
      else if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[k] = v as string[];
    }
    return out;
  } catch {
    return {};
  }
}

/** 一页任务的行级权限：项目任务批量按成员 / 负责人 / pms:manage 计算；独立任务按参与人规则 */
async function batchPerms(ctx: BaseContext, rows: TaskRow[]): Promise<Map<string, { canEdit: boolean; canDelete: boolean }>> {
  const out = new Map<string, { canEdit: boolean; canDelete: boolean }>();
  const projectIds = [...new Set(rows.map((t) => t.projectId).filter((x): x is string => !!x))];
  const memberships = projectIds.length
    ? await ctx.client.projectMember.findMany({ where: { userId: ctx.user.id, projectId: { in: projectIds } }, select: { projectId: true, role: true } })
    : [];
  const owners = projectIds.length ? await ctx.client.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, ownerId: true } }) : [];
  const memberRole = new Map(memberships.map((m) => [m.projectId, m.role]));
  const ownerOf = new Map(owners.map((p) => [p.id, p.ownerId]));
  const manageAll = hasPermission(ctx.user.permissions, "pms:manage");
  const manage = (pid: string) => manageAll || ownerOf.get(pid) === ctx.user.id || memberRole.get(pid) === "owner";
  const editProject = (pid: string) => manage(pid) || (memberRole.has(pid) && memberRole.get(pid) !== "viewer");

  // 独立任务：父任务的参与人也算
  const parentIds = [...new Set(rows.filter((t) => !t.projectId && t.parentId).map((t) => t.parentId!))];
  const parents = parentIds.length
    ? await ctx.client.task.findMany({ where: { id: { in: parentIds } }, select: { id: true, reporterId: true, assigneeId: true, collaborators: { select: { userId: true } } } })
    : [];
  const parentById = new Map(parents.map((p) => [p.id, p]));
  const participates = (ref: { reporterId: string; assigneeId: string | null; collaborators?: { userId: string }[] }, collaborators: { userId: string }[]) => {
    if (ref.reporterId === ctx.user.id || ref.assigneeId === ctx.user.id) return true;
    if (collaborators.some((c) => c.userId === ctx.user.id)) return true;
    return false;
  };

  for (const t of rows) {
    if (t.projectId) {
      const can = editProject(t.projectId);
      out.set(t.id, { canEdit: can, canDelete: can });
    } else {
      let canEdit = participates(t, t.collaborators);
      if (!canEdit && t.parentId) {
        const parent = parentById.get(t.parentId);
        if (parent) canEdit = participates(parent, parent.collaborators);
      }
      out.set(t.id, { canEdit, canDelete: t.reporterId === ctx.user.id });
    }
  }
  return out;
}

/** 他人私有 Orca Bot 的虚拟用户 id → 按任务所属项目投影出的引入人 id（v5 #6）；查不到引入人时为 null */
async function hiddenAssigneeProjector(ctx: BaseContext, rows: { projectId: string | null; ids: (string | null)[] }[]) {
  const hidden = await loadHiddenOrcaVirtualUsers(ctx.client, ctx.user, rows.flatMap((r) => r.ids));
  const byProject = new Map<string | null, Map<string, string>>();
  if (hidden.size) {
    for (const projectId of new Set(rows.map((r) => r.projectId))) {
      const intro = await loadBotIntroducers(ctx.client, [...hidden.values()].map((h) => h.botId), projectId);
      byProject.set(projectId, new Map([...hidden].flatMap(([vu, h]) => (intro.has(h.botId) ? [[vu, intro.get(h.botId)!.id] as const] : []))));
    }
  }
  return {
    hidden,
    project: (projectId: string | null, id: string | null): string | null => (id && hidden.has(id) ? (byProject.get(projectId)?.get(id) ?? null) : id),
  };
}

/** 负责人 / 协作人是他人私有 Orca Bot 的行：对无权查看者投影为引入人 id（v5 #6），Bot 的虚拟用户 id 绝不出现 */
async function maskHiddenAssignees<T extends { projectId: string | null; assigneeId: string | null; collaborators?: { userId: string }[] }>(ctx: BaseContext, rows: T[]): Promise<T[]> {
  const { hidden, project } = await hiddenAssigneeProjector(ctx, rows.map((t) => ({ projectId: t.projectId, ids: [t.assigneeId, ...(t.collaborators ?? []).map((c) => c.userId)] })));
  if (!hidden.size) return rows;
  return rows.map((t) => {
    const collaborators = t.collaborators?.flatMap((c) => {
      const id = project(t.projectId, c.userId);
      return id ? [{ ...c, userId: id }] : [];
    });
    return {
      ...t,
      assigneeId: project(t.projectId, t.assigneeId),
      ...(collaborators ? { collaborators: collaborators.filter((c, i) => collaborators.findIndex((x) => x.userId === c.userId) === i) } : {}),
    };
  });
}

async function loadRows(ctx: BaseContext, tableRef: string, ids: string[], fields: FieldDefinition[]): Promise<RowDTO[]> {
  if (!ids.length) return [];
  const rows = await maskHiddenAssignees(ctx, await ctx.client.task.findMany({ where: { id: { in: ids } }, include: ROW_INCLUDE }));
  const byId = new Map(rows.map((t) => [t.id, t]));
  const perms = await batchPerms(ctx, rows);

  // 交付物与显式附件与关联资料：批量聚合当前页行的摘要
  const deliverableFields = fields.filter((f) => f.type === "deliverable" && !f.deletedAt).map((f) => f.id);
  const [summaries, attachmentSummaries] = await Promise.all([
    deliverableFields.length ? loadLatestDeliverableSummaries(ctx.client, "base", tableRef, ids) : Promise.resolve(new Map<string, Record<string, DeliverableSummary>>()),
    loadTaskAttachmentSummaries(ctx.client, ids),
  ]);

  const customFields = fields.filter((f) => !isSystemFieldId(f.id));
  const liveCustomIds = new Set(customFields.filter((f) => !f.deletedAt).map((f) => f.id));

  return ids.flatMap((id) => {
    const t = byId.get(id);
    if (!t) return [];
    const slim = slimRow(t);
    const ext = parseExt(t.ext);
    const properties = { ...slim.properties };
    // 扩展列只保留存活字段；sys_* 不允许被 ext 覆盖
    for (const key of Object.keys(ext)) {
      if (isSystemFieldId(key) || !liveCustomIds.has(key)) delete properties[key];
    }
    for (const key of Object.keys(properties)) {
      if (!isSystemFieldId(key) && !liveCustomIds.has(key)) delete properties[key];
    }
    delete properties.sys_project;
    delete properties.sys_milestone;
    delete properties.sys_parent;
    const deliverables: RowDTO["deliverables"] = {};
    for (const fid of deliverableFields) deliverables[fid] = summaries.get(id)?.[fid] ?? null;
    const attSummary = attachmentSummaries.get(id) ?? null;
    const attText = formatTaskAttachmentSummaryText(attSummary);
    if (attText) properties.sys_attachments = attText;
    else delete properties.sys_attachments;
    const row: RowDTO = {
      ...slim,
      properties,
      code: taskCode(t),
      relations: {
        sys_project: { items: t.project ? [{ id: t.project.id, title: t.project.name, icon: t.project.icon }] : [], total: t.project ? 1 : 0 },
        sys_milestone: { items: t.milestone ? [{ id: t.milestone.id, title: t.milestone.name, icon: null }] : [], total: t.milestone ? 1 : 0 },
        sys_parent: { items: t.parent ? [{ id: t.parent.id, title: t.parent.title, icon: null }] : [], total: t.parent ? 1 : 0 },
      },
      imSource: t.sourceConversationId ? { conversationId: t.sourceConversationId, messageId: t.sourceMessageId, visible: t.sourceVisible } : null,
      perms: perms.get(id) ?? { canEdit: false, canDelete: false },
      deliverables,
      attachments: attSummary,
    };
    return [row];
  });
}

// ── 写入映射 ──

const READONLY_SYSTEM = new Set([
  "sys_code",
  "sys_reporter",
  "sys_completedAt",
  "sys_createdAt",
  "sys_updatedAt",
  "sys_imSource",
  "sys_deliverable",
  "sys_attachments",
]);

function checkReadonlyWrites(fields: FieldDefinition[], properties: Record<string, unknown>) {
  const byId = new Map(fields.map((f) => [f.id, f]));
  for (const key of Object.keys(properties)) {
    const field = byId.get(key);
    if (field && READONLY_SYSTEM.has(key)) throw new BaseError(422, `字段「${field.name}」不能直接修改`);
    if (field && !isSystemFieldId(key) && (isReadonlyFieldType(field.type) || field.type === "deliverable")) throw new BaseError(422, `字段「${field.name}」不能直接修改`);
  }
}

function mapTaskInput(properties: Record<string, unknown>): { input: pms.TaskInput; ext: Record<string, unknown> } {
  const input: pms.TaskInput = {};
  if (typeof properties.sys_status === "string") input.status = properties.sys_status as never;
  if (typeof properties.sys_priority === "string") input.priority = properties.sys_priority as never;
  if (properties.sys_assignee !== undefined) input.assigneeId = typeof properties.sys_assignee === "string" && properties.sys_assignee ? properties.sys_assignee : null;
  // 多值字段清空时前端写 null：与空数组同义，漏掉会让「移除最后一位协作人」静默无效
  if (properties.sys_collaborators === null) input.collaboratorIds = [];
  else if (Array.isArray(properties.sys_collaborators)) input.collaboratorIds = properties.sys_collaborators.filter((x): x is string => typeof x === "string");
  if (properties.sys_startDate !== undefined) input.startDate = typeof properties.sys_startDate === "string" ? properties.sys_startDate : null;
  if (properties.sys_dueDate !== undefined) input.dueDate = typeof properties.sys_dueDate === "string" ? properties.sys_dueDate : null;
  if (properties.sys_estimateHours !== undefined) input.estimateHours = typeof properties.sys_estimateHours === "number" ? properties.sys_estimateHours : null;
  if (properties.sys_description !== undefined) input.description = typeof properties.sys_description === "string" ? properties.sys_description : null;
  if (properties.sys_milestone === null) input.milestoneId = null;
  else if (Array.isArray(properties.sys_milestone)) input.milestoneId = properties.sys_milestone[0] ?? null;
  const ext: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (!isSystemFieldId(key)) ext[key] = value;
  }
  return { input, ext };
}

function validateCustomValues(fields: FieldDefinition[], ext: Record<string, unknown>) {
  const byId = new Map(fields.filter((f) => !isSystemFieldId(f.id)).map((f) => [f.id, f]));
  for (const [key, value] of Object.entries(ext)) {
    const field = byId.get(key);
    if (!field || field.deletedAt) throw new BaseError(422, `字段 ${key} 不存在`);
    if (value === null) continue;
    const message = validatePropertyValue(field as never, value);
    if (message) throw new BaseError(422, message);
  }
}

/** 表格里「新建记录」先插入空行、再在单元格里填写标题：空标题先用占位名 */
const UNTITLED_TASK_TITLE = "未命名任务";

async function create(ctx: BaseContext, _tableRef: string, input: RowInput, fields: FieldDefinition[]): Promise<string> {
  const title = (input.title ?? "").trim() || UNTITLED_TASK_TITLE;
  const properties = input.properties ?? {};
  checkReadonlyWrites(fields, properties);
  const { input: taskInput, ext } = mapTaskInput(properties);
  validateCustomValues(fields, ext);
  const projectId = input.relations?.sys_project?.[0] ?? null;
  if (input.relations?.sys_parent?.[0]) taskInput.parentId = input.relations.sys_parent[0];
  if (input.relations?.sys_milestone?.[0]) taskInput.milestoneId = input.relations.sys_milestone[0];
  try {
    const t = await pms.createTask(ctx.client, actor(ctx), projectId, { ...taskInput, title, ext });
    return t.id;
  } catch (e) {
    asBaseError(e);
  }
}

function actor(ctx: BaseContext) {
  return ctx.user;
}

async function update(ctx: BaseContext, _tableRef: string, rowId: string, patch: RowPatch, fields: FieldDefinition[]): Promise<void> {
  if (!(await canViewTask(ctx.client, ctx.user, rowId))) throw new BaseError(404, "记录不存在");
  const current = await ctx.client.task.findUniqueOrThrow({ where: { id: rowId } });
  if (!(await canEditTask(ctx.client, ctx.user, current))) throw new BaseError(403, "只有任务的创建人、负责人或协作人可以编辑该任务");
  const properties = patch.properties ?? {};
  checkReadonlyWrites(fields, properties);
  try {
    // 项目移动先行
    if (patch.relations && "sys_project" in patch.relations) {
      const target = patch.relations.sys_project?.[0] ?? null;
      if (target !== current.projectId) await pms.moveTaskToProject(ctx.client, actor(ctx), rowId, target);
    }
    const { input: taskInput, ext } = mapTaskInput(properties);
    validateCustomValues(fields, ext);
    if (patch.title !== undefined) taskInput.title = patch.title;
    if (patch.relations?.sys_milestone) taskInput.milestoneId = patch.relations.sys_milestone[0] ?? null;
    if (patch.relations?.sys_parent) taskInput.parentId = patch.relations.sys_parent[0] ?? null;
    if (Object.keys(taskInput).length || Object.keys(ext).length) {
      await pms.updateTask(ctx.client, actor(ctx), rowId, { ...taskInput, ...(Object.keys(ext).length ? { ext } : {}) });
    }
    // 定位放在最后：改状态会先把任务排到末尾，这里再按落点归位
    if (patch.position) {
      const { renumbered } = await pms.placeTask(ctx.client, actor(ctx), rowId, patch.position);
      if (renumbered && ctx.onReordered) {
        const { projectId } = await ctx.client.task.findUniqueOrThrow({ where: { id: rowId }, select: { projectId: true } });
        ctx.onReordered(projectId ? await taskAudienceIds(ctx.client, rowId) : await standaloneAudienceIds(ctx.client));
      }
    }
  } catch (e) {
    asBaseError(e);
  }
}

async function remove(ctx: BaseContext, _tableRef: string, rowIds: string[]): Promise<string[]> {
  const unique = [...new Set(rowIds)];
  const deleted: string[] = [];
  let forbidden = 0;
  for (const id of unique) {
    const t = await ctx.client.task.findUnique({ where: { id } });
    if (!t || !(await canViewTask(ctx.client, ctx.user, id))) continue;
    const isOwner = t.projectId ? false : t.reporterId === ctx.user.id;
    try {
      if (!t.projectId && !isOwner) {
        forbidden += 1;
        continue;
      }
      await pms.deleteTask(ctx.client, actor(ctx), id);
      deleted.push(id);
    } catch {
      forbidden += 1;
    }
  }
  if (!deleted.length && forbidden) throw new BaseError(403, "没有删除权限");
  return deleted;
}

async function relationTargets(ctx: BaseContext, _tableRef: string, fieldId: string, q: string, scope: Record<string, string>): Promise<{ id: string; title: string; icon: string | null }[]> {
  const needle = q.trim();
  if (fieldId === "sys_project") {
    const where: Prisma.ProjectWhereInput = {
      AND: [
        await projectScopeWhere(ctx.client, ctx.user),
        { NOT: { code: { startsWith: "TODO-" } } },
        ...(needle ? [{ OR: [{ name: { contains: needle } }, { code: { contains: needle.toUpperCase() } }] } as Prisma.ProjectWhereInput] : []),
      ],
    };
    const rows = await ctx.client.project.findMany({ where, take: 20, orderBy: { updatedAt: "desc" }, select: { id: true, name: true, icon: true } });
    return rows.map((p) => ({ id: p.id, title: p.name, icon: p.icon }));
  }
  if (fieldId === "sys_milestone") {
    const where: Prisma.MilestoneWhereInput = {
      project: { AND: [await projectScopeWhere(ctx.client, ctx.user), { NOT: { code: { startsWith: "TODO-" } } }] },
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(needle ? { name: { contains: needle } } : {}),
    };
    const rows = await ctx.client.milestone.findMany({ where, take: 20, orderBy: { createdAt: "desc" }, select: { id: true, name: true } });
    return rows.map((m) => ({ id: m.id, title: m.name, icon: null }));
  }
  if (fieldId === "sys_parent") {
    const visible = await taskVisibleWhere(ctx.client, ctx.user);
    const and: Where[] = [visible, { parentId: null }];
    if (scope.projectId) and.push({ projectId: scope.projectId });
    if (scope.standalone === "1") and.push({ projectId: null });
    if (needle) and.push(compileSearch(ctx, needle));
    const rows = await ctx.client.task.findMany({ where: { AND: and }, take: 20, orderBy: { updatedAt: "desc" }, include: { project: { select: { code: true } } } });
    return rows.map((t) => ({ id: t.id, title: `${taskCode(t)} ${t.title}`, icon: null }));
  }
  return [];
}

export const pmsTaskAdapter: EntityAdapter = {
  entityKey: "pms.task",
  requiredPermission: "pms:view",
  writePermission: "pms:view",
  managePermission: "pms:manage",
  moduleKey: "pms",

  visibleWhere: (ctx) => taskVisibleWhere(ctx.client, ctx.user) as Promise<Where>,
  compileFilter,
  compileSort,
  compileSearch,
  compileScope,

  count: (ctx, where) => ctx.client.task.count({ where: where as Where }),
  findIds: async (ctx, where, orderBy, skip, take) => {
    const rows = await ctx.client.task.findMany({ where: where as Where, orderBy: orderBy as never, skip, take, select: { id: true } });
    return rows.map((r) => r.id);
  },
  loadRows: (ctx, tableRef, ids, fields) => loadRows(ctx, tableRef, ids, fields),
  loadSlim: async (ctx, where, cap) => {
    const rows = await ctx.client.task.findMany({ where: where as Where, include: ROW_INCLUDE, take: cap, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }] });
    return (await maskHiddenAssignees(ctx, rows)).map(slimRow);
  },
  groupCounts: async (ctx, where, fieldId) => {
    const column: Record<string, string> = { sys_status: "status", sys_priority: "priority", sys_assignee: "assigneeId", sys_project: "projectId", sys_milestone: "milestoneId" };
    const col = column[fieldId];
    if (!col) return null;
    const rows = (await ctx.client.task.groupBy({ by: [col], where: where as Where, _count: { _all: true } } as never)) as Array<Record<string, string | null> & { _count: { _all: number } }>;
    if (fieldId !== "sys_assignee") return rows.map((r) => ({ key: r[col] ?? null, count: r._count._all }));
    // 他人私有 Orca Bot 负责人的分组键按任务所属项目投影为引入人（v5 #6），不外泄虚拟用户 id
    const byProject = (await ctx.client.task.groupBy({ by: ["assigneeId", "projectId"], where: where as Where, _count: { _all: true } } as never)) as Array<{ assigneeId: string | null; projectId: string | null; _count: { _all: number } }>;
    const { project } = await hiddenAssigneeProjector(ctx, byProject.map((r) => ({ projectId: r.projectId, ids: [r.assigneeId] })));
    const merged = new Map<string | null, number>();
    for (const r of byProject) {
      const key = project(r.projectId, r.assigneeId);
      merged.set(key, (merged.get(key) ?? 0) + r._count._all);
    }
    return [...merged].map(([key, count]) => ({ key, count }));
  },
  // 状态 / 优先级是枚举列（值域就是选项，非空）：按选项顺序分桶下推排序，2 万行也不走内存评估
  rankColumn: (field) => (field.id === "sys_status" || field.id === "sys_priority" ? (field.system?.key ?? null) : null),
  countBy: async (ctx, where, columns) => {
    const rows = (await ctx.client.task.groupBy({ by: columns, where: where as Where, _count: { _all: true } } as never)) as Array<Record<string, string | null> & { _count: { _all: number } }>;
    return rows.map((r) => ({ key: columns.map((c) => r[c] ?? null), count: r._count._all }));
  },

  create,
  update,
  remove,
  rowHref: (row) => `/pms/tasks/${row.id}`,
  defaultOrder: [{ sortOrder: "asc" }],
  relationTargets,
  audience: (ctx, rowIds) => taskAudienceIds(ctx.client, rowIds[0]),
  extraMembers: (ctx) => listAccessibleOrcaVirtualUsersForBase(ctx.client, ctx.user),
};
