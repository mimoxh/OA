/** Orca v2 环境视角折叠：影子 Host 资产并入权威本机实例，离线空环境只保留 PeerLink。 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "../guard";
import { describeSetupRemotes } from "./canonical-remote";
import { reconcileAndPersistProjects } from "./projects";
import { hostSetupBindability } from "./dispatch-host";
import { includingRemovedOrcaRows } from "./removed-rows";
import { orcaRunWrites, withOrcaWriteTransaction, type OrcaWriteTx } from "./tx";

function arr(raw: string | null | undefined): unknown[] {
  try {
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function dateOrNull(v: unknown): Date | null {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

export type FoldLegacyResult = {
  instancesCreated: number;
  hostsFolded: number;
  reposMoved: number;
  botsMoved: number;
  bindingsMoved: number;
  sessionsMerged: number;
  sessionsReparented: number;
  peerLinksUpserted: number;
  peerViewInstances: number;
};

function zero(): FoldLegacyResult {
  return { instancesCreated: 0, hostsFolded: 0, reposMoved: 0, botsMoved: 0, bindingsMoved: 0, sessionsMerged: 0, sessionsReparented: 0, peerLinksUpserted: 0, peerViewInstances: 0 };
}

async function ensureLocalInstance(client: DbClient, host: { id: string; nodeId: string; name: string; platform: string | null; agentsJson: string; lastSeenAt: Date }, now: Date) {
  const installationId = `legacy-node:${host.nodeId}`;
  const existing = (await client.orcaInstance.findUnique({ where: { installationId } }))
    ?? (await client.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: host.id }, { nodeId: host.nodeId }] } }));
  if (existing) {
    return client.orcaInstance.update({
      where: { id: existing.id },
      data: {
        nodeId: host.nodeId,
        legacyHostId: host.id,
        name: host.name,
        platform: host.platform,
        authority: "bridge",
        protocolVersion: existing.protocolVersion >= 3 ? existing.protocolVersion : 2,
        agentsJson: host.agentsJson,
        lastHeartbeatAt: existing.protocolVersion >= 3 ? existing.lastHeartbeatAt : host.lastSeenAt,
      },
    });
  }
  return client.orcaInstance.create({
    data: {
      installationId,
      nodeId: host.nodeId,
      legacyHostId: host.id,
      name: host.name,
      platform: host.platform,
      authority: "bridge",
      protocolVersion: 2,
      agentsJson: host.agentsJson,
      lastHeartbeatAt: host.lastSeenAt,
      createdAt: now,
    },
  });
}

/** 把一台 legacy Host 的 repo/bot/session 投影为 v3 native 事实行；重复调用幂等。 */
export async function projectLegacyHostToNative(
  client: DbClient,
  host: { id: string; nodeId: string },
  instance: { id: string },
  now = new Date(),
) {
  const repos = await client.orcaRepo.findMany({ where: { hostId: host.id } });
  for (const repo of repos) {
    const remotes = arr(repo.remotesJson)
      .map((x) => x as { name?: unknown; url?: unknown })
      .filter((x) => typeof x.name === "string" && typeof x.url === "string")
      .map((x) => ({ name: String(x.name), url: String(x.url) }));
    const facts = describeSetupRemotes({ orcaProjectId: repo.orcaProjectId, remotes });
    const commits = arr(repo.recentCommitsJson);
    const data = {
      instanceId: instance.id,
      projectId: undefined,
      legacyRepoId: repo.id,
      orcaRepoId: repo.orcaRepoId,
      orcaProjectId: repo.orcaProjectId,
      displayName: repo.displayName,
      kind: repo.kind,
      localPath: repo.localPath,
      dirExists: true,
      remotesJson: JSON.stringify(remotes),
      canonicalKey: facts.primaryKey,
      remoteKeysJson: JSON.stringify(facts.remoteKeys),
      isFork: facts.isFork,
      forkOfKey: facts.forkOfKey,
      pushRemoteName: facts.pushRemoteName,
      pushRemoteKey: facts.pushRemoteKey,
      currentBranch: repo.currentBranch,
      defaultBranch: repo.defaultBranch,
      headSha: null,
      branchesJson: "[]",
      rootCommitsJson: "[]",
      recentCommitsJson: repo.recentCommitsJson,
      dirtyCount: 0,
      unpushedBranchesJson: "[]",
      lastActivityAt: dateOrNull((commits[0] as { committedAt?: unknown } | undefined)?.committedAt) ?? repo.lastSyncedAt,
      lastInventoryAt: now,
      removedAt: null,
    };
    // 复用并恢复原来的行（legacyRepoId 唯一，已移除的行也占着它）
    const existing = repo.id
      ? await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ legacyRepoId: repo.id }) }).catch(() => null)
      : null;
    if (existing) await client.orcaHostSetup.update({ where: { id: existing.id }, data });
    else {
      await client.orcaHostSetup.upsert({
        where: { instanceId_orcaRepoId: { instanceId: instance.id, orcaRepoId: repo.orcaRepoId } },
        create: data,
        update: { ...data, legacyRepoId: repo.id },
      });
    }
  }
  await client.orcaBot.updateMany({ where: { hostId: host.id }, data: { instanceId: instance.id } });
  await client.orcaSession.updateMany({ where: { hostId: host.id, instanceId: null }, data: { instanceId: instance.id } });
}

async function upsertPeerLink(
  client: DbClient,
  input: {
    fromInstanceId: string;
    environmentId: string;
    name: string;
    reachable: boolean;
    peerInstanceId?: string | null;
    now: Date;
  },
) {
  const existing = await client.orcaPeerLink.findUnique({
    where: { fromInstanceId_environmentId: { fromInstanceId: input.fromInstanceId, environmentId: input.environmentId } },
  });
  const data = {
    name: input.name,
    reachable: input.reachable,
    peerInstanceId: input.peerInstanceId ?? existing?.peerInstanceId ?? null,
    lastProbeAt: input.now,
    ...(input.reachable ? { lastReachableAt: input.now } : {}),
  };
  if (existing) await client.orcaPeerLink.update({ where: { id: existing.id }, data });
  else await client.orcaPeerLink.create({ data: { fromInstanceId: input.fromInstanceId, environmentId: input.environmentId, ...data } });
}

export async function moveRepo(client: DbClient, er: { id: string; orcaRepoId: string }, lr: { id: string }, result: FoldLegacyResult) {
  // 整体单事务：锁内复核影子/权威仓库及权威宿主节点仍存在且可用；
  // 并发撤销/移除权威节点时整体 no-op（不写任何行、不计数），绝不抛 P2003/P2025。
  await withOrcaWriteTransaction(client, async (tx) => {
    const shadowRepo = await tx.orcaRepo.findUnique({ where: { id: er.id }, select: { id: true } });
    if (!shadowRepo) return;
    const authorityRepo = await tx.orcaRepo.findUnique({
      where: { id: lr.id },
      select: { id: true, host: { select: { id: true, node: { select: { id: true, enabled: true } } } } },
    });
    if (!authorityRepo?.host?.node || authorityRepo.host.node.enabled !== true) return;

    const bindings = await tx.projectOrcaBinding.findMany({ where: { repoId: er.id } });
    for (const b of bindings) {
      const dup = await tx.projectOrcaBinding.findUnique({ where: { projectId_repoId: { projectId: b.projectId, repoId: lr.id } } });
      if (dup) {
        if (b.isPrimary && !dup.isPrimary) await tx.projectOrcaBinding.update({ where: { id: dup.id }, data: { isPrimary: true } });
        await tx.projectOrcaBinding.delete({ where: { id: b.id } });
      } else {
        await tx.projectOrcaBinding.update({ where: { id: b.id }, data: { repoId: lr.id } });
      }
      result.bindingsMoved++;
    }
    await orcaRunWrites(tx).updateMany({ where: { targetRepoId: er.id }, data: { targetRepoId: lr.id } });
    await tx.orcaSession.updateMany({ where: { repoId: er.id }, data: { repoId: lr.id } });
    // 影子检出删除与默认检出改指同锁内完成：按条件改指（并发手工值不覆盖），权威检出不可绑定时置空，绝不留指向已删影子
    // 影子检出即使已移除也会在下面被物理删除，指向它的默认检出必须一并改指
    const shadowSetup = await tx.orcaHostSetup.findFirst({ where: includingRemovedOrcaRows({ legacyRepoId: er.id }), select: { id: true } });
    const authoritySetup = await tx.orcaHostSetup.findFirst({ where: { legacyRepoId: lr.id, removedAt: null }, select: { id: true } });
    if (shadowSetup) {
      const target = authoritySetup && (await hostSetupBindability(tx, authoritySetup.id)) === "ok" ? authoritySetup.id : null;
      await tx.projectOrcaBinding.updateMany({ where: { defaultHostSetupId: shadowSetup.id }, data: { defaultHostSetupId: target } });
    }
    await tx.orcaHostSetup.deleteMany({ where: { legacyRepoId: er.id } });
    await tx.orcaRepo.delete({ where: { id: er.id } });
    result.reposMoved++;
  });
}

async function moveBot(client: OrcaWriteTx, eb: { id: string; orcaBotId: string }, lb: { id: string }, result: FoldLegacyResult) {
  const mounts = await client.projectOrcaBot.findMany({ where: { botId: eb.id } });
  for (const m of mounts) {
    const dup = await client.projectOrcaBot.findUnique({ where: { projectId_botId: { projectId: m.projectId, botId: lb.id } } });
    if (dup) {
      if (m.isPrimary && !dup.isPrimary) await client.projectOrcaBot.update({ where: { id: dup.id }, data: { isPrimary: true } });
      await client.projectOrcaBot.delete({ where: { id: m.id } });
    } else await client.projectOrcaBot.update({ where: { id: m.id }, data: { botId: lb.id } });
  }
  await orcaRunWrites(client).updateMany({ where: { assignedBotId: eb.id }, data: { assignedBotId: lb.id } });
  await client.orcaImThreadBinding.updateMany({ where: { orcaBotId: eb.id }, data: { orcaBotId: lb.id } });
  await client.orcaSession.updateMany({ where: { botId: eb.id }, data: { botId: lb.id } });

  const evu = await client.orcaBotVirtualUser.findUnique({ where: { botId: eb.id } });
  if (evu) {
    const lvu = await client.orcaBotVirtualUser.findUnique({ where: { botId: lb.id } });
    if (!lvu) await client.orcaBotVirtualUser.update({ where: { id: evu.id }, data: { botId: lb.id } });
    else {
      await client.task.updateMany({ where: { assigneeId: evu.userId }, data: { assigneeId: lvu.userId } }).catch(() => {});
      await client.orcaBotVirtualUser.delete({ where: { id: evu.id } });
    }
  }

  const items = await client.orcaBotItem.findMany({ where: { botId: eb.id } });
  for (const item of items) {
    const dup = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: lb.id, uid: item.uid } } });
    if (dup) await client.orcaBotItem.delete({ where: { id: item.id } });
    else await client.orcaBotItem.update({ where: { id: item.id }, data: { botId: lb.id } });
  }
  await client.orcaBot.delete({ where: { id: eb.id } });
  result.botsMoved++;
}

async function mergeSessionInto(client: OrcaWriteTx, es: { id: string }, ls: { id: string }, result: FoldLegacyResult) {
  await orcaRunWrites(client).updateMany({ where: { sourceSessionId: es.id }, data: { sourceSessionId: ls.id } });
  await orcaRunWrites(client).updateMany({ where: { planSessionId: es.id }, data: { planSessionId: ls.id } });
  await orcaRunWrites(client).updateMany({ where: { devSessionId: es.id }, data: { devSessionId: ls.id } });
  await orcaRunWrites(client).updateMany({ where: { qaSessionId: es.id }, data: { qaSessionId: ls.id } });
  await client.orcaImThreadBinding.updateMany({ where: { sessionId: es.id }, data: { sessionId: ls.id } });
  await client.orcaCommand.updateMany({ where: { sessionId: es.id }, data: { sessionId: ls.id } });

  const [eCount, lCount] = await Promise.all([
    client.orcaSessionEntry.count({ where: { sessionId: es.id } }),
    client.orcaSessionEntry.count({ where: { sessionId: ls.id } }),
  ]);
  if (eCount > lCount) {
    await client.orcaSessionEntry.deleteMany({ where: { sessionId: ls.id } });
    await client.orcaSessionEntry.updateMany({ where: { sessionId: es.id }, data: { sessionId: ls.id } });
  }
  const e = await client.orcaSession.findUnique({ where: { id: es.id }, select: { sharedProjectId: true, sharedAt: true, sharedById: true } });
  if (e?.sharedProjectId) {
    await client.orcaSession.updateMany({
      where: { id: ls.id, sharedProjectId: null },
      data: { sharedProjectId: e.sharedProjectId, sharedAt: e.sharedAt, sharedById: e.sharedById },
    });
  }
  await client.orcaSession.delete({ where: { id: es.id } });
  result.sessionsMerged++;
}

/** 折叠 v2 环境视角。可在每次 ingest 后重复调用；顺序无关、幂等。 */
export async function foldLegacyViews(client: DbClient, opts: { now?: Date } = {}): Promise<FoldLegacyResult> {
  const now = opts.now ?? new Date();
  const result = zero();
  const hosts = await client.orcaHost.findMany({
    include: {
      repos: { select: { id: true, orcaRepoId: true, repoKey: true } },
      bots: { select: { id: true, orcaBotId: true, botKey: true } },
      sessions: { select: { id: true, orcaSessionId: true, sessionKey: true } },
    },
    orderBy: [{ kind: "desc" }, { createdAt: "asc" }],
  });

  const localHosts = hosts.filter((h) => h.kind === "local");
  const instanceByHostId = new Map<string, { id: string }>();
  const assetInclude = {
    repos: { select: { id: true, orcaRepoId: true, repoKey: true } },
    bots: { select: { id: true, orcaBotId: true, botKey: true } },
    sessions: { select: { id: true, orcaSessionId: true, sessionKey: true } },
  } as const;
  for (const host of localHosts) {
    // 每个宿主机迭代各自占写锁：锁内重读宿主，快照后被移除的行整体跳过（绝不 P2025）
    await withOrcaWriteTransaction(client, async (tx) => {
      const fresh = await tx.orcaHost.findUnique({ where: { id: host.id } });
      if (!fresh) return;
      const before = (await tx.orcaInstance.findUnique({ where: { installationId: `legacy-node:${fresh.nodeId}` } }))
        ?? (await tx.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: fresh.id }, { nodeId: fresh.nodeId }] } }));
      const inst = await ensureLocalInstance(tx, fresh, now);
      if (!before) result.instancesCreated++;
      instanceByHostId.set(fresh.id, inst);
      // v3 实例的 native Setup 行比 legacy 兼容投影更完整；折叠只借用它的身份，
      // 不用 v2 兼容行回写/降级 native facts。
      if (inst.protocolVersion < 3) await projectLegacyHostToNative(tx, fresh, inst, now);
    }, { timeout: 60000 });
  }

  for (const env of hosts.filter((h) => h.kind === "environment")) {
    // 权威选择评分允许基于快照；其余决策与写入全部在锁内基于重读行做出
    const envAssets = new Set([...env.repos.map((r) => `r:${r.orcaRepoId}`), ...env.bots.map((b) => `b:${b.orcaBotId}`)]);
    let authority: (typeof localHosts)[number] | null = null;
    let authorityScore = 0;
    let authoritySessionOverlap = -1;
    const envSessions = new Set(env.sessions.map((x) => x.orcaSessionId));
    for (const local of localHosts) {
      if (local.nodeId === env.nodeId) continue;
      const localAssets = new Set([...local.repos.map((r) => `r:${r.orcaRepoId}`), ...local.bots.map((b) => `b:${b.orcaBotId}`)]);
      const overlap = [...envAssets].filter((x) => localAssets.has(x)).length;
      const score = envAssets.size > 0 ? overlap / envAssets.size : 0;
      const localSessions = new Set(local.sessions.map((x) => x.orcaSessionId));
      const sessionOverlap = [...envSessions].filter((x) => localSessions.has(x)).length;
      if (score >= 0.9 && (score > authorityScore || (score === authorityScore && sessionOverlap > authoritySessionOverlap))) {
        authority = local;
        authorityScore = score;
        authoritySessionOverlap = sessionOverlap;
      }
    }

    // 每个环境迭代各自占写锁：环境宿主 / 属主实例 / 权威宿主 / 权威节点 / 目标实例任一在快照后
    // 被移除或撤销时整体跳过（不写 peer-link、不迁移、不删除环境宿主、不计数），绝不抛 P2003/P2025。
    await withOrcaWriteTransaction(client, async (tx) => {
      const freshEnv = await tx.orcaHost.findUnique({ where: { id: env.id }, include: assetInclude });
      if (!freshEnv) return;
      const ownerInstance = await tx.orcaInstance.findUnique({ where: { nodeId: freshEnv.nodeId } });
      if (!ownerInstance) return;

      let freshAuthority: typeof freshEnv | null = null;
      let targetInstance: { id: string } | null = null;
      if (authority) {
        freshAuthority = await tx.orcaHost.findUnique({ where: { id: authority.id }, include: assetInclude });
        if (!freshAuthority) return;
        const authorityNode = await tx.orcaBridgeNode.findUnique({ where: { id: freshAuthority.nodeId }, select: { id: true, enabled: true } });
        if (!authorityNode || authorityNode.enabled !== true) return;
        const mapped = instanceByHostId.get(freshAuthority.id);
        targetInstance = mapped ? await tx.orcaInstance.findUnique({ where: { id: mapped.id }, select: { id: true } }) : null;
        if (!targetInstance) return;
      }

      const envIsEmpty = freshEnv.repos.length === 0 && freshEnv.bots.length === 0 && freshEnv.sessions.length === 0;
      if (!freshAuthority && !envIsEmpty) {
        const installationId = `peer-view:${freshEnv.nodeId}:${freshEnv.orcaHostId}`;
        const provisional = await tx.orcaInstance.upsert({
          where: { installationId },
          create: { installationId, name: freshEnv.name, platform: freshEnv.platform, authority: "peer_view", protocolVersion: 2 },
          update: { name: freshEnv.name, platform: freshEnv.platform },
        });
        result.peerViewInstances++;
        await projectLegacyHostToNative(tx, freshEnv, provisional, now);
        await upsertPeerLink(tx, {
          fromInstanceId: ownerInstance.id,
          environmentId: freshEnv.orcaHostId,
          name: freshEnv.name,
          reachable: freshEnv.online,
          peerInstanceId: provisional.id,
          now,
        });
        result.peerLinksUpserted++;
        return;
      }

      await upsertPeerLink(tx, {
        fromInstanceId: ownerInstance.id,
        environmentId: freshEnv.orcaHostId,
        name: freshEnv.name,
        reachable: freshEnv.online,
        peerInstanceId: freshAuthority ? (targetInstance?.id ?? null) : null,
        now,
      });
      result.peerLinksUpserted++;

      if (freshAuthority && targetInstance) {
        const authorityNodeId = freshAuthority.nodeId;
        for (const er of freshEnv.repos) {
          const lr = freshAuthority.repos.find((r) => r.orcaRepoId === er.orcaRepoId);
          if (lr) await moveRepo(tx, er, lr, result);
          else {
            await tx.orcaRepo.update({ where: { id: er.id }, data: { hostId: freshAuthority.id, repoKey: `${freshAuthority.hostKey}:${er.orcaRepoId}` } });
            // peer_view 阶段投出的 native Setup 不能随临时实例级联丢失；跟随 legacy repo 并入权威实例。
            await tx.orcaHostSetup.updateMany({ where: { legacyRepoId: er.id }, data: { instanceId: targetInstance.id } });
            result.reposMoved++;
          }
        }
        for (const eb of freshEnv.bots) {
          const lb = freshAuthority.bots.find((b) => b.orcaBotId === eb.orcaBotId);
          if (lb) await moveBot(tx, eb, lb, result);
          else {
            await tx.orcaBot.update({ where: { id: eb.id }, data: { hostId: freshAuthority.id, botKey: `${freshAuthority.hostKey}:${eb.orcaBotId}`, instanceId: targetInstance.id } });
            result.botsMoved++;
          }
        }
        for (const es of freshEnv.sessions) {
          const ls = freshAuthority.sessions.find((s) => s.orcaSessionId === es.orcaSessionId);
          if (ls) await mergeSessionInto(tx, es, ls, result);
          else {
            await tx.orcaSession.update({
              where: { id: es.id },
              data: { hostId: freshAuthority.id, sessionKey: `${freshAuthority.hostKey}:${es.orcaSessionId}`, instanceId: targetInstance.id },
            });
            result.sessionsReparented++;
          }
        }
        await tx.orcaCommand.updateMany({
          where: { hostId: freshEnv.id, status: "QUEUED" },
          data: { hostId: freshAuthority.id, nodeId: authorityNodeId, targetInstanceId: targetInstance.id },
        });
        result.hostsFolded++;
      }

      await tx.orcaInstance.deleteMany({ where: { installationId: `peer-view:${freshEnv.nodeId}:${freshEnv.orcaHostId}`, authority: "peer_view" } });
      await tx.orcaHost.delete({ where: { id: freshEnv.id } });
    }, { timeout: 60000 });
  }

  await reconcileAndPersistProjects(client);
  return result;
}

/** 管理员手动触发「一键重整/清理旧视角残留」，写审计后返回折叠计数。 */
export async function reorganizeLegacyViews(client: DbClient, user: OrcaActor, opts: { now?: Date } = {}) {
  await assertOrcaPluginEnabled(client);
  {
    // 一键重整会跨用户搬迁历史资产行，属全局维护操作：仅 OA 超管
    const { isOrcaSuperAdmin } = await import("../guard");
    if (!isOrcaSuperAdmin(user)) {
      const { recordOrcaDeniedAudit } = await import("../guard");
      await recordOrcaDeniedAudit(client, user, "orca_host", "reorganize", "越权操作被拦截：非超管尝试一键重整（orca_hosts_reorganize）");
      throw new OrcaPluginError(403, "forbidden", "仅超级管理员可执行一键重整");
    }
  }
  const result = await foldLegacyViews(client, opts);
  await audit(client, {
    entityType: "orca_host",
    entityId: "reorganize",
    action: "reorganize",
    detail: `一键重整旧视角：folded=${result.hostsFolded}, repos=${result.reposMoved}, bots=${result.botsMoved}, sessions=${result.sessionsMerged + result.sessionsReparented}, peerLinks=${result.peerLinksUpserted}`,
    userId: user.id,
  });
  return result;
}
