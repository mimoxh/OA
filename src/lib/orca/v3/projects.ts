/** Orca v3 项目归并持久化（同步期自动应用既有手动覆盖规则）。 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { reconcileOrcaProjects } from "./reconcile";
import { hostSetupBindability, pickDefaultHostSetup } from "./dispatch-host";
import { withOrcaWriteTransaction } from "./tx";
import type { SetupFacts } from "./types";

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

async function loadSetupFacts(client: DbClient): Promise<SetupFacts[]> {
  const rows = await client.orcaHostSetup.findMany({
    where: { removedAt: null, instance: { authority: { in: ["bridge", "peer_view"] } } },
    include: { instance: { select: { installationId: true } } },
    orderBy: { orcaRepoId: "asc" },
  });
  return rows.map((r) => ({
    ref: r.orcaRepoId,
    installationId: r.instance.installationId,
    displayName: r.displayName,
    kind: r.kind === "folder" ? "folder" : "git",
    orcaProjectId: r.orcaProjectId,
    remotes: parseJsonArray(r.remotesJson)
      .map((x) => x as { name?: unknown; url?: unknown })
      .filter((x) => typeof x.name === "string" && typeof x.url === "string")
      .map((x) => ({ name: x.name as string, url: x.url as string })),
    upstreamUrl: null,
    rootCommits: shas(parseJsonArray(r.rootCommitsJson), "sha"),
    recentCommitShas: shas(parseJsonArray(r.recentCommitsJson), "sha"),
    lastActivityAt: r.lastActivityAt?.getTime() ?? null,
  }));
}

/** 全量重算并持久化 OrcaProject 归并结果；幂等且稳定。 */
export async function reconcileAndPersistProjects(client: DbClient) {
  const [setups, overrideRows, suggestionRows, hostSetups, existingProjects] = await Promise.all([
    loadSetupFacts(client),
    client.orcaProjectMergeOverride.findMany({ orderBy: { createdAt: "asc" } }),
    client.orcaProjectMergeSuggestion.findMany({ select: { pairKey: true, status: true } }),
    client.orcaHostSetup.findMany({ include: { instance: { select: { installationId: true } } } }),
    client.orcaProject.findMany({ include: { hostSetups: { select: { id: true, orcaRepoId: true } } }, orderBy: { createdAt: "asc" } }),
  ]);
  const result = reconcileOrcaProjects({
    setups,
    overrides: overrideRows.map((o) => ({
      kind: o.kind as "SPLIT" | "MERGE" | "RENAME",
      setupRefA: o.setupRefA,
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
    let target = existingProjects.find((p) => !claimed.has(p.id) && p.projectKey === group.key) ?? null;
    if (!target) {
      const counts = new Map<string, number>();
      for (const ref of group.setupRefs) {
        const setup = setupByRef.get(ref);
        if (!setup?.projectId || claimed.has(setup.projectId)) continue;
        counts.set(setup.projectId, (counts.get(setup.projectId) ?? 0) + 1);
      }
      const maxCount = Math.max(0, ...counts.values());
      target = maxCount > 0
        ? (existingProjects
            .filter((p) => counts.get(p.id) === maxCount)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))[0] ?? null)
        : null;
    }

    const data = {
      projectKey: group.key,
      kind: group.kind,
      displayName: group.displayName.slice(0, 200),
      customName: group.customName,
      aliasesJson: JSON.stringify(group.aliases),
      remoteKeysJson: JSON.stringify(group.remoteKeys),
      primaryRemoteKey: group.primaryRemoteKey,
    };
    // 每组持久化整体占写锁：锁内复核目标项目仍存在（快照后被级联删除则改走新建分支），
    // 检出重指派用 updateMany——并发移除合成实例导致检出消失时静默跳过（绝不抛 P2025/P2003）。
    let projectId = "";
    await withOrcaWriteTransaction(client, async (tx) => {
      const targetAlive = target ? await tx.orcaProject.findUnique({ where: { id: target.id }, select: { id: true } }) : null;
      if (target && targetAlive) {
        claimed.add(target.id);
        projectId = target.id;
        await tx.orcaProject.update({ where: { id: target.id }, data });
      } else {
        const created = await tx.orcaProject.create({ data });
        projectId = created.id;
        existingProjects.push({ ...created, hostSetups: [] } as typeof existingProjects[number]);
        claimed.add(created.id);
      }
      for (const ref of group.setupRefs) {
        const setup = setupByRef.get(ref);
        if (!setup) continue;
        if (setup.projectId !== projectId) {
          const res = await tx.orcaHostSetup.updateMany({ where: { id: setup.id }, data: { projectId } });
          if (res.count > 0) {
            if (setup.projectId) previousToSurvivor.set(setup.projectId, projectId);
            setup.projectId = projectId;
          }
        }
      }
    });
    projectIdByKey.set(group.key, projectId);
  }

  // 未再被任何活跃 Setup 持有的旧项目：只有明确归并血统（previousToSurvivor）才迁移引用；
  // checkout 只是消失时绝不把绑定/运行/会话偷偷改挂到无关 survivor。
  const survivorIds = new Set(projectIdByKey.values());
  const staleProjects = await client.orcaProject.findMany({ where: { id: { notIn: [...survivorIds] } }, select: { id: true } });
  for (const stale of staleProjects) {
    const replacement = previousToSurvivor.get(stale.id);
    if (replacement) {
      await client.projectOrcaBinding.updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
      await client.taskOrcaRun.updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
      await client.orcaSession.updateMany({ where: { orcaProjectRefId: stale.id }, data: { orcaProjectRefId: replacement } });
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
