/** Orca v3 项目归并持久化与管理员覆盖操作。 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "../guard";
import { reconcileOrcaProjects } from "./reconcile";
import { pickDefaultHostSetup } from "./dispatch-host";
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
    let projectId: string;
    if (target) {
      claimed.add(target.id);
      projectId = target.id;
      await client.orcaProject.update({ where: { id: target.id }, data });
    } else {
      const created = await client.orcaProject.create({ data });
      projectId = created.id;
      existingProjects.push({ ...created, hostSetups: [] } as typeof existingProjects[number]);
      claimed.add(created.id);
    }
    projectIdByKey.set(group.key, projectId);

    for (const ref of group.setupRefs) {
      const setup = setupByRef.get(ref);
      if (!setup) continue;
      if (setup.projectId && setup.projectId !== projectId) previousToSurvivor.set(setup.projectId, projectId);
      if (setup.projectId !== projectId) {
        await client.orcaHostSetup.update({ where: { id: setup.id }, data: { projectId } });
        setup.projectId = projectId;
      }
    }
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
  const bindings = await client.projectOrcaBinding.findMany({
    where: { OR: [{ orcaProjectRefId: null }, { defaultHostSetupId: null }] },
    include: { repo: { select: { id: true } } },
  });
  for (const binding of bindings) {
    const setup = await client.orcaHostSetup.findFirst({ where: { legacyRepoId: binding.repoId, removedAt: null } });
    if (!setup?.projectId) continue;
    await client.projectOrcaBinding.update({
      where: { id: binding.id },
      data: {
        ...(binding.orcaProjectRefId ? {} : { orcaProjectRefId: setup.projectId }),
        ...(binding.defaultHostSetupId ? {} : { defaultHostSetupId: setup.id }),
      },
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
  const repairBindings = await client.projectOrcaBinding.findMany({ where: { orcaProjectRefId: { not: null } } });
  for (const binding of repairBindings) {
    const currentDefault = binding.defaultHostSetupId
      ? await client.orcaHostSetup.findUnique({ where: { id: binding.defaultHostSetupId }, select: { id: true, projectId: true, removedAt: true } })
      : null;
    let nextProjectRefId = binding.orcaProjectRefId;
    let nextDefaultSetupId = binding.defaultHostSetupId;
    let changed = false;
    if (currentDefault && binding.orcaProjectRefId && currentDefault.projectId !== binding.orcaProjectRefId) {
      if (binding.hostPolicy === "PINNED") {
        nextProjectRefId = currentDefault.projectId;
        changed = true;
      } else {
        const repick = await pickDefaultHostSetup(client, binding.orcaProjectRefId);
        nextDefaultSetupId = repick?.id ?? null;
        changed = true;
      }
    } else if (!currentDefault || currentDefault.removedAt) {
      const repick = binding.orcaProjectRefId ? await pickDefaultHostSetup(client, binding.orcaProjectRefId) : null;
      if (repick) {
        nextDefaultSetupId = repick.id;
        changed = true;
      } else if (binding.defaultHostSetupId) {
        nextDefaultSetupId = null;
        changed = true;
      }
    }
    if (changed) {
      await client.projectOrcaBinding.update({
        where: { id: binding.id },
        data: { orcaProjectRefId: nextProjectRefId, defaultHostSetupId: nextDefaultSetupId },
      });
      await audit(client, {
        entityType: "orca_binding",
        entityId: binding.id,
        action: "repair_project_binding",
        detail: `项目归并后修复绑定：logicalProject ${binding.orcaProjectRefId ?? "—"} -> ${nextProjectRefId ?? "—"}，defaultHostSetup ${binding.defaultHostSetupId ?? "—"} -> ${nextDefaultSetupId ?? "—"}`,
        userId: null,
      });
    }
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

async function writeOverrideAndReconcile(
  client: DbClient,
  user: OrcaActor,
  input: { kind: "SPLIT" | "MERGE" | "RENAME"; setupRefA: string; setupRefB?: string | null; customName?: string | null },
  auditDetail: string,
) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, `orca_project_${input.kind.toLowerCase()}`);
  await client.orcaProjectMergeOverride.create({
    data: {
      kind: input.kind,
      setupRefA: input.setupRefA,
      setupRefB: input.setupRefB ?? null,
      customName: input.customName ?? null,
      createdById: user.id,
    },
  });
  await audit(client, {
    entityType: "orca_project",
    entityId: input.setupRefA,
    action: input.kind.toLowerCase(),
    detail: auditDetail,
    userId: user.id,
  });
  return reconcileAndPersistProjects(client);
}

export async function mergeProjects(client: DbClient, user: OrcaActor, setupRefA: string, setupRefB: string) {
  if (!setupRefA || !setupRefB || setupRefA === setupRefB) throw new OrcaPluginError(400, "invalid_payload", "请选择两个不同的 Setup 进行合并");
  return writeOverrideAndReconcile(client, user, { kind: "MERGE", setupRefA, setupRefB }, `合并 Orca 项目 Setup：${setupRefA} + ${setupRefB}`);
}

export async function splitSetup(client: DbClient, user: OrcaActor, setupRef: string) {
  if (!setupRef) throw new OrcaPluginError(400, "invalid_payload", "缺少 Setup 引用");
  return writeOverrideAndReconcile(client, user, { kind: "SPLIT", setupRefA: setupRef }, `拆分 Orca 项目 Setup：${setupRef}`);
}

export async function renameProject(client: DbClient, user: OrcaActor, projectId: string, name: string | null) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "orca_project_rename");
  const project = await client.orcaProject.findUnique({
    where: { id: projectId },
    include: { hostSetups: { select: { orcaRepoId: true }, orderBy: { orcaRepoId: "asc" }, take: 1 } },
  });
  if (!project || project.hostSetups.length === 0) throw new OrcaPluginError(404, "not_found", "Orca 项目不存在");
  const setupRef = project.hostSetups[0].orcaRepoId;
  return writeOverrideAndReconcile(client, user, { kind: "RENAME", setupRefA: setupRef, customName: name }, `重命名 Orca 项目 ${projectId} 为 ${name ?? "（清除自定义名）"}`);
}

export async function decideSuggestion(client: DbClient, user: OrcaActor, suggestionId: string, decision: "ACCEPT" | "IGNORE") {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "orca_project_suggestion");
  const row = await client.orcaProjectMergeSuggestion.findUnique({ where: { id: suggestionId } });
  if (!row) throw new OrcaPluginError(404, "not_found", "项目合并建议不存在");
  if (decision === "ACCEPT") {
    await client.orcaProjectMergeOverride.create({
      data: { kind: "MERGE", setupRefA: row.setupRefA, setupRefB: row.setupRefB, createdById: user.id },
    });
  }
  await client.orcaProjectMergeSuggestion.update({
    where: { id: row.id },
    data: { status: decision === "ACCEPT" ? "ACCEPTED" : "IGNORED", decidedById: user.id, decidedAt: new Date() },
  });
  await audit(client, {
    entityType: "orca_project_suggestion",
    entityId: row.id,
    action: decision.toLowerCase(),
    detail: `${decision === "ACCEPT" ? "接受" : "忽略"}项目合并建议 ${row.pairKey}`,
    userId: user.id,
  });
  return reconcileAndPersistProjects(client);
}
