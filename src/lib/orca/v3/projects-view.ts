import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, hasPmsView, isPmsAppEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";
import { recentCommitShas } from "@/lib/orca/v3/json-utils";
import { accessibleOrcaProject, canAccessLogicalProject, canSeeOaProject, cleanRequired, cleanText, resolveV3Access, RESTRICTED_OA_PROJECT, stripJsonHostPaths, type V3Access } from "@/lib/orca/v3/access";
import { buildSessionRowResolver, canProjectSessionSnapshot, dropStaleInstanceRows, loadHiddenSessionWorkerDispatchIds, loadSessionOrcaIdVisibility, loadStaleInstanceIds } from "@/lib/orca/v3/session-link";
import { arr, branchesOf, describeRemoteSummary, isActiveAgentState, logicalProjectCategory, readWorktreeAgent } from "@/lib/orca/v3/view-helpers";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { orcaBotChatHref, WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";
import { collectInternalRemoteHosts, deriveVisibleProjectIdentity, memberSafeProjectIdentity } from "@/lib/orca/v3/project-identity";
import { isNonPublicRemoteUrl, memberSafeRemoteKey, memberSafeWebUrl, redactKnownHosts, stripKnownHostsDeep } from "@/lib/orca/remotes";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { canSeePrivateSession, canSeeSessionProjection, privateSessionOr, type OrcaScope } from "@/lib/orca/ownership";
import { visibleBotId, type VisibleBotIds } from "@/lib/orca/visible-bot-shared";

function shas(raw: string): string[] { return recentCommitShas(raw); }

async function instanceOnlineMap(client: DbClient, instanceIds: string[]) {
  const instances = await client.orcaInstance.findMany({ where: { id: { in: instanceIds } } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const now = new Date();
  return { instances, online: new Map(instances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)])) };
}

/**
 * 远端摘要只由可见有效检出重算出的 remoteKeys / primaryRemoteKey 生成，绝不读 OrcaProject 行上的聚合快照。
 * identity 传未脱敏的原始身份（提供方按原始 key 判定）；memberSafe 为真（成员投影，检出都是他人的）时标签一律由脱敏后的 key 生成。
 */
function remoteSummaryFor(identity: { remoteKeys: string[]; primaryRemoteKey: string | null }, setups: { isFork: boolean; forkOfKey: string | null; pushRemoteKey: string | null }[], memberSafe: boolean) {
  const anyFork = setups.find((s) => s.isFork);
  return describeRemoteSummary({
    remoteKeys: identity.remoteKeys,
    primaryKey: identity.primaryRemoteKey,
    isFork: !!anyFork?.isFork,
    forkOfKey: anyFork?.forkOfKey ?? null,
    pushRemoteKey: anyFork?.pushRemoteKey ?? null,
    ...(memberSafe ? { safeKey: memberSafeRemoteKey } : {}),
  });
}

/** 成员投影下他人检出的远端条目：非公网远端（含 nas:repo 这类得不出 canonical key 的 SCP）url 与其余 *Url 字段一律置空，只留名称，剩余字符串再过一遍内网主机净化。 */
function memberSafeRemotes(remotes: unknown[], internalHosts: readonly string[]): unknown[] {
  return remotes.map((r) => {
    if (!r || typeof r !== "object") return stripKnownHostsDeep(r, internalHosts);
    const entry = { ...(r as Record<string, unknown>) };
    const url = typeof entry.url === "string" ? entry.url : null;
    if (url && isNonPublicRemoteUrl(url)) {
      for (const k of Object.keys(entry)) if (/url$/i.test(k)) entry[k] = null;
    }
    return stripKnownHostsDeep(entry, internalHosts);
  });
}

async function mergeSourceFor(client: DbClient, setupOrcaRepoIds: string[], setupCount: number, crossMachine: boolean): Promise<string> {
  const merge = await client.orcaProjectMergeOverride.findFirst({ where: { kind: "MERGE", OR: [{ setupRefA: { in: setupOrcaRepoIds } }, { setupRefB: { in: setupOrcaRepoIds } }] }, orderBy: { createdAt: "desc" } });
  if (merge) return "手动合并";
  if (setupCount <= 1) return "单机";
  return `${setupCount} 个主机检出${crossMachine ? "" : ""}`.trim();
}

/**
 * 逻辑项目绑定的 OA 项目标识。oaAccess 缺省（内部 / 成员投影调用方已自行限定范围）时原样返回；
 * 传入时无权查看的私有 OA 项目只给脱敏占位，绝不带出真实 id / 名称 / 编码。
 */
async function boundProjectsFor(client: DbClient, orcaProjectId: string, oaAccess?: Pick<V3Access, "oaVisibleProjectIds"> | null) {
  const bindings = await client.projectOrcaBinding.findMany({ where: { orcaProjectRefId: orcaProjectId }, include: { project: { select: { id: true, code: true, name: true } } }, orderBy: { createdAt: "asc" } });
  return bindings.map((b, index) => (!oaAccess || canSeeOaProject(oaAccess, b.project.id)
    ? { projectId: b.project.id, repoId: b.repoId, code: b.project.code as string | null, name: cleanRequired(b.project.name), restricted: false }
    : { projectId: `restricted:${index}`, repoId: null as string | null, code: RESTRICTED_OA_PROJECT.code, name: RESTRICTED_OA_PROJECT.name, restricted: true }));
}

function workspacePorts(raw: string | null | undefined): { port: number; protocol: string | null }[] {
  return arr(raw)
    .map((x) => (x && typeof x === "object" ? (x as { port?: unknown; protocol?: unknown }) : null))
    .filter((x): x is { port: number; protocol?: unknown } => !!x && typeof x.port === "number" && Number.isInteger(x.port) && x.port >= 1 && x.port <= 65535)
    .slice(0, 32)
    .map((x) => ({ port: x.port, protocol: typeof x.protocol === "string" && /^[a-z0-9]{1,12}$/i.test(x.protocol) ? x.protocol.toLowerCase() : null }));
}

export async function listLogicalProjects(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const rawRows = await client.orcaProject.findMany({
    include: { hostSetups: { where: { removedAt: null }, include: { instance: { select: { id: true, name: true, installationId: true } }, worktrees: { where: { isArchived: false, removedAt: null }, select: { id: true, agentsJson: true } } } } },
    orderBy: [{ lastActivityAt: "desc" }, { displayName: "asc" }],
  });
  // stale 实例（nodeId / legacyHostId 悬挂在已删除节点或主机上）的检出对所有者与成员投影一律不存在：不进入检出 / 实例列表与任何计数
  const staleInstanceIds = await loadStaleInstanceIds(client, rawRows.flatMap((p) => p.hostSetups.map((s) => s.instanceId)));
  const rows = rawRows.map((p) => ({ ...p, hostSetups: p.hostSetups.filter((s) => !staleInstanceIds.has(s.instanceId)) }));
  const instanceIds = [...new Set(rows.flatMap((p) => p.hostSetups.map((s) => s.instanceId)))];
  const { online } = await instanceOnlineMap(client, instanceIds);
  const pmsOk = hasPmsView(user) && (await isPmsAppEnabled(client));
  const visibleTaskWhere = pmsOk ? await taskVisibleWhere(client, user) : null;
  // 活跃 agent 计数同样不计入他人私有 Bot 会话（与详情 / 总览投影同一可见性条件）
  const agentVisibility = await loadSessionOrcaIdVisibility(
    client,
    rows.flatMap((p) => p.hostSetups.flatMap((s) => s.worktrees.flatMap((w) => arr(w.agentsJson).map((a) => ({ instanceId: s.instanceId, orcaSessionId: readWorktreeAgent(a)?.orcaSessionId }))))),
    (row) => canSeeSessionProjection(access.scope, access.projectIds, row),
  );
  const out = [];
  for (const p of rows) {
    // 可见性：所有规则（仅自有实例 setup 参与计数，他人检出绝不出现）∪ 成员规则（沿用今日成员投影口径）
    const owned = access.ownedOrcaProjectIds.has(p.id);
    const memberVisible = accessibleOrcaProject(access, p.id);
    if (!owned && !memberVisible) continue;
    const visibleSetups = owned ? p.hostSetups.filter((x) => access.scope.ownedInstanceIds.has(x.instanceId)) : p.hostSetups;
    const proj = { ...p, hostSetups: visibleSetups };
    // 名称 / 别名 / 远端只从当前查看者可见的有效检出重算：失效检出与他人检出的远端主机名、仓库名、派生标题都不进 DTO
    const rawIdentity = deriveVisibleProjectIdentity(p, visibleSetups);
    // 成员投影（没有自有检出，身份全由他人检出派生）：他人仍有效检出的内网远端主机同样不外露，原始内网远端只给检出所有者本人
    const identity = owned ? rawIdentity : memberSafeProjectIdentity(rawIdentity, collectInternalRemoteHosts(visibleSetups));
    const crossMachine = new Set(visibleSetups.map((s) => s.instanceId)).size > 1;
    const nonArchivedWts = visibleSetups.flatMap((s) => s.worktrees);
    const activeAgentCount = visibleSetups.reduce((count, setup) => count + setup.worktrees.reduce((n, w) => n + arr(w.agentsJson).map(readWorktreeAgent).filter((a) => isActiveAgentState(a?.state) && canProjectSessionSnapshot(agentVisibility, { instanceId: setup.instanceId, orcaSessionId: a?.orcaSessionId }, access.scope.ownedInstanceIds.has(setup.instanceId))).length, 0), 0);
    const unpushedCount = visibleSetups.reduce((n, s) => n + arr(s.unpushedBranchesJson).length, 0);
    const boundProjects = await boundProjectsFor(client, p.id, access);
    const visibleBoundIds = boundProjects.filter((b) => !b.restricted).map((b) => b.projectId);
    const openTaskCount =
      visibleTaskWhere && visibleBoundIds.length
        ? await client.task.count({
            where: {
              AND: [visibleTaskWhere, { projectId: { in: visibleBoundIds }, status: { in: ["TODO", "IN_PROGRESS", "REVIEW"] } }],
            },
          })
        : 0;
    const setupIds = proj.hostSetups.map((s) => s.id);
    const sessionVisibility = privateSessionOr(access.scope);
    if (visibleBoundIds.length) sessionVisibility.push({ sharedProjectId: { in: visibleBoundIds } });
    const projectChatWhere = {
      OR: [
        { orcaProjectRefId: p.id },
        ...(setupIds.length ? [{ hostSetupId: { in: setupIds } }] : []),
        ...(visibleBoundIds.length ? [{ sharedProjectId: { in: visibleBoundIds } }] : []),
      ],
    };
    const activeChatCount = sessionVisibility.length
      ? await client.orcaSession.count({
          where: {
            state: { not: "closed" },
            AND: [{ OR: sessionVisibility }, projectChatWhere],
          },
        })
      : 0;
    out.push({
      id: p.id,
      projectKey: identity.projectKey,
      kind: p.kind,
      displayName: cleanRequired(identity.displayName),
      aliases: identity.aliases.map(cleanRequired),
      remoteKeys: identity.remoteKeys,
      primaryRemoteKey: identity.primaryRemoteKey,
      provider: p.provider,
      webUrl: owned ? p.webUrl : memberSafeWebUrl(p.webUrl),
      category: logicalProjectCategory(p.kind, crossMachine),
      readiness: proj.hostSetups.length ? "ready" : "no_ready_setup",
      remote: remoteSummaryFor(rawIdentity, proj.hostSetups, !owned),
      crossMachine,
      setupCount: proj.hostSetups.length,
      worktreeCount: nonArchivedWts.length,
      activeAgentCount,
      openTaskCount,
      activeChatCount,
      unpushedCount,
      boundProjects,
      mergeSource: await mergeSourceFor(client, proj.hostSetups.map((s) => s.orcaRepoId), proj.hostSetups.length, crossMachine),
      instances: [...new Map(proj.hostSetups.map((s) => [s.instanceId, { id: s.instanceId, name: cleanRequired(s.instance.name), online: online.get(s.instanceId) === true, dirExists: s.dirExists, ready: s.dirExists && online.get(s.instanceId) === true }])).values()],
      lastActivityAt: p.lastActivityAt?.toISOString() ?? null,
    });
  }
  return out;
}

/** E3 逻辑项目详情（管理员）。same builder 被 E10 成员投影复用（admin=false 剥离敏感字段）。 */
export async function buildLogicalProjectDetail(client: DbClient, id: string, opts: { admin: boolean; ownedInstanceIds?: Set<string> | null; oaAccess?: Pick<V3Access, "oaVisibleProjectIds"> | null; accessibleBotIds?: VisibleBotIds | null; sessionScope?: OrcaScope | null; sharedProjectIds?: ReadonlySet<string> | null }) {
  const raw = await client.orcaProject.findUnique({
    where: { id },
    include: {
      hostSetups: { include: { instance: { select: { id: true, name: true, installationId: true } }, worktrees: { where: { removedAt: null }, orderBy: { name: "asc" } } }, orderBy: { id: "asc" } },
    },
  });
  if (!raw) return null;
  // stale 实例（nodeId / legacyHostId 悬挂在已删除节点或主机上）的检出对所有者与成员投影一律不存在：检出、移除列表、分支矩阵与实例名都不含它
  const p = { ...raw, hostSetups: await dropStaleInstanceRows(client, raw.hostSetups) };
  // 所有规则：他人实例上的检出绝不出现（计数 / 矩阵 / 移除列表一并排除）；成员投影（ownedInstanceIds 未传）沿用今日全量成员口径
  const scopedSetups = opts.ownedInstanceIds ? p.hostSetups.filter((s) => opts.ownedInstanceIds!.has(s.instanceId)) : p.hostSetups;
  const activeSetups = scopedSetups.filter((s) => !s.removedAt);
  const removedSetups = scopedSetups.filter((s) => !!s.removedAt);
  // 名称 / 别名 / 远端只从当前投影可见的有效检出重算：失效检出与（所有者投影下）他人检出的远端主机名、仓库名、派生标题都不进 DTO
  const rawIdentity = deriveVisibleProjectIdentity(p, activeSetups);
  // 成员投影（未按自有实例收窄，检出都是他人的）：远端 key / 远端摘要 / 检出远端条目 / PR 链接里的内网主机一律脱敏；
  // 原始内网远端只出现在检出所有者本人的投影（ownedInstanceIds 收窄后只剩自有检出）
  const memberSafe = !opts.ownedInstanceIds;
  // 成员投影的已知内网主机清单取激活 + 已移除的全部可见检出（两者都渲染，主机名都不外露）
  const internalHosts = collectInternalRemoteHosts(scopedSetups);
  const identity = memberSafe ? memberSafeProjectIdentity(rawIdentity, internalHosts) : rawIdentity;
  const instanceIds = [...new Set(p.hostSetups.map((s) => s.instanceId))];
  const { instances, online } = await instanceOnlineMap(client, instanceIds);
  const crossMachine = new Set(activeSetups.map((s) => s.instanceId)).size > 1;

  // worker lineage：workspaceKey+instance -> worker；worker dispatchId -> bot item link
  const wtKeys = activeSetups.flatMap((s) => s.worktrees.map((w) => ({ instanceId: s.instanceId, workspaceKey: w.workspaceKey })));
  const rawWorkers = wtKeys.length ? await client.orcaWorker.findMany({ where: { OR: wtKeys.map((k) => ({ executorInstanceId: k.instanceId, workspaceKey: k.workspaceKey })) }, orderBy: { updatedAt: "desc" }, take: 500 }) : [];
  const hiddenWorkerDispatchIds = await loadHiddenSessionWorkerDispatchIds(
    client,
    rawWorkers,
    (row) => canSeeSessionProjection(opts.sessionScope, opts.sharedProjectIds, row),
    (w) => [w.executorInstanceId, w.originInstanceId].some((id) => !!id && opts.sessionScope?.ownedInstanceIds.has(id) === true),
  );
  const workers = rawWorkers.filter((w) => !hiddenWorkerDispatchIds.has(w.dispatchId));
  const workerByWt = new Map<string, typeof workers[number]>();
  for (const w of workers) {
    const key = `${w.executorInstanceId}|${w.workspaceKey}`;
    if (!workerByWt.has(key)) workerByWt.set(key, w);
  }
  const dispatchIds = workers.map((w) => w.dispatchId);
  const links = dispatchIds.length ? await client.orcaBotItemLink.findMany({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: { in: dispatchIds } }, include: { item: { include: { bot: { select: { id: true, name: true, instanceId: true } } } } } }) : [];
  const linkByDispatch = new Map(links.map((l) => [l.ref, l]));
  const instancesById = new Map(instances.map((i) => [i.id, i]));
  // Bot 身份不随主机 / 实例所有权扩散：worktree 上的 botOrcaId 与 worker 来源里的 Bot 只给该 Bot 的所有者 / 被授权人
  const botRows = opts.admin && instanceIds.length
    ? await client.orcaBot.findMany({ where: { instanceId: { in: instanceIds } }, select: { id: true, instanceId: true, orcaBotId: true, name: true } })
    : [];
  const canShowBot = (botId: string | null | undefined) => !!botId && opts.accessibleBotIds?.has(botId) === true;
  const canShowWorktreeBot = (instanceId: string, botOrcaId: string | null) => {
    if (!botOrcaId) return false;
    const rows = botRows.filter((b) => b.instanceId === instanceId && (b.orcaBotId === botOrcaId || b.name === botOrcaId));
    return rows.length ? rows.every((b) => canShowBot(b.id)) : true;
  };
  // worktree agent 原始 orcaSessionId -> OA OrcaSession.id（仅管理员需要会话深链）
  const resolveSessionRow = opts.admin
    ? await buildSessionRowResolver(
        client,
        activeSetups.flatMap((s) => s.worktrees.flatMap((w) => arr(w.agentsJson).map((a) => ({ instanceId: s.instanceId, orcaSessionId: readWorktreeAgent(a)?.orcaSessionId ?? null })))),
        opts.sessionScope ? (row) => canSeePrivateSession(opts.sessionScope!, row) : undefined,
      )
    : () => null;
  // 工作树 agent 快照指向 Bot 绑定会话时，必须按统一条件（Bot 访问权 ∪ 合法项目共享）判定；
  // 无权会话整条过滤——所有者投影与成员投影都不输出其原始标识、状态、工具与最近摘要。未传 sessionScope 时按全部无权处理。
  const agentVisibility = await loadSessionOrcaIdVisibility(
    client,
    scopedSetups.flatMap((s) => s.worktrees.flatMap((w) => arr(w.agentsJson).map((a) => ({ instanceId: s.instanceId, orcaSessionId: readWorktreeAgent(a)?.orcaSessionId })))),
    (row) => canSeeSessionProjection(opts.sessionScope, opts.sharedProjectIds, row),
  );

  const setupDto = (s: typeof p.hostSetups[number]) => {
    const branches = branchesOf(s.branchesJson);
    const unpushed = arr(s.unpushedBranchesJson).map(String).filter(Boolean);
    const onlineHere = online.get(s.instanceId) === true;
    const ready = s.dirExists && onlineHere && !s.removedAt;
    const notReadyReason = s.removedAt ? "检出已移除" : !s.dirExists ? "目录缺失" : !onlineHere ? "主机离线" : null;
    // compare：当前/默认分支 vs 另一台主机同名分支
    let compare: { relation: string; count: number | null; againstInstanceName: string } | null = null;
    const other = activeSetups.find((x) => x.id !== s.id);
    if (other) {
      const cmp = compareSetupBranches(
        { branches, currentBranch: s.currentBranch, recentCommitShas: shas(s.recentCommitsJson) },
        { branches: branchesOf(other.branchesJson), currentBranch: other.currentBranch, recentCommitShas: shas(other.recentCommitsJson) },
      );
      const target = cmp.find((x) => x.branch === (s.currentBranch ?? s.defaultBranch)) ?? cmp[0];
      if (target) {
        const relMap: Record<string, string> = { in_sync: "same", a_ahead: "ahead", a_behind: "behind", diverged: "diverged", unknown: "unknown" };
        compare = { relation: relMap[target.relation] ?? "unknown", count: target.count, againstInstanceName: other.instance.name };
      }
    }
    return {
      id: s.id,
      orcaRepoId: s.orcaRepoId,
      displayName: memberSafe ? redactKnownHosts(cleanRequired(s.displayName), internalHosts) : cleanRequired(s.displayName),
      kind: s.kind,
      instanceId: s.instanceId,
      instanceName: cleanRequired(s.instance.name),
      instanceOnline: onlineHere,
      ready,
      notReadyReason,
      currentBranch: s.currentBranch,
      defaultBranch: s.defaultBranch,
      headSha: s.headSha,
      headShort: s.headSha ? s.headSha.slice(0, 7) : null,
      dirtyCount: s.dirtyCount,
      dirExists: s.dirExists,
      removedAt: s.removedAt?.toISOString() ?? null,
      ...(opts.admin ? { localPath: s.localPath } : {}),
      remotes: memberSafe ? memberSafeRemotes(stripJsonHostPaths(arr(s.remotesJson)), internalHosts) : stripJsonHostPaths(arr(s.remotesJson)),
      pushRemoteName: opts.admin ? s.pushRemoteName : null,
      isFork: s.isFork,
      pushRemoteKey: memberSafe && s.pushRemoteKey ? memberSafeRemoteKey(s.pushRemoteKey) : s.pushRemoteKey,
      unpushedBranches: unpushed,
      compare,
      branches,
      worktrees: s.worktrees.map((w) => {
        const worker = workerByWt.get(`${s.instanceId}|${w.workspaceKey}`) ?? null;
        const link = worker ? linkByDispatch.get(worker.dispatchId) ?? null : null;
        let source: { label: string; href: string | null } | null = null;
        if (opts.admin) {
          const sourceBotId = link && opts.accessibleBotIds ? visibleBotId(opts.accessibleBotIds, link.item.bot.id) : null;
          if (worker && link && sourceBotId) {
            const originName = worker.originInstanceId ? instancesById.get(worker.originInstanceId)?.name ?? null : null;
            source = { label: `来源：${originName ? `${originName} 的 ` : ""}${link.item.bot.name} · Item #${link.item.number ?? link.item.uid}`, href: orcaBotChatHref(sourceBotId, { item: link.item.uid }) };
          } else if (worker) {
            source = { label: "来源：派单 Worker", href: null };
          } else if (w.lineageOrigin) {
            source = { label: cleanText(w.lineageOrigin) ?? "", href: null };
          }
        }
        let linkedPr: unknown = null;
        let linkedIssue: unknown = null;
        try { linkedPr = w.linkedPrJson ? stripJsonHostPaths(JSON.parse(w.linkedPrJson)) : null; } catch { linkedPr = null; }
        try { linkedIssue = w.linkedIssueJson ? stripJsonHostPaths(JSON.parse(w.linkedIssueJson)) : null; } catch { linkedIssue = null; }
        if (memberSafe) {
          linkedPr = stripKnownHostsDeep(linkedPr, internalHosts);
          linkedIssue = stripKnownHostsDeep(linkedIssue, internalHosts);
        }
        const unpushedSet = new Set(unpushed);
        return {
          workspaceKey: w.workspaceKey, kind: w.kind, name: cleanRequired(w.name), branch: w.branch,
          headSha: w.headSha, headShort: w.headSha ? w.headSha.slice(0, 7) : null,
          isMain: w.isMain, isArchived: w.isArchived, status: w.status,
          parentInstallationId: w.parentInstallationId, parentWorkspaceKey: w.parentWorkspaceKey,
          lineageOrigin: cleanText(w.lineageOrigin),
          localOnly: !!(w.branch && unpushedSet.has(w.branch)),
          linkedPr, linkedIssue,
          botOrcaId: opts.admin && canShowWorktreeBot(s.instanceId, w.botOrcaId) ? w.botOrcaId : null,
          source,
          agents: arr(w.agentsJson).map(readWorktreeAgent).filter((a): a is NonNullable<ReturnType<typeof readWorktreeAgent>> => !!a && canProjectSessionSnapshot(agentVisibility, { instanceId: s.instanceId, orcaSessionId: a.orcaSessionId }, opts.sessionScope?.ownedInstanceIds.has(s.instanceId) === true)).map((a) => ({
            agent: a.agent, state: a.state, tool: a.tool, lastSaid: cleanText(a.lastSaid) ?? null,
            orcaSessionId: opts.admin ? a.orcaSessionId : null,
            // 只有真实存在的 OA 会话行才给深链 id；否则为 null，前端不渲染无效链接
            sessionId: opts.admin ? resolveSessionRow(s.instanceId, a.orcaSessionId) : null,
          })),
          lastActivityAt: w.lastActivityAt?.toISOString() ?? null,
          // 端口与终端数属于宿主机运行态，仅 orca:admin 可见，且只有端口号与协议
          ...(opts.admin ? { ports: workspacePorts(w.portsJson), terminalCount: w.terminalCount ?? null } : {}),
        };
      }),
    };
  };
  const setupDtos = activeSetups.map(setupDto);
  const matrix: { branch: string; rows: Record<string, { head: string | null; relation: string | null; count: number | null }> }[] = [];
  const names = [...new Set(activeSetups.flatMap((s) => branchesOf(s.branchesJson).map((b) => b.name)))].sort();
  for (const branch of names.slice(0, 100)) {
    const rows: Record<string, { head: string | null; relation: string | null; count: number | null }> = {};
    for (const a of activeSetups) {
      const ah = branchesOf(a.branchesJson).find((b) => b.name === branch)?.head ?? null;
      let relation: string | null = null;
      let count: number | null = null;
      const other = activeSetups.find((x) => x.id !== a.id && branchesOf(x.branchesJson).some((b) => b.name === branch));
      if (other) {
        const cmp = compareSetupBranches(
          { branches: branchesOf(a.branchesJson), currentBranch: a.currentBranch, recentCommitShas: shas(a.recentCommitsJson) },
          { branches: branchesOf(other.branchesJson), currentBranch: other.currentBranch, recentCommitShas: shas(other.recentCommitsJson) },
        ).find((x) => x.branch === branch);
        relation = cmp?.relation ?? null; count = cmp?.count ?? null;
      }
      rows[a.id] = { head: ah, relation, count };
    }
    matrix.push({ branch, rows });
  }

  // 该项目 setup 涉及的待定归并建议：两端都必须解析到当前投影可见的有效检出（未移除、非 stale 实例，所有者投影下还须落在自有实例）；
  // 任一端缺失、不可见或指向失效实例时整条不输出，setupRef / 名称 / 实例名都不外露
  const repoIds = activeSetups.map((s) => s.orcaRepoId);
  const pendingSugRows = opts.admin && repoIds.length ? await client.orcaProjectMergeSuggestion.findMany({ where: { status: "PENDING", OR: [{ setupRefA: { in: repoIds } }, { setupRefB: { in: repoIds } }] } }) : [];
  const sugSetupRows = pendingSugRows.length
    ? await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({ where: { removedAt: null, orcaRepoId: { in: pendingSugRows.flatMap((x) => [x.setupRefA, x.setupRefB]) } }, include: { instance: { select: { name: true } } }, orderBy: { id: "asc" } }))
    : [];
  const sugByRef = new Map<string, typeof sugSetupRows[number]>();
  for (const row of sugSetupRows) {
    if (opts.ownedInstanceIds && !opts.ownedInstanceIds.has(row.instanceId)) continue;
    if (!sugByRef.has(row.orcaRepoId)) sugByRef.set(row.orcaRepoId, row);
  }
  const side = (st: typeof sugSetupRows[number]) => ({ setupRef: st.orcaRepoId, displayName: cleanRequired(st.displayName), instanceName: cleanRequired(st.instance.name) });
  const pendingSuggestions = pendingSugRows.flatMap((sg) => {
    const a = sugByRef.get(sg.setupRefA);
    const b = sugByRef.get(sg.setupRefB);
    return a && b ? [{ id: sg.id, rule: sg.rule, reason: cleanText(sg.reason), a: side(a), b: side(b) }] : [];
  });

  // 没有本项目活跃检出的受管实例（仅自有实例；成员投影为空）
  const allBridgeRaw = opts.admin
    ? await client.orcaInstance.findMany({ where: { authority: "bridge", ...(opts.ownedInstanceIds ? { id: { in: [...opts.ownedInstanceIds] } } : {}) }, select: { id: true, name: true, nodeId: true, lastHeartbeatAt: true, runtimeId: true, runtimeChangedAt: true } })
    : [];
  const staleBridgeIds = await loadStaleInstanceIds(client, allBridgeRaw.map((i) => i.id));
  const allBridge = allBridgeRaw.filter((i) => !staleBridgeIds.has(i.id));
  const withSetup = new Set(activeSetups.map((s) => s.instanceId));
  const { online: onlineAll } = await instanceOnlineMap(client, allBridge.map((i) => i.id));
  const instancesWithoutCheckout = allBridge.filter((i) => !withSetup.has(i.id)).map((i) => ({ id: i.id, name: cleanRequired(i.name), online: onlineAll.get(i.id) === true }));

  return {
    id: p.id,
    projectKey: identity.projectKey,
    kind: p.kind,
    displayName: cleanRequired(identity.displayName),
    aliases: identity.aliases.map(cleanRequired),
    remoteKeys: identity.remoteKeys,
    primaryRemoteKey: identity.primaryRemoteKey,
    provider: p.provider,
    webUrl: memberSafe ? memberSafeWebUrl(p.webUrl) : p.webUrl,
    category: logicalProjectCategory(p.kind, crossMachine),
    readiness: activeSetups.length ? "ready" : "no_ready_setup",
    remote: remoteSummaryFor(rawIdentity, activeSetups, memberSafe),
    boundProjects: await boundProjectsFor(client, p.id, opts.oaAccess ?? null),
    mergeSource: await mergeSourceFor(client, repoIds, activeSetups.length, crossMachine),
    instancesWithoutCheckout,
    pendingSuggestions,
    setups: setupDtos,
    removedSetups: removedSetups.map(setupDto),
    branchMatrix: matrix,
  };
}

export async function getLogicalProject(client: DbClient, user: OrcaActor, id: string) {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const owned = access.ownedOrcaProjectIds.has(id);
  if (!canAccessLogicalProject(access, id)) throw new OrcaPluginError(404, "not_found", "逻辑项目不存在或无权访问");
  // 所有者：所有者投影且仅含自有实例检出；成员：今日成员投影（admin=false 剥离敏感字段）
  const detail = owned
    ? await buildLogicalProjectDetail(client, id, { admin: true, ownedInstanceIds: access.scope.ownedInstanceIds, oaAccess: access, accessibleBotIds: access.scope.botIds, sessionScope: access.scope, sharedProjectIds: access.projectIds })
    : await buildLogicalProjectDetail(client, id, { admin: false, oaAccess: access, accessibleBotIds: access.scope.botIds, sessionScope: access.scope, sharedProjectIds: access.projectIds });
  if (!detail) throw new OrcaPluginError(404, "not_found", "逻辑项目不存在");
  return detail;
}
