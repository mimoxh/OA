/** Orca v3 跨机项目归并：纯 union-find，规则证据不足时只产生建议，绝不臆测合并。 */
import { describeSetupRemotes } from "./canonical-remote";
import type { ProjectMergeOverride, ProjectMergeSuggestion, ReconcileResult, ReconciledProjectGroup, SetupFacts, SuggestionState } from "./types";

type Facts = SetupFacts & {
  remoteKeys: string[];
  primaryKey: string | null;
  singletonKey: string;
  split: boolean;
};

function intersects(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return b.some((x) => set.has(x));
}

function pairKey(a: string, b: string): string {
  return [a, b].sort().join("|");
}

class UnionFind {
  private parent = new Map<string, string>();

  find(x: string): string {
    const p = this.parent.get(x) ?? x;
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }

  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export type ProjectMemberFacts = {
  ref: string;
  displayName: string;
  lastActivityAt?: number | null;
  remoteKeys: readonly string[];
  primaryKey: string | null;
};

/**
 * 一组成员检出的对外身份：主远端按多数票，自动名取最近活跃成员，别名 = 成员名 + 远端仓库简称。
 * 归并持久化与视图层「按可见有效检出实时重算」共用同一规则；成员为空且无手工名时名称回落到 fallbackName。
 */
export function describeProjectMembers(
  membersInput: readonly ProjectMemberFacts[],
  customName: string | null,
  fallbackName: string,
): { displayName: string; aliases: string[]; remoteKeys: string[]; primaryRemoteKey: string | null } {
  const members = [...membersInput].sort((a, b) => a.ref.localeCompare(b.ref));
  const counts = new Map<string, number>();
  for (const m of members) {
    if (m.primaryKey) counts.set(m.primaryKey, (counts.get(m.primaryKey) ?? 0) + 1);
  }
  const primaryRemoteKey = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  const chosen = [...members].sort(
    (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.ref.localeCompare(b.ref),
  )[0];
  const displayName = customName ?? chosen?.displayName ?? fallbackName;

  const remoteKeys = sortUnique(members.flatMap((m) => m.remoteKeys));
  const aliasCandidates = [
    ...members.map((m) => m.displayName),
    ...remoteKeys.map((k) => k.split("/").pop() ?? k),
  ].filter((x) => x.trim() && x.toLowerCase() !== displayName.toLowerCase());
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const alias of aliasCandidates.sort()) {
    const k = alias.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    aliases.push(alias);
  }
  return { displayName, aliases, remoteKeys, primaryRemoteKey };
}

/** 纯函数项目归并；输出排序稳定，同一输入任意键序都得到同一结果。 */
export function reconcileOrcaProjects(input: {
  setups: SetupFacts[];
  overrides?: ProjectMergeOverride[];
  suggestionStates?: SuggestionState[];
}): ReconcileResult {
  const setups = [...input.setups].sort((a, b) => a.ref.localeCompare(b.ref));
  const byRef = new Map(setups.map((s) => [s.ref, s]));
  const overrides = [...(input.overrides ?? [])].sort((a, b) => a.createdAt - b.createdAt);

  const split = new Set<string>();
  const merges = new Map<string, [string, string]>();
  const renames = new Map<string, { name: string | null; createdAt: number; order: number }>();
  overrides.forEach((o, order) => {
    if (!byRef.has(o.setupRefA)) return;
    if (o.kind === "SPLIT") {
      split.add(o.setupRefA);
      for (const [key, pair] of merges) {
        if (pair.includes(o.setupRefA)) merges.delete(key);
      }
    } else if (o.kind === "MERGE" && o.setupRefB && byRef.has(o.setupRefB)) {
      split.delete(o.setupRefA);
      split.delete(o.setupRefB);
      merges.set(pairKey(o.setupRefA, o.setupRefB), [o.setupRefA, o.setupRefB]);
    } else if (o.kind === "RENAME") {
      renames.set(o.setupRefA, { name: o.customName?.trim() || null, createdAt: o.createdAt, order });
    }
  });

  const facts = new Map<string, Facts>();
  for (const setup of setups) {
    const remote = describeSetupRemotes(setup);
    const baseKey =
      setup.kind === "folder"
        ? `folder:${setup.installationId}:${setup.ref}`
        : remote.remoteKeys.length === 0
          ? `local-git:${setup.installationId}:${setup.ref}`
          : `git:${setup.installationId}:${setup.ref}`;
    facts.set(setup.ref, {
      ...setup,
      remoteKeys: remote.remoteKeys,
      primaryKey: remote.primaryKey,
      singletonKey: split.has(setup.ref) ? `split:${setup.ref}` : baseKey,
      split: split.has(setup.ref),
    });
  }

  const uf = new UnionFind();
  const candidates: ProjectMergeSuggestion[] = [];
  const candidateKeys = new Set<string>();

  const addSuggestion = (a: Facts, b: Facts, rule: ProjectMergeSuggestion["rule"], reason: string) => {
    if (a.split || b.split) return;
    const key = pairKey(a.ref, b.ref);
    if (candidateKeys.has(key)) return;
    candidateKeys.add(key);
    const [x, y] = [a, b].sort((m, n) => m.ref.localeCompare(n.ref));
    candidates.push({ pairKey: key, setupRefA: x.ref, setupRefB: y.ref, rule, reason });
  };

  // A：相同 primaryKey 是强身份证据，直接合并。
  const byPrimary = new Map<string, Facts[]>();
  for (const f of facts.values()) {
    if (f.kind !== "git" || f.split || !f.primaryKey) continue;
    const list = byPrimary.get(f.primaryKey) ?? [];
    list.push(f);
    byPrimary.set(f.primaryKey, list);
  }
  for (const list of byPrimary.values()) {
    for (let i = 1; i < list.length; i++) uf.union(list[0].ref, list[i].ref);
  }

  // B：一方的 primaryKey 出现在另一方 remoteKeys，仍需 commit lineage 佐证。
  const gitFacts = [...facts.values()].filter((f) => f.kind === "git" && !f.split);
  for (let i = 0; i < gitFacts.length; i++) {
    for (let j = i + 1; j < gitFacts.length; j++) {
      const a = gitFacts[i];
      const b = gitFacts[j];
      if (uf.find(a.ref) === uf.find(b.ref)) continue;
      const primaryOverlap =
        (a.primaryKey !== null && b.remoteKeys.includes(a.primaryKey)) || (b.primaryKey !== null && a.remoteKeys.includes(b.primaryKey));
      if (!primaryOverlap) continue;
      const lineage = intersects(a.rootCommits, b.rootCommits) || intersects(a.recentCommitShas, b.recentCommitShas);
      if (lineage) uf.union(a.ref, b.ref);
      else addSuggestion(a, b, "B_NO_LINEAGE", "远端 primary key 重叠，但缺少共同 root/recent commit 证据");
    }
  }

  // 人工 MERGE 优先级高于所有自动规则与早期 SPLIT。
  for (const [a, b] of merges.values()) uf.union(a, b);

  // C 与 local_git root 建议只在最终仍不同组的 Setup 对之间产生。
  const all = [...facts.values()];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      if (a.kind !== "git" || b.kind !== "git") continue;
      if (uf.find(a.ref) === uf.find(b.ref)) continue;
      const aLocal = a.remoteKeys.length === 0;
      const bLocal = b.remoteKeys.length === 0;
      if ((aLocal || bLocal) && intersects(a.rootCommits, b.rootCommits)) {
        addSuggestion(a, b, "LOCAL_GIT_ROOT", "本地无远端仓库与另一仓库存在相同 root commit");
        continue;
      }
      if (!aLocal && !bLocal && intersects(a.remoteKeys, b.remoteKeys)) {
        addSuggestion(a, b, "C_REMOTE_OVERLAP", "远端集合存在交集，但 primary/lineage 证据不足");
      }
    }
  }

  const buckets = new Map<string, Facts[]>();
  for (const f of facts.values()) {
    const root = uf.find(f.ref);
    const list = buckets.get(root) ?? [];
    list.push(f);
    buckets.set(root, list);
  }

  const groups: ReconciledProjectGroup[] = [...buckets.values()].map((membersInput) => {
    const members = [...membersInput].sort((a, b) => a.ref.localeCompare(b.ref));
    let customName: string | null = null;
    let newestRename: { name: string | null; createdAt: number; order: number } | null = null;
    for (const m of members) {
      const r = renames.get(m.ref);
      if (r && (!newestRename || r.createdAt > newestRename.createdAt || (r.createdAt === newestRename.createdAt && r.order > newestRename.order))) {
        newestRename = r;
      }
    }
    if (newestRename) customName = newestRename.name;
    const { displayName, aliases, remoteKeys, primaryRemoteKey: primary } = describeProjectMembers(members, customName, "");
    const key = members.length === 1 && members[0].split ? members[0].singletonKey : (primary ?? members.map((m) => m.singletonKey).sort()[0]);

    const installationIds = sortUnique(members.map((m) => m.installationId));
    const onlyFolders = members.every((m) => m.kind === "folder");
    const allLocalGit = members.every((m) => m.kind === "git" && m.remoteKeys.length === 0);
    return {
      key,
      kind: onlyFolders ? "folder" : allLocalGit ? "local_git" : "git",
      setupRefs: members.map((m) => m.ref),
      displayName,
      customName,
      aliases,
      remoteKeys,
      primaryRemoteKey: primary,
      installationIds,
      crossMachine: installationIds.length > 1,
    };
  });
  groups.sort((a, b) => a.key.localeCompare(b.key));

  const states = new Map((input.suggestionStates ?? []).map((s) => [s.pairKey, s.status]));
  const activeCandidates = candidates.filter((s) => uf.find(s.setupRefA) !== uf.find(s.setupRefB));
  const validKeys = new Set(activeCandidates.map((s) => s.pairKey));
  const suggestions = activeCandidates
    .filter((s) => {
      const state = states.get(s.pairKey);
      return state !== "ACCEPTED" && state !== "IGNORED";
    })
    .sort((a, b) => a.pairKey.localeCompare(b.pairKey));
  const stalePairKeys = (input.suggestionStates ?? [])
    .filter((s) => s.status === "PENDING" && !validKeys.has(s.pairKey))
    .map((s) => s.pairKey)
    .sort();

  return { groups, suggestions, stalePairKeys };
}
