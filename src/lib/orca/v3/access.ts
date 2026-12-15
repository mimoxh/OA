import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { hasOrcaAdmin, hasOrcaView, hasPmsView, isOrcaSuperAdmin, isPmsAppEnabled, type OrcaActor } from "@/lib/orca/guard";
import { canSeeSessionProjection, resolveOrcaScope, type OrcaScope } from "@/lib/orca/ownership";
import { dropStaleInstanceRows, isSameSourceSessionRow, loadHiddenSessionWorkerDispatchIds, loadInstanceNodeIds } from "@/lib/orca/v3/session-link";
import { stripHostPaths } from "@/lib/orca/redact";

/**
 * v5 严格所有权访问范围：orca:admin（hasAdminPerm）只是「对自己资产的管理写」能力，绝不隐含可见性。
 * 可见性 = 所有权（scope，含 Bot 授权）∪ 项目共享成员规则（projectIds / orcaProjectIds，仅当满足成员前提时填充）。
 */
export type V3Access = {
  hasAdminPerm: boolean;
  scope: OrcaScope;
  /** 成员规则：可见 OA 项目中有绑定 / 共享会话的项目 id */
  projectIds: Set<string>;
  /** 成员规则：绑定到可见 OA 项目的逻辑 OrcaProject id */
  orcaProjectIds: Set<string>;
  /** 所有规则：有 ≥1 个未移除 hostSetup 落在自有实例（或 legacy repo 落在自主机）的逻辑 OrcaProject id */
  ownedOrcaProjectIds: Set<string>;
  /**
   * 当前用户按 PMS 数据范围可见的 OA 项目 id；null 表示不限（仅超级管理员）。
   * 关联展示 OA 项目 / 任务时必须再按此集合过滤。
   */
  oaVisibleProjectIds: Set<string> | null;
};

/** 无权查看的私有 OA 项目在绑定标识处的统一脱敏占位。 */
export const RESTRICTED_OA_PROJECT = { restricted: true as const, name: "受限私有项目", code: null };

async function resolveOaVisibleProjectIds(client: DbClient, user: OrcaActor): Promise<Set<string> | null> {
  if (isOrcaSuperAdmin(user)) return null;
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) return new Set();
  const scope = await projectScopeWhere(client, user);
  const rows = await client.project.findMany({ where: scope, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** 单个 OA 项目对用户是否存在且可见（pms:view + PMS 启用 + 数据范围，超级管理员不限）；只查 Project 与数据范围，绝不查询 ProjectOrcaBinding。 */
export async function isOaProjectVisibleToUser(client: DbClient, user: OrcaActor, projectId: string): Promise<boolean> {
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) return false;
  const where = isOrcaSuperAdmin(user) ? { id: projectId } : { AND: [{ id: projectId }, await projectScopeWhere(client, user)] };
  return !!(await client.project.findFirst({ where, select: { id: true } }));
}

/** v5 访问范围：成员规则集合仅在满足成员前提（orca:view + pms:view + PMS 启用）时填充，对 orca:admin 持有者也一样。 */
export async function resolveV3Access(client: DbClient, user: OrcaActor): Promise<V3Access> {
  const [scope, oaVisibleProjectIds] = await Promise.all([resolveOrcaScope(client, user), resolveOaVisibleProjectIds(client, user)]);
  const memberOk = hasOrcaView(user) && hasPmsView(user) && (await isPmsAppEnabled(client));
  let projectIds = new Set<string>();
  let orcaProjectIds = new Set<string>();
  if (memberOk) {
    const pscope = await projectScopeWhere(client, user);
    const rows = await client.projectOrcaBinding.findMany({
      where: { project: pscope },
      select: { projectId: true, orcaProjectRefId: true },
    });
    const shared = await client.orcaSession.findMany({ where: { sharedProject: pscope }, select: { sharedProjectId: true }, distinct: ["sharedProjectId"] });
    projectIds = new Set([...rows.map((r) => r.projectId), ...shared.map((r) => r.sharedProjectId).filter((x): x is string => !!x)]);
    orcaProjectIds = new Set(rows.map((r) => r.orcaProjectRefId).filter((x): x is string => !!x));
  }
  // 所有规则：自有实例上的未移除 setup
  const ownedOrcaProjectIds = new Set<string>();
  if (scope.ownedInstanceIds.size) {
    const setups = await client.orcaHostSetup.findMany({
      where: { removedAt: null, projectId: { not: null }, instanceId: { in: [...scope.ownedInstanceIds] } },
      select: { projectId: true },
    });
    for (const st of setups) if (st.projectId) ownedOrcaProjectIds.add(st.projectId);
  }
  return { hasAdminPerm: hasOrcaAdmin(user), scope, projectIds, orcaProjectIds, ownedOrcaProjectIds, oaVisibleProjectIds };
}

// ── 行级助手 ──
export const ownsHost = (access: V3Access, hostId: string | null | undefined): boolean => !!hostId && access.scope.ownedHostIds.has(hostId);
export const ownsInstance = (access: V3Access, instanceId: string | null | undefined): boolean => !!instanceId && access.scope.ownedInstanceIds.has(instanceId);
export const ownsBot = (access: V3Access, botId: string | null | undefined): boolean => !!botId && access.scope.ownedBotIds.has(botId);
export const canUseBot = (access: V3Access, botId: string | null | undefined): boolean => !!botId && access.scope.botIds.has(botId);
export const ownsOrcaProject = (access: V3Access, orcaProjectId: string | null | undefined): boolean => !!orcaProjectId && access.ownedOrcaProjectIds.has(orcaProjectId);

/** OA 侧 Project / Task 元数据（名称、编码、任务标题）是否可向当前用户展示：与是否持有 orca:admin 无关。 */
export function canSeeOaProject(access: Pick<V3Access, "oaVisibleProjectIds">, projectId: string | null | undefined): boolean {
  if (!projectId) return false;
  return access.oaVisibleProjectIds === null || access.oaVisibleProjectIds.has(projectId);
}

export function cleanText(value: string | null | undefined): string | null {
  return value == null ? null : stripHostPaths(value);
}

export function cleanRequired(value: string): string {
  return stripHostPaths(value);
}

export function accessibleOrcaProject(access: V3Access, orcaProjectId: string | null | undefined): boolean {
  return !!orcaProjectId && access.orcaProjectIds.has(orcaProjectId);
}

/**
 * 逻辑项目对当前用户是否可见：自有有效检出所有权 ∪ 绑定到当前用户可见的 OA 项目（成员规则）。
 * 逻辑项目详情 404、Bot 话题引用校验与会话详情的历史引用复核共用这一个判定。
 */
export function canAccessLogicalProject(access: V3Access, orcaProjectId: string | null | undefined): boolean {
  return ownsOrcaProject(access, orcaProjectId) || accessibleOrcaProject(access, orcaProjectId);
}

export function accessibleOaProject(access: V3Access, projectId: string | null | undefined): boolean {
  return !!projectId && access.projectIds.has(projectId);
}

/** 成员可见 Worker：先整条剔除无权私有 Bot 会话关联，再按实例所有权、可见项目 setup/任务关联或合法会话共享放行。 */
export async function filterVisibleWorkers<T extends { dispatchId: string; hostSetupId: string | null; orcaSessionId: string | null; instanceId?: string | null; originInstanceId?: string | null; executorInstanceId?: string | null }>(client: DbClient, access: V3Access, rows: T[]): Promise<T[]> {
  const projectIds = access.projectIds;
  const orcaProjectIds = access.orcaProjectIds;
  // v5：OrcaWorker 的实例字段是 originInstanceId/executorInstanceId（跨机合成时两者不同），任一 owned 即视为自有
  const ownsWorker = (w: { instanceId?: string | null; originInstanceId?: string | null; executorInstanceId?: string | null }) =>
    [w.instanceId, w.originInstanceId, w.executorInstanceId].some((id) => !!id && access.scope.ownedInstanceIds.has(id));
  const workerSessionOrcaIds = rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x);
  // 私有 Bot 会话关联是最高优先级否认：实例所有权、setup/任务关联与项目共享都不能把隐藏 Worker 重新放行
  const hiddenWorkerDispatchIds = await loadHiddenSessionWorkerDispatchIds(client, rows, (row) => canSeeSessionProjection(access.scope, projectIds, row), ownsWorker);
  const visibleRows = rows.filter((w) => !hiddenWorkerDispatchIds.has(w.dispatchId));
  const ownsVisibleWorker = (w: T) => ownsWorker(w);
  if (!projectIds.size) return visibleRows.filter((w) => ownsVisibleWorker(w));
  // TaskOrcaRun.plan/dev/qaSessionId 存的是 OA OrcaSession.id 主键：先把 worker 的 orcaSessionId 解析成行 id 再比对。
  const workerSessionRows = workerSessionOrcaIds.length
    ? await client.orcaSession.findMany({
        where: { orcaSessionId: { in: workerSessionOrcaIds } },
        select: { id: true, orcaSessionId: true, sharedProjectId: true, instanceId: true, host: { select: { nodeId: true } } },
      })
    : [];
  const workerNodeByInstance = await loadInstanceNodeIds(client, rows.flatMap((w) => [w.executorInstanceId, w.originInstanceId, w.instanceId]));
  const sameSourceSessionRows = (w: T) => workerSessionRows.filter((row) =>
    row.orcaSessionId === w.orcaSessionId
    && [w.executorInstanceId, w.originInstanceId, w.instanceId].some((instanceId) => !!instanceId && isSameSourceSessionRow(row, instanceId, workerNodeByInstance)));
  const sessionRowIds = workerSessionRows.map((s) => s.id);
  const [setups, linkedRuns] = await Promise.all([
    // 已移除的检出与 stale 实例上的检出都不构成成员可见依据
    client.orcaHostSetup.findMany({ where: { id: { in: rows.map((w) => w.hostSetupId).filter((x): x is string => !!x) }, removedAt: null }, select: { id: true, projectId: true, instanceId: true } }).then((found) => dropStaleInstanceRows(client, found)),
    client.taskOrcaRun.findMany({ where: { projectId: { in: [...projectIds] }, OR: [
      { remoteDispatchId: { in: rows.map((w) => w.dispatchId) } },
      { devSessionId: { in: sessionRowIds } },
      { qaSessionId: { in: sessionRowIds } },
      { planSessionId: { in: sessionRowIds } },
    ] }, select: { remoteDispatchId: true, devSessionId: true, qaSessionId: true, planSessionId: true } }),
  ]);
  const setupOk = new Set(setups.filter((s) => s.projectId && orcaProjectIds.has(s.projectId)).map((s) => s.id));
  const dispatchOk = new Set(linkedRuns.map((r) => r.remoteDispatchId).filter((x): x is string => !!x));
  const runSessionRowIds = new Set(linkedRuns.flatMap((r) => [r.devSessionId, r.qaSessionId, r.planSessionId]).filter((x): x is string => !!x));
  return visibleRows.filter((w) => {
    if (ownsVisibleWorker(w)) return true;
    const sourceRows = sameSourceSessionRows(w);
    const runSessionOk = sourceRows.some((row) => runSessionRowIds.has(row.id));
    const sharedSessionOk = sourceRows.some((row) => !!row.sharedProjectId && projectIds.has(row.sharedProjectId));
    const setupLinked = !!(w.hostSetupId && setupOk.has(w.hostSetupId) && (dispatchOk.has(w.dispatchId) || runSessionOk));
    return setupLinked || sharedSessionOk;
  });
}

export function stripJsonHostPaths<T>(value: T): T {
  if (typeof value === "string") return stripHostPaths(value) as T;
  if (Array.isArray(value)) return value.map((v) => stripJsonHostPaths(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stripJsonHostPaths(v)])) as T;
  }
  return value;
}

const MEMBER_FORBIDDEN_KEYS = new Set(["url", "removedSetups", "botKey", "orcaBotId", "localPath", "ports"]);

function minimizeAgentRow(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof row.id === "string") out.id = row.id;
  if (typeof row.displayName === "string") out.displayName = row.displayName;
  else if (typeof row.name === "string") out.displayName = row.name;
  return out;
}

/** 成员 DTO 递归最小化：绝不暴露远端 URL、本机路径/端口、Bot 内部键或 agents 内部配置。 */
export function stripMemberSensitive<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripMemberSensitive(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (MEMBER_FORBIDDEN_KEYS.has(key)) continue;
      if (key === "agents" && Array.isArray(child)) {
        out[key] = child.map(minimizeAgentRow).filter(Boolean);
        continue;
      }
      out[key] = stripMemberSensitive(child);
    }
    return out as T;
  }
  return value;
}
