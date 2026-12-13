/**
 * 逻辑项目对外身份（名称 / 别名 / 远端 key）。
 * OrcaProject 行上持久化的 displayName / aliasesJson / remoteKeysJson / primaryRemoteKey 是「全部成员检出」的聚合快照，
 * 会带着已失效（stale 实例）或查看者看不到的检出信息；对外投影一律从调用方给定的「查看者可见且有效」检出集合实时重算。
 * 手工项目名（customName）是用户显式设置的，原样保留。
 */
import type { DbClient } from "@/lib/db";
import { canonicalHostName, hostOfHostPort, isInternalHost, memberSafeRemoteKey, redactKnownHosts, remoteUrlHost } from "@/lib/orca/remotes";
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
export function memberSafeProjectIdentity<T extends VisibleProjectIdentity>(identity: T, internalHosts: readonly string[] = []): T {
  const unique = (values: string[]) => [...new Set(values)];
  const redact = (text: string) => redactKnownHosts(text, internalHosts);
  return {
    ...identity,
    displayName: redact(identity.displayName),
    name: identity.name === null ? null : redact(identity.name),
    // 含可识别非公网主机的别名整条丢弃（不以脱敏形态保留），其余去重
    aliases: unique(identity.aliases.filter((a) => redact(a) === a)),
    remoteKeys: unique(identity.remoteKeys.map(memberSafeRemoteKey)),
    primaryRemoteKey: identity.primaryRemoteKey === null ? null : memberSafeRemoteKey(identity.primaryRemoteKey),
    projectKey: memberSafeRemoteKey(identity.projectKey),
  };
}

/**
 * 检出集合里的内网远端主机清单：每个远端的 host（内网时）+ native `git:<host>/...` projectId 的 host（内网时），
 * 一律登记规范形（IDNA ASCII 形式、不带尾部 DNS 根点：https://ｎａｓ．/… 登记为 nas），去重。
 */
export function collectInternalRemoteHosts(setups: readonly { remotesJson: string; orcaProjectId?: string | null }[]): string[] {
  const out = new Set<string>();
  for (const s of setups) {
    for (const remote of parseSetupRemotes(s.remotesJson)) {
      const host = remoteUrlHost(remote.url);
      if (host && isInternalHost(host)) out.add(canonicalHostName(host));
    }
    const native = /^git:([^/]+)\/.+/i.exec(s.orcaProjectId?.trim() ?? "")?.[1] ?? null;
    // native key 的 host 段可能带端口或方括号；清单里统一放裸 host，文本脱敏按整 token 比对
    const nativeHost = native ? hostOfHostPort(native.toLowerCase()) : null;
    if (nativeHost && isInternalHost(nativeHost)) out.add(canonicalHostName(nativeHost));
  }
  return [...out];
}

/**
 * 绑定在成员 / 摘要 DTO 里的展示名：纯 legacy 绑定（无逻辑项目引用）原样用 legacy 仓库名；
 * 逻辑项目绑定只在查看者仍有有效检出（未移除且不在 stale 实例）时用查看者级身份名，
 * 其余一律中性占位——没有有效检出时连手工名与 legacy 仓库名都不外露（它们可能正是失效检出的名字）。
 * liveName 是调用方在有有效检出时要展示的名字（成员卡片的 logical 行由卡片上的全部有效检出派生）；无有效检出时所有调用方都得到同一个中性占位。
 */
export function bindingRepoDisplayName(
  binding: { orcaProjectRefId: string | null; repo: { displayName: string } },
  identities: ReadonlyMap<string, ViewerProjectIdentity>,
  liveName?: string,
): string {
  if (!binding.orcaProjectRefId) return binding.repo.displayName;
  const identity = identities.get(binding.orcaProjectRefId);
  if (identity?.hasLiveCheckout === true) return liveName ?? identity.displayName;
  return LOGICAL_PROJECT_FALLBACK_NAME;
}

/** 查看者级身份：owned = 查看者在该逻辑项目上有自有有效检出（所有者投影，只由自有检出派生）；hasLiveCheckout = 该项目还有任何未移除且非 stale 的检出。 */
export type ViewerProjectIdentity = VisibleProjectIdentity & { owned: boolean; hasLiveCheckout: boolean };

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
    out.set(p.id, own.length
      ? { ...deriveVisibleProjectIdentity(p, own), owned: true, hasLiveCheckout: live.length > 0 }
      : { ...memberSafeProjectIdentity(deriveVisibleProjectIdentity(p, live), collectInternalRemoteHosts(live)), owned: false, hasLiveCheckout: live.length > 0 });
  }
  return out;
}
