/**
 * Orca 研发协同核心业务服务（不依赖 next/*，供 RSC / API / Server Actions / 单元测试共用）。
 *
 * 权限与隐私硬性边界：
 * 1. 插件关闭态（enabled: false）：所有方法抛 403 plugin_disabled（或项目查询返回 enabled:false 零开销）；
 * 2. 原始主机池 / 原始仓库池（含 localPath）/ 原始专职 Bot 池与全局 Items / 未共享私人会话：100% 仅 orca:admin 可见；
 * 3. 项目成员（orca:view，无 orca:admin）：只能查看本人有权访问且已绑定 Orca 的开发项目下的仓库（严禁返回 localPath）、
 *    挂载到本项目的专职 Bot（严禁返回 activeItems / chatCount）与已显式共享到本项目的研发会话；
 * 4. 所有管理写操作与越权访问拦截均写入 AuditLog。
 */
import { z } from "zod";
import { isInstanceOnline } from "./v3/instance-online";
import { opaqueGroupKey } from "./v3/session-derive";
import { itemStatusKey } from "./v3/view-helpers";
import { loadBotItemReplyStates } from "./v3/bot-item-store";
import { normalizeDecision } from "./v3/decision";
import { listLinkedTasksForSession } from "./v3/task-links";
import { resolveTaskMentions } from "./v3/task-mentions";
import { assertBindableHostSetup, assertValidBindingTargets, legacyRepoLogicalProjectId, pickDefaultHostSetup } from "./v3/dispatch-host";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { getSpaceAccess, spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { checkDoc, markdownToDoc } from "@/lib/docs/markdown";
import { createPage, DocServiceError } from "@/lib/docs/service";
import { hasPermission } from "@/lib/permissions";
import { canManageProject, canViewProject } from "@/lib/pms/access";
import { DEFAULT_TASK_TYPES } from "@/lib/pms/utils";
import { nextCode } from "@/lib/sequence";
import { audit, notify } from "@/lib/services/notify";
import {
  assertOrcaPluginEnabled,
  assertOrcaView,
  hasOrcaAdmin,
  hasOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isOrcaSuperAdmin,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  type OrcaActor,
} from "./guard";
import { assertSafeGitBranchName, sanitizeOrcaOptional, sanitizeOrcaText } from "./redact";
import { viewerPrimaryBotIds } from "./project-bot-members-shared";
import {
  BOT_ROLE_TAGS,
  normalizeBotRoleTag,
  normalizeExecutionMode,
  ORCA_EXECUTION_MODES,
  ORCA_TRIGGER_STATUSES,
  parseBotItemsJson,
  parseHostAgentsJson,
  parseRemotesJson,
  remoteHostLabel,
  parseToolGroupContent,
  projectBotForMember,
  projectRepoForMember,
  safeJsonObject,
  SESSION_KIND_LABELS,
  type SessionBotItemDTO,
  SESSION_STATE_META,
  type AdminBotDTO,
  type AdminRepoDTO,
  type BotRoleTag,
  type BridgeNodeDTO,
  type HostDTO,
  type MemberBoundProjectCardDTO,
  type ProjectOrcaSummaryDTO,
  type SessionDetailDTO,
  type SessionEntryDTO,
  type SessionSummaryDTO,
  type WritableSpaceOption,
} from "./types";
import { memberRemoteHostLabel, memberRemoteKeyLabel, stripInternalHostsDeep } from "./remotes";
import { canAccessLogicalProject, canSeeOaProject, resolveV3Access, RESTRICTED_OA_PROJECT } from "./v3/access";
import { loadStaleInstanceIds } from "./v3/session-link";
import { bindingRepoDisplayName, collectInternalRemoteHosts, deriveVisibleProjectIdentity, loadVisibleProjectIdentities, LOGICAL_PROJECT_FALLBACK_NAME, memberSafeProjectIdentity } from "./v3/project-identity";
import { accessibleBotWhere, canSeePrivateSession, loadOwnershipScope, ownedBotWhere, ownsSessionRow, privateSessionOr, type OrcaScope } from "./ownership";
import { visibleBotId, visibleBotName } from "./visible-bot-shared";
import { loadBotNameHistory, loadHiddenBotIdentities, redactBotIdentityDeep, redactBotIdentityText } from "./bot-identity";
import { encryptWakeWebhookUrl, maskEncryptedWakeWebhook } from "./commands";
import { orcaBotChatHref, WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";
import { isHardClosedChatState, normalizeChatState } from "@/lib/orca/v3/chat-state";
import { includingRemovedOrcaRows } from "./v3/removed-rows";
import { withOrcaTransaction, withOrcaWriteTransaction } from "./v3/tx";


/** v5：资产管理写操作严格按用户私有；Bot 授权只开放该 Bot 的会话/事项写，不开放资产管理。 */
async function assertOwnedRepo(client: DbClient, user: OrcaActor, repoId: string, action: string) {
  const ownership = await loadOwnershipScope(client, user);
  const repo = await client.orcaRepo.findUnique({ where: { id: repoId }, select: { id: true, hostId: true } });
  if (!repo) throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在或无权访问");
  if (!ownership.ownedHostIds.has(repo.hostId)) {
    await recordOrcaDeniedAudit(client, user, "orca_repo", repoId, `越权拦截：尝试操作他人仓库（${action}）`);
    throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在或无权访问");
  }
  return repo;
}

export async function assertOwnedBotRows(client: DbClient, user: OrcaActor, botIds: string[], action: string) {
  if (!botIds.length) return;
  const ownership = await loadOwnershipScope(client, user);
  const rows = await client.orcaBot.findMany({ where: { id: { in: botIds } }, select: { id: true } });
  const found = new Set(rows.map((b) => b.id));
  for (const id of botIds) {
    if (!found.has(id) || !ownership.ownedBotIds.has(id)) {
      await recordOrcaDeniedAudit(client, user, "orca_bot", id, `越权拦截：尝试操作他人 Bot（${action}）`);
      throw new OrcaPluginError(404, "not_found", "所选 Bot 不存在或无权操作");
    }
  }
}

// ── 管理端查询（严格仅 orca:admin） ──

export async function listBridgeNodesAndHosts(
  client: DbClient,
  user: OrcaActor,
): Promise<{ nodes: BridgeNodeDTO[]; hosts: HostDTO[] }> {
  await assertOrcaPluginEnabled(client);
  const ownership = await loadOwnershipScope(client, user);
  const ownedNodeIds = [...ownership.ownedNodeIds];

  const [nodes, hosts] = await Promise.all([
    client.orcaBridgeNode.findMany({
      where: { id: { in: ownedNodeIds } },
      orderBy: [{ createdAt: "desc" }],
      include: {
        hosts: { select: { id: true, online: true } },
      },
    }),
    client.orcaHost.findMany({
      where: { nodeId: { in: ownedNodeIds } },
      orderBy: [{ online: "desc" }, { lastSeenAt: "desc" }],
      include: {
        node: { select: { id: true, name: true } },
        _count: { select: { repos: true, bots: true, sessions: true } },
      },
    }),
  ]);

  const accessibleBotCounts = hosts.length
    ? await client.orcaBot.groupBy({
        by: ["hostId"],
        where: { AND: [{ hostId: { in: hosts.map((h) => h.id) } }, accessibleBotWhere(user.id)] },
        _count: { _all: true },
      })
    : [];
  const accessibleBotCountByHost = new Map(accessibleBotCounts.map((g) => [g.hostId, g._count._all]));

  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      name: n.name,
      tokenPrefix: n.tokenPrefix,
      platform: n.platform,
      bridgeVersion: n.bridgeVersion,
      enabled: n.enabled,
      lastSyncedAt: n.lastSyncedAt?.toISOString() ?? null,
      createdAt: n.createdAt.toISOString(),
      hostCount: n.hosts.length,
      onlineHostCount: n.hosts.filter((h) => h.online).length,
      hasWakeWebhook: Boolean(n.wakeWebhookUrlEncrypted),
      wakeWebhookMasked: maskEncryptedWakeWebhook(n.wakeWebhookUrlEncrypted),
    })),
    hosts: hosts.map((h) => ({
      id: h.id,
      hostKey: h.hostKey,
      nodeId: h.nodeId,
      nodeName: h.node.name,
      orcaHostId: h.orcaHostId,
      name: h.name,
      kind: h.kind,
      platform: h.platform,
      online: h.online,
      agents: parseHostAgentsJson(h.agentsJson),
      repoCount: h._count.repos,
      botCount: accessibleBotCountByHost.get(h.id) ?? 0,
      sessionCount: h._count.sessions,
      lastSeenAt: h.lastSeenAt.toISOString(),
    })),
  };
}

export async function listRawRepos(
  client: DbClient,
  user: OrcaActor,
  filters: { hostId?: string; bound?: "all" | "bound" | "unbound"; q?: string } = {},
): Promise<AdminRepoDTO[]> {
  await assertOrcaPluginEnabled(client);
  const oaAccess = await resolveV3Access(client, user);

  const q = filters.q?.trim();
  const where: Prisma.OrcaRepoWhereInput = {
    hostId: { in: [...oaAccess.scope.ownedHostIds] },
    ...(filters.hostId ? { hostId: filters.hostId } : {}),
    ...(filters.bound === "bound" ? { bindings: { some: {} } } : {}),
    ...(filters.bound === "unbound" ? { bindings: { none: {} } } : {}),
    ...(q ? { OR: [{ displayName: { contains: q } }, { currentBranch: { contains: q } }, { orcaProjectId: { contains: q } }] } : {}),
  };

  const rows = await client.orcaRepo.findMany({
    where,
    orderBy: [{ lastSyncedAt: "desc" }, { displayName: "asc" }],
    include: {
      host: { select: { name: true, online: true, platform: true } },
      bindings: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        include: { project: { select: { id: true, code: true, name: true } } },
      },
    },
  });

  return rows.map((r) => ({
    ...projectRepoForMember(r),
    remotes: parseRemotesJson(r.remotesJson),
    localPath: r.localPath,
    // orca:admin 管理的是仓库资产；绑定的 OA 项目标识仍按该用户的 PMS 可见范围展示
    bindings: r.bindings.map((b, index) => ({
      id: b.id,
      ...(canSeeOaProject(oaAccess, b.project.id)
        ? { projectId: b.project.id, projectCode: b.project.code, projectName: b.project.name }
        : { projectId: `restricted:${index}`, projectCode: "", projectName: RESTRICTED_OA_PROJECT.name }),
      isPrimary: b.isPrimary,
      targetBranch: b.targetBranch,
      enableQaReview: b.enableQaReview,
    })),
  }));
}

export async function listRawBots(
  client: DbClient,
  user: OrcaActor,
  filters: { hostId?: string; roleTag?: string } = {},
): Promise<AdminBotDTO[]> {
  await assertOrcaPluginEnabled(client);
  const oaAccess = await resolveV3Access(client, user);

  const rows = await client.orcaBot.findMany({
    where: {
      AND: [
        accessibleBotWhere(user.id),
        { hostId: { in: [...oaAccess.scope.ownedHostIds] } },
        ...(filters.hostId ? [{ hostId: filters.hostId }] : []),
        ...(filters.roleTag ? [{ roleTag: filters.roleTag }] : []),
      ],
    },
    orderBy: [{ name: "asc" }],
    include: {
      host: { select: { name: true, online: true } },
      projectBots: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        include: { project: { select: { id: true, code: true, name: true } } },
      },
    },
  });

  const ownership = await loadOwnershipScope(client, user);
  const mountedProjectIds = [...new Set(rows.flatMap((b) => b.projectBots.map((pb) => pb.project.id)))];
  const allMounts = mountedProjectIds.length
    ? await client.projectOrcaBot.findMany({
        where: { projectId: { in: mountedProjectIds } },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: { projectId: true, botId: true },
      })
    : [];
  const primaryByProjectBot = new Map<string, boolean>();
  for (const projectId of mountedProjectIds) {
    const visible = allMounts.filter((m) => m.projectId === projectId && ownership.botIds.has(m.botId));
    const primaryIds = viewerPrimaryBotIds(visible, (m) => m.botId);
    for (const m of visible) primaryByProjectBot.set(`${projectId}\0${m.botId}`, primaryIds.has(m.botId));
  }

  return rows.map((b) => ({
    ...projectBotForMember(b, ownership),
    botKey: b.botKey,
    orcaBotId: b.orcaBotId,
    chatCount: b.chatCount,
    activeItems: parseBotItemsJson(b.activeItemsJson),
    mountedProjects: b.projectBots.map((pb, index) => ({
      ...(canSeeOaProject(oaAccess, pb.project.id)
        ? { projectId: pb.project.id, projectCode: pb.project.code, projectName: pb.project.name }
        : { projectId: `restricted:${index}`, projectCode: "", projectName: RESTRICTED_OA_PROJECT.name }),
      isPrimary: primaryByProjectBot.get(`${pb.project.id}\0${b.id}`) ?? false,
    })),
  }));
}

// ── 成员视图：仅本人有权访问且已绑定 Orca 的开发项目 ──

export async function listAccessibleBoundProjects(
  client: DbClient,
  user: OrcaActor,
): Promise<MemberBoundProjectCardDTO[]> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "list_accessible_bound_projects");
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) return [];

  const scope = await projectScopeWhere(client, user);
  const projects = await client.project.findMany({
    where: { AND: [scope, { orcaBindings: { some: {} } }] },
    orderBy: [{ updatedAt: "desc" }],
    select: {
      id: true,
      code: true,
      name: true,
      icon: true,
      color: true,
      status: true,
      orcaBindings: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          orcaProjectRefId: true,
          repo: {
            select: {
              id: true,
              displayName: true,
              currentBranch: true,
              remotesJson: true,
              lastSyncedAt: true,
              hostId: true,
              host: { select: { name: true, online: true } },
            },
          },
        },
      },
      orcaBots: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          bot: {
            select: {
              id: true,
              name: true,
              roleTag: true,
              specialty: true,
            },
          },
        },
      },
      _count: { select: { orcaSessions: true } },
    },
  });

  // v3：逻辑项目摘要（实例在线状态批量解析，成员安全，无路径）
  const refIds = projects.flatMap((p) => p.orcaBindings.map((b) => b.orcaProjectRefId).filter((x): x is string => !!x));
  const rawLogicalProjects = refIds.length ? await client.orcaProject.findMany({
    where: { id: { in: refIds } },
    include: { hostSetups: { where: { removedAt: null }, include: { instance: true } } },
  }) : [];
  // stale 实例（节点 / 主机已删除）的检出不进入成员卡片的主机列表、分支与所有权判定
  const staleLpInstanceIds = await loadStaleInstanceIds(client, rawLogicalProjects.flatMap((lp) => lp.hostSetups.map((st) => st.instanceId)));
  const logicalProjects = rawLogicalProjects.map((lp) => ({ ...lp, hostSetups: lp.hostSetups.filter((st) => !staleLpInstanceIds.has(st.instanceId)) }));
  const lpInstanceNodeIds = logicalProjects.flatMap((lp) => lp.hostSetups.map((st) => st.instance.nodeId).filter((x): x is string => !!x));
  const lpNodes = lpInstanceNodeIds.length ? await client.orcaBridgeNode.findMany({ where: { id: { in: lpInstanceNodeIds } } }) : [];
  const lpNodeById = new Map(lpNodes.map((n) => [n.id, n]));
  const lpById = new Map(logicalProjects.map((lp) => [lp.id, lp]));

  const ownership = await loadOwnershipScope(client, user);
  // 绑定仓库名与逻辑项目名共用同一条有效检出闸门：有有效检出时展示调用方 / 查看者级身份名，否则同一中性占位，绝不外露 legacy 仓库名 / 手工名
  const bindingIdentities = await loadVisibleProjectIdentities(client, projects.flatMap((p) => p.orcaBindings.map((b) => b.orcaProjectRefId)), ownership.ownedInstanceIds);
  // 逻辑项目是否完全落在自有实例上（所有者投影）；否则成员投影脱敏
  const access_isOwnerOfLp = (lp: { hostSetups: { instanceId: string }[] }, scope: { ownedInstanceIds: Set<string> }) =>
    lp.hostSetups.length > 0 && lp.hostSetups.every((st) => scope.ownedInstanceIds.has(st.instanceId));
  const cards = projects.map((p) => {
    let latest: Date | null = null;
    const repos = p.orcaBindings.map((b) => {
      if (!latest || b.repo.lastSyncedAt > latest) latest = b.repo.lastSyncedAt;
      const remotes = parseRemotesJson(b.repo.remotesJson);
      const primaryRemote = remotes.find((r) => r.name === "origin") ?? remotes[0] ?? null;
      return {
        id: b.repo.id,
        displayName: bindingRepoDisplayName(b, bindingIdentities),
        hostName: b.repo.host.name,
        hostOnline: b.repo.host.online,
        currentBranch: b.repo.currentBranch,
        // 成员侧只展示平台标识（GitHub / 内网 Git），绝不渲染内网主机名 / IP
        hostLabel: primaryRemote ? (ownership.ownedHostIds.has(b.repo.hostId) ? remoteHostLabel(primaryRemote) : memberRemoteHostLabel(remoteHostLabel(primaryRemote))) : null,
        isPrimary: b.isPrimary,
      };
    });
    const logical = p.orcaBindings.flatMap((b) => {
      if (!b.orcaProjectRefId) return [];
      const lp = lpById.get(b.orcaProjectRefId);
      if (!lp) return [];
      const primarySetup = lp.hostSetups[0] ?? null;
      // 名称与远端只从卡片上仍有效的检出重算：OrcaProject 行上的聚合快照可能还带着已删除节点检出的内网远端与派生名
      const rawIdentity = deriveVisibleProjectIdentity(lp, lp.hostSetups);
      const ownedLp = access_isOwnerOfLp(lp, ownership);
      const identity = ownedLp ? rawIdentity : memberSafeProjectIdentity(rawIdentity, collectInternalRemoteHosts(lp.hostSetups));
      const remoteKeys = identity.remoteKeys;
      return [{
        __owned: ownedLp,
        displayName: bindingRepoDisplayName(b, bindingIdentities, identity.displayName),
        // 远端 key 含内网 IP：成员侧改为脱敏后的平台标识 / 仓库简称
        remoteSummary: remoteKeys.length ? (access_isOwnerOfLp(lp, ownership) ? remoteKeys.join(" + ") : [...new Set(remoteKeys.map((k) => memberRemoteKeyLabel(k)).filter((x): x is string => !!x))].join(" + ")) : null,
        branch: primarySetup?.currentBranch ?? primarySetup?.defaultBranch ?? null,
        hosts: lp.hostSetups.map((st) => {
          const node = st.instance.nodeId ? lpNodeById.get(st.instance.nodeId) ?? null : null;
          const online = isInstanceOnline(st.instance, node);
          return { instanceName: st.instance.name, online, ready: online && st.dirExists !== false };
        }),
      }];
    });
    const fullyOwned =
      repos.length + logical.length > 0 &&
      p.orcaBindings.every((b) => ownership.ownedHostIds.has(b.repo.hostId)) &&
      logical.every((lp) => lp.__owned === true);
    return {
      __fullyOwned: fullyOwned,
      projectId: p.id,
      code: p.code,
      name: p.name,
      icon: p.icon,
      color: p.color,
      status: p.status,
      repos,
      logical,
      bots: (() => {
        const visible = p.orcaBots.filter((pb) => ownership.botIds.has(pb.bot.id));
        const primaryIds = viewerPrimaryBotIds(visible, (pb) => pb.bot.id);
        return visible.map((pb) => ({
          id: pb.bot.id,
          name: pb.bot.name,
          roleTag: normalizeBotRoleTag(pb.bot.roleTag),
          isPrimary: primaryIds.has(pb.bot.id),
          specialty: pb.bot.specialty,
        }));
      })(),
      sharedSessionCount: p._count.orcaSessions,
      lastSyncedAt: latest ? (latest as Date).toISOString() : null,
    };
  });
  // 纵深防御：按行所有权净化 —— 自有主机 / 全自有检出的条目保留所有者视图；他人资产（成员规则共享）一律递归净化内网 host / IP
  return cards.map((card) => {
    const projected = card.__fullyOwned ? card : stripInternalHostsDeep(card);
    const { __fullyOwned: _ignoredOwnedFlag, ...rest } = projected;
    void _ignoredOwnedFlag;
    return { ...rest, logical: rest.logical.map(({ __owned: _ignoredLpOwned, ...lp }) => { void _ignoredLpOwned; return lp; }) };
  }) as MemberBoundProjectCardDTO[];
}

// ── 会话列表与详情（严格隐私隔离） ──

const SESSION_HOST_KEYS = ["nodeId", "hostId", "hostName", "hostPlatform", "instanceId", "instanceName"] as const;

/**
 * 会话所在的外部节点 / 主机元数据只给该节点的接入人（ownedHostIds）。
 * 会话经项目共享或 Bot 授权可读时，项目成员、Bot 被授权人与非所有者超管拿到的 DTO 里这些字段一律置空，hostOnline 不带出，
 * sessionKey 换成 OA 会话 id，groupKey 换成不可逆短哈希。
 */
export function hideSessionHostForNonOwner<T extends object>(dto: T, ownsHost: boolean): T {
  if (ownsHost) return dto;
  const out = { ...dto } as Record<string, unknown>;
  for (const key of SESSION_HOST_KEYS) if (key in out) out[key] = null;
  // sessionKey = `<hostKey>:<orcaSessionId>`，hostKey 里带节点 id：非接入人只拿 OA 会话 id
  if ("sessionKey" in out) out.sessionKey = typeof out.id === "string" ? out.id : "";
  // groupKey = `<installationId>:group:…`：换成不可逆短哈希，分组照常、实例 id 不外露
  if (typeof out.groupKey === "string") out.groupKey = opaqueGroupKey(out.groupKey);
  delete out.hostOnline;
  return out as T;
}

export function mapSessionSummary(s: {
  id: string;
  sessionKey: string;
  orcaSessionId: string;
  sessionKind: string;
  hostId: string;
  botId: string | null;
  repoId: string | null;
  worktreeName: string | null;
  branch: string | null;
  agent: string | null;
  title: string;
  state: string;
  isHomeChat: boolean;
  messageCount: number;
  lastAsked: string | null;
  lastSaid: string | null;
  lastActivityAt: Date;
  sharedProjectId: string | null;
  sharedAt: Date | null;
  host: { name: string };
  bot: { name: string } | null;
  repo: { displayName: string } | null;
  sharedProject: { name: string; code: string } | null;
}, visible: OrcaScope): SessionSummaryDTO {
  return {
    id: s.id,
    sessionKey: s.sessionKey,
    orcaSessionId: s.orcaSessionId,
    sessionKind: s.sessionKind,
    hostId: s.hostId,
    hostName: s.host.name,
    botId: visibleBotId(visible, s.botId),
    botName: visibleBotName(visible, s.botId, s.bot?.name),
    repoId: s.repoId,
    repoName: s.repo?.displayName ?? null,
    worktreeName: s.worktreeName,
    branch: s.branch,
    agent: s.agent,
    title: s.title,
    state: normalizeChatState(s.state),
    isHomeChat: s.isHomeChat,
    messageCount: s.messageCount,
    lastAsked: s.lastAsked,
    lastSaid: s.lastSaid,
    lastActivityAt: s.lastActivityAt.toISOString(),
    sharedProjectId: s.sharedProjectId,
    sharedProjectName: s.sharedProject?.name ?? null,
    sharedProjectCode: s.sharedProject?.code ?? null,
    sharedAt: s.sharedAt?.toISOString() ?? null,
  };
}

export async function listSessions(
  client: DbClient,
  user: OrcaActor,
  filters: {
    q?: string;
    botId?: string;
    repoId?: string;
    hostId?: string;
    kind?: string;
    scope?: "all" | "shared" | "private";
    projectId?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ items: SessionSummaryDTO[]; total: number }> {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const andClauses: Prisma.OrcaSessionWhereInput[] = [];

  // 可见性 = 自有主机 ∪ 可用 Bot ∪ 成员规则共享项目（结构化并集）
  const visOr: Prisma.OrcaSessionWhereInput[] = privateSessionOr(access.scope);
  if (access.projectIds.size) visOr.push({ sharedProjectId: { in: [...access.projectIds] } });
  if (!visOr.length) return { items: [], total: 0 };
  andClauses.push({ OR: visOr });
  const pmsReady = hasPmsView(user) && (await isPmsAppEnabled(client));
  if (filters.projectId) {
    if (!access.projectIds.has(filters.projectId) || !pmsReady || !(await canViewProject(user, filters.projectId, client))) {
      await recordOrcaDeniedAudit(client, user, "orca_session", filters.projectId, "越权拦截：无权访问该项目的 Orca 共享会话");
      throw new OrcaPluginError(403, "forbidden", "没有访问该项目关联会话的权限");
    }
    andClauses.push({ sharedProjectId: filters.projectId });
  }
  if (filters.scope === "shared") andClauses.push({ sharedProjectId: { not: null } });
  if (filters.scope === "private") andClauses.push({ sharedProjectId: null });

  if (filters.botId) {
    // 按无权 Bot 过滤视同无结果，不构成存在性探针
    if (!access.scope.botIds.has(filters.botId)) return { items: [], total: 0 };
    andClauses.push({ botId: filters.botId });
  }
  if (filters.repoId) andClauses.push({ repoId: filters.repoId });
  if (filters.hostId) {
    // 按他人主机过滤视同无结果，不构成存在性探针
    if (!access.scope.ownedHostIds.has(filters.hostId)) return { items: [], total: 0 };
    andClauses.push({ hostId: filters.hostId });
  }
  if (filters.kind && ["bot_chat", "workspace_agent", "worker_dispatch"].includes(filters.kind)) {
    andClauses.push({ sessionKind: filters.kind });
  }

  const q = filters.q?.trim();
  if (q) {
    andClauses.push({
      OR: [
        { title: { contains: q } },
        { lastAsked: { contains: q } },
        { lastSaid: { contains: q } },
        { entries: { some: { kind: "message", content: { contains: q } } } },
      ],
    });
  }

  const where: Prisma.OrcaSessionWhereInput = andClauses.length ? { AND: andClauses } : {};
  const limit = Math.min(Math.max(filters.limit ?? 40, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const [rows, total] = await Promise.all([
    client.orcaSession.findMany({
      where,
      orderBy: [{ lastActivityAt: "desc" }],
      skip: offset,
      take: limit,
      include: {
        host: { select: { name: true } },
        bot: { select: { name: true } },
        repo: { select: { displayName: true } },
        sharedProject: { select: { name: true, code: true } },
      },
    }),
    client.orcaSession.count({ where }),
  ]);

  // 共享会话可见不等于其私有 Bot 可见：无权 Bot 的 id / 名称置空，标题 / 摘要按其全部名称（含更名留痕里的历史名称）脱敏
  const listBotNameHistory = await loadBotNameHistory(client, rows.filter((s) => !!s.botId && !access.scope.botIds.has(s.botId)).map((s) => s.botId));
  return {
    items: rows.map((s) =>
      hideSessionHostForNonOwner(
        s.botId && !access.scope.botIds.has(s.botId)
          ? redactBotIdentityDeep(mapSessionSummary(s, access.scope), [{ botId: s.botId, name: s.bot?.name ?? "", virtualUserId: null, aliases: listBotNameHistory.get(s.botId) ?? [] }], { strict: true })
          : mapSessionSummary(s, access.scope),
        access.scope.ownedHostIds.has(s.hostId),
      ),
    ),
    total,
  };
}

export async function getSessionDetail(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<SessionDetailDTO> {
  await assertOrcaPluginEnabled(client);

  const s = await client.orcaSession.findUnique({
    where: { id: sessionId },
    include: {
      host: { select: { name: true } },
      bot: { select: { name: true } },
      repo: { select: { displayName: true } },
      sharedProject: { select: { name: true, code: true } },
    },
  });
  if (!s) throw new OrcaPluginError(404, "not_found", "会话不存在");

  const access = await resolveV3Access(client, user);
  const owned = ownsSessionRow(access.scope, s);
  const canWriteBotSession = !!s.botId && access.scope.botIds.has(s.botId);
  const sharedVisibleToMember = !!s.sharedProjectId && access.projectIds.has(s.sharedProjectId);
  if (!canSeePrivateSession(access.scope, s) && !sharedVisibleToMember) {
    await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, "越权拦截：无权读取他人私有 Orca 会话");
    throw new OrcaPluginError(404, "not_found", "会话不存在或无权访问");
  }
  const isAdmin = owned;
  if (!owned && s.sharedProjectId) {
    if (!hasPmsView(user) || !(await isPmsAppEnabled(client)) || !(await canViewProject(user, s.sharedProjectId, client))) {
      await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, `越权拦截：无权访问项目 ${s.sharedProjectId} 的共享会话`);
      throw new OrcaPluginError(403, "forbidden", "你没有访问该项目共享会话的权限");
    }
  }

  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 300);
  const offset = Math.max(opts.offset ?? 0, 0);

  const [entries, totalEntries, pendingCmd] = await Promise.all([
    client.orcaSessionEntry.findMany({
      where: { sessionId: s.id },
      orderBy: { seq: "asc" },
      skip: offset,
      take: limit,
    }),
    client.orcaSessionEntry.count({ where: { sessionId: s.id } }),
    isAdmin
      ? client.orcaCommand.findFirst({
          where: {
            sessionId: s.id,
            commandType: "session.send_message",
            status: { in: ["QUEUED", "CLAIMED", "RUNNING"] },
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, status: true, checkpointJson: true, createdAt: true },
        })
      : Promise.resolve(null),
  ]);

  let hostOnline: boolean | undefined;
  if (s.instanceId) {
    const inst = await client.orcaInstance.findUnique({ where: { id: s.instanceId } });
    const node = inst?.nodeId ? await client.orcaBridgeNode.findUnique({ where: { id: inst.nodeId } }) : null;
    hostOnline = inst ? isInstanceOnline(inst, node) : false;
  } else {
    const hostRow = await client.orcaHost.findUnique({ where: { id: s.hostId }, select: { online: true } });
    hostOnline = hostRow?.online ?? false;
  }

  const mappedEntries: SessionEntryDTO[] = entries.map((e) => ({
    id: e.id,
    seq: e.seq,
    kind: e.kind === "tool_group" ? "tool_group" : "message",
    role: e.role === "user" ? "user" : "assistant",
    content: e.content,
    toolGroup: e.kind === "tool_group" ? parseToolGroupContent(e.content) : null,
    occurredAt: e.occurredAt?.toISOString() ?? null,
  }));

  // E7 breadcrumb：project -> workspace/bot -> item/worker -> task（只放存在的节点）
  const breadcrumb: { type: string; label: string; href: string | null }[] = [];
  // orca:admin 也只能看到自己按 PMS 范围可见的 OA 项目 / 任务元数据
  const oaAccess = await resolveV3Access(client, user);
  const sharedVisible = !s.sharedProjectId || canSeeOaProject(oaAccess, s.sharedProjectId);
  if (s.sharedProject && sharedVisible) {
    const projRow = await client.project.findUnique({ where: { id: s.sharedProjectId! }, select: { id: true, name: true } });
    if (projRow) breadcrumb.push({ type: "project", label: projRow.name, href: `/pms/projects/${projRow.id}` });
  }
  if (s.worktreeKey && s.instanceId) {
    const wt = await client.orcaWorktree.findFirst({ where: { instanceId: s.instanceId, workspaceKey: s.worktreeKey, removedAt: null }, include: { hostSetup: { select: { projectId: true } } } });
    if (wt) {
      if (isAdmin && wt.hostSetup?.projectId) breadcrumb.push({ type: "workspace", label: wt.name, href: `/orca?tab=projects&project=${wt.hostSetup.projectId}` });
    }
  }
  const sessionBotId = visibleBotId(access.scope, s.botId);
  if (isAdmin && sessionBotId) {
    const botRow = await client.orcaBot.findUnique({ where: { id: sessionBotId }, select: { name: true } });
    if (botRow) breadcrumb.push({ type: "bot", label: botRow.name, href: orcaBotChatHref(sessionBotId) });
  }
  if (s.dispatchId) {
    const itemLink = await client.orcaBotItemLink.findFirst({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: s.dispatchId }, include: { item: { select: { botId: true, uid: true, number: true } } } });
    // 派出本会话的事项可能属于另一只 Bot：只有看得到那只 Bot 的人才有这一节
    const itemBotId = visibleBotId(access.scope, itemLink?.item.botId);
    if (itemLink && itemBotId && isAdmin) breadcrumb.push({ type: "item", label: `Item #${itemLink.item.number ?? itemLink.item.uid}`, href: orcaBotChatHref(itemBotId, { item: itemLink.item.uid }) });
  }
  // outbox：最近 24h 内该会话的 session.send_message 指令（仅管理员或指令发起人可见）
  const outboxRows = await client.orcaCommand.findMany({
    where: {
      sessionId: s.id,
      commandType: "session.send_message",
      createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
      ...(isAdmin ? {} : { requestedById: user.id }),
    },
    orderBy: { createdAt: "asc" },
    take: 10,
    select: { id: true, status: true, payloadJson: true, errorMessage: true, createdAt: true, requestedById: true },
  });
  const outbox = outboxRows.map((c) => {
    let text = "";
    try {
      const payload = JSON.parse(c.payloadJson) as {
        instruction?: unknown;
        taskIds?: unknown;
        messageText?: unknown;
        message?: unknown;
        text?: unknown;
      };
      if (typeof payload.instruction === "string" && payload.instruction.trim()) {
        text = sanitizeOrcaText(payload.instruction.trim()).slice(0, 4000);
      } else {
        const taskCount = Array.isArray(payload.taskIds)
          ? payload.taskIds.filter((id) => typeof id === "string" && id.trim()).length
          : 0;
        if (taskCount > 0) {
          text = `已附带 ${taskCount} 项 OA 任务上下文`;
        } else {
          const raw = String(payload.messageText ?? payload.message ?? payload.text ?? "");
          const fenceIdx = raw.indexOf("--- OA 任务上下文");
          const stripped = fenceIdx >= 0 ? raw.slice(0, fenceIdx).trim() : raw.trim();
          text = sanitizeOrcaText(stripped || (fenceIdx >= 0 ? "已附带 OA 任务上下文" : raw)).slice(0, 4000);
        }
      }
    } catch { text = ""; }
    const st = c.status === "SUCCEEDED" ? "delivered" : c.status === "RUNNING" ? "running" : c.status === "FAILED" || c.status === "CANCELED" ? "failed" : "queued";
    return { id: c.id, text, status: st as "queued" | "running" | "delivered" | "failed", error: c.errorMessage ? sanitizeOrcaText(c.errorMessage).slice(0, 500) : null, createdAt: c.createdAt.toISOString() };
  });

  const detailRun = await client.taskOrcaRun.findFirst({ where: { OR: [{ sourceSessionId: s.id }, { planSessionId: s.id }, { devSessionId: s.id }, { qaSessionId: s.id }, ...(s.dispatchId ? [{ remoteDispatchId: s.dispatchId }] : [])] }, select: { taskId: true, projectId: true } });
  if (detailRun) {
    const canSeeTask = (isAdmin || s.sharedProjectId === detailRun.projectId) && canSeeOaProject(oaAccess, detailRun.projectId);
    if (canSeeTask) breadcrumb.push({ type: "task", label: "关联任务", href: `/pms/tasks/${detailRun.taskId}` });
  }

  // v4：本会话关联的 Bot 事项（含 DecisionSet 与回复状态，仅管理员可见）
  let sessionItems: SessionBotItemDTO[] = [];
  if (isAdmin && s.orcaSessionId) {
    const rawItems = await client.orcaBotItem.findMany({
      where: {
        chatOrcaId: s.orcaSessionId,
        ...(s.botId ? { botId: s.botId } : {}),
      },
      include: { links: { orderBy: { position: "asc" } } },
      orderBy: { updatedAt: "desc" },
      take: 50,
    });
    const decisions = new Map(rawItems.map((it) => [it.id, normalizeDecision(it.questionJson)]));
    const replyStates = await loadBotItemReplyStates(
      client,
      rawItems.map((it) => ({
        botId: it.botId,
        uid: it.uid,
        eventId: decisions.get(it.id)?.eventId ?? null,
        hostOnline,
      })),
    );
    sessionItems = rawItems.map((it) => {
      const prs: SessionBotItemDTO["prs"] = [];
      for (const l of it.links) {
        const pr = safeJsonObject(l.prJson);
        if (pr && (typeof pr.url === "string" || typeof pr.number === "number")) {
          prs.push({
            number: typeof pr.number === "number" ? pr.number : null,
            url: typeof pr.url === "string" ? pr.url : null,
            state: typeof pr.state === "string" ? pr.state : null,
            title: typeof pr.title === "string" ? sanitizeOrcaText(pr.title) : null,
          });
        }
      }
      return {
        uid: it.uid,
        number: it.number,
        title: sanitizeOrcaText(it.title),
        description: it.description ? sanitizeOrcaText(it.description) : null,
        doneMeans: it.doneMeans ? sanitizeOrcaText(it.doneMeans) : null,
        status: it.status,
        statusKey: itemStatusKey(it.status),
        version: it.version,
        waitNote: it.waitNote ? sanitizeOrcaText(it.waitNote) : null,
        closeNote: it.closeNote ? sanitizeOrcaText(it.closeNote) : null,
        decision: decisions.get(it.id) ?? null,
        replyState: replyStates.get(`${it.botId}|${it.uid}`) ?? null,
        prs,
        updatedAt: it.updatedAt.toISOString(),
      };
    });
  }

  // v4：关联 OA 任务与本页正文任务编号识别（严格按当前用户任务可见性过滤）
  const pageText = mappedEntries
    .filter((e) => e.kind === "message")
    .map((e) => e.content)
    .join("\n");
  const [linkedTasks, taskRefs] = await Promise.all([
    listLinkedTasksForSession(client, user, s),
    resolveTaskMentions(client, user, pageText),
  ]);

  // v4：关联 Orca 逻辑项目（仅管理员可见未绑定项目；绑定 OA 项目经 canSeeOaProject 过滤）
  let sessionProject: SessionDetailDTO["project"] = null;
  if (isAdmin) {
    let orcaProjectId = s.orcaProjectRefId;
    if (!orcaProjectId && s.hostSetupId) {
      const setup = await client.orcaHostSetup.findUnique({ where: { id: s.hostSetupId, removedAt: null }, select: { projectId: true } });
      orcaProjectId = setup?.projectId ?? null;
    }
    // 会话行上存的逻辑项目引用是历史数据（发起话题时写入 / 检出归属）：读时独立复核当前查看者对该逻辑项目的访问权
    //（自有有效检出 ∪ 绑定到可见 OA 项目），无权时整块不输出——私有名称、id 与绑定项目都不带出
    if (orcaProjectId && canAccessLogicalProject(oaAccess, orcaProjectId)) {
      const lp = await client.orcaProject.findUnique({ where: { id: orcaProjectId }, select: { id: true } });
      if (lp) {
        const identity = (await loadVisibleProjectIdentities(client, [lp.id], oaAccess.scope.ownedInstanceIds)).get(lp.id);
        const bRows = await client.projectOrcaBinding.findMany({
          where: { orcaProjectRefId: lp.id },
          include: { project: { select: { id: true, code: true, name: true } } },
          orderBy: { createdAt: "asc" },
        });
        sessionProject = {
          orcaProjectId: lp.id,
          displayName: sanitizeOrcaText(identity?.displayName ?? LOGICAL_PROJECT_FALLBACK_NAME),
          boundProjects: bRows.map((b, idx) =>
            canSeeOaProject(oaAccess, b.project.id)
              ? { projectId: b.project.id, code: b.project.code, name: sanitizeOrcaText(b.project.name), restricted: false }
              : { projectId: `restricted:${idx}`, code: RESTRICTED_OA_PROJECT.code, name: RESTRICTED_OA_PROJECT.name, restricted: true },
          ),
        };
      }
    }
  }

  const pendingStatusText = (() => {
    if (!pendingCmd?.checkpointJson) return null;
    const cp = safeJsonObject(pendingCmd.checkpointJson);
    if (!cp || typeof cp.statusText !== "string") return null;
    const cleaned = sanitizeOrcaOptional(cp.statusText.trim());
    return cleaned ? cleaned.slice(0, 120) : null;
  })();

  // 共享到项目的会话对项目成员可读，但其所属私有 Bot 的身份仅所有者 / 被授权人可见：
  // id / 名称置空、工作项不带出，会话自身内容（标题、摘要、面包屑、正文）里它的名字（任意长度）一并换成通用占位
  const hiddenBots = s.botId && !access.scope.botIds.has(s.botId) ? await loadHiddenBotIdentities(client, user, { botIds: [s.botId] }) : [];
  const botHidden = hiddenBots.length > 0;
  const own = <T,>(v: T): T => redactBotIdentityDeep(v, hiddenBots, { strict: true });

  // 外部节点 / 主机信息（hostId / hostName / hostOnline）只给该节点的接入人
  const ownsHost = access.scope.ownedHostIds.has(s.hostId);
  return {
    ...hideSessionHostForNonOwner(own(mapSessionSummary(s, access.scope)), ownsHost),
    ...(sharedVisible ? {} : { sharedProjectId: null, sharedProjectName: RESTRICTED_OA_PROJECT.name, sharedProjectCode: null, sharedProjectRestricted: true }),
    entries: own(mappedEntries),
    totalEntries,
    hasMore: offset + mappedEntries.length < totalEntries,
    hasGap: s.isPartialTail === true,
    breadcrumb: botHidden ? own(breadcrumb.filter((c) => c.type !== "bot" && c.type !== "item")) : breadcrumb,
    outbox: own(outbox),
    canReply: (owned || canWriteBotSession) && !isHardClosedChatState(s.state),
    ...(ownsHost ? { hostOnline } : {}),
    pendingCommand: pendingCmd
      ? { id: pendingCmd.id, status: pendingCmd.status, statusText: pendingStatusText, createdAt: pendingCmd.createdAt.toISOString() }
      : null,
    items: botHidden ? [] : sessionItems,
    linkedTasks,
    project: sessionProject,
    taskRefs,
  };
}

// ── 项目内嵌「代码与 Orca」面板聚合查询 ──

export async function getProjectOrcaSummary(
  client: DbClient,
  user: OrcaActor,
  projectId: string,
): Promise<ProjectOrcaSummaryDTO> {
  if (!(await isOrcaPluginEnabled(client))) {
    return { enabled: false, showTab: false, canManage: false, isAdmin: false, connected: [], bindings: [], bots: [], sharedSessions: [] };
  }
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client)) || !(await canViewProject(user, projectId, client))) {
    return { enabled: true, showTab: false, canManage: false, isAdmin: false, connected: [], bindings: [], bots: [], sharedSessions: [] };
  }

  const projectManager = await canManageProject(user, projectId, client);
  const scope = await loadOwnershipScope(client, user);

  const [bindings, mountedBots, sharedSessions] = await Promise.all([
    client.projectOrcaBinding.findMany({
      where: { projectId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      include: {
        repo: {
          include: { host: { select: { name: true, online: true, platform: true } } },
        },
      },
    }),
    client.projectOrcaBot.findMany({
      where: { projectId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      include: {
        bot: {
          include: { host: { select: { name: true, online: true } } },
        },
      },
    }),
    client.orcaSession.findMany({
      where: { sharedProjectId: projectId },
      orderBy: [{ lastActivityAt: "desc" }],
      take: 60,
      include: {
        host: { select: { name: true } },
        bot: { select: { name: true } },
        repo: { select: { displayName: true } },
        sharedProject: { select: { name: true, code: true } },
      },
    }),
  ]);

  // 项目挂载 Bot 仅对所有者或被授权人可见
  const bots = mountedBots.filter((pb) => scope.botIds.has(pb.botId));
  const ownsBoundAsset = bindings.some((b) => scope.ownedHostIds.has(b.repo.hostId))
    || bots.some((pb) => scope.ownedBotIds.has(pb.botId));
  const isAdmin = hasOrcaAdmin(user) && ownsBoundAsset;
  const canManage = hasOrcaAdmin(user) && (isOrcaSuperAdmin(user) || projectManager);
  const showTab = bindings.length > 0 || canManage;

  let availableBots: ProjectOrcaSummaryDTO["availableBots"];
  if (canManage) {
    const ownedBots = await client.orcaBot.findMany({
      where: ownedBotWhere(user.id),
      orderBy: [{ name: "asc" }],
      select: { id: true, name: true, roleTag: true, specialty: true, agent: true, host: { select: { name: true } } },
    });
    availableBots = ownedBots.map((b) => ({
      id: visibleBotId(scope, b.id)!,
      name: visibleBotName(scope, b.id, b.name)!,
      hostName: b.host.name,
      roleTag: normalizeBotRoleTag(b.roleTag),
      specialty: b.specialty,
      agent: b.agent,
    }));
  }

  // v3 逻辑项目绑定候选：只列接入人自己实例上的项目（零路径、零他人资产）
  let availableLogicalProjects: ProjectOrcaSummaryDTO["availableLogicalProjects"];
  if (canManage && scope.ownedInstanceIds.size) {
    const rows = await client.orcaProject.findMany({
      where: { hostSetups: { some: { removedAt: null, instanceId: { in: [...scope.ownedInstanceIds] } } } },
      orderBy: [{ displayName: "asc" }],
      include: {
        hostSetups: {
          where: { removedAt: null, instanceId: { in: [...scope.ownedInstanceIds] } },
          include: { instance: { select: { name: true, installationId: true } } },
        },
      },
    });
    const staleOwnInstanceIds = await loadStaleInstanceIds(client, rows.flatMap((lp) => lp.hostSetups.map((st) => st.instanceId)));
    availableLogicalProjects = rows.flatMap((lp) => {
      const ownSetups = lp.hostSetups.filter((st) => !staleOwnInstanceIds.has(st.instanceId));
      if (!ownSetups.length) return [];
      // 候选只描述接入人自己的有效检出：名称与远端摘要从这些检出重算，不带出他人 / 失效检出的远端与派生名
      const identity = deriveVisibleProjectIdentity(lp, ownSetups);
      return [{
        id: lp.id,
        displayName: identity.displayName,
        remoteSummary: identity.remoteKeys.join(" + ") || null,
        setups: ownSetups.map((st) => ({ id: st.id, instanceName: st.instance.name, ready: st.dirExists !== false })),
      }];
    });
  }

  // 绑定逻辑项目的查看者级身份，与逻辑项目详情同一个有效检出范围：查看者有自有有效检出时只由自有检出派生（所有者规则），
  // 否则取全部有效检出并做内网远端脱敏（成员规则）。下面的逻辑项目投影与已连接清单共用这一份结果
  const viewerIdentities = await loadVisibleProjectIdentities(client, bindings.map((b) => b.orcaProjectRefId), scope.ownedInstanceIds);

  // E10：逻辑项目投影（admin/member 同一 builder 两种投影；member 无 localPath/端口/来源链接）
  const logicalProjects: NonNullable<ProjectOrcaSummaryDTO["logicalProjects"]> = [];
  {
    const { buildLogicalProjectDetail } = await import("@/lib/orca/v3/projects-view");
    const refIds = bindings.map((b) => b.orcaProjectRefId).filter((x): x is string => !!x);
    for (const refId of [...new Set(refIds)]) {
      // 所有者规则：查看者在该逻辑项目上有自有有效检出时，检出 / 名称 / 远端只取自有实例上的（他人检出的自动名与内网镜像远端不出现）
      const ownedCheckoutsOnly = viewerIdentities.get(refId)?.owned === true;
      const detail = await buildLogicalProjectDetail(client, refId, { admin: isAdmin, ownedInstanceIds: ownedCheckoutsOnly ? scope.ownedInstanceIds : null, accessibleBotIds: scope.botIds, sessionScope: scope, sharedProjectIds: new Set([projectId]) });
      if (!detail || detail.setups.length === 0) continue;
      const binding = bindings.find((b) => b.orcaProjectRefId === refId);
      logicalProjects.push({
        orcaProjectId: detail.id,
        displayName: detail.displayName,
        category: detail.category,
        remote: detail.remote,
        checkouts: detail.setups.map((st) => ({
          setupId: st.id,
          instanceName: st.instanceName,
          ...(isAdmin && scope.ownedInstanceIds.has((st as { instanceId?: string }).instanceId ?? "")
            ? { localPath: (st as { localPath?: string | null }).localPath ?? null }
            : {}),
          instanceOnline: st.instanceOnline,
          ready: st.ready,
          notReadyReason: st.notReadyReason,
          currentBranch: st.currentBranch,
          headShort: st.headShort,
          compare: st.compare ? { relation: st.compare.relation, count: st.compare.count } : null,
          dirtyCount: st.dirtyCount,
          unpushedCount: st.unpushedBranches.length,
          remotes: Array.isArray((st as { remotes?: unknown }).remotes)
            ? ((st as { remotes: { name?: unknown }[] }).remotes).map((r) => ({ name: String(r?.name ?? "") })).filter((r) => r.name)
            : [],
        })),
        worktrees: detail.setups.flatMap((st) => st.worktrees.filter((w) => !w.isArchived).map((w) => {
          const ownedCheckout = isAdmin && scope.ownedInstanceIds.has((st as { instanceId?: string }).instanceId ?? "");
          return {
          workspaceKey: w.workspaceKey,
          name: w.name,
          branch: w.branch,
          headShort: w.headShort,
          isMain: w.isMain,
          parentWorkspaceKey: w.parentWorkspaceKey,
          status: w.status ?? "",
          localOnly: w.localOnly,
          lastActivityAt: (w as { lastActivityAt?: string | null }).lastActivityAt ?? null,
          agents: w.agents.map((a) => ({ agent: a.agent, state: a.state, tool: ownedCheckout ? a.tool : null, lastSaid: ownedCheckout ? a.lastSaid : null })),
          };
        })),
        policy: binding ? {
          bindingId: binding.id,
          defaultHostSetupId: binding.defaultHostSetupId ?? null,
          hostPolicy: binding.hostPolicy ?? null,
          pushRemoteName: binding.pushRemoteName ?? null,
          targetBranch: binding.targetBranch ?? null,
          defaultWorkMode: binding.defaultWorkMode ?? null,
          leadBotId: visibleBotId(scope, binding.leadBotId),
          enableQaReview: binding.enableQaReview,
          qaAgent: binding.qaAgent ?? null,
          qaModel: binding.qaModel ?? null,
          autoPostMergeBotId: visibleBotId(scope, binding.autoPostMergeBotId),
        } : null,
      });
    }
  }

  // 已连接清单：每条绑定一项。逻辑项目绑定只在查看者仍有有效检出时用查看者级身份名（手工名优先），
  // 没有任何有效检出（已移除 / stale 实例）时给中性占位，绝不回退到 legacy 仓库名或手工名（它们可能正是失效检出的名字）。
  // 只有没挂逻辑项目的纯 legacy 绑定才用 legacy 仓库名，统一脱敏
  const connected: ProjectOrcaSummaryDTO["connected"] = bindings.map((b) => ({
    orcaProjectId: b.orcaProjectRefId ?? null,
    name: sanitizeOrcaText(bindingRepoDisplayName(b, viewerIdentities)).slice(0, 120),
  }));

  // 共享会话所属的无权 Bot：更名留痕里的历史名称一并用于标题 / 摘要脱敏（Bot 更名后旧标题里的旧名同样不外露）
  const sharedBotNameHistory = await loadBotNameHistory(client, sharedSessions.filter((s) => !!s.botId && !scope.botIds.has(s.botId)).map((s) => s.botId));
  const summary: ProjectOrcaSummaryDTO = {
    enabled: true,
    showTab,
    canManage,
    isAdmin,
    connected,
    logicalProjects,
    bindings: bindings.map((b) => {
      const safe = { ...projectRepoForMember(b.repo), displayName: sanitizeOrcaText(bindingRepoDisplayName(b, viewerIdentities)) };
      const ownsRepoHost = scope.ownedHostIds.has(b.repo.hostId);
      const repo = ownsRepoHost
        ? { ...safe, localPath: b.repo.localPath, remotes: parseRemotesJson(b.repo.remotesJson).map((r) => ({ name: r.name, provider: r.provider, url: r.url, webUrl: r.webUrl })) }
        : safe;
      return {
        id: b.id,
        isPrimary: b.isPrimary,
        orcaProjectRefId: b.orcaProjectRefId ?? null,
        targetBranch: b.targetBranch,
        enableQaReview: b.enableQaReview,
        triggerStatus: b.triggerStatus,
        defaultExecutionMode: normalizeExecutionMode(b.defaultExecutionMode),
        autoPostMergeBotId: visibleBotId(scope, b.autoPostMergeBotId),
        syncDualRemotes: b.syncDualRemotes,
        ...(isAdmin
          ? {
              hasWakeWebhook: Boolean(b.wakeWebhookUrlEncrypted),
              wakeWebhookMasked: maskEncryptedWakeWebhook(b.wakeWebhookUrlEncrypted),
            }
          : {}),
        // 安全红线：localPath 只给绑定宿主机所有者；远程地址统一先走成员安全投影
        repo,
      };
    }),
    bots: (() => {
      const primaryIds = viewerPrimaryBotIds(bots, (pb) => pb.botId);
      return bots.map((pb) => ({
        id: pb.id,
        isPrimary: primaryIds.has(pb.botId),
        allowProjectIm: pb.allowProjectIm,
        // 始终走安全投影：项目成员绝不接触 activeItems / chatCount
        bot: projectBotForMember(pb.bot, scope),
      }));
    })(),
    sharedSessions: sharedSessions.map((s) => {
      // 外部节点 / 主机信息只给该节点的接入人
      const dto = hideSessionHostForNonOwner(mapSessionSummary(s, scope), scope.ownedHostIds.has(s.hostId));
      if (!s.botId || scope.botIds.has(s.botId)) return dto;
      // 无权查看该会话所属的私有 Bot：id / 名称已被 visibleBot 生产者置空，标题与摘要里它自己的名字（任意长度）一并换成通用占位
      return redactBotIdentityDeep(dto, [{ botId: s.botId, name: s.bot?.name ?? "", virtualUserId: null, aliases: sharedBotNameHistory.get(s.botId) ?? [] }], { strict: true });
    }),
    ...(availableBots ? { availableBots } : {}),
    ...(availableLogicalProjects ? { availableLogicalProjects } : {}),
  };
  const ownsEveryBindingHost = bindings.every((b) => scope.ownedHostIds.has(b.repo.hostId));
  return isAdmin && ownsEveryBindingHost ? summary : stripInternalHostsDeep(summary);
}

// ── 写操作：一键同步建开发项目 / 绑定管理 / Bot 装配 / 会话共享 / 沉淀云文档 ──

const syncNewProjectSchema = z.object({
  repoId: z.string().min(1, "缺少仓库 ID"),
  name: z.string().trim().min(1, "请填写项目名称").max(100, "项目名称不能超过 100 字"),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, "项目代号需为 2-20 位大写字母、数字、下划线或连字符")
    .optional()
    .or(z.literal("")),
  description: z.string().trim().max(2000).nullish(),
  visibility: z.enum(["PRIVATE", "PUBLIC"]).default("PRIVATE"),
  targetBranch: z.string().trim().max(120).nullish(),
  botIds: z.array(z.string().min(1)).max(30).default([]),
  primaryBotId: z.string().min(1).nullish(),
  memberIds: z.array(z.string().min(1)).max(100).default([]),
  createDoc: z.boolean().optional().default(false),
});

export type SyncRepoToNewProjectInput = z.input<typeof syncNewProjectSchema>;

/** 同步新建项目的 PMS 权限前置校验（pms:write + PMS 应用未停用）；供 bindLogicalProject 在事务外预检复用 */
export async function assertCanSyncCreateProject(client: DbClient, user: OrcaActor): Promise<void> {
  if (!hasPermission(user.permissions, "pms:write")) {
    throw new OrcaPluginError(403, "forbidden", "需要 PMS 新建项目权限（pms:write）才能同步创建开发项目");
  }
  const disabled = await getDisabledApps(client);
  if (disabled.has("pms")) {
    throw new OrcaPluginError(403, "pms_disabled", "PMS 项目应用当前已停用，请先启用 PMS 后再同步创建项目");
  }
}

/** assertCanManageTargetProject 的事务外预检封装（拒绝时的 denied 审计须落库，不能随业务事务回滚） */
export async function assertCanManageOrcaTargetProject(
  client: DbClient,
  user: OrcaActor,
  projectId: string,
  entityType: string,
  actionDesc: string,
): Promise<{ id: string; code: string; name: string }> {
  return assertCanManageTargetProject(client, user, projectId, entityType, actionDesc);
}

/** 一键将 Orca 仓库同步创建为 OA 开发项目，并原子建立仓库绑定 + 专职 Bot 装配 + 审计日志 */
export async function syncRepoToNewProject(
  client: DbClient,
  user: OrcaActor,
  rawInput: SyncRepoToNewProjectInput,
): Promise<{ project: { id: string; code: string; name: string }; bindingId: string; botCount: number }> {
  await assertOrcaPluginEnabled(client);
  await assertCanSyncCreateProject(client, user);

  const parsed = syncNewProjectSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
  }
  const v = parsed.data;

  await assertOwnedRepo(client, user, v.repoId, "sync_repo_to_new_project");
  const repo = await client.orcaRepo.findUnique({
    where: { id: v.repoId },
    include: { host: { select: { name: true } } },
  });
  if (!repo) throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在或无权访问");

  const uniqueBotIds = [...new Set(v.botIds)];
  const bots = uniqueBotIds.length
    ? await client.orcaBot.findMany({ where: { id: { in: uniqueBotIds } }, select: { id: true, name: true } })
    : [];
  if (bots.length !== uniqueBotIds.length) throw new OrcaPluginError(400, "invalid_bot", "所选 Orca 专职 Bot 中包含不存在的记录");
  await assertOwnedBotRows(client, user, uniqueBotIds, "sync_repo_to_new_project");

  const memberIds = [...new Set(v.memberIds.filter((id) => id && id !== user.id))];
  if (memberIds.length) {
    const validCount = await client.user.count({ where: { id: { in: memberIds }, active: true, isBot: false } });
    if (validCount !== memberIds.length) throw new OrcaPluginError(400, "invalid_member", "所选项目成员不存在或已停用");
  }

  const rawTargetBranch = v.targetBranch?.trim() || repo.defaultBranch || repo.currentBranch || "main";
  let targetBranch: string;
  try {
    targetBranch = assertSafeGitBranchName(rawTargetBranch, "目标分支");
  } catch (e) {
    throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "目标分支名不合法");
  }
  const primaryBotId = v.primaryBotId && uniqueBotIds.includes(v.primaryBotId) ? v.primaryBotId : (uniqueBotIds[0] ?? null);

  return withOrcaTransaction(client, async (tx) => {
    let code = v.code || "";
    if (code) {
      const dup = await tx.project.findUnique({ where: { code }, select: { id: true } });
      if (dup) throw new OrcaPluginError(409, "duplicate_code", `项目代号「${code}」已被占用，请更换`);
    } else {
      code = await nextCode(tx, "PRJ", 3);
    }

    const project = await tx.project.create({
      data: {
        code,
        name: v.name,
        description: v.description || `由 Orca 仓库「${repo.displayName}」（${repo.host.name}）一键同步创建`,
        icon: "💻",
        color: "#18181b",
        status: "ACTIVE",
        visibility: v.visibility,
        ownerId: user.id,
        taskTypesReady: true,
        taskTypes: { create: DEFAULT_TASK_TYPES.map((t, i) => ({ name: t.name, color: t.color, sortOrder: i })) },
        members: { create: [{ userId: user.id, role: "owner" }, ...memberIds.map((userId) => ({ userId, role: "member" }))] },
      },
    });

    if (v.createDoc) {
      const { createProjectSpace } = await import("@/lib/pms/space");
      await createProjectSpace(tx as Tx, project, { actorId: user.id, createOverview: true });
    }

    const binding = await tx.projectOrcaBinding.create({
      data: {
        projectId: project.id,
        repoId: repo.id,
        isPrimary: true,
        targetBranch,
        enableQaReview: true,
        createdById: user.id,
      },
    });

    for (const botId of uniqueBotIds) {
      await tx.projectOrcaBot.create({
        data: {
          projectId: project.id,
          botId,
          isPrimary: botId === primaryBotId,
          allowProjectIm: false,
          createdById: user.id,
        },
      });
    }

    const botDesc = bots.length ? `，装配 Bot：${bots.map((b) => (b.id === primaryBotId ? `${b.name}(主责)` : b.name)).join("、")}` : "";
    await audit(tx, {
      entityType: "orca_project_sync",
      entityId: project.id,
      action: "sync_create_project",
      detail: `由仓库「${repo.displayName}」同步创建开发项目「${project.name}」（${project.code}，分支 ${targetBranch}）${botDesc}`,
      userId: user.id,
    });

    if (memberIds.length) {
      await notify(tx, {
        userIds: memberIds,
        actorId: user.id,
        type: "task",
        title: `${user.name ?? "管理员"} 邀请你加入开发项目「${project.name}」`,
        link: `/pms/projects/${project.id}`,
      });
    }

    return {
      project: { id: project.id, code: project.code, name: project.name },
      bindingId: binding.id,
      botCount: uniqueBotIds.length,
    };
  });
}

const bindRepoSchema = z.object({
  projectId: z.string().min(1),
  repoId: z.string().min(1).optional(),
  orcaProjectRefId: z.string().min(1).optional(),
  defaultHostSetupId: z.string().min(1).nullish(),
  hostPolicy: z.enum(["AUTO", "PINNED"]).optional(),
  defaultWorkMode: z.enum(["WORKER_DIRECT", "BOT_LED"]).optional(),
  leadBotId: z.string().min(1).nullish(),
  pushRemoteName: z.string().trim().max(120).nullish(),
  qaAgent: z.string().trim().max(80).nullish(),
  qaModel: z.string().trim().max(120).nullish(),
  isPrimary: z.boolean().optional().default(false),
  targetBranch: z.string().trim().max(120).nullish(),
  enableQaReview: z.boolean().optional().default(true),
});

export async function assertCanManageTargetProject(
  client: DbClient,
  user: OrcaActor,
  projectId: string,
  entityType: string,
  actionDesc: string,
): Promise<{ id: string; code: string; name: string }> {
  if (!(await isPmsAppEnabled(client))) {
    throw new OrcaPluginError(403, "pms_disabled", "PMS 项目应用当前已停用，无法执行项目关联操作");
  }
  if (!isOrcaSuperAdmin(user)) {
    if (!hasPmsView(user) || !(await canManageProject(user, projectId, client))) {
      const detail = `越权拦截：非项目管理员尝试执行 ${actionDesc}（projectId: ${projectId}）`;
      await recordOrcaDeniedAudit(client, user, entityType, projectId, detail);
      const err = new OrcaPluginError(403, "forbidden", "你没有该目标项目的管理权限，无法执行此操作");
      err.deniedAudit = { entityType, entityId: projectId, detail, userId: user.id ?? null };
      throw err;
    }
  }
  const project = await client.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, name: true } });
  if (!project) throw new OrcaPluginError(404, "not_found", "OA 项目不存在");
  return project;
}

export async function bindRepoToProject(client: DbClient, user: OrcaActor, rawInput: z.input<typeof bindRepoSchema>) {
  await assertOrcaPluginEnabled(client);
  const parsed = bindRepoSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "绑定参数不正确");
  const v = parsed.data;

  const project = await assertCanManageTargetProject(client, user, v.projectId, "orca_binding", "bind_repo_to_project");
  let repoId: string | null = v.repoId ?? null;
  let liftedProjectRefId = v.orcaProjectRefId ?? null;
  if (!repoId && liftedProjectRefId) {
    // 仅给 orcaProjectRefId 时复用派单同一套宿主机优选（在线 / 目录就绪 / 受管 / 稳定顺序），不再盲取 id 最小的检出
    const preferred = await pickDefaultHostSetup(client, liftedProjectRefId);
    const setup = preferred?.legacyRepoId
      ? preferred
      : await client.orcaHostSetup.findFirst({
          where: { projectId: liftedProjectRefId, removedAt: null, legacyRepoId: { not: null } },
          orderBy: [{ orcaRepoId: "asc" }, { id: "asc" }],
          select: { legacyRepoId: true },
        });
    repoId = setup?.legacyRepoId ?? null;
  }
  if (!repoId) throw new OrcaPluginError(400, "invalid_payload", "缺少 repoId，且无法从 orcaProjectRefId 提升 legacy 仓库");
  await assertOwnedRepo(client, user, repoId, "bind_repo_to_project");
  const repo = await client.orcaRepo.findUnique({
    where: { id: repoId },
    select: { id: true, displayName: true, defaultBranch: true, currentBranch: true },
  });
  if (!repo) throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在或无权访问");
  if (!liftedProjectRefId) {
    liftedProjectRefId = await legacyRepoLogicalProjectId(client, repo.id);
  }

  const rawTargetBranch = v.targetBranch?.trim() || repo.defaultBranch || repo.currentBranch || "main";
  let targetBranch: string;
  try {
    targetBranch = assertSafeGitBranchName(rawTargetBranch, "目标分支");
  } catch (e) {
    throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "目标分支名不合法");
  }

  if ((v.hostPolicy ?? "AUTO") === "PINNED" && !v.defaultHostSetupId) {
    throw new OrcaPluginError(400, "pinned_requires_default_setup", "固定宿主机策略（PINNED）必须指定默认主机检出");
  }
  // push 远端在写锁内按最终逻辑项目（含本次上提）校验，这里只预检默认检出
  await assertValidBindingTargets(client, {
    orcaProjectRefId: liftedProjectRefId,
    defaultHostSetupId: v.defaultHostSetupId ?? null,
    hostPolicy: v.hostPolicy ?? "AUTO",
  });
  if (v.leadBotId) {
    const mounted = await client.projectOrcaBot.findUnique({ where: { projectId_botId: { projectId: v.projectId, botId: v.leadBotId } }, select: { id: true } });
    if (!mounted) throw new OrcaPluginError(400, "invalid_payload", "lead Bot 必须先装配到本项目");
  }

  return withOrcaWriteTransaction(client, async (tx) => {
    if (v.defaultHostSetupId) await assertBindableHostSetup(tx, v.defaultHostSetupId, { pinned: (v.hostPolicy ?? "AUTO") === "PINNED" });
    // 锁内重算逻辑项目上提与归属：并发归并/拆分后绝不写入跨逻辑项目的默认检出
    let effectiveRefId = liftedProjectRefId;
    if (!v.orcaProjectRefId) {
      effectiveRefId = await legacyRepoLogicalProjectId(tx, repo.id);
    }
    if (v.defaultHostSetupId) {
      const owned = await tx.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId, removedAt: null }, select: { projectId: true, legacyRepoId: true } });
      if (!owned || (effectiveRefId && owned.projectId !== effectiveRefId)) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
      // 仓库尚无逻辑项目：随默认检出同步上提，保证保存后派单能命中该检出；
      // PINNED 且无从上提时只接受该仓库自身的检出
      if (!effectiveRefId) effectiveRefId = owned.projectId;
      if (!effectiveRefId && (v.hostPolicy ?? "AUTO") === "PINNED" && owned.legacyRepoId !== repo.id) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
    }
    await assertValidBindingTargets(tx, {
      orcaProjectRefId: effectiveRefId,
      legacyRepoId: repo.id,
      defaultHostSetupId: v.defaultHostSetupId ?? null,
      hostPolicy: v.hostPolicy ?? "AUTO",
      pushRemoteName: v.pushRemoteName ?? null,
    });
    const existingCount = await tx.projectOrcaBinding.count({ where: { projectId: v.projectId } });
    const isPrimary = v.isPrimary || existingCount === 0;
    if (isPrimary) {
      await tx.projectOrcaBinding.updateMany({ where: { projectId: v.projectId }, data: { isPrimary: false } });
    }
    const row = await tx.projectOrcaBinding.upsert({
      where: { projectId_repoId: { projectId: v.projectId, repoId: repoId } },
      create: {
        projectId: v.projectId,
        repoId: repoId,
        isPrimary,
        targetBranch,
        enableQaReview: v.enableQaReview,
        orcaProjectRefId: effectiveRefId,
        defaultHostSetupId: v.defaultHostSetupId ?? null,
        hostPolicy: v.hostPolicy ?? "AUTO",
        defaultWorkMode: v.defaultWorkMode ?? "WORKER_DIRECT",
        leadBotId: v.leadBotId ?? null,
        pushRemoteName: v.pushRemoteName ?? null,
        qaAgent: v.qaAgent ?? null,
        qaModel: v.qaModel ?? null,
        createdById: user.id,
      },
      update: {
        isPrimary,
        targetBranch,
        enableQaReview: v.enableQaReview,
        orcaProjectRefId: effectiveRefId,
        defaultHostSetupId: v.defaultHostSetupId ?? null,
        hostPolicy: v.hostPolicy ?? "AUTO",
        defaultWorkMode: v.defaultWorkMode ?? "WORKER_DIRECT",
        leadBotId: v.leadBotId ?? null,
        pushRemoteName: v.pushRemoteName ?? null,
        qaAgent: v.qaAgent ?? null,
        qaModel: v.qaModel ?? null,
      },
    });
    await audit(tx, {
      entityType: "orca_binding",
      entityId: row.id,
      action: "bind",
      detail: `将仓库「${repo.displayName}」绑定至项目「${project.name}」（${project.code}，目标分支 ${targetBranch}${isPrimary ? "，主仓" : ""}）`,
      userId: user.id,
    });
    return row;
  });
}

export async function unbindRepoFromProject(client: DbClient, user: OrcaActor, projectId: string, repoId: string): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertCanManageTargetProject(client, user, projectId, "orca_binding", "unbind_repo_from_project");
  const row = await client.projectOrcaBinding.findUnique({
    where: { projectId_repoId: { projectId, repoId } },
    include: { project: { select: { name: true, code: true } }, repo: { select: { displayName: true } } },
  });
  if (!row) return;
  await withOrcaTransaction(client, async (tx) => {
    await tx.projectOrcaBinding.delete({ where: { id: row.id } });
    if (row.isPrimary) {
      const next = await tx.projectOrcaBinding.findFirst({ where: { projectId }, orderBy: { createdAt: "asc" } });
      if (next) await tx.projectOrcaBinding.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    await audit(tx, {
      entityType: "orca_binding",
      entityId: row.id,
      action: "unbind",
      detail: `解除项目「${row.project.name}」（${row.project.code}）与仓库「${row.repo.displayName}」的绑定`,
      userId: user.id,
    });
  });
}

export async function updateBotRoleTag(client: DbClient, user: OrcaActor, botId: string, roleTag: string): Promise<void> {
  await assertOrcaPluginEnabled(client);
  if (!(BOT_ROLE_TAGS as readonly string[]).includes(roleTag)) {
    throw new OrcaPluginError(400, "invalid_role_tag", "不支持的 Bot 角色分类");
  }
  await assertOwnedBotRows(client, user, [botId], "update_bot_role");
  const bot = await client.orcaBot.findUnique({ where: { id: botId } });
  if (!bot) throw new OrcaPluginError(404, "not_found", "Orca Bot 不存在或无权操作");
  await client.orcaBot.update({ where: { id: botId }, data: { roleTag: roleTag as BotRoleTag } });
  await audit(client, {
    entityType: "orca_bot",
    entityId: botId,
    action: "update_role_tag",
    detail: `设置 Bot「${bot.name}」角色分类为 ${roleTag}`,
    userId: user.id,
  });
}

const setProjectBotsSchema = z.object({
  projectId: z.string().min(1),
  botIds: z.array(z.string().min(1)).max(30),
  primaryBotId: z.string().min(1).nullish(),
});

export async function setProjectBots(client: DbClient, user: OrcaActor, rawInput: z.input<typeof setProjectBotsSchema>): Promise<void> {
  await assertOrcaPluginEnabled(client);
  const parsed = setProjectBotsSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
  const { projectId } = parsed.data;
  const botIds = [...new Set(parsed.data.botIds)];
  const primaryBotId = parsed.data.primaryBotId && botIds.includes(parsed.data.primaryBotId) ? parsed.data.primaryBotId : (botIds[0] ?? null);

  const project = await assertCanManageTargetProject(client, user, projectId, "orca_project_bot", "set_project_bots");

  const bots = botIds.length ? await client.orcaBot.findMany({ where: { id: { in: botIds } }, select: { id: true, name: true } }) : [];
  if (bots.length !== botIds.length) throw new OrcaPluginError(400, "invalid_bot", "所选 Bot 包含不存在的记录");

  const scope = await loadOwnershipScope(client, user);
  const existingMounts = await client.projectOrcaBot.findMany({
    where: { projectId },
    select: { botId: true, isPrimary: true },
  });
  const existingIds = new Set(existingMounts.map((m) => m.botId));
  const visibleExistingIds = existingMounts.filter((m) => scope.botIds.has(m.botId)).map((m) => m.botId);
  const ownershipRequiredIds = botIds.filter((botId) => !existingIds.has(botId) || !scope.botIds.has(botId));
  await assertOwnedBotRows(client, user, ownershipRequiredIds, "set_project_bots");
  const hiddenPrimaryMounted = existingMounts.some((m) => m.isPrimary && !scope.botIds.has(m.botId));
  const effectivePrimaryBotId = hiddenPrimaryMounted ? null : primaryBotId;

  await withOrcaTransaction(client, async (tx) => {
    await tx.projectOrcaBot.deleteMany({ where: { projectId, botId: { notIn: botIds, in: visibleExistingIds } } });
    for (const botId of botIds) {
      await tx.projectOrcaBot.upsert({
        where: { projectId_botId: { projectId, botId } },
        create: { projectId, botId, isPrimary: botId === effectivePrimaryBotId, allowProjectIm: false, createdById: user.id },
        update: { isPrimary: botId === effectivePrimaryBotId },
      });
    }
    const names = bots.map((b) => (b.id === primaryBotId ? `${b.name}(主责)` : b.name)).join("、") || "无";
    await audit(tx, {
      entityType: "orca_project_bot",
      entityId: projectId,
      action: "update_bots",
      detail: `更新项目「${project.name}」（${project.code}）专职 Bot 团队：${names}`,
      userId: user.id,
    });
  });
}

const updateBindingPolicySchema = z.object({
  projectId: z.string().min(1),
  repoId: z.string().min(1),
  targetBranch: z.string().trim().max(120).nullish(),
  triggerStatus: z.enum(ORCA_TRIGGER_STATUSES).optional(),
  defaultExecutionMode: z.enum(ORCA_EXECUTION_MODES).optional(),
  enableQaReview: z.boolean().optional(),
  autoPostMergeBotId: z.string().min(1).nullish(),
  syncDualRemotes: z.boolean().optional(),
  wakeWebhookUrl: z.string().trim().max(2000).optional(),
  clearWakeWebhook: z.boolean().optional(),
  defaultHostSetupId: z.string().min(1).nullish(),
  hostPolicy: z.enum(["AUTO", "PINNED"]).optional(),
  defaultWorkMode: z.enum(["WORKER_DIRECT", "BOT_LED"]).optional(),
  leadBotId: z.string().min(1).nullish(),
  pushRemoteName: z.string().trim().max(120).nullish(),
  qaAgent: z.string().trim().max(80).nullish(),
  qaModel: z.string().trim().max(120).nullish(),
});

export type UpdateProjectBindingPolicyInput = z.input<typeof updateBindingPolicySchema>;

/** 更新项目级 Orca 研发策略（触发模式、默认执行模式、QA 复核、合并后接力 Bot、双远端同步与加密唤醒 Webhook） */
export async function updateProjectBindingPolicy(
  client: DbClient,
  user: OrcaActor,
  rawInput: UpdateProjectBindingPolicyInput,
): Promise<{ id: string; hasWakeWebhook: boolean; wakeWebhookMasked: string | null }> {
  await assertOrcaPluginEnabled(client);
  const parsed = updateBindingPolicySchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "策略参数不正确");
  }
  const v = parsed.data;
  const project = await assertCanManageTargetProject(client, user, v.projectId, "orca_binding", "update_binding_policy");

  const existing = await client.projectOrcaBinding.findUnique({
    where: { projectId_repoId: { projectId: v.projectId, repoId: v.repoId } },
    include: { repo: { select: { displayName: true } } },
  });
  if (!existing) throw new OrcaPluginError(404, "not_found", "该项目未绑定指定仓库");

  const scope = await loadOwnershipScope(client, user);
  const inputAutoPostMergeBotId = v.autoPostMergeBotId === null && existing.autoPostMergeBotId && !scope.botIds.has(existing.autoPostMergeBotId)
    ? undefined
    : v.autoPostMergeBotId;
  const inputLeadBotId = v.leadBotId === null && existing.leadBotId && !scope.botIds.has(existing.leadBotId)
    ? undefined
    : v.leadBotId;

  if (inputAutoPostMergeBotId) {
    const mounted = await client.projectOrcaBot.findUnique({
      where: { projectId_botId: { projectId: v.projectId, botId: inputAutoPostMergeBotId } },
      select: { id: true },
    });
    if (!mounted) {
      throw new OrcaPluginError(400, "bot_not_mounted", "合并后自动接力 Bot 必须先装配到本项目");
    }
  }

  // E10：defaultHostSetupId 必须属于该绑定逻辑项目；BOT_LED 必须配置 coordinator lead Bot
  if (v.defaultHostSetupId) {
    const setup = await client.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId, removedAt: null }, select: { projectId: true } });
    if (!setup) throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
    if (existing.orcaProjectRefId && setup.projectId !== existing.orcaProjectRefId) {
      throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
    }
  }
  const effectiveDefaultSetupId = v.defaultHostSetupId !== undefined ? v.defaultHostSetupId || null : existing.defaultHostSetupId;
  const effectiveHostPolicy = v.hostPolicy ?? existing.hostPolicy;
  // push 远端在写锁内按最终逻辑项目（含本次上提）校验，这里只预检默认检出
  await assertValidBindingTargets(client, {
    orcaProjectRefId: existing.orcaProjectRefId,
    defaultHostSetupId: effectiveDefaultSetupId,
    hostPolicy: effectiveHostPolicy,
  });
  const effectiveWorkMode = v.defaultWorkMode ?? existing.defaultWorkMode;
  if (effectiveWorkMode === "BOT_LED") {
    const leadId = inputLeadBotId !== undefined ? inputLeadBotId : existing.leadBotId;
    if (!leadId) throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 模式必须指定 lead Bot");
    const lead = await client.orcaBot.findUnique({ where: { id: leadId }, select: { roleTag: true } });
    if (!lead || lead.roleTag !== "coordinator") throw new OrcaPluginError(400, "invalid_payload", "BOT_LED 的 lead Bot 必须是 coordinator 角色");
    const mountedLead = await client.projectOrcaBot.findUnique({ where: { projectId_botId: { projectId: v.projectId, botId: leadId } }, select: { id: true } });
    if (!mountedLead) throw new OrcaPluginError(400, "invalid_payload", "lead Bot 必须先装配到本项目");
  }

  let nextWebhookEncrypted: string | null | undefined = undefined;
  if (v.clearWakeWebhook) {
    nextWebhookEncrypted = null;
  } else if (v.wakeWebhookUrl !== undefined && v.wakeWebhookUrl.trim() !== "") {
    try {
      nextWebhookEncrypted = encryptWakeWebhookUrl(v.wakeWebhookUrl);
    } catch (e) {
      throw new OrcaPluginError(400, "invalid_webhook_url", e instanceof Error ? e.message : "唤醒 Webhook 地址不合法");
    }
  }

  let validatedBranch: string | null | undefined = undefined;
  if (v.targetBranch !== undefined) {
    const trimmed = v.targetBranch?.trim() || "";
    if (!trimmed) {
      validatedBranch = null;
    } else {
      try {
        validatedBranch = assertSafeGitBranchName(trimmed, "目标分支");
      } catch (e) {
        throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "目标分支名不合法");
      }
    }
  }

  const updated = await withOrcaWriteTransaction(client, async (tx) => {
    const current = await tx.projectOrcaBinding.findUnique({ where: { id: existing.id }, select: { id: true, defaultHostSetupId: true, hostPolicy: true, orcaProjectRefId: true, pushRemoteName: true } });
    if (!current) throw new OrcaPluginError(404, "not_found", "该项目未绑定指定仓库");
    const effectiveDefaultSetupId = v.defaultHostSetupId !== undefined ? v.defaultHostSetupId || null : current.defaultHostSetupId;
    const effectivePolicy = v.hostPolicy ?? current.hostPolicy;
    const defaultChanges = v.defaultHostSetupId !== undefined && (v.defaultHostSetupId || null) !== current.defaultHostSetupId;
    const switchesToPinned = effectivePolicy === "PINNED" && current.hostPolicy !== "PINNED";
    if (effectivePolicy === "PINNED" && !effectiveDefaultSetupId && (v.hostPolicy !== undefined || v.defaultHostSetupId !== undefined)) {
      throw new OrcaPluginError(400, "pinned_requires_default_setup", "固定宿主机策略（PINNED）必须指定默认主机检出");
    }
    // 锁内复核默认检出归属：检出在预检后被并发归并/拆分到其他逻辑项目时拒绝写入（只用锁内值）
    if (effectiveDefaultSetupId && current.orcaProjectRefId) {
      // 沿用的旧默认检出可能已被移除：归属没变就不妨碍保存其他策略
      const owned = await tx.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: effectiveDefaultSetupId }), select: { projectId: true } });
      if (!owned || owned.projectId !== current.orcaProjectRefId) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
    }
    if (effectiveDefaultSetupId && (defaultChanges || switchesToPinned)) {
      await assertBindableHostSetup(tx, effectiveDefaultSetupId, { pinned: effectivePolicy === "PINNED" });
    } else if (v.defaultHostSetupId) {
      // 既有值未变更且未新切 PINNED：只要求检出仍未移除（节点已撤销时沿用旧值的其他策略修改仍可用）
      const stillThere = await tx.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId, removedAt: null }, select: { id: true } });
      if (!stillThere) throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
    }
    // 未上提的旧绑定（orcaProjectRefId 为空）新设/变更默认检出或新切 PINNED：
    // 以仓库检出当前归属的逻辑项目为准，跨逻辑项目一律拒绝；一致时同步上提引用，
    // 保证保存成功后派单解析必然命中该检出（绝不保存成功却 409 pinned_setup_not_ready）
    let liftedRefId: string | null = null;
    if (effectiveDefaultSetupId && !current.orcaProjectRefId && (defaultChanges || switchesToPinned)) {
      const chosen = await tx.orcaHostSetup.findUnique({ where: { id: effectiveDefaultSetupId, removedAt: null }, select: { projectId: true, legacyRepoId: true } });
      if (!chosen) throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
      const repoProjectId = await legacyRepoLogicalProjectId(tx, existing.repoId);
      if (repoProjectId && chosen.projectId !== repoProjectId) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
      liftedRefId = chosen.projectId;
      if (!liftedRefId && effectivePolicy === "PINNED" && chosen.legacyRepoId !== existing.repoId) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
    }
    await assertValidBindingTargets(tx, {
      orcaProjectRefId: current.orcaProjectRefId ?? liftedRefId,
      legacyRepoId: existing.repoId,
      defaultHostSetupId: effectiveDefaultSetupId,
      hostPolicy: effectivePolicy,
      pushRemoteName: v.pushRemoteName !== undefined ? v.pushRemoteName || null : current.pushRemoteName,
    });
    const row = await tx.projectOrcaBinding.update({
      where: { id: existing.id },
      data: {
        ...(validatedBranch !== undefined ? { targetBranch: validatedBranch } : {}),
        ...(v.triggerStatus !== undefined ? { triggerStatus: v.triggerStatus } : {}),
        ...(v.defaultExecutionMode !== undefined ? { defaultExecutionMode: v.defaultExecutionMode } : {}),
        ...(v.enableQaReview !== undefined ? { enableQaReview: v.enableQaReview } : {}),
        ...(inputAutoPostMergeBotId !== undefined ? { autoPostMergeBotId: inputAutoPostMergeBotId || null } : {}),
        ...(v.syncDualRemotes !== undefined ? { syncDualRemotes: v.syncDualRemotes } : {}),
        ...(nextWebhookEncrypted !== undefined ? { wakeWebhookUrlEncrypted: nextWebhookEncrypted } : {}),
        ...(v.defaultHostSetupId !== undefined ? { defaultHostSetupId: v.defaultHostSetupId || null } : {}),
        ...(liftedRefId ? { orcaProjectRefId: liftedRefId } : {}),
        ...(v.hostPolicy !== undefined ? { hostPolicy: v.hostPolicy } : {}),
        ...(v.defaultWorkMode !== undefined ? { defaultWorkMode: v.defaultWorkMode } : {}),
        ...(inputLeadBotId !== undefined ? { leadBotId: inputLeadBotId || null } : {}),
        ...(v.pushRemoteName !== undefined ? { pushRemoteName: v.pushRemoteName || null } : {}),
        ...(v.qaAgent !== undefined ? { qaAgent: v.qaAgent || null } : {}),
        ...(v.qaModel !== undefined ? { qaModel: v.qaModel || null } : {}),
      },
    });
    await audit(tx, {
      entityType: "orca_binding",
      entityId: row.id,
      action: "update_policy",
      detail: `更新项目「${project.name}」仓库「${existing.repo.displayName}」研发策略（触发：${row.triggerStatus ?? "MANUAL"}，模式：${row.defaultExecutionMode}，QA：${row.enableQaReview ? "开" : "关"}，双远端：${row.syncDualRemotes ? "开" : "关"}）`,
      userId: user.id,
    });
    return row;
  });

  const masked = maskEncryptedWakeWebhook(updated.wakeWebhookUrlEncrypted);

  return {
    id: updated.id,
    hasWakeWebhook: Boolean(updated.wakeWebhookUrlEncrypted),
    wakeWebhookMasked: masked,
  };
}

/** 开关项目内某挂载专职 Bot 的项目业务群 @Bot 独立话题对话权限 */
export async function setProjectBotAllowIm(
  client: DbClient,
  user: OrcaActor,
  input: { projectId: string; botId: string; allowProjectIm: boolean },
): Promise<{ allowProjectIm: boolean }> {
  await assertOrcaPluginEnabled(client);
  await assertOwnedBotRows(client, user, [input.botId], "set_project_bot_im");
  const project = await assertCanManageTargetProject(client, user, input.projectId, "orca_project_bot", "set_project_bot_im");

  const existing = await client.projectOrcaBot.findUnique({
    where: { projectId_botId: { projectId: input.projectId, botId: input.botId } },
    include: { bot: { select: { name: true } } },
  });
  if (!existing) throw new OrcaPluginError(404, "not_found", "该专职 Bot 尚未挂载到此项目");

  await client.projectOrcaBot.update({
    where: { id: existing.id },
    data: { allowProjectIm: input.allowProjectIm },
  });

  await audit(client, {
    entityType: "orca_project_bot",
    entityId: existing.id,
    action: "toggle_project_im",
    detail: `${input.allowProjectIm ? "开启" : "关闭"}项目「${project.name}」专职 Bot「${existing.bot.name}」的项目群 @对话接入`,
    userId: user.id,
  });

  return { allowProjectIm: input.allowProjectIm };
}

export async function setSessionSharedProject(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  projectId: string | null,
): Promise<{ sessionId: string; sharedProjectId: string | null }> {
  await assertOrcaPluginEnabled(client);

  const session = await client.orcaSession.findUnique({
    where: { id: sessionId },
    select: { id: true, title: true, sharedProjectId: true, hostId: true, botId: true },
  });
  if (!session) throw new OrcaPluginError(404, "not_found", "会话不存在");
  {
    const ownership = await loadOwnershipScope(client, user);
    const owned = ownsSessionRow(ownership, session);
    if (!owned) {
      await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, "越权拦截：尝试共享他人 Orca 会话");
      throw new OrcaPluginError(404, "not_found", "会话不存在或无权操作");
    }
  }

  // 取消共享或改绑原关联项目时，非超管需对原项目具备管理权限
  if (session.sharedProjectId && session.sharedProjectId !== projectId) {
    await assertCanManageTargetProject(client, user, session.sharedProjectId, "orca_session", "unshare_session_from_project");
  }

  let project: { id: string; code: string; name: string } | null = null;
  if (projectId) {
    project = await assertCanManageTargetProject(client, user, projectId, "orca_session", "share_session_to_project");
  }

  await withOrcaTransaction(client, async (tx) => {
    const current = await tx.orcaSession.findUnique({
      where: { id: sessionId },
      select: { id: true, sharedProjectId: true },
    });
    if (!current) throw new OrcaPluginError(404, "not_found", "会话不存在");
    if (current.sharedProjectId !== session.sharedProjectId) {
      throw new OrcaPluginError(409, "conflict", "会话共享状态已变化，请刷新后重试");
    }

    await tx.orcaSession.update({
      where: { id: sessionId },
      data: {
        sharedProjectId: project?.id ?? null,
        sharedAt: project ? new Date() : null,
        sharedById: project ? user.id : null,
      },
    });

    await audit(tx, {
      entityType: "orca_session",
      entityId: sessionId,
      action: project ? "share_session" : "unshare_session",
      detail: project
        ? `将会话「${session.title.slice(0, 60)}」共享至项目「${project.name}」（${project.code}）`
        : `取消会话「${session.title.slice(0, 60)}」的项目共享，恢复为仅管理员私有`,
      userId: user.id,
    });
  });

  return { sessionId, sharedProjectId: project?.id ?? null };
}

// ── 会话沉淀为 OA 云文档 ──

export async function listWritableSpacesForUser(client: DbClient, user: OrcaActor): Promise<WritableSpaceOption[]> {
  const disabled = await getDisabledApps(client);
  if (disabled.has("docs") || !hasPermission(user.permissions, "docs:edit")) return [];

  const docUser = { id: user.id, permissions: [...user.permissions] };
  const spaces = await client.space.findMany({
    where: visibleSpaceWhere(docUser),
    orderBy: [{ ownerId: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
    include: { members: { select: { userId: true, role: true } } },
  });

  return spaces
    .filter((s) => spaceAccess(s, docUser).canEdit)
    .map((s) => ({
      id: s.id,
      name: s.ownerId === user.id ? "我的个人空间" : s.name,
      icon: s.icon,
      isPersonal: s.ownerId === user.id,
      visibility: s.visibility,
    }));
}

export function buildSessionExportMarkdown(detail: SessionDetailDTO): string {
  const lines: string[] = [];
  lines.push(`# ${detail.title}`);
  lines.push("");
  lines.push("> 本页面由「Orca 研发协同」会话历史一键沉淀归档，所有内容已执行敏感凭据脱敏。");
  lines.push("");
  lines.push("## 会话元信息");
  lines.push("");
  lines.push(`- **会话类型**：${SESSION_KIND_LABELS[detail.sessionKind] ?? detail.sessionKind}`);
  if (detail.hostName) lines.push(`- **主机环境**：${detail.hostName}`);
  if (detail.repoName) lines.push(`- **关联仓库**：${detail.repoName}${detail.branch ? `（分支 \`${detail.branch}\`）` : ""}`);
  if (detail.botName) lines.push(`- **专职 Bot**：${detail.botName}`);
  if (detail.agent) lines.push(`- **执行基座**：\`${detail.agent}\``);
  lines.push(`- **当前状态**：${SESSION_STATE_META[detail.state]?.label ?? detail.state}`);
  lines.push(`- **最后活跃**：${detail.lastActivityAt.replace("T", " ").slice(0, 19)}`);
  if (detail.sharedProjectName) {
    lines.push(`- **关联 OA 项目**：${detail.sharedProjectName}${detail.sharedProjectCode ? `（${detail.sharedProjectCode}）` : ""}`);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## 对话记录");
  lines.push("");

  if (detail.entries.length === 0) {
    if (detail.lastAsked) {
      lines.push("### 用户提问");
      lines.push("");
      lines.push(detail.lastAsked);
      lines.push("");
    }
    if (detail.lastSaid) {
      lines.push("### 助手回复");
      lines.push("");
      lines.push(detail.lastSaid);
      lines.push("");
    }
  } else {
    let turn = 0;
    for (const e of detail.entries) {
      if (e.kind === "tool_group") {
        const tg = e.toolGroup ?? parseToolGroupContent(e.content);
        const summary = tg?.tools?.length
          ? tg.tools.map((t) => `\`${t.name}\` ×${t.count}`).join("、")
          : `共 ${tg?.count ?? 1} 次工具调用`;
        lines.push(`> 工具执行摘要（${tg?.count ?? 1} 次）：${summary}`);
        lines.push("");
      } else {
        turn++;
        const heading = e.role === "user" ? `### #${turn} 用户` : `### #${turn} ${detail.botName ?? detail.agent ?? "Orca 助手"}`;
        lines.push(heading);
        lines.push("");
        lines.push(e.content);
        lines.push("");
      }
    }
  }

  return lines.join("\n");
}

export async function exportSessionToDoc(
  client: DbClient,
  user: OrcaActor,
  input: { sessionId: string; spaceId: string; title?: string | null },
): Promise<{ documentId: string; title: string; href: string }> {
  await assertOrcaPluginEnabled(client);
  const disabled = await getDisabledApps(client);
  if (disabled.has("docs")) throw new OrcaPluginError(403, "docs_disabled", "云文档应用已停用，无法导出");
  if (!hasPermission(user.permissions, "docs:edit")) {
    throw new OrcaPluginError(403, "forbidden", "没有云文档编辑权限（docs:edit），无法沉淀文档");
  }

  // 先按严格会话 ACL 校验并读取全部轮次（最多 300 条）
  const detail = await getSessionDetail(client, user, input.sessionId, { offset: 0, limit: 300 });
  const md = buildSessionExportMarkdown(detail);
  let docJson: unknown;
  try {
    const { json } = markdownToDoc(md);
    checkDoc(json);
    docJson = json;
  } catch {
    const paragraphs = md.split(/\n{2,}/).map((block) => ({
      type: "paragraph",
      content: block.trim() ? [{ type: "text", text: block.trim() }] : [],
    }));
    docJson = { type: "doc", content: paragraphs.length ? paragraphs : [{ type: "paragraph" }] };
  }
  const finalTitle = (input.title?.trim() || `[Orca 会话] ${detail.title}`).slice(0, 200);

  const docUser = { id: user.id, permissions: [...user.permissions] };
  const spaceCheck = await getSpaceAccess(docUser, input.spaceId, client);
  if (!spaceCheck || !spaceCheck.access.canView || !spaceCheck.access.canEdit) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_session",
      detail.id,
      `越权拦截：尝试向无编辑权限的云文档空间（spaceId: ${input.spaceId}）沉淀 Orca 会话`,
    );
    throw new OrcaPluginError(403, "forbidden", "没有在该文档空间中创建文档的权限");
  }

  let doc;
  try {
    doc = await createPage(client, docUser, {
      spaceId: input.spaceId,
      title: finalTitle,
      icon: "📄",
      content: JSON.stringify(docJson),
    });
  } catch (err) {
    if (err instanceof DocServiceError) {
      if (/权限/.test(err.message)) {
        await recordOrcaDeniedAudit(
          client,
          user,
          "orca_session",
          detail.id,
          `越权拦截：向空间（spaceId: ${input.spaceId}）沉淀 Orca 会话被拒绝（${err.message}）`,
        );
        throw new OrcaPluginError(403, "forbidden", err.message);
      }
      throw new OrcaPluginError(400, "invalid_payload", err.message);
    }
    throw err;
  }

  await audit(client, {
    entityType: "orca_session",
    entityId: detail.id,
    action: "export_doc",
    detail: `将会话「${detail.title.slice(0, 60)}」沉淀为云文档「${doc.title}」（docId: ${doc.id}）`,
    userId: user.id,
  });

  return { documentId: doc.id, title: doc.title, href: `/docs/${doc.id}` };
}

// ── 全局搜索辅助（供 /api/search 使用，插件关闭时返回空数组） ──

export async function searchOrcaForUser(
  client: DbClient,
  user: OrcaActor,
  q: string,
  limit = 5,
): Promise<{ type: string; group: string; id: string; title: string; subtitle?: string; badge?: string; href: string; icon?: string }[]> {
  if (!(await isOrcaPluginEnabled(client)) || !hasOrcaView(user)) return [];
  const hits: { type: string; group: string; id: string; title: string; subtitle?: string; badge?: string; href: string; icon?: string }[] = [];
  const scope = await loadOwnershipScope(client, user);
  const ownedHostIds = [...scope.ownedHostIds];
  const textMatch: Prisma.OrcaSessionWhereInput = { OR: [{ title: { contains: q } }, { lastAsked: { contains: q } }, { lastSaid: { contains: q } }] };

  // 私有资产严格按个人归属：仓库只看自己接入的主机；会话只看自有主机 ∪ 可用 Bot（所有者 / 被授权人）。超管、orca:admin 同样适用
  const privateOr = privateSessionOr(scope);
  const [repos, ownSessions] = await Promise.all([
    ownedHostIds.length
      ? client.orcaRepo.findMany({
          where: { hostId: { in: ownedHostIds }, OR: [{ displayName: { contains: q } }, { currentBranch: { contains: q } }] },
          select: { id: true, displayName: true, currentBranch: true, host: { select: { name: true } } },
          take: limit,
        })
      : [],
    privateOr.length
      ? client.orcaSession.findMany({
          where: { AND: [{ OR: privateOr }, textMatch] },
          select: { id: true, botId: true, title: true, lastAsked: true, lastSaid: true, bot: { select: { name: true } }, host: { select: { name: true } }, sharedProjectId: true },
          orderBy: { lastActivityAt: "desc" },
          take: limit,
        })
      : [],
  ]);
  for (const r of repos) {
    hits.push({
      type: "orca_repo",
      group: "Orca 研发",
      id: r.id,
      title: r.displayName,
      subtitle: [r.host.name, r.currentBranch].filter(Boolean).join(" · "),
      badge: "仓库",
      href: `/orca?tab=projects&q=${encodeURIComponent(r.displayName)}`,
    });
  }
  const ownHiddenBots = await loadHiddenBotIdentities(client, user, { botIds: ownSessions.map((s) => s.botId) });
  const ownHiddenById = new Map(ownHiddenBots.map((h) => [h.botId, h]));
  const ownNeedle = q.toLowerCase();
  for (const s of ownSessions) {
    const botId = visibleBotId(scope, s.botId);
    const hidden = s.botId ? ownHiddenById.get(s.botId) : undefined;
    let title = s.title;
    if (hidden) {
      const clean = (v: string | null) => redactBotIdentityText(v ?? "", [hidden], { strict: true });
      title = clean(s.title);
      if (![title, clean(s.lastAsked), clean(s.lastSaid)].some((v) => v.toLowerCase().includes(ownNeedle))) continue;
    }
    hits.push({
      type: "orca_session",
      group: "Orca 研发",
      id: s.id,
      title,
      subtitle: [visibleBotName(scope, s.botId, s.bot?.name) ?? s.host.name, s.sharedProjectId ? "已共享" : "私有"].join(" · "),
      badge: "会话",
      href: botId ? orcaBotChatHref(botId, { session: s.id }) : `/orca?tab=overview&session=${s.id}`,
    });
  }

  // 经项目共享可见的会话（需 PMS 已启用且具备 pms:view；绝不暴露未共享会话、原始仓库池或 localPath）。
  // 会话所属 Bot 对查看者不可见时：标题 / 摘要先按该 Bot 脱敏，再用脱敏后的文本判断是否命中——拿私有 Bot 名搜不到它
  if (hasPmsView(user) && (await isPmsAppEnabled(client))) {
    const pScope = await projectScopeWhere(client, user);
    const visibleProjects = await client.project.findMany({ where: pScope, select: { id: true } });
    const ids = visibleProjects.map((p) => p.id);
    const seen = new Set(ownSessions.map((s) => s.id));
    if (ids.length) {
      const sessions = await client.orcaSession.findMany({
        where: { AND: [{ sharedProjectId: { in: ids } }, { id: { notIn: [...seen] } }, textMatch] },
        select: { id: true, botId: true, title: true, lastAsked: true, lastSaid: true, sharedProjectId: true, sharedProject: { select: { name: true, code: true } } },
        orderBy: { lastActivityAt: "desc" },
        take: limit * 10,
      });
      const hidden = await loadHiddenBotIdentities(client, user, { botIds: sessions.map((s) => s.botId) });
      const hiddenById = new Map(hidden.map((h) => [h.botId, h]));
      const needle = q.toLowerCase();
      let shared = 0;
      for (const s of sessions) {
        if (shared >= limit) break;
        const bot = s.botId ? hiddenById.get(s.botId) : undefined;
        let title = s.title;
        if (bot) {
          const clean = (v: string | null) => redactBotIdentityText(v ?? "", [bot], { strict: true });
          title = clean(s.title);
          if (![title, clean(s.lastAsked), clean(s.lastSaid)].some((v) => v.toLowerCase().includes(needle))) continue;
        }
        shared++;
        hits.push({
          type: "orca_session",
          group: "Orca 研发",
          id: s.id,
          title,
          subtitle: s.sharedProject?.name ?? "共享研发会话",
          badge: s.sharedProject?.code ?? "会话",
          href: `/pms/projects/${s.sharedProjectId}?view=orca&session=${s.id}`,
        });
      }
    }
  }

  return hits;
}
