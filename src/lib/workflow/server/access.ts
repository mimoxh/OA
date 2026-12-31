/**
 * 工作流的访问控制，页面、Server Action、执行器与 server/realtime.ts 共用（不依赖 next/*）。
 *
 * 两层都满足才放行：
 * 1. 模块层：在职真人账号、持有动作对应的 workflow 权限点；
 * 2. 流程层：是该流程的所有者或成员，且角色够用。
 *
 * workflow:manage 与超级管理员只在流程层多出两件事：看元数据、启停。他们看不到流程内容，也读不到他人运行的输入输出。
 * 第一层的拒绝在查流程之前给出；查询范围外的流程 / 运行与不存在的抛同一个 404，都不能用来探测是否存在。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { USER_ACCESS_INCLUDE, userAccessOf } from "@/lib/auth/access";
import type { DbClient } from "@/lib/db";
import { hasPermission, type Permission } from "@/lib/permissions";

export const WORKFLOW_MEMBER_ROLES = ["VIEWER", "RUNNER", "EDITOR"] as const;
export type WorkflowMemberRole = (typeof WORKFLOW_MEMBER_ROLES)[number];
export type WorkflowRole = WorkflowMemberRole | "OWNER";

/** 角色从低到高，高的包含低的全部能力 */
const ROLE_ORDER: readonly WorkflowRole[] = [...WORKFLOW_MEMBER_ROLES, "OWNER"];

type Rule = {
  perm: Permission;
  role: WorkflowRole;
  /** 持有 workflow:manage 时不要求 perm 与流程角色 */
  manage?: true;
};

const RULES = {
  /** 名称、所有者、启停状态，以及运行的状态、耗时、错误类别 */
  view_meta: { perm: "workflow:view", role: "VIEWER", manage: true },
  /** 流程内容：草稿与版本 */
  view: { perm: "workflow:view", role: "VIEWER" },
  edit: { perm: "workflow:edit", role: "EDITOR" },
  trial: { perm: "workflow:edit", role: "EDITOR" },
  /** 手动运行已发布版本、重跑 */
  run: { perm: "workflow:run", role: "RUNNER" },
  /** 提交发布、回滚 */
  publish: { perm: "workflow:publish", role: "EDITOR" },
  /** 启停触发 */
  toggle: { perm: "workflow:publish", role: "EDITOR", manage: true },
  /** 增删成员、改成员角色 */
  members: { perm: "workflow:edit", role: "OWNER" },
  /** 归档与恢复 */
  archive: { perm: "workflow:edit", role: "OWNER" },
} as const satisfies Record<string, Rule>;

export type WorkflowAction = keyof typeof RULES;
export const WORKFLOW_ACTIONS = Object.keys(RULES) as WorkflowAction[];

export type WorkflowAccessCode = "forbidden" | "not_found" | "role_insufficient" | "payload_forbidden";

export class WorkflowAccessError extends Error {
  constructor(
    readonly status: 403 | 404,
    readonly code: WorkflowAccessCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowAccessError";
  }
}

const forbidden = (message: string) => new WorkflowAccessError(403, "forbidden", message);
const missingPermission = (perm: Permission) => forbidden(`没有执行该操作的权限（需要 ${perm}）`);
const workflowNotFound = () => new WorkflowAccessError(404, "not_found", "流程不存在或无权访问");
export const runNotFound = () => new WorkflowAccessError(404, "not_found", "运行记录不存在或无权访问");

/** 只能由 loadWorkflowActor 得到：权限来自数据库现值，不用会话里的旧值 */
export type WorkflowActor = { id: string; permissions: readonly Permission[] };

/** 已通过账号检查的操作人；账号停用 / 不存在、机器人账号都抛错 */
export async function loadWorkflowActor(client: DbClient, userId: string): Promise<WorkflowActor> {
  const user = await client.user.findUnique({ where: { id: userId }, include: USER_ACCESS_INCLUDE });
  if (!user || !user.active || user.isBot) throw forbidden("账号不存在、已停用或不是真人账号，无法使用工作流");
  return { id: user.id, permissions: userAccessOf(user).permissions };
}

/** 只需模块层权限的操作：列表、新建、管理连接 */
export async function assertWorkflowPermission(client: DbClient, userId: string, perm: "workflow:view" | "workflow:edit" | "workflow:manage"): Promise<WorkflowActor> {
  const actor = await loadWorkflowActor(client, userId);
  if (!hasPermission(actor.permissions, perm)) throw missingPermission(perm);
  return actor;
}

const canManage = (actor: WorkflowActor) => hasPermission(actor.permissions, "workflow:manage");

/** 含有 SQL 节点的内容只有 workflow:manage 能写进流程、试运行或送审。每个写草稿与送审的入口都要调用 */
export const canUseSqlNodes = (actor: WorkflowActor, definition: { nodes: readonly { type: string }[] }): boolean => canManage(actor) || !definition.nodes.some((n) => n.type === "sql");
export const SQL_NEEDS_MANAGE = "流程含有 SQL 节点，需要 workflow:manage 权限";
export function assertSqlAllowed(actor: WorkflowActor, definition: { nodes: readonly { type: string }[] }): void {
  if (!canUseSqlNodes(actor, definition)) throw forbidden(SQL_NEEDS_MANAGE);
}

/** 传给下面各判断的流程行，members 只需包含操作人自己的那一行 */
export type WorkflowAclRow = { ownerId: string; members: readonly { userId: string; role: string }[] };

const workflowAclSelect = (userId: string) =>
  ({ id: true, ownerId: true, members: { where: { userId }, select: { userId: true, role: true } } }) satisfies Prisma.WorkflowSelect;

/** 操作人在流程里的角色；不是成员或角色值无法识别时为 null */
export function workflowRoleOf(actor: Pick<WorkflowActor, "id">, workflow: WorkflowAclRow): WorkflowRole | null {
  if (workflow.ownerId === actor.id) return "OWNER";
  const role = workflow.members.find((m) => m.userId === actor.id)?.role;
  return WORKFLOW_MEMBER_ROLES.find((r) => r === role) ?? null;
}

/** 模块层：与具体流程无关 */
function hasModulePermission(actor: WorkflowActor, action: WorkflowAction): boolean {
  const rule: Rule = RULES[action];
  return hasPermission(actor.permissions, rule.perm) || (!!rule.manage && canManage(actor));
}

/** 两层合并判断 */
export function canOnWorkflow(actor: WorkflowActor, workflow: WorkflowAclRow, action: WorkflowAction): boolean {
  const rule: Rule = RULES[action];
  if (rule.manage && canManage(actor)) return true;
  const role = workflowRoleOf(actor, workflow);
  return hasPermission(actor.permissions, rule.perm) && role !== null && ROLE_ORDER.indexOf(role) >= ROLE_ORDER.indexOf(rule.role);
}

/**
 * 列表查询条件。content：操作人能看内容的流程；meta：能看元数据的流程（workflow:manage 为全部）。
 * 返回 meta 范围的数据时，不得带出 draftJson、definitionJson 与节点输入输出。
 */
export function workflowScopeWhere(actor: WorkflowActor, scope: "content" | "meta"): Prisma.WorkflowWhereInput {
  if (scope === "meta" && canManage(actor)) return {};
  if (!hasPermission(actor.permissions, "workflow:view")) return { id: { in: [] } };
  return { OR: [{ ownerId: actor.id }, { members: { some: { userId: actor.id, role: { in: [...WORKFLOW_MEMBER_ROLES] } } } }] };
}

/** 能否看运行的元数据：状态、耗时、错误类别 */
export function canReadRunMeta(actor: WorkflowActor, workflow: WorkflowAclRow): boolean {
  return canOnWorkflow(actor, workflow, "view_meta");
}

/**
 * 能否读运行的流程快照与节点输入输出：须能看该流程，且是运行的发起人或运行身份本人。
 * 流程的其他成员（含所有者）、workflow:manage 与超级管理员都没有旁路。
 */
export function canReadRunPayload(actor: WorkflowActor, workflow: WorkflowAclRow, run: { startedById: string | null; runAsUserId: string }): boolean {
  return canOnWorkflow(actor, workflow, "view") && (run.startedById === actor.id || run.runAsUserId === actor.id);
}

/** 能否取消运行：发起人、运行身份本人、流程所有者与 workflow:manage。须先能看运行的元数据 */
export function canCancelRun(actor: WorkflowActor, run: { startedById: string | null; runAsUserId: string; workflow: { ownerId: string } }): boolean {
  return [run.startedById, run.runAsUserId, run.workflow.ownerId].includes(actor.id) || canManage(actor);
}

/**
 * 能否重跑运行、处置「结果不明」的节点：须能运行该流程，且是运行的发起人、运行身份本人、流程所有者或 workflow:manage。
 * 只有 workflow:manage、不是流程成员的人不行：重跑会以运行身份产生真实写入。试运行只有发起人可以，与单步继续相同。
 */
export function canRecoverRun(actor: WorkflowActor, workflow: WorkflowAclRow, run: { mode: string; startedById: string | null; runAsUserId: string }): boolean {
  if (run.mode === "TRIAL") return run.startedById === actor.id && canOnWorkflow(actor, workflow, "trial");
  return canOnWorkflow(actor, workflow, "run") && canCancelRun(actor, { ...run, workflow });
}

/** 能否看运行的操作记录：发起人、运行身份本人与流程所有者；workflow:manage 没有旁路 */
export function canReadRunAudits(actor: WorkflowActor, workflow: WorkflowAclRow, run: { startedById: string | null; runAsUserId: string }): boolean {
  return canOnWorkflow(actor, workflow, "view") && [run.startedById, run.runAsUserId, workflow.ownerId].includes(actor.id);
}

/** 流程的所有者与成员里此刻可以执行 action 的人 */
export async function workflowAudience(client: DbClient, workflowId: string, action: WorkflowAction): Promise<string[]> {
  const workflow = await client.workflow.findUnique({ where: { id: workflowId }, select: { ownerId: true, members: { select: { userId: true, role: true } } } });
  if (!workflow) return [];
  const users = await client.user.findMany({ where: { id: { in: [workflow.ownerId, ...workflow.members.map((m) => m.userId)] }, active: true, isBot: false }, include: USER_ACCESS_INCLUDE });
  return users.filter((u) => canOnWorkflow({ id: u.id, permissions: userAccessOf(u).permissions }, workflow, action)).map((u) => u.id);
}

/** 校验操作人可对流程执行 action，否则抛 WorkflowAccessError。写操作应在事务内用事务 client 调用 */
export async function assertWorkflowAccess(client: DbClient, userId: string, workflowId: string, action: WorkflowAction): Promise<{ actor: WorkflowActor; role: WorkflowRole | null }> {
  const actor = await loadWorkflowActor(client, userId);
  if (!hasModulePermission(actor, action)) throw missingPermission(RULES[action].perm);
  const workflow = await client.workflow.findUnique({ where: { id: workflowId }, select: workflowAclSelect(actor.id) });
  if (!workflow) throw workflowNotFound();
  const role = workflowRoleOf(actor, workflow);
  if (canOnWorkflow(actor, workflow, action)) return { actor, role };
  throw role ? new WorkflowAccessError(403, "role_insufficient", "你在该流程中的角色不能执行此操作") : workflowNotFound();
}

/** 校验操作人可读某次运行的元数据 / 输入输出，否则抛 WorkflowAccessError */
export async function assertWorkflowRunRead(client: DbClient, userId: string, runId: string, what: "meta" | "payload"): Promise<{ actor: WorkflowActor; workflowId: string }> {
  const actor = await loadWorkflowActor(client, userId);
  if (!hasModulePermission(actor, "view_meta")) throw missingPermission("workflow:view");
  const run = await client.workflowRun.findUnique({ where: { id: runId }, select: { startedById: true, runAsUserId: true, workflow: { select: workflowAclSelect(actor.id) } } });
  if (!run || !canReadRunMeta(actor, run.workflow)) throw runNotFound();
  if (what === "payload" && !canReadRunPayload(actor, run.workflow, run)) {
    throw new WorkflowAccessError(403, "payload_forbidden", "只有运行的发起人与运行身份本人可以查看节点输入输出");
  }
  return { actor, workflowId: run.workflow.id };
}
