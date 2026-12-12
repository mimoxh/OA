/**
 * 逻辑项目对外身份（名称 / 别名 / 远端 key）。
 * OrcaProject 行上持久化的 displayName / aliasesJson / remoteKeysJson / primaryRemoteKey 是「全部成员检出」的聚合快照，
 * 会带着已失效（stale 实例）或查看者看不到的检出信息；对外投影一律从调用方给定的「查看者可见且有效」检出集合实时重算。
 * 手工项目名（customName）是用户显式设置的，原样保留。
 */
import type { DbClient } from "@/lib/db";
import { memberSafeRemoteKey, redactInternalHosts } from "@/lib/orca/remotes";
import { describeSetupRemotes } from "./canonical-remote";
import { describeProjectMembers } from "./reconcile";
import { loadStaleInstanceIds } from "./session-link";

/** 既无手工名、也没有任何可见有效检出时的中性占位名。 */
export const LOGICAL_PROJECT_FALLBACK_NAME = "逻辑项目";

export type ProjectIdentitySetup = {
  orcaRepoId: string;
  displayName: string;
  orcaProjectId: string | null;
  remotesJson: string;
  lastActivityAt: Date | null;
  instance?: { installationId?: string | null } | null;
};

export type VisibleProjectIdentity = {
  /** 手工名 ?? 可见检出派生名 ?? 中性占位名 */
  displayName: string;
  /** 手工名 ?? 可见检出派生名；两者都没有时为 null，调用方自行兜底 */
  name: string | null;
  aliases: string[];
  remoteKeys: string[];
  primaryRemoteKey: string | null;
  /** 归并 key 只在能由可见检出推出时原样给出，否则换成不含任何检出信息的 `orca-project:<id>` */
  projectKey: string;
};

/** HostSetup.remotesJson -> { name, url }[]（与归并输入同一解析口径）。 */
export function parseSetupRemotes(raw: string | null | undefined): { name: string; url: string }[] {
  let rows: unknown = [];
  try {
    rows = raw ? JSON.parse(raw) : [];
  } catch {
    rows = [];
  }
  return (Array.isArray(rows) ? rows : [])
    .map((x) => (x && typeof x === "object" ? (x as { name?: unknown; url?: unknown }) : {}))
    .filter((x) => typeof x.name === "string" && typeof x.url === "string")
    .map((x) => ({ name: x.name as string, url: x.url as string }));
}

/** 从可见有效检出集合重算逻辑项目的对外身份；setups 必须已由调用方剔除 stale / 已移除 / 不可见检出。 */
export function deriveVisibleProjectIdentity(
  project: { id: string; projectKey: string; customName: string | null },
  setups: readonly ProjectIdentitySetup[],
): VisibleProjectIdentity {
  const customName = project.customName?.trim() || null;
  const derived = describeProjectMembers(
    setups.map((s) => {
      const remote = describeSetupRemotes({ orcaProjectId: s.orcaProjectId, remotes: parseSetupRemotes(s.remotesJson), upstreamUrl: null });
      return { ref: s.orcaRepoId, displayName: s.displayName, lastActivityAt: s.lastActivityAt?.getTime() ?? null, remoteKeys: remote.remoteKeys, primaryKey: remote.primaryKey };
    }),
    customName,
    LOGICAL_PROJECT_FALLBACK_NAME,
  );
  const key = project.projectKey;
  const anchored =
    derived.remoteKeys.includes(key) ||
    setups.some((s) => {
      if (key === `split:${s.orcaRepoId}`) return true;
      const installationId = s.instance?.installationId;
      return !!installationId && ["folder", "local-git", "git"].some((prefix) => key === `${prefix}:${installationId}:${s.orcaRepoId}`);
    });
  return {
    ...derived,
    name: customName ?? (setups.length ? derived.displayName : null),
    projectKey: anchored ? key : `orca-project:${project.id}`,
  };
}

/**
 * 成员投影（查看者在该逻辑项目上没有自有有效检出，身份由他人检出派生）：远端 key / 主远端 / 归并 key 里的内网主机
 * 一律按成员规则脱敏，名称与别名里的内网地址换成占位符。原始内网远端只留给检出所有者本人的投影。
 */
export function memberSafeProjectIdentity<T extends VisibleProjectIdentity>(identity: T): T {
  const unique = (values: string[]) => [...new Set(values)];
  return {
    ...identity,
    displayName: redactInternalHosts(identity.displayName),
    name: identity.name === null ? null : redactInternalHosts(identity.name),
    aliases: unique(identity.aliases.map(redactInternalHosts)),
    remoteKeys: unique(identity.remoteKeys.map(memberSafeRemoteKey)),
    primaryRemoteKey: identity.primaryRemoteKey === null ? null : memberSafeRemoteKey(identity.primaryRemoteKey),
    projectKey: memberSafeRemoteKey(identity.projectKey),
  };
}

/** 查看者级身份：owned = 查看者在该逻辑项目上有自有有效检出（所有者投影，只由自有检出派生）。 */
export type ViewerProjectIdentity = VisibleProjectIdentity & { owned: boolean };

/**
 * 批量加载逻辑项目的查看者级身份，与逻辑项目详情同一个有效检出范围：有效 = 未移除且不在 stale 实例上；
 * 查看者有自有有效检出时只取自有检出（所有者规则，他人检出的名称 / 远端绝不参与）；
 * 否则按成员口径取全部有效检出并做内网远端脱敏。没有任何有效检出时名称回落手工名 / 中性占位，绝不读行上的聚合快照。
 */
export async function loadVisibleProjectIdentities(
  client: DbClient,
  projectIds: readonly (string | null | undefined)[],
  ownedInstanceIds: ReadonlySet<string>,
): Promise<Map<string, ViewerProjectIdentity>> {
  const ids = [...new Set(projectIds.filter((x): x is string => !!x))];
  const out = new Map<string, ViewerProjectIdentity>();
  if (!ids.length) return out;
  const projects = await client.orcaProject.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      projectKey: true,
      customName: true,
      hostSetups: {
        where: { removedAt: null },
        select: { instanceId: true, orcaRepoId: true, displayName: true, orcaProjectId: true, remotesJson: true, lastActivityAt: true, instance: { select: { installationId: true } } },
      },
    },
  });
  const stale = await loadStaleInstanceIds(client, projects.flatMap((p) => p.hostSetups.map((s) => s.instanceId)));
  for (const p of projects) {
    const live = p.hostSetups.filter((s) => !stale.has(s.instanceId));
    const own = live.filter((s) => ownedInstanceIds.has(s.instanceId));
    out.set(p.id, own.length ? { ...deriveVisibleProjectIdentity(p, own), owned: true } : { ...memberSafeProjectIdentity(deriveVisibleProjectIdentity(p, live)), owned: false });
  }
  return out;
}
