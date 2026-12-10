import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { hasOrcaAdmin, type OrcaActor } from "@/lib/orca/guard";
import { stripHostPaths } from "@/lib/orca/redact";

export type V3Access = {
  admin: boolean;
  projectIds: Set<string> | null;
  orcaProjectIds: Set<string> | null;
};

/** v3 成员投影访问范围：admin 全量；member 仅限其可见 OA 项目绑定到的逻辑 OrcaProject。 */
export async function resolveV3Access(client: DbClient, user: OrcaActor): Promise<V3Access> {
  if (hasOrcaAdmin(user)) return { admin: true, projectIds: null, orcaProjectIds: null };
  const scope = await projectScopeWhere(client, user);
  const rows = await client.projectOrcaBinding.findMany({
    where: { project: scope },
    select: { projectId: true, orcaProjectRefId: true },
  });
  const shared = await client.orcaSession.findMany({ where: { sharedProject: scope }, select: { sharedProjectId: true }, distinct: ["sharedProjectId"] });
  return {
    admin: false,
    projectIds: new Set([...rows.map((r) => r.projectId), ...shared.map((r) => r.sharedProjectId).filter((x): x is string => !!x)]),
    orcaProjectIds: new Set(rows.map((r) => r.orcaProjectRefId).filter((x): x is string => !!x)),
  };
}

export function cleanText(value: string | null | undefined): string | null {
  return value == null ? null : stripHostPaths(value);
}

export function cleanRequired(value: string): string {
  return stripHostPaths(value);
}

export function accessibleOrcaProject(access: V3Access, orcaProjectId: string | null | undefined): boolean {
  return access.admin || (!!orcaProjectId && access.orcaProjectIds?.has(orcaProjectId) === true);
}

export function accessibleOaProject(access: V3Access, projectId: string | null | undefined): boolean {
  return access.admin || (!!projectId && access.projectIds?.has(projectId) === true);
}

/** 成员可见 Worker：Setup 属于可见 OrcaProject 且 dispatch 关联可见 OA 任务，或会话已共享到可见 OA 项目。 */
export async function filterVisibleWorkers<T extends { dispatchId: string; hostSetupId: string | null; orcaSessionId: string | null }>(client: DbClient, access: V3Access, rows: T[]): Promise<T[]> {
  if (access.admin) return rows;
  const projectIds = access.projectIds ?? new Set<string>();
  const orcaProjectIds = access.orcaProjectIds ?? new Set<string>();
  if (!projectIds.size) return [];
  const [setups, linkedRuns, sessions] = await Promise.all([
    client.orcaHostSetup.findMany({ where: { id: { in: rows.map((w) => w.hostSetupId).filter((x): x is string => !!x) } }, select: { id: true, projectId: true } }),
    client.taskOrcaRun.findMany({ where: { projectId: { in: [...projectIds] }, OR: [
      { remoteDispatchId: { in: rows.map((w) => w.dispatchId) } },
      { devSessionId: { in: rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x) } },
      { qaSessionId: { in: rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x) } },
      { planSessionId: { in: rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x) } },
    ] }, select: { remoteDispatchId: true, devSessionId: true, qaSessionId: true, planSessionId: true } }),
    client.orcaSession.findMany({ where: { orcaSessionId: { in: rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x) }, sharedProjectId: { in: [...projectIds] } }, select: { orcaSessionId: true } }),
  ]);
  const setupOk = new Set(setups.filter((s) => s.projectId && orcaProjectIds.has(s.projectId)).map((s) => s.id));
  const dispatchOk = new Set(linkedRuns.map((r) => r.remoteDispatchId).filter((x): x is string => !!x));
  const runSessionOk = new Set(linkedRuns.flatMap((r) => [r.devSessionId, r.qaSessionId, r.planSessionId]).filter((x): x is string => !!x));
  const sharedSessionOk = new Set(sessions.map((s) => s.orcaSessionId));
  return rows.filter((w) => {
    const setupLinked = !!(w.hostSetupId && setupOk.has(w.hostSetupId) && (dispatchOk.has(w.dispatchId) || (w.orcaSessionId && runSessionOk.has(w.orcaSessionId))));
    const shared = !!(w.orcaSessionId && sharedSessionOk.has(w.orcaSessionId));
    return setupLinked || shared;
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
