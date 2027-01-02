/**
 * 流程的列表、新建、草稿、启停、归档与成员（不依赖 next/*）。
 * 每个入口都经 access.ts 的双层校验；越权抛 WorkflowAccessError，业务上不允许的抛 WorkflowDefinitionError。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { USER_ACCESS_INCLUDE, userAccessOf } from "@/lib/auth/access";
import type { DbClient, Tx, db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";
import { WORKFLOW_DESCRIPTION_MAX, WORKFLOW_NAME_MAX, type WorkflowListItem, type WorkflowMemberItem, type WorkflowStatus } from "../definitions-shared";
import { SCHEMA_VERSION, parseDefinitionJson } from "../core/schema";
import type { ValidationIssue, WorkflowDefinition, WorkflowNode } from "../core/types";
import { validateDefinition } from "../core/validate";
import {
  WORKFLOW_MEMBER_ROLES,
  assertSqlAllowed,
  assertWorkflowAccess,
  assertWorkflowPermission,
  canOnWorkflow,
  workflowRoleOf,
  workflowScopeWhere,
  type WorkflowAclRow,
  type WorkflowAction,
  type WorkflowActor,
  type WorkflowMemberRole,
  type WorkflowRole,
} from "./access";
import { SubflowError, assertSubflowsAllowed, subflowBlocker } from "./subflow-guard";
import { providerIssues } from "./model-providers";
import { rescheduleTriggers } from "./trigger-config";

type RootClient = typeof db;

export type WorkflowDefinitionErrorCode = "invalid_input" | "invalid_definition" | "draft_conflict" | "archived" | "not_published" | "version_pending" | "approval_unavailable" | "publish_mode_changed";

export class WorkflowDefinitionError extends Error {
  constructor(
    readonly code: WorkflowDefinitionErrorCode,
    message: string,
    /** invalid_definition 时逐条列出，定位到节点与字段 */
    readonly issues: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = "WorkflowDefinitionError";
  }
}

const invalidInput = (message: string) => new WorkflowDefinitionError("invalid_input", message);

const PERSON = { id: true, name: true, avatarColor: true } as const;

const statusOf = (w: { archivedAt: Date | null; publishedVersionId: string | null; enabled: boolean }): WorkflowStatus =>
  w.archivedAt ? "archived" : !w.publishedVersionId ? "draft" : w.enabled ? "enabled" : "disabled";

/** 与 statusOf 对应的查询条件 */
const STATUS_WHERE: Record<WorkflowStatus, Prisma.WorkflowWhereInput> = {
  draft: { archivedAt: null, publishedVersionId: null },
  enabled: { archivedAt: null, publishedVersionId: { not: null }, enabled: true },
  disabled: { archivedAt: null, publishedVersionId: { not: null }, enabled: false },
  archived: { archivedAt: { not: null } },
};
const STATUSES = Object.keys(STATUS_WHERE) as WorkflowStatus[];

const PAGE_SIZE = 20;

export type WorkflowList = { items: WorkflowListItem[]; total: number; page: number; pageSize: number; counts: Record<WorkflowStatus, number> };

/** 操作人能看到元数据的流程。不指定 status 时不含已归档；counts 按当前搜索词统计 */
export async function listWorkflows(client: DbClient, userId: string, filter: { q?: string; status?: WorkflowStatus; page?: number } = {}): Promise<WorkflowList> {
  const actor = await assertWorkflowPermission(client, userId, "workflow:view");
  const q = filter.q?.trim();
  const inScope: Prisma.WorkflowWhereInput = {
    AND: [
      workflowScopeWhere(actor, "meta"),
      // 描述属于流程内容，只在看得到内容的流程里搜
      q ? { OR: [{ name: { contains: q } }, { AND: [workflowScopeWhere(actor, "content"), { description: { contains: q } }] }] } : {},
    ],
  };
  const counted = await Promise.all(STATUSES.map((s) => client.workflow.count({ where: { AND: [inScope, STATUS_WHERE[s]] } })));
  const counts = Object.fromEntries(STATUSES.map((s, i) => [s, counted[i]])) as Record<WorkflowStatus, number>;
  const total = filter.status ? counts[filter.status] : counts.draft + counts.enabled + counts.disabled;
  const page = Math.min(Math.max(1, filter.page ?? 1), Math.max(1, Math.ceil(total / PAGE_SIZE)));

  const rows = await client.workflow.findMany({
    where: { AND: [inScope, filter.status ? STATUS_WHERE[filter.status] : { archivedAt: null }] },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    select: {
      ...LIST_FIELDS,
      members: { where: { userId: actor.id }, select: { userId: true, role: true } },
      runs: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true, createdAt: true } },
    },
  });
  const versions = await client.workflowVersion.findMany({ where: { id: { in: rows.flatMap((w) => w.publishedVersionId ?? []) } }, select: { id: true, version: true } });
  const versionOf = new Map(versions.map((v) => [v.id, v.version]));

  return {
    items: rows.map((w) => ({
      ...summary(actor, w),
      version: w.publishedVersionId ? (versionOf.get(w.publishedVersionId) ?? null) : null,
      lastRun: w.runs[0] ? { status: w.runs[0].status, at: w.runs[0].createdAt } : null,
    })),
    total,
    page,
    pageSize: PAGE_SIZE,
    counts,
  };
}

const LIST_FIELDS = {
  id: true,
  name: true,
  description: true,
  ownerId: true,
  owner: { select: PERSON },
  enabled: true,
  publishedVersionId: true,
  archivedAt: true,
  updatedAt: true,
} as const satisfies Prisma.WorkflowSelect;

type SummaryRow = Prisma.WorkflowGetPayload<{ select: typeof LIST_FIELDS }> & WorkflowAclRow;

function summary(actor: WorkflowActor, w: SummaryRow): Omit<WorkflowListItem, "version" | "lastRun"> {
  const can = (action: WorkflowAction) => canOnWorkflow(actor, w, action);
  const view = can("view");
  return {
    id: w.id,
    name: w.name,
    description: view ? w.description : null,
    status: statusOf(w),
    owner: w.owner,
    role: workflowRoleOf(actor, w),
    updatedAt: w.updatedAt,
    can: { view, toggle: can("toggle"), archive: can("archive"), members: can("members") },
  };
}

export type WorkflowDetail = Omit<WorkflowListItem, "version" | "lastRun" | "role"> & {
  role: WorkflowRole;
  /** 库里的草稿无法识别（例如由更新的版本写入）时为 null，此时不得用空白画布覆盖保存 */
  draft: WorkflowDefinition | null;
  /** 保存草稿时原样传回 */
  draftRevision: number;
  /** 能否改草稿：角色与权限够用，且没有归档 */
  canEdit: boolean;
  /** 能否提交发布与回滚 */
  canPublish: boolean;
  /** 当前生效的版本号，未发布为 null */
  publishedVersion: number | null;
  /** 手动运行当前版本要填的内容；没有权限、未发布、停用或归档时为 null */
  runFields: StartField[] | null;
  pendingVersion: { version: number; approvalId: string | null } | null;
};

/** 流程详情与草稿，须能看流程内容 */
export async function getWorkflow(client: DbClient, userId: string, workflowId: string): Promise<WorkflowDetail> {
  const { actor, role } = await assertWorkflowAccess(client, userId, workflowId, "view");
  const row = await client.workflow.findUniqueOrThrow({
    where: { id: workflowId },
    select: { ...LIST_FIELDS, draftJson: true, draftRevision: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } },
  });
  const versions = await client.workflowVersion.findMany({ where: { workflowId, OR: [{ status: "PENDING" }, { id: row.publishedVersionId ?? "" }] }, select: { id: true, version: true, status: true, approvalInstanceId: true, definitionJson: true } });
  const pending = versions.find((v) => v.status === "PENDING");
  const published = versions.find((v) => v.id === row.publishedVersionId);
  const parsed = parseDefinitionJson(row.draftJson);
  // view 只对成员放行，role 一定存在
  return {
    ...summary(actor, row),
    role: role!,
    draft: parsed.ok ? parsed.definition : null,
    draftRevision: row.draftRevision,
    canEdit: canOnWorkflow(actor, row, "edit") && !row.archivedAt,
    canPublish: canOnWorkflow(actor, row, "publish") && !row.archivedAt,
    publishedVersion: published?.version ?? null,
    runFields: published && row.enabled && !row.archivedAt && canOnWorkflow(actor, row, "run") ? startFieldsOf(published.definitionJson) : null,
    pendingVersion: pending ? { version: pending.version, approvalId: pending.approvalInstanceId } : null,
  };
}

type StartField = Extract<WorkflowNode, { type: "start" }>["config"]["fields"][number];

export function startFieldsOf(definitionJson: string): StartField[] | null {
  const parsed = parseDefinitionJson(definitionJson);
  return (parsed.ok && parsed.definition.nodes.find((n) => n.type === "start")?.config.fields) || null;
}

const INITIAL_DRAFT: WorkflowDefinition = {
  schemaVersion: SCHEMA_VERSION,
  nodes: [
    { id: "start", type: "start", name: "开始", position: { x: 0, y: 0 }, config: { fields: [] } },
    { id: "end", type: "end", name: "结束", position: { x: 360, y: 0 }, config: { outputs: [] } },
  ],
  edges: [{ id: "start-end", source: "start", target: "end" }],
};

export async function createWorkflow(root: RootClient, userId: string, input: { name: string; description?: string | null }): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const actor = await assertWorkflowPermission(tx, userId, "workflow:edit");
    const name = input.name.trim();
    const description = input.description?.trim() || null;
    if (!name) throw invalidInput("请填写流程名称");
    if (name.length > WORKFLOW_NAME_MAX) throw invalidInput(`流程名称不能超过 ${WORKFLOW_NAME_MAX} 个字`);
    if (description && description.length > WORKFLOW_DESCRIPTION_MAX) throw invalidInput(`说明不能超过 ${WORKFLOW_DESCRIPTION_MAX} 个字`);
    const { id } = await tx.workflow.create({ data: { name, description, ownerId: actor.id, draftJson: JSON.stringify(INITIAL_DRAFT) }, select: { id: true } });
    await log(tx, actor, id, "created", name);
    return { id };
  });
}

/**
 * 保存草稿。baseRevision 是打开或上次保存时得到的修订号，与库里不同说明别人已保存过，抛 draft_conflict，不覆盖。
 * 草稿期就不允许非法引用与超限的内容（见 core/validate.ts），这时抛 invalid_definition 并带上逐条错误。
 * 含有 SQL 节点时另需 workflow:manage，不论是不是这次加的。AI 节点新选的模型服务须是保存的人能用的；草稿里原来就有的不拦，否则别的编辑者没法改其他内容。
 */
export async function saveWorkflowDraft(root: RootClient, userId: string, workflowId: string, input: { definition: unknown; baseRevision: number }): Promise<{ draftRevision: number }> {
  // 先过权限再校验内容，外人拿不到「内容不合法」与「流程不存在」的区别
  await assertWorkflowAccess(root, userId, workflowId, "edit");
  const checked = validateDefinition(input.definition, { mode: "draft" });
  const refuse = (issues: readonly ValidationIssue[]) => new WorkflowDefinitionError("invalid_definition", `草稿没有保存：${issues[0].message}`, issues);
  if (!checked.ok) throw refuse(checked.issues);
  const draftRevision = input.baseRevision + 1;
  return root.$transaction(async (tx) => {
    const { actor } = await openForChange(tx, userId, workflowId, "edit");
    assertSqlAllowed(actor, checked.definition);
    await checkSubflows(tx, workflowId, checked.definition);
    const { draftJson } = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { draftJson: true } });
    const unusable = await providerIssues(tx, userId, checked.definition, draftJson);
    if (unusable.length) throw refuse(unusable);
    const { count } = await tx.workflow.updateMany({ where: { id: workflowId, draftRevision: input.baseRevision }, data: { draftJson: JSON.stringify(checked.definition), draftRevision } });
    if (!count) throw new WorkflowDefinitionError("draft_conflict", "草稿已被其他人更新，请刷新后再改");
    return { draftRevision };
  });
}

/** 防环与层数，不允许时说明原因 */
export async function checkSubflows(client: DbClient, workflowId: string, definition: WorkflowDefinition): Promise<void> {
  await assertSubflowsAllowed(client, workflowId, definition).catch((e: unknown) => {
    throw e instanceof SubflowError ? invalidInput(e.message) : e;
  });
}

/** 启停触发。没有发布过的流程不能启用 */
export async function setWorkflowEnabled(root: RootClient, userId: string, workflowId: string, enabled: boolean): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "toggle");
    if (workflow.enabled === enabled) return;
    if (enabled && !workflow.publishedVersionId) throw new WorkflowDefinitionError("not_published", "流程还没有发布，不能启用");
    const blocker = enabled ? null : await subflowBlocker(tx, workflowId, "停用");
    if (blocker) throw invalidInput(blocker);
    await tx.workflow.update({ where: { id: workflowId }, data: { enabled } });
    if (enabled) await rescheduleTriggers(tx, workflowId, new Date());
    await log(tx, actor, workflowId, enabled ? "enable" : "disable", workflow.name);
  });
}

/** 归档后只读并停止触发；恢复后仍为停用，需要手动启用 */
export async function setWorkflowArchived(root: RootClient, userId: string, workflowId: string, archived: boolean): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor } = await assertWorkflowAccess(tx, userId, workflowId, "archive");
    const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { name: true, archivedAt: true } });
    if (!!workflow.archivedAt === archived) return;
    const blocker = archived ? await subflowBlocker(tx, workflowId, "归档") : null;
    if (blocker) throw invalidInput(blocker);
    await tx.workflow.update({ where: { id: workflowId }, data: archived ? { archivedAt: new Date(), enabled: false } : { archivedAt: null } });
    await log(tx, actor, workflowId, archived ? "archive" : "unarchive", workflow.name);
  });
}

/** 所有者在前，其余按加入先后；流程的任何成员都能看 */
export async function listWorkflowMembers(client: DbClient, userId: string, workflowId: string): Promise<WorkflowMemberItem[]> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const include = USER_ACCESS_INCLUDE;
  const { owner, members } = await client.workflow.findUniqueOrThrow({
    where: { id: workflowId },
    select: { owner: { include }, members: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { role: true, user: { include } } } },
  });
  const item = (u: typeof owner, role: WorkflowRole): WorkflowMemberItem => ({
    id: u.id,
    name: u.name,
    avatarColor: u.avatarColor,
    role,
    canOpen: u.active && !u.isBot && hasPermission(userAccessOf(u).permissions, "workflow:view"),
  });
  return [item(owner, "OWNER"), ...members.flatMap((m) => (isMemberRole(m.role) ? item(m.user, m.role) : []))];
}

const isMemberRole = (role: string): role is WorkflowMemberRole => (WORKFLOW_MEMBER_ROLES as readonly string[]).includes(role);

/** 添加成员或修改其角色 */
export async function setWorkflowMember(root: RootClient, userId: string, workflowId: string, input: { userId: string; role: string }): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "members");
    const { role } = input;
    if (!isMemberRole(role)) throw invalidInput("成员角色不正确");
    if (input.userId === workflow.ownerId) throw invalidInput("该成员已是流程所有者");
    const target = await tx.user.findFirst({ where: { id: input.userId, active: true, isBot: false }, select: { name: true } });
    if (!target) throw invalidInput("成员不存在或已停用");
    const key = { workflowId_userId: { workflowId, userId: input.userId } };
    const current = await tx.workflowMember.findUnique({ where: key, select: { role: true } });
    if (current?.role === role) return;
    await tx.workflowMember.upsert({ where: key, create: { workflowId, userId: input.userId, role }, update: { role } });
    await log(tx, actor, workflowId, current ? "update" : "member_added", `${workflow.name}：${target.name} ${role}`);
  });
}

export async function removeWorkflowMember(root: RootClient, userId: string, workflowId: string, memberUserId: string): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "members");
    const member = await tx.workflowMember.findUnique({ where: { workflowId_userId: { workflowId, userId: memberUserId } }, select: { id: true, user: { select: { name: true } } } });
    if (!member) return;
    await tx.workflowMember.delete({ where: { id: member.id } });
    await log(tx, actor, workflowId, "member_removed", `${workflow.name}：${member.user.name}`);
  });
}

/** 写操作的共同前置：校验权限，并拒绝已归档的流程 */
export async function openForChange(tx: DbClient, userId: string, workflowId: string, action: WorkflowAction) {
  const { actor } = await assertWorkflowAccess(tx, userId, workflowId, action);
  const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { name: true, ownerId: true, enabled: true, publishedVersionId: true, archivedAt: true } });
  if (workflow.archivedAt) throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能修改");
  return { actor, workflow };
}

const log = (tx: Tx, actor: WorkflowActor, workflowId: string, action: string, detail: string) => audit(tx, { entityType: "workflow", entityId: workflowId, action, detail, userId: actor.id });
