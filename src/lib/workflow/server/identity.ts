/**
 * 运行身份：每个节点执行前按数据库现值重新校验，不沿用运行开始时的权限。
 *
 * - 身份失效（账号停用、失去运行权限或成员资格）：停止运行，停用触发，通知所有者，写审计；
 * - 只缺某个节点的权限，或节点所属应用停用：该节点失败，按普通失败通知（failure-notify.ts）；同一版本连续 3 次无人值守运行都因此失败才停用触发。
 *
 * 手动运行的身份是发起人本人，与触发使用的身份无关，因此手动运行出问题时不停用触发。
 * 重跑也算手动，但沿用原运行的身份（rerun.ts）。
 */
import "server-only";
import { USER_ACCESS_INCLUDE, userAccessOf } from "@/lib/auth/access";
import type { DataScopeMap } from "@/lib/auth/data-scope";
import { appName, moduleOfPermission } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import type { DbClient, Tx } from "@/lib/db";
import { hasPermission, type Permission } from "@/lib/permissions";
import { audit, notify } from "@/lib/services/notify";
import { workflowHref } from "../href";
import { RUN_ERROR_LABELS, type RunErrorCode } from "../run-errors";
import { canOnWorkflow } from "./access";
import { findSubflowReferencers } from "./subflow-guard";

export type RunMode = "LIVE" | "TRIAL";

/** 交给节点使用的身份：刚从数据库读出的权限与数据范围 */
export type RunIdentity = { userId: string; name: string; permissions: readonly Permission[]; dataScopes: DataScopeMap; superAdmin: boolean };

/** 身份失效，停止整个运行 */
const IDENTITY_CODES: ReadonlySet<RunErrorCode> = new Set(["account_inactive", "run_permission_revoked", "membership_revoked"]);
/** 单个节点缺权限 */
const NODE_ACCESS_CODES: ReadonlySet<RunErrorCode> = new Set(["permission_denied", "app_disabled"]);
const FAILURES_BEFORE_DISABLE = 3;

export type IdentityCheck = { ok: true; identity: RunIdentity } | { ok: false; scope: "run" | "node"; code: RunErrorCode; message: string };

/** requires 为节点所需权限；数据范围由节点按 identity.dataScopes 过滤 */
export async function checkRunIdentity(tx: DbClient, run: { workflowId: string; runAsUserId: string; mode: RunMode }, requires: readonly Permission[] = []): Promise<IdentityCheck> {
  const stop = (code: RunErrorCode): IdentityCheck => ({ ok: false, scope: "run", code, message: RUN_ERROR_LABELS[code] });

  const user = await tx.user.findUnique({ where: { id: run.runAsUserId }, include: USER_ACCESS_INCLUDE });
  if (!user || !user.active || user.isBot) return stop("account_inactive");
  const { permissions, dataScopes, superAdmin } = userAccessOf(user);
  // 试运行跑的是草稿，与编辑同权
  if (!hasPermission(permissions, run.mode === "TRIAL" ? "workflow:edit" : "workflow:run")) return stop("run_permission_revoked");
  const workflow = await tx.workflow.findUnique({
    where: { id: run.workflowId },
    select: { ownerId: true, members: { where: { userId: user.id }, select: { userId: true, role: true } } },
  });
  if (!workflow || !canOnWorkflow({ id: user.id, permissions }, workflow, run.mode === "TRIAL" ? "trial" : "run")) return stop("membership_revoked");

  const disabled = requires.length ? await getDisabledApps(tx) : null;
  for (const p of requires) {
    const app = moduleOfPermission(p);
    if (app && disabled?.has(app)) return { ok: false, scope: "node", code: "app_disabled", message: `「${appName(app)}」应用已停用` };
    if (!hasPermission(permissions, p)) return { ok: false, scope: "node", code: "permission_denied", message: `运行身份缺少权限 ${p}` };
  }
  return { ok: true, identity: { userId: user.id, name: user.name, permissions, dataScopes, superAdmin } };
}

export type WorkflowHooks = {
  /** 停用流程的全部触发，在结束运行的事务内调用 */
  disableTriggers: (tx: Tx, input: { workflowId: string; reason: RunErrorCode }) => Promise<void>;
};

/** 总开关与每个触发器、Webhook 都停用，恢复时要由人逐个启用。正被当作子流程的保留总开关，否则引用它的流程会跟着失败 */
export const DEFAULT_HOOKS: WorkflowHooks = {
  disableTriggers: async (tx, { workflowId }) => {
    if (!(await findSubflowReferencers(tx, workflowId)).length) await tx.workflow.updateMany({ where: { id: workflowId, enabled: true }, data: { enabled: false } });
    await tx.workflowTrigger.updateMany({ where: { workflowId, enabled: true }, data: { enabled: false } });
    await tx.workflowWebhook.updateMany({ where: { workflowId, enabled: true }, data: { enabled: false } });
  },
};

/** id 为 null：触发前重验身份就没通过，没有建立运行 */
type EndedRun = { id: string | null; workflowId: string; versionId: string | null; mode: string; triggerKind: string; runAsUserId: string };

/** 定时、事件等没有人在场的运行 */
export const isUnattended = (run: { mode: string; triggerKind: string }) => run.mode === "LIVE" && run.triggerKind !== "MANUAL";
/** 查询用，另外不含子流程的运行：它们的失败算在父运行上 */
export const UNATTENDED_RUN = { mode: "LIVE", triggerKind: { not: "MANUAL" }, parentRunId: null } as const;

/**
 * 运行因 code 失败（或因此没能触发）后的处理，与写入失败状态在同一事务。与身份、权限无关的错误不处理。
 * 返回是否已通知：身份失效或停用触发时在这里通知，其余由 handleRunFailed 通知，两边不会重复。
 */
export async function handleAccessFailure(tx: Tx, run: EndedRun, code: RunErrorCode, hooks: WorkflowHooks): Promise<boolean> {
  const identityLost = IDENTITY_CODES.has(code);
  if (!identityLost && !NODE_ACCESS_CODES.has(code)) return false;
  const disable = isUnattended(run) && (identityLost || (await failedInARow(tx, run)));
  if (!disable && !identityLost) return false;
  const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: run.workflowId }, select: { name: true, ownerId: true, owner: { select: { active: true } } } });

  if (disable) await hooks.disableTriggers(tx, { workflowId: run.workflowId, reason: code });
  await audit(tx, {
    entityType: "workflow",
    entityId: run.workflowId,
    action: disable ? "trigger_auto_disabled" : "run_identity_stopped",
    detail: `「${workflow.name}」：${RUN_ERROR_LABELS[code]}（${run.id ? `运行 ${run.id}` : "触发前检查"}）`,
    userId: run.runAsUserId,
  });

  const ownerUnreachable = !workflow.owner.active || (identityLost && run.runAsUserId === workflow.ownerId);
  await notify(tx, {
    userIds: ownerUnreachable ? await managerIds(tx, workflow.ownerId) : [workflow.ownerId],
    type: "system",
    title: `工作流「${workflow.name}」${disable ? "已停用触发" : "运行失败"}`,
    body: `${RUN_ERROR_LABELS[code]}。${disable ? "请由在职且有权限的成员处理后重新发布。" : "请检查运行身份的权限与应用状态。"}`,
    link: workflowHref(),
  });
  return true;
}

/** 该版本最近 3 次无人值守运行（含本次）是否都因节点缺权限失败；取消的不计 */
async function failedInARow(tx: Tx, run: EndedRun): Promise<boolean> {
  const recent = await tx.workflowRun.findMany({
    where: { workflowId: run.workflowId, versionId: run.versionId, ...UNATTENDED_RUN, status: { in: ["SUCCEEDED", "REJECTED", "FAILED"] } },
    orderBy: [{ finishedAt: "desc" }, { createdAt: "desc" }],
    take: FAILURES_BEFORE_DISABLE,
    select: { error: true },
  });
  return recent.length === FAILURES_BEFORE_DISABLE && recent.every((r) => NODE_ACCESS_CODES.has(r.error as RunErrorCode));
}

/** 所有者收不到时改发给 workflow:manage 持有者 */
export async function managerIds(tx: Tx, exceptUserId: string): Promise<string[]> {
  const users = await tx.user.findMany({ where: { active: true, isBot: false, id: { not: exceptUserId } }, include: USER_ACCESS_INCLUDE });
  return users.filter((u) => hasPermission(userAccessOf(u).permissions, "workflow:manage")).map((u) => u.id);
}
