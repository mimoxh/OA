/** Orca v3 项目归并持久化（同步期自动应用既有手动覆盖规则）。 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { reconcileOrcaProjects } from "./reconcile";
import { hostSetupBindability, pickDefaultHostSetup } from "./dispatch-host";
import { parseSetupRemotes } from "./project-identity";
import { dropStaleInstanceRows, loadStaleInstanceIds } from "./session-link";
import { orcaRunWrites, withOrcaWriteTransaction } from "./tx";
import type { SetupFacts } from "./types";

const SETUP_ID_CHUNK = 100;

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function shas(rows: unknown[], key: string): string[] {
  return rows
    .map((v) => (v && typeof v === "object" ? String((v as Record<string, unknown>)[key] ?? "") : String(v ?? "")))
    .filter((x) => /^[0-9a-f]{7,64}$/i.test(x));
}

/**
 * 归并输入只取有效检出：已移除的检出，以及落在 stale 实例（nodeId / legacyHostId 悬挂在已删除节点或主机上）上的检出都不参与，
 * 因此逻辑项目的名称 / 别名 / 远端 key 与归并建议不会再由失效检出派生。
 */
async function loadSetupFacts(client: DbClient): Promise<SetupFacts[]> {
  const rows = await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({
    where: { removedAt: null, instance: { authority: { in: ["bridge", "peer_view"] } } },
    include: { instance: { select: { installationId: true } } },
    orderBy: { orcaRepoId: "asc" },
  }));
  return rows.map((r) => ({
    ref: r.orcaRepoId,
    installationId: r.instance.installationId,
    displayName: r.displayName,
    kind: r.kind === "folder" ? "folder" : "git",
    orcaProjectId: r.orcaProjectId,
    remotes: parseSetupRemotes(r.remotesJson),
    upstreamUrl: null,
    rootCommits: shas(parseJsonArray(r.rootCommitsJson), "sha"),
    recentCommitShas: shas(parseJsonArray(r.recentCommitsJson), "sha"),
    lastActivityAt: r.lastActivityAt?.getTime() ?? null,
  }));
}

/** 全量重算并持久化 OrcaProject 归并结果；幂等且稳定。 */
export async function reconcileAndPersistProjects(client: DbClient) {
  const [setups, overrideRows, suggestionRows, hostSetups] = await Promise.all([
    loadSetupFacts(client),
    client.orcaProjectMergeOverride.findMany({ orderBy: { createdAt: "asc" } }),
    client.orcaProjectMergeSuggestion.findMany({ select: { pairKey: true, status: true } }),
    client.orcaHostSetup.findMany({ select: { id: true, orcaRepoId: true, instanceId: true, projectId: true, removedAt: true } }),
  ]);
  // 手工项目名（RENAME）锚定在某个检出 ref 上：锚点检出随节点删除失效后，改锚到同一逻辑项目里仍有效的检出，手工名不随节点删除丢失
  const liveRefs = new Set(setups.map((s) => s.ref));
  const staleInstanceIds = await loadStaleInstanceIds(client, hostSetups.map((s) => s.instanceId));
  const renameAnchor = (ref: string): string => {
    if (liveRefs.has(ref)) return ref;
    const projectIds = new Set(hostSetups.filter((s) => s.orcaRepoId === ref && !s.removedAt && staleInstanceIds.has(s.instanceId)).map((s) => s.projectId).filter((x): x is string => !!x));
    if (!projectIds.size) return ref;
    return hostSetups.filter((s) => liveRefs.has(s.orcaRepoId) && !!s.projectId && projectIds.has(s.projectId)).map((s) => s.orcaRepoId).sort()[0] ?? ref;
  };
  const result = reconcileOrcaProjects({
    setups,
    overrides: overrideRows.map((o) => ({
      kind: o.kind as "SPLIT" | "MERGE" | "RENAME",
      setupRefA: o.kind === "RENAME" ? renameAnchor(o.setupRefA) : o.setupRefA,
      setupRefB: o.setupRefB,
      customName: o.customName,
      createdAt: o.createdAt.getTime(),
    })),
    suggestionStates: suggestionRows.map((s) => ({ pairKey: s.pairKey, status: s.status as "PENDING" | "ACCEPTED" | "IGNORED" })),
  });

  const setupByRef = new Map(hostSetups.map((s) => [s.orcaRepoId, s]));
  const claimed = new Set<string>();
  const projectIdByKey = new Map<string, string>();
  const previousToSurvivor = new Map<string, string>();

  const sortedGroups = [...result.groups].sort((a, b) => b.setupRefs.length - a.setupRefs.length || a.key.localeCompare(b.key));
  for (const group of sortedGroups) {
    const groupSetupIds = group.setupRefs.map((ref) => setupByRef.get(ref)?.id).filter((x): x is string => !!x);
    const data = {
      projectKey: group.key,
      kind: group.kind,
      displayName: group.displayName.slice(0, 200),
      customName: group.customName,
      aliasesJson: JSON.stringify(group.aliases),
      remoteKeysJson: JSON.stringify(group.remoteKeys),
      primaryRemoteKey: group.primaryRemoteKey,
    };
    // 每组持久化整体占写锁，全部决策基于锁内重读（锁前快照只提供分组与检出 id）：
    // - 只统计锁内仍活跃（未物理删除、未软移除）的检出；一个都不剩则整组跳过，
    //   不新建空逻辑项目，也不把已软移除的检出重新挂到项目上；
    // - 目标项目先按唯一键 projectKey 锁内重查，再按存活检出的多数归属定位，都没有才新建——
    //   并发归并即使锁前都读到空快照也不会撞 projectKey 唯一约束（P2002）；
    // - 检出重指派用 updateMany，绝不抛 P2025/P2003。
    let projectId: string | null = null;
    await withOrcaWriteTransaction(client, async (tx) => {
      const alive: { id: string; projectId: string | null }[] = [];
      for (let i = 0; i < groupSetupIds.length; i += SETUP_ID_CHUNK) {
        alive.push(...(await tx.orcaHostSetup.findMany({
          where: { id: { in: groupSetupIds.slice(i, i + SETUP_ID_CHUNK) }, removedAt: null },
          select: { id: true, projectId: true },
        })));
      }
      if (!alive.length) return;
      let targetId = (await tx.orcaProject.findUnique({ where: { projectKey: group.key }, select: { id: true } }))?.id ?? null;
      if (targetId && claimed.has(targetId)) targetId = null;
      if (!targetId) {
        const counts = new Map<string, number>();
        for (const setup of alive) {
          if (!setup.projectId || claimed.has(setup.projectId)) continue;
          counts.set(setup.projectId, (counts.get(setup.projectId) ?? 0) + 1);
        }
        const maxCount = Math.max(0, ...counts.values());
        if (maxCount > 0) {
          const top = await tx.orcaProject.findMany({
            where: { id: { in: [...counts.keys()].filter((id) => counts.get(id) === maxCount) } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { id: true },
            take: 1,
          });
          targetId = top[0]?.id ?? null;
        }
      }
      const createdNow = !targetId;
      if (targetId) await tx.orcaProject.update({ where: { id: targetId }, data });
      else targetId = (await tx.orcaProject.create({ data })).id;
      const moved: [string, string][] = [];
      for (const setup of alive) {
        if (setup.projectId === targetId) continue;
        // 只挂载仍活跃的检出：重读之后被软移除的行不再改挂
        const res = await tx.orcaHostSetup.updateMany({ where: { id: setup.id, removedAt: null }, data: { projectId: targetId } });
        if (res.count > 0 && setup.projectId) moved.push([setup.projectId, targetId]);
      }
      // 本次新建的项目最终没有任何活跃检出：同一事务内删除，绝不留下 0 活跃检出的逻辑项目
      if (createdNow && (await tx.orcaHostSetup.count({ where: { projectId: targetId, removedAt: null } })) === 0) {
        await tx.orcaProject.delete({ where: { id: targetId } });
        return;
      }
      for (const [from, to] of moved) previousToSurvivor.set(from, to);
      claimed.add(targetId);
      projectId = targetId;
    });
    if (projectId) projectIdByKey.set(group.key, projectId);
  }

  // 未再被任何活跃 Setup 持有的旧项目：只有明确归并血统（previousToSurvivor）才迁移引用；
  // checkout 只是消失时绝不把绑定/运行/会话偷偷改挂到无关 survivor。
  const survivorIds = new Set(projectIdByKey.values());
  const staleProjects = await client.orcaProject.findMany({ where: { id: { notIn: [...survivorIds] } }, select: { id: true } });
  for (const stale of staleProjects) {
    const replacement = previousToSurvivor.get(stale.id);
    if (replacement) {
      await withOrcaWriteTransaction(client, async (tx) => {
        await tx.projectOrcaBinding.updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
        await orcaRunWrites(tx).updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
        await tx.orcaSession.updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
      });
    }
    const refs =
      (await client.orcaHostSetup.count({ where: { projectId: stale.id, removedAt: null } })) +
      (await client.projectOrcaBinding.count({ where: { orcaProjectRefId: stale.id } })) +
      (await client.taskOrcaRun.count({ where: { orcaProjectRefId: stale.id } })) +
      (await client.orcaSession.count({ where: { orcaProjectRefId: stale.id } }));
    if (refs === 0) await client.orcaProject.delete({ where: { id: stale.id } }).catch(() => {});
  }

  // 兼容绑定上提：legacy repo -> HostSetup -> OrcaProject。
  // 锁前查询只提供绑定 id；全部决策在写锁内基于重读行做出（条件写入，绝不覆盖并发手工值）。
  const liftCandidates = await client.projectOrcaBinding.findMany({
    where: { OR: [{ orcaProjectRefId: null }, { defaultHostSetupId: null }] },
    select: { id: true },
  });
  for (const { id } of liftCandidates) {
    await withOrcaWriteTransaction(client, async (tx) => {
      const cur = await tx.projectOrcaBinding.findUnique({
        where: { id },
        select: { id: true, repoId: true, orcaProjectRefId: true, defaultHostSetupId: true, hostPolicy: true },
      });
      if (!cur || (cur.orcaProjectRefId && cur.defaultHostSetupId)) return;
      const setup = await tx.orcaHostSetup.findFirst({ where: { legacyRepoId: cur.repoId, removedAt: null } });
      if (!setup?.projectId) return;
      let effectiveRef = cur.orcaProjectRefId;
      if (!effectiveRef) {
        if (cur.defaultHostSetupId) {
          const chosen = await tx.orcaHostSetup.findUnique({ where: { id: cur.defaultHostSetupId }, select: { projectId: true } });
          // 默认检出已属于另一个逻辑项目：视为人工选择，本绑定完全不动（不写引用也不写默认）
          if (chosen?.projectId && chosen.projectId !== setup.projectId) return;
        }
        const lifted = await tx.projectOrcaBinding.updateMany({ where: { id, orcaProjectRefId: null }, data: { orcaProjectRefId: setup.projectId } });
        if (lifted.count > 0) effectiveRef = setup.projectId;
      }
      if (
        !cur.defaultHostSetupId &&
        effectiveRef === setup.projectId &&
        (await hostSetupBindability(tx, setup.id, { pinned: cur.hostPolicy === "PINNED" })) === "ok"
      ) {
        await tx.projectOrcaBinding.updateMany({ where: { id, defaultHostSetupId: null }, data: { defaultHostSetupId: setup.id } });
      }
    });
  }

  // 同一 OA 项目的多个绑定被归并到同一 OrcaProject 后折叠：保留 primary/最早行。
  const lifted = await client.projectOrcaBinding.findMany({
    where: { orcaProjectRefId: { not: null } },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });
  const seenBinding = new Set<string>();
  for (const b of lifted) {
    const key = `${b.projectId}:${b.orcaProjectRefId}`;
    if (seenBinding.has(key)) await client.projectOrcaBinding.delete({ where: { id: b.id } }).catch(() => {});
    else seenBinding.add(key);
  }

  // SPLIT/MERGE/RENAME 后修复绑定默认主机与逻辑项目引用。
  // 锁前查询只提供绑定 id；全部决策在写锁内基于重读行做出（tx 读取 + 条件写入 + 同事务审计），
  // 快照后人工写入的默认检出（含属于其他逻辑项目者）绝不被清除或改写。
  const repairCandidates = await client.projectOrcaBinding.findMany({ where: { orcaProjectRefId: { not: null } }, select: { id: true } });
  for (const { id } of repairCandidates) {
    await withOrcaWriteTransaction(client, async (tx) => {
      const binding = await tx.projectOrcaBinding.findUnique({ where: { id } });
      if (!binding || !binding.orcaProjectRefId) return;
      const currentDefault = binding.defaultHostSetupId
        ? await tx.orcaHostSetup.findUnique({ where: { id: binding.defaultHostSetupId }, select: { id: true, projectId: true, removedAt: true } })
        : null;
      let nextProjectRefId: string | null = binding.orcaProjectRefId;
      let nextDefaultSetupId = binding.defaultHostSetupId;
      let changed = false;
      if (currentDefault && binding.orcaProjectRefId && currentDefault.projectId !== binding.orcaProjectRefId) {
        if (binding.hostPolicy === "PINNED") {
          nextProjectRefId = currentDefault.projectId;
          changed = true;
        } else {
          const repick = await pickDefaultHostSetup(tx, binding.orcaProjectRefId);
          nextDefaultSetupId = repick?.id ?? null;
          changed = true;
        }
      } else if (!currentDefault || currentDefault.removedAt) {
        const repick = binding.orcaProjectRefId ? await pickDefaultHostSetup(tx, binding.orcaProjectRefId) : null;
        if (repick) {
          nextDefaultSetupId = repick.id;
          changed = true;
        } else if (binding.defaultHostSetupId) {
          nextDefaultSetupId = null;
          changed = true;
        }
      }
      if (!changed) return;
      // 重选结果不可绑定时按“无可用重选”处理（置空而非写入悬空 id）；
      // compare-and-swap：锁内快照值仍被并发修改时整行放弃修复（含审计）
      if (
        nextDefaultSetupId &&
        nextDefaultSetupId !== binding.defaultHostSetupId &&
        (await hostSetupBindability(tx, nextDefaultSetupId, { pinned: binding.hostPolicy === "PINNED" })) !== "ok"
      ) {
        nextDefaultSetupId = null;
      }
      const res = await tx.projectOrcaBinding.updateMany({
        where: { id: binding.id, defaultHostSetupId: binding.defaultHostSetupId, orcaProjectRefId: binding.orcaProjectRefId },
        data: { orcaProjectRefId: nextProjectRefId, defaultHostSetupId: nextDefaultSetupId },
      });
      if (res.count === 0) return;
      await audit(tx, {
        entityType: "orca_binding",
        entityId: binding.id,
        action: "repair_project_binding",
        detail: `项目归并后修复绑定：logicalProject ${binding.orcaProjectRefId ?? "—"} -> ${nextProjectRefId ?? "—"}，defaultHostSetup ${binding.defaultHostSetupId ?? "—"} -> ${nextDefaultSetupId ?? "—"}`,
        userId: null,
      });
    });
  }

  // 建议持久化：候选 upsert PENDING；消失的 PENDING 删除。
  for (const s of result.suggestions) {
    await client.orcaProjectMergeSuggestion.upsert({
      where: { pairKey: s.pairKey },
      create: { pairKey: s.pairKey, setupRefA: s.setupRefA, setupRefB: s.setupRefB, rule: s.rule, reason: s.reason },
      update: { setupRefA: s.setupRefA, setupRefB: s.setupRefB, rule: s.rule, reason: s.reason },
    });
  }
  if (result.stalePairKeys.length) {
    await client.orcaProjectMergeSuggestion.deleteMany({ where: { pairKey: { in: result.stalePairKeys }, status: "PENDING" } });
  }
  return result;
}
