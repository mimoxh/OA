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
import { withOrcaTransaction, withOrcaWriteTransaction } from "./v3/tx";
import { arr, itemStatusKey } from "./v3/view-helpers";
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
  assertOrcaAdmin,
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
import { canSeeOaProject, resolveV3Access, RESTRICTED_OA_PROJECT } from "./v3/access";
import { encryptWakeWebhookUrl, maskEncryptedWakeWebhook } from "./commands";
import { WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";
import { isHardClosedChatState, normalizeChatState } from "@/lib/orca/v3/chat-state";

// ── 管理端查询（严格仅 orca:admin） ──

export async function listBridgeNodesAndHosts(
  client: DbClient,
  user: OrcaActor,
): Promise<{ nodes: BridgeNodeDTO[]; hosts: HostDTO[] }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "list_nodes_and_hosts");

  const [nodes, hosts] = await Promise.all([
    client.orcaBridgeNode.findMany({
      orderBy: [{ createdAt: "desc" }],
      include: {
        hosts: { select: { id: true, online: true } },
      },
    }),
    client.orcaHost.findMany({
      orderBy: [{ online: "desc" }, { lastSeenAt: "desc" }],
      include: {
        node: { select: { id: true, name: true } },
        _count: { select: { repos: true, bots: true, sessions: true } },
      },
    }),
  ]);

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
      botCount: h._count.bots,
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
  await assertOrcaAdmin(client, user, "list_raw_repos");
  const oaAccess = await resolveV3Access(client, user);

  const q = filters.q?.trim();
  const where: Prisma.OrcaRepoWhereInput = {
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
  await assertOrcaAdmin(client, user, "list_raw_bots");
  const oaAccess = await resolveV3Access(client, user);

  const rows = await client.orcaBot.findMany({
    where: {
      ...(filters.hostId ? { hostId: filters.hostId } : {}),
      ...(filters.roleTag ? { roleTag: filters.roleTag } : {}),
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

  return rows.map((b) => ({
    ...projectBotForMember(b),
    botKey: b.botKey,
    orcaBotId: b.orcaBotId,
    chatCount: b.chatCount,
    activeItems: parseBotItemsJson(b.activeItemsJson),
    mountedProjects: b.projectBots.map((pb, index) => ({
      ...(canSeeOaProject(oaAccess, pb.project.id)
        ? { projectId: pb.project.id, projectCode: pb.project.code, projectName: pb.project.name }
        : { projectId: `restricted:${index}`, projectCode: "", projectName: RESTRICTED_OA_PROJECT.name }),
      isPrimary: pb.isPrimary,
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
  const logicalProjects = refIds.length ? await client.orcaProject.findMany({
    where: { id: { in: refIds } },
    include: { hostSetups: { where: { removedAt: null }, include: { instance: true } } },
  }) : [];
  const lpInstanceNodeIds = logicalProjects.flatMap((lp) => lp.hostSetups.map((st) => st.instance.nodeId).filter((x): x is string => !!x));
  const lpNodes = lpInstanceNodeIds.length ? await client.orcaBridgeNode.findMany({ where: { id: { in: lpInstanceNodeIds } } }) : [];
  const lpNodeById = new Map(lpNodes.map((n) => [n.id, n]));
  const lpById = new Map(logicalProjects.map((lp) => [lp.id, lp]));

  const isAdminViewer = hasOrcaAdmin(user);
  const cards = projects.map((p) => {
    let latest: Date | null = null;
    const repos = p.orcaBindings.map((b) => {
      if (!latest || b.repo.lastSyncedAt > latest) latest = b.repo.lastSyncedAt;
      const remotes = parseRemotesJson(b.repo.remotesJson);
      const primaryRemote = remotes.find((r) => r.name === "origin") ?? remotes[0] ?? null;
      return {
        id: b.repo.id,
        displayName: b.repo.displayName,
        hostName: b.repo.host.name,
        hostOnline: b.repo.host.online,
        currentBranch: b.repo.currentBranch,
        // 成员侧只展示平台标识（GitHub / 内网 Git），绝不渲染内网主机名 / IP
        hostLabel: primaryRemote ? (isAdminViewer ? remoteHostLabel(primaryRemote) : memberRemoteHostLabel(remoteHostLabel(primaryRemote))) : null,
        isPrimary: b.isPrimary,
      };
    });
    const logical = p.orcaBindings.flatMap((b) => {
      if (!b.orcaProjectRefId) return [];
      const lp = lpById.get(b.orcaProjectRefId);
      if (!lp) return [];
      const primarySetup = lp.hostSetups[0] ?? null;
      const remoteKeys = arr(lp.remoteKeysJson).map(String);
      return [{
        displayName: lp.displayName,
        // 原始 remoteKeysJson 含内网 IP：成员侧改为脱敏后的平台标识 / 仓库简称
        remoteSummary: remoteKeys.length ? (isAdminViewer ? remoteKeys.join(" + ") : [...new Set(remoteKeys.map((k) => memberRemoteKeyLabel(k)).filter((x): x is string => !!x))].join(" + ")) : null,
        branch: primarySetup?.currentBranch ?? primarySetup?.defaultBranch ?? null,
        hosts: lp.hostSetups.map((st) => {
          const node = st.instance.nodeId ? lpNodeById.get(st.instance.nodeId) ?? null : null;
          const online = isInstanceOnline(st.instance, node);
          return { instanceName: st.instance.name, online, ready: online && st.dirExists !== false };
        }),
      }];
    });
    return {
      projectId: p.id,
      code: p.code,
      name: p.name,
      icon: p.icon,
      color: p.color,
      status: p.status,
      repos,
      logical,
      bots: p.orcaBots.map((pb) => ({
        id: pb.bot.id,
        name: pb.bot.name,
        roleTag: normalizeBotRoleTag(pb.bot.roleTag),
        isPrimary: pb.isPrimary,
        specialty: pb.bot.specialty,
      })),
      sharedSessionCount: p._count.orcaSessions,
      lastSyncedAt: latest ? (latest as Date).toISOString() : null,
    };
  });
  // 纵深防御：非 orca:admin 的整份 DTO 再过一遍内网 host / IP 净化
  return isAdminViewer ? cards : stripInternalHostsDeep(cards);
}

// ── 会话列表与详情（严格隐私隔离） ──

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
}): SessionSummaryDTO {
  return {
    id: s.id,
    sessionKey: s.sessionKey,
    orcaSessionId: s.orcaSessionId,
    sessionKind: s.sessionKind,
    hostId: s.hostId,
    hostName: s.host.name,
    botId: s.botId,
    botName: s.bot?.name ?? null,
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
  await assertOrcaView(client, user, "list_sessions");

  const isAdmin = hasOrcaAdmin(user);
  const andClauses: Prisma.OrcaSessionWhereInput[] = [];

  if (!isAdmin) {
    // 非管理员严禁查询私有会话
    if (filters.scope === "private") {
      await recordOrcaDeniedAudit(client, user, "orca_session", "private", "非管理员尝试筛选未共享的私人 Orca 会话");
      throw new OrcaPluginError(403, "forbidden", "未共享的 Orca 私人会话仅对管理员可见");
    }
    const pmsReady = hasPmsView(user) && (await isPmsAppEnabled(client));
    if (filters.projectId) {
      if (!pmsReady || !(await canViewProject(user, filters.projectId, client))) {
        await recordOrcaDeniedAudit(client, user, "orca_session", filters.projectId, "越权拦截：无权访问该项目的 Orca 共享会话");
        throw new OrcaPluginError(403, "forbidden", "没有访问该项目关联会话的权限");
      }
      andClauses.push({ sharedProjectId: filters.projectId });
    } else {
      if (!pmsReady) return { items: [], total: 0 };
      const pScope = await projectScopeWhere(client, user);
      const visibleProjects = await client.project.findMany({ where: pScope, select: { id: true } });
      const ids = visibleProjects.map((p) => p.id);
      if (ids.length === 0) return { items: [], total: 0 };
      andClauses.push({ sharedProjectId: { in: ids } });
    }
  } else {
    if (filters.scope === "shared") andClauses.push({ sharedProjectId: { not: null } });
    if (filters.scope === "private") andClauses.push({ sharedProjectId: null });
    if (filters.projectId) andClauses.push({ sharedProjectId: filters.projectId });
  }

  if (filters.botId) andClauses.push({ botId: filters.botId });
  if (filters.repoId) andClauses.push({ repoId: filters.repoId });
  if (filters.hostId) andClauses.push({ hostId: filters.hostId });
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

  return { items: rows.map(mapSessionSummary), total };
}

export async function getSessionDetail(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<SessionDetailDTO> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, `session:${sessionId}`);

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

  const isAdmin = hasOrcaAdmin(user);
  if (!isAdmin) {
    if (!s.sharedProjectId) {
      await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, "越权拦截：非管理员尝试读取未共享私人会话");
      throw new OrcaPluginError(403, "forbidden", "该会话为未共享的私人会话，仅管理员可见");
    }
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
  if (isAdmin && s.botId) {
    const botRow = await client.orcaBot.findUnique({ where: { id: s.botId }, select: { id: true, name: true } });
    if (botRow) breadcrumb.push({ type: "bot", label: botRow.name, href: `/orca?tab=bots&bot=${botRow.id}` });
  }
  if (s.dispatchId) {
    const itemLink = await client.orcaBotItemLink.findFirst({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: s.dispatchId }, include: { item: { select: { botId: true, uid: true, number: true } } } });
    if (itemLink && isAdmin) breadcrumb.push({ type: "item", label: `Item #${itemLink.item.number ?? itemLink.item.uid}`, href: `/orca?tab=bots&bot=${itemLink.item.botId}&item=${encodeURIComponent(itemLink.item.uid)}` });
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
      const setup = await client.orcaHostSetup.findUnique({ where: { id: s.hostSetupId }, select: { projectId: true } });
      orcaProjectId = setup?.projectId ?? null;
    }
    if (orcaProjectId) {
      const lp = await client.orcaProject.findUnique({ where: { id: orcaProjectId }, select: { id: true, displayName: true, customName: true } });
      if (lp) {
        const bRows = await client.projectOrcaBinding.findMany({
          where: { orcaProjectRefId: lp.id },
          include: { project: { select: { id: true, code: true, name: true } } },
          orderBy: { createdAt: "asc" },
        });
        sessionProject = {
          orcaProjectId: lp.id,
          displayName: sanitizeOrcaText(lp.customName || lp.displayName),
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

  return {
    ...mapSessionSummary(s),
    ...(sharedVisible ? {} : { sharedProjectId: null, sharedProjectName: RESTRICTED_OA_PROJECT.name, sharedProjectCode: null, sharedProjectRestricted: true }),
    entries: mappedEntries,
    totalEntries,
    hasMore: offset + mappedEntries.length < totalEntries,
    hasGap: s.isPartialTail === true,
    breadcrumb,
    outbox,
    canReply: isAdmin && !isHardClosedChatState(s.state),
    hostOnline,
    pendingCommand: pendingCmd
      ? { id: pendingCmd.id, status: pendingCmd.status, statusText: pendingStatusText, createdAt: pendingCmd.createdAt.toISOString() }
      : null,
    items: sessionItems,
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
    return { enabled: false, showTab: false, canManage: false, isAdmin: false, bindings: [], bots: [], sharedSessions: [] };
  }
  if (!hasOrcaView(user) || !hasPmsView(user) || !(await isPmsAppEnabled(client)) || !(await canViewProject(user, projectId, client))) {
    return { enabled: true, showTab: false, canManage: false, isAdmin: false, bindings: [], bots: [], sharedSessions: [] };
  }

  const isAdmin = hasOrcaAdmin(user);
  const canManage = isAdmin && (isOrcaSuperAdmin(user) || (await canManageProject(user, projectId, client)));

  const [bindings, bots, sharedSessions] = await Promise.all([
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

  const showTab = bindings.length > 0 || canManage;

  let availableBots: ProjectOrcaSummaryDTO["availableBots"];
  if (canManage && isAdmin) {
    const allBots = await client.orcaBot.findMany({
      orderBy: [{ name: "asc" }],
      select: { id: true, name: true, roleTag: true, specialty: true, agent: true, host: { select: { name: true } } },
    });
    availableBots = allBots.map((b) => ({
      id: b.id,
      name: b.name,
      hostName: b.host.name,
      roleTag: normalizeBotRoleTag(b.roleTag),
      specialty: b.specialty,
      agent: b.agent,
    }));
  }

  // v3 逻辑项目绑定候选（canManage && isAdmin）：id/displayName/remoteSummary/setups（零路径）
  let availableLogicalProjects: ProjectOrcaSummaryDTO["availableLogicalProjects"];
  if (canManage && isAdmin) {
    const rows = await client.orcaProject.findMany({
      where: { hostSetups: { some: { removedAt: null } } },
      orderBy: [{ displayName: "asc" }],
      include: { hostSetups: { where: { removedAt: null }, include: { instance: { select: { name: true } } } } },
    });
    availableLogicalProjects = rows.map((lp) => ({
      id: lp.id,
      displayName: lp.displayName,
      remoteSummary: arr(lp.remoteKeysJson).map(String).filter(Boolean).join(" + ") || null,
      setups: lp.hostSetups.map((st) => ({ id: st.id, instanceName: st.instance.name, ready: st.dirExists !== false })),
    }));
  }

  // E10：逻辑项目投影（admin/member 同一 builder 两种投影；member 无 localPath/端口/来源链接）
  const logicalProjects: NonNullable<ProjectOrcaSummaryDTO["logicalProjects"]> = [];
  {
    const { buildLogicalProjectDetail } = await import("@/lib/orca/v3/projects-view");
    const refIds = bindings.map((b) => b.orcaProjectRefId).filter((x): x is string => !!x);
    for (const refId of [...new Set(refIds)]) {
      const detail = await buildLogicalProjectDetail(client, refId, { admin: isAdmin });
      if (!detail) continue;
      const binding = bindings.find((b) => b.orcaProjectRefId === refId);
      logicalProjects.push({
        orcaProjectId: detail.id,
        displayName: detail.displayName,
        category: detail.category,
        remote: detail.remote,
        checkouts: detail.setups.map((st) => ({
          setupId: st.id,
          instanceName: st.instanceName,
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
          ...(isAdmin && "localPath" in st ? { localPath: (st as { localPath?: string | null }).localPath ?? null } : {}),
        })),
        worktrees: detail.setups.flatMap((st) => st.worktrees.filter((w) => !w.isArchived).map((w) => ({
          workspaceKey: w.workspaceKey,
          name: w.name,
          branch: w.branch,
          headShort: w.headShort,
          isMain: w.isMain,
          parentWorkspaceKey: w.parentWorkspaceKey,
          status: w.status ?? "",
          localOnly: w.localOnly,
          lastActivityAt: (w as { lastActivityAt?: string | null }).lastActivityAt ?? null,
          agents: w.agents.map((a) => ({ agent: a.agent, state: a.state, tool: isAdmin ? a.tool : null, lastSaid: isAdmin ? a.lastSaid : null })),
        }))),
        policy: binding ? {
          bindingId: binding.id,
          defaultHostSetupId: binding.defaultHostSetupId ?? null,
          hostPolicy: binding.hostPolicy ?? null,
          pushRemoteName: binding.pushRemoteName ?? null,
          targetBranch: binding.targetBranch ?? null,
          defaultWorkMode: binding.defaultWorkMode ?? null,
          leadBotId: binding.leadBotId ?? null,
          enableQaReview: binding.enableQaReview,
          qaAgent: binding.qaAgent ?? null,
          qaModel: binding.qaModel ?? null,
          autoPostMergeBotId: binding.autoPostMergeBotId ?? null,
        } : null,
      });
    }
  }

  const summary: ProjectOrcaSummaryDTO = {
    enabled: true,
    showTab,
    canManage,
    isAdmin,
    logicalProjects,
    bindings: bindings.map((b) => {
      const safe = projectRepoForMember(b.repo);
      return {
        id: b.id,
        isPrimary: b.isPrimary,
        orcaProjectRefId: b.orcaProjectRefId ?? null,
        targetBranch: b.targetBranch,
        enableQaReview: b.enableQaReview,
        triggerStatus: b.triggerStatus,
        defaultExecutionMode: normalizeExecutionMode(b.defaultExecutionMode),
        autoPostMergeBotId: b.autoPostMergeBotId,
        syncDualRemotes: b.syncDualRemotes,
        ...(isAdmin
          ? {
              hasWakeWebhook: Boolean(b.wakeWebhookUrlEncrypted),
              wakeWebhookMasked: maskEncryptedWakeWebhook(b.wakeWebhookUrlEncrypted),
            }
          : {}),
        // 安全红线：仅 orca:admin 携带 localPath；普通项目成员完全不返回该字段
        repo: isAdmin ? { ...safe, remotes: parseRemotesJson(b.repo.remotesJson), localPath: b.repo.localPath } : safe,
      };
    }),
    bots: bots.map((pb) => ({
      id: pb.id,
      isPrimary: pb.isPrimary,
      allowProjectIm: pb.allowProjectIm,
      // 始终走安全投影：项目成员绝不接触 activeItems / chatCount
      bot: projectBotForMember(pb.bot),
    })),
    sharedSessions: sharedSessions.map(mapSessionSummary),
    ...(availableBots ? { availableBots } : {}),
    ...(availableLogicalProjects ? { availableLogicalProjects } : {}),
  };
  // 项目概览面向非 orca:admin 时不输出任何内网 host / IP / 内网仓库 URL
  return isAdmin ? summary : stripInternalHostsDeep(summary);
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
  await assertOrcaAdmin(client, user, "sync_repo_to_new_project");
  await assertCanSyncCreateProject(client, user);

  const parsed = syncNewProjectSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
  }
  const v = parsed.data;

  const repo = await client.orcaRepo.findUnique({
    where: { id: v.repoId },
    include: { host: { select: { name: true } } },
  });
  if (!repo) throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在");

  const uniqueBotIds = [...new Set(v.botIds)];
  const bots = uniqueBotIds.length
    ? await client.orcaBot.findMany({ where: { id: { in: uniqueBotIds } }, select: { id: true, name: true } })
    : [];
  if (bots.length !== uniqueBotIds.length) throw new OrcaPluginError(400, "invalid_bot", "所选 Orca 专职 Bot 中包含不存在的记录");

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

async function assertCanManageTargetProject(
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
  await assertOrcaAdmin(client, user, "bind_repo_to_project");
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
  const repo = await client.orcaRepo.findUnique({
    where: { id: repoId },
    select: { id: true, displayName: true, defaultBranch: true, currentBranch: true },
  });
  if (!repo) throw new OrcaPluginError(404, "not_found", "Orca 仓库不存在");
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
      const owned = await tx.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId }, select: { projectId: true, legacyRepoId: true } });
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
  await assertOrcaAdmin(client, user, `unbind_repo:${projectId}:${repoId}`);
  await assertCanManageTargetProject(client, user, projectId, "orca_binding", "unbind_repo_from_project");
  const row = await client.projectOrcaBinding.findUnique({
    where: { projectId_repoId: { projectId, repoId } },
    include: { project: { select: { name: true, code: true } }, repo: { select: { displayName: true } } },
  });
  if (!row) return;
  await client.$transaction(async (tx) => {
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
  await assertOrcaAdmin(client, user, `update_bot_role:${botId}`);
  if (!(BOT_ROLE_TAGS as readonly string[]).includes(roleTag)) {
    throw new OrcaPluginError(400, "invalid_role_tag", "不支持的 Bot 角色分类");
  }
  const bot = await client.orcaBot.findUnique({ where: { id: botId } });
  if (!bot) throw new OrcaPluginError(404, "not_found", "Orca Bot 不存在");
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
  await assertOrcaAdmin(client, user, `set_project_bots:${rawInput.projectId}`);
  const parsed = setProjectBotsSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "参数不正确");
  const { projectId } = parsed.data;
  const botIds = [...new Set(parsed.data.botIds)];
  const primaryBotId = parsed.data.primaryBotId && botIds.includes(parsed.data.primaryBotId) ? parsed.data.primaryBotId : (botIds[0] ?? null);

  const project = await assertCanManageTargetProject(client, user, projectId, "orca_project_bot", "set_project_bots");

  const bots = botIds.length ? await client.orcaBot.findMany({ where: { id: { in: botIds } }, select: { id: true, name: true } }) : [];
  if (bots.length !== botIds.length) throw new OrcaPluginError(400, "invalid_bot", "所选 Bot 包含不存在的记录");

  await withOrcaTransaction(client, async (tx) => {
    await tx.projectOrcaBot.deleteMany({ where: { projectId, botId: { notIn: botIds } } });
    for (const botId of botIds) {
      await tx.projectOrcaBot.upsert({
        where: { projectId_botId: { projectId, botId } },
        create: { projectId, botId, isPrimary: botId === primaryBotId, allowProjectIm: false, createdById: user.id },
        update: { isPrimary: botId === primaryBotId },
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
  await assertOrcaAdmin(client, user, `update_binding_policy:${rawInput.projectId}`);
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

  if (v.autoPostMergeBotId) {
    const mounted = await client.projectOrcaBot.findUnique({
      where: { projectId_botId: { projectId: v.projectId, botId: v.autoPostMergeBotId } },
      select: { id: true },
    });
    if (!mounted) {
      throw new OrcaPluginError(400, "bot_not_mounted", "合并后自动接力 Bot 必须先装配到本项目");
    }
  }

  // E10：defaultHostSetupId 必须属于该绑定逻辑项目；BOT_LED 必须配置 coordinator lead Bot
  if (v.defaultHostSetupId) {
    const setup = await client.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId }, select: { projectId: true, removedAt: true } });
    if (!setup || setup.removedAt) throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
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
    const leadId = v.leadBotId !== undefined ? v.leadBotId : existing.leadBotId;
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
      const owned = await tx.orcaHostSetup.findUnique({ where: { id: effectiveDefaultSetupId }, select: { projectId: true } });
      if (!owned || owned.projectId !== current.orcaProjectRefId) {
        throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
      }
    }
    if (effectiveDefaultSetupId && (defaultChanges || switchesToPinned)) {
      await assertBindableHostSetup(tx, effectiveDefaultSetupId, { pinned: effectivePolicy === "PINNED" });
    } else if (v.defaultHostSetupId) {
      // 既有值未变更且未新切 PINNED：只要求检出行仍存在（节点已撤销时沿用旧值的其他策略修改仍可用）
      const stillThere = await tx.orcaHostSetup.findUnique({ where: { id: v.defaultHostSetupId }, select: { id: true } });
      if (!stillThere) throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
    }
    // 未上提的旧绑定（orcaProjectRefId 为空）新设/变更默认检出或新切 PINNED：
    // 以仓库检出当前归属的逻辑项目为准，跨逻辑项目一律拒绝；一致时同步上提引用，
    // 保证保存成功后派单解析必然命中该检出（绝不保存成功却 409 pinned_setup_not_ready）
    let liftedRefId: string | null = null;
    if (effectiveDefaultSetupId && !current.orcaProjectRefId && (defaultChanges || switchesToPinned)) {
      const chosen = await tx.orcaHostSetup.findUnique({ where: { id: effectiveDefaultSetupId }, select: { projectId: true, legacyRepoId: true } });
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
        ...(v.autoPostMergeBotId !== undefined ? { autoPostMergeBotId: v.autoPostMergeBotId || null } : {}),
        ...(v.syncDualRemotes !== undefined ? { syncDualRemotes: v.syncDualRemotes } : {}),
        ...(nextWebhookEncrypted !== undefined ? { wakeWebhookUrlEncrypted: nextWebhookEncrypted } : {}),
        ...(v.defaultHostSetupId !== undefined ? { defaultHostSetupId: v.defaultHostSetupId || null } : {}),
        ...(liftedRefId ? { orcaProjectRefId: liftedRefId } : {}),
        ...(v.hostPolicy !== undefined ? { hostPolicy: v.hostPolicy } : {}),
        ...(v.defaultWorkMode !== undefined ? { defaultWorkMode: v.defaultWorkMode } : {}),
        ...(v.leadBotId !== undefined ? { leadBotId: v.leadBotId || null } : {}),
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
  await assertOrcaAdmin(client, user, `set_project_bot_im:${input.projectId}:${input.botId}`);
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
  await assertOrcaAdmin(client, user, `share_session:${sessionId}`);

  const session = await client.orcaSession.findUnique({
    where: { id: sessionId },
    select: { id: true, title: true, sharedProjectId: true },
  });
  if (!session) throw new OrcaPluginError(404, "not_found", "会话不存在");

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
  lines.push(`- **主机环境**：${detail.hostName}`);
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
  const isAdmin = hasOrcaAdmin(user);
  const hits: { type: string; group: string; id: string; title: string; subtitle?: string; badge?: string; href: string; icon?: string }[] = [];

  if (isAdmin) {
    const [repos, sessions] = await Promise.all([
      client.orcaRepo.findMany({
        where: { OR: [{ displayName: { contains: q } }, { currentBranch: { contains: q } }] },
        select: { id: true, displayName: true, currentBranch: true, host: { select: { name: true } } },
        take: limit,
      }),
      client.orcaSession.findMany({
        where: { OR: [{ title: { contains: q } }, { lastAsked: { contains: q } }, { lastSaid: { contains: q } }] },
        select: { id: true, botId: true, title: true, bot: { select: { name: true } }, host: { select: { name: true } }, sharedProjectId: true },
        orderBy: { lastActivityAt: "desc" },
        take: limit,
      }),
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
    for (const s of sessions) {
      hits.push({
        type: "orca_session",
        group: "Orca 研发",
        id: s.id,
        title: s.title,
        subtitle: [s.bot?.name ?? s.host.name, s.sharedProjectId ? "已共享" : "私有"].join(" · "),
        badge: "会话",
        href: s.botId ? `/orca?tab=bots&bot=${s.botId}&session=${s.id}` : `/orca?tab=bots&session=${s.id}`,
      });
    }
  } else {
    // 非管理员只能搜到已共享给本人可见项目的会话（需 PMS 已启用且具备 pms:view；绝不暴露未共享会话、原始仓库池或 localPath）
    if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) return [];
    const pScope = await projectScopeWhere(client, user);
    const visibleProjects = await client.project.findMany({ where: pScope, select: { id: true } });
    const ids = visibleProjects.map((p) => p.id);
    if (ids.length) {
      const sessions = await client.orcaSession.findMany({
        where: {
          sharedProjectId: { in: ids },
          OR: [{ title: { contains: q } }, { lastAsked: { contains: q } }, { lastSaid: { contains: q } }],
        },
        select: { id: true, title: true, sharedProjectId: true, sharedProject: { select: { name: true, code: true } } },
        orderBy: { lastActivityAt: "desc" },
        take: limit,
      });
      for (const s of sessions) {
        hits.push({
          type: "orca_session",
          group: "Orca 研发",
          id: s.id,
          title: s.title,
          subtitle: s.sharedProject?.name ?? "共享研发会话",
          badge: s.sharedProject?.code ?? "会话",
          href: `/pms/projects/${s.sharedProjectId}?view=orca&session=${s.id}`,
        });
      }
    }
  }

  return hits;
}
