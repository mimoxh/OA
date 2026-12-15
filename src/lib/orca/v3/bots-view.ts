import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, type OrcaActor } from "@/lib/orca/guard";
import { accessibleBotWhere, assertOrcaBotCapability } from "@/lib/orca/ownership";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "@/lib/orca/visible-bot-shared";
import { loadFailClosedHiddenWorkerDispatchIds, loadOpaqueGroupKeys, loadStaleInstanceIds } from "@/lib/orca/v3/session-link";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { canSeeOaProject, cleanRequired, cleanText, resolveV3Access, RESTRICTED_OA_PROJECT, stripJsonHostPaths, stripMemberSensitive } from "@/lib/orca/v3/access";
import { stripInternalHostsDeep } from "@/lib/orca/remotes";
import { loadBotItemReplyStates } from "@/lib/orca/v3/bot-item-store";
import { normalizeChatState, normalizePageLimit, partitionBotSessions } from "@/lib/orca/v3/chats-view";
import { opaqueGroupKey } from "@/lib/orca/v3/session-derive";
import { decisionToLegacyQuestions, normalizeDecision } from "@/lib/orca/v3/decision";
import { arr, isClosedItemStatus, itemStatusKey } from "@/lib/orca/v3/view-helpers";
import { isWorkerItemLinkKind, orcaBotChatHref } from "@/lib/orca/v3/ui-shared";
import { viewerPrimaryBotIds } from "@/lib/orca/project-bot-members-shared";

/**
 * Bot 依赖探测结果。Bridge 找不到 Bot 目录时上报 null（未知），与「探测到但文件不存在」的 false 严格区分；
 * 单个字段缺失 / 非布尔同样视为未知（null），前端显示「未探测」而不是 ✗。
 */
export function parseBotDependencies(raw: string | null | undefined): { soul: boolean | null; memory: boolean | null; skills: boolean | null } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const tri = (x: unknown) => (typeof x === "boolean" ? x : null);
    return { soul: tri(v.soul), memory: tri(v.memory), skills: tri(v.skills) };
  } catch {
    return null;
  }
}

/** 两个 loader 的返回类型靠推断，用 satisfies 钉住身份字段必须来自可见性判定 */
type BotIdentityDTO = { id: VisibleBotId; name: VisibleBotName };

async function onlineCtx(client: DbClient, instanceIds: string[]) {
  const instances = await client.orcaInstance.findMany({ where: { id: { in: instanceIds } } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const now = new Date();
  return {
    instanceById: new Map(instances.map((i) => [i.id, i])),
    online: new Map(instances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)])),
  };
}

export async function listV3Bots(client: DbClient, user: OrcaActor, filters: { hostId?: string; roleTag?: string } = {}) {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const allRows = await client.orcaBot.findMany({
    where: { AND: [accessibleBotWhere(user.id), filters.hostId ? { hostId: filters.hostId } : {}, filters.roleTag ? { roleTag: filters.roleTag } : {}] },
    include: { host: { select: { name: true, online: true, node: { select: { createdById: true } } } }, projectBots: { include: { project: { select: { id: true, code: true, name: true } } } }, grants: { select: { granteeUserId: true } }, virtualUser: { select: { userId: true } } },
    orderBy: { name: "asc" },
  });
  // 所有者显示名（被授权人界面展示「由谁接入」）
  const ownerIds = [...new Set(allRows.map((b) => b.ownerUserId).filter((x): x is string => !!x))];
  const ownerRows = ownerIds.length ? await client.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } }) : [];
  const ownerNameById = new Map(ownerRows.map((u) => [u.id, u.name]));
  const instanceIds = allRows.map((b) => b.instanceId).filter((x): x is string => !!x);
  const { instanceById, online } = await onlineCtx(client, instanceIds);
  const rows = allRows.filter((b) => b.instanceId && instanceById.get(b.instanceId)?.authority === "bridge");
  const byKey = new Map<string, (typeof rows)[number]>();
  for (const b of rows) if (!byKey.has(b.botKey) || (b.instanceId && !byKey.get(b.botKey)?.instanceId)) byKey.set(b.botKey, b);
  const keys = [...byKey.values()];

  const botIds = keys.map((b) => b.id);
  const rawPeerLinks = await client.orcaPeerLink.findMany({ where: { fromInstanceId: { in: instanceIds }, reachable: true, peerInstanceId: { not: null } }, include: { peerInstance: { select: { id: true, name: true } } } });
  const rawPeerInstanceIds = [...new Set(rawPeerLinks.map((l) => l.peerInstanceId).filter((x): x is string => !!x))];
  const stalePeerInstanceIds = await loadStaleInstanceIds(client, rawPeerInstanceIds);
  const peerLinks = rawPeerLinks.filter((l) => !l.peerInstanceId || !stalePeerInstanceIds.has(l.peerInstanceId));
  const peersByFrom = new Map<string, typeof peerLinks>();
  for (const l of peerLinks) {
    const list = peersByFrom.get(l.fromInstanceId) ?? [];
    list.push(l);
    peersByFrom.set(l.fromInstanceId, list);
  }
  const peerInstanceIds = [...new Set(peerLinks.map((l) => l.peerInstanceId).filter((x): x is string => !!x))];
  const { online: onlinePeers } = await onlineCtx(client, peerInstanceIds);
  const itemCounts = await client.orcaBotItem.groupBy({ by: ["botId", "status"], where: { botId: { in: botIds } }, _count: { _all: true } });
  const countsByBot = new Map<string, Record<string, number>>();
  for (const g of itemCounts) {
    const rec = countsByBot.get(g.botId) ?? {};
    rec[itemStatusKey(g.status)] = (rec[itemStatusKey(g.status)] ?? 0) + g._count._all;
    countsByBot.set(g.botId, rec);
  }
  const homeWts = await client.orcaWorktree.findMany({ where: { instanceId: { in: instanceIds }, botOrcaId: { in: [...new Set(keys.flatMap((b) => [b.orcaBotId, b.name]))] }, removedAt: null }, select: { instanceId: true, botOrcaId: true } });
  const homeWtSet = new Set(homeWts.map((w) => `${w.instanceId}|${w.botOrcaId}`));
  const homeChatCounts = await client.orcaSession.groupBy({ by: ["botId"], where: { botId: { in: botIds }, isHomeChat: true }, _count: { _all: true } });
  const homeChatSet = new Set(homeChatCounts.map((x) => x.botId));
  const mountedProjectIds = [...new Set(keys.flatMap((b) => b.projectBots.map((pb) => pb.project.id)))];
  const allMounts = mountedProjectIds.length
    ? await client.projectOrcaBot.findMany({
        where: { projectId: { in: mountedProjectIds } },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: { projectId: true, botId: true },
      })
    : [];
  const primaryByProjectBot = new Map<string, boolean>();
  for (const projectId of mountedProjectIds) {
    const visible = allMounts.filter((m) => m.projectId === projectId && access.scope.botIds.has(m.botId));
    const primaryIds = viewerPrimaryBotIds(visible, (m) => m.botId);
    for (const m of visible) primaryByProjectBot.set(`${projectId}\0${m.botId}`, primaryIds.has(m.botId));
  }

  return keys.map((b) => {
    const isOwner = access.scope.ownedBotIds.has(b.id);
    const instance = b.instanceId ? instanceById.get(b.instanceId) : null;
    const instOnline = instance ? online.get(instance.id) === true : false;
    const schedulableInstances = instance ? [
      { id: instance.id, name: cleanRequired(instance.name), online: instOnline },
      ...(peersByFrom.get(instance.id) ?? []).filter((l) => l.peerInstance).map((l) => ({ id: l.peerInstance!.id, name: cleanRequired(l.peerInstance!.name), online: onlinePeers.get(l.peerInstance!.id) === true })),
    ] : [];
    const counts = countsByBot.get(b.id) ?? {};
    const toolsLen = arr(b.toolsJson).length;
    const botDeps = parseBotDependencies(b.dependenciesJson);
    const pendingDecisionCount = counts.needs_you ?? 0;
    const dto = {
      id: visibleBotId(access.scope, b.id)!,
      botKey: b.botKey,
      orcaBotId: b.orcaBotId,
      name: visibleBotName(access.scope, b.id, cleanRequired(b.name))!,
      agent: b.agent,
      specialty: cleanText(b.specialty),
      roleTag: b.roleTag,
      paused: b.paused,
      online: instOnline,
      deploymentInstance: instance ? { id: instance.id, name: cleanRequired(instance.name), platform: instance.platform } : null,
      schedulable: !!(instance && instOnline && !b.paused),
      schedulableInstances,
      deps: {
        persona: !!(b.specialty && b.specialty.trim()),
        soul: botDeps?.soul ?? null,
        memory: botDeps?.memory ?? null,
        skills: botDeps?.skills ?? null,
        ownTools: toolsLen,
        homeWorkspace: homeWtSet.has(`${b.instanceId}|${b.orcaBotId}`) || homeWtSet.has(`${b.instanceId}|${b.name}`),
        homeChat: homeChatSet.has(b.id),
      },
      status: b.paused ? "paused" : instOnline ? "online" : "host_offline",
      itemCounts: counts,
      pendingDecisionCount,
      activeItemCount: pendingDecisionCount + (counts.in_progress ?? 0) + (counts.waiting ?? 0),
      mountedProjectCount: b.projectBots.length,
      hostId: b.hostId,
      lastSyncedAt: b.lastSyncedAt.toISOString(),
      hostName: cleanRequired(b.host.name),
      hostOnline: b.host.online,
      chatCount: b.chatCount,
      // 挂载的 OA 项目按当前用户的 PMS 可见范围展示；无权查看的私有项目只给脱敏占位
      mountedProjects: b.projectBots.map((pb, index) => (canSeeOaProject(access, pb.project.id)
        ? { projectId: pb.project.id, projectCode: pb.project.code as string | null, projectName: cleanRequired(pb.project.name), isPrimary: primaryByProjectBot.get(`${pb.project.id}\0${b.id}`) ?? false, restricted: false }
        : { projectId: `restricted:${index}`, projectCode: RESTRICTED_OA_PROJECT.code, projectName: RESTRICTED_OA_PROJECT.name, isPrimary: primaryByProjectBot.get(`${pb.project.id}\0${b.id}`) ?? false, restricted: true })),
      isOwner,
      ownerName: b.ownerUserId ? ownerNameById.get(b.ownerUserId) ?? null : null,
      virtualUserId: b.virtualUser?.userId ?? b.virtualUserId ?? null,
      granteeCount: isOwner ? new Set(b.grants.map((g) => g.granteeUserId)).size : 0,
    } satisfies BotIdentityDTO & Record<string, unknown>;
    // 主机内部字段（botKey 内嵌 nodeId、orcaBotId 等）只给节点接入人：节点接入人拿到完整所有者形态；
    // Bot 所有者不等于节点接入人时（ownerUserId 与节点创建人不同）同样剥去，与被授权人同形
    const ownsHostNode = !!b.host?.node?.createdById && b.host.node.createdById === user.id;
    return ownsHostNode ? dto : (stripInternalHostsDeep(stripMemberSensitive(dto)) as typeof dto);
  });
}

export type GetV3BotOptions = {
  items?: "open" | "closed" | "all";
  includeClosed?: boolean;
  cursor?: string | null;
  limit?: number;
};

const CLOSED_STATUS_RAW = ["done", "completed", "complete", "canceled", "cancelled", "abandoned", "closed"];

export async function getV3Bot(client: DbClient, user: OrcaActor, id: string, opts: GetV3BotOptions = {}) {
  const { isOwner, visible } = await assertOrcaBotCapability(client, user, id, "view", "v3_bot_detail");
  const itemMode = opts.items === "closed" || opts.items === "all" ? opts.items : "open";
  const pageLimit = normalizePageLimit(opts.limit, 20, 50);

  const b = await client.orcaBot.findUniqueOrThrow({ where: { id } });
  const botId = visibleBotId(visible, b.id)!;

  const [instance, automations, allBotItems, botSessions] = await Promise.all([
    b.instanceId ? client.orcaInstance.findUnique({ where: { id: b.instanceId } }) : Promise.resolve(null),
    b.instanceId && isOwner ? client.orcaAutomation.findMany({ where: { instanceId: b.instanceId, removedAt: null }, orderBy: { name: "asc" } }) : Promise.resolve([]),
    client.orcaBotItem.findMany({
      where: {
        botId: b.id,
        ...(itemMode === "open"
          ? { closedAt: null, status: { notIn: CLOSED_STATUS_RAW } }
          : itemMode === "closed"
            ? { OR: [{ closedAt: { not: null } }, { status: { in: CLOSED_STATUS_RAW } }] }
            : {}),
      },
      include: { links: { orderBy: { position: "asc" } } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: itemMode === "open" ? 100 : 300,
    }),
    client.orcaSession.findMany({
      where: { botId: b.id },
      // 不做条数截断：closedTopicCount 与分区必须基于该 Bot 的完整会话集合（窄字段），开放话题再多也不失真
      orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
      select: {
        id: true,
        orcaSessionId: true,
        title: true,
        state: true,
        isHomeChat: true,
        chatKind: true,
        groupKey: true,
        instanceId: true,
        lastActivityAt: true,
        host: { select: { node: { select: { createdById: true } } } },
      },
    }),
  ]);

  const closedItemCount = await client.orcaBotItem.count({
    where: { botId: b.id, OR: [{ closedAt: { not: null } }, { status: { in: CLOSED_STATUS_RAW } }] },
  });

  // 过滤 + 游标分页（items=closed 时按页懒加载，items=open 仅返未关闭事项）
  let selectedItems = allBotItems.filter((it) => {
    const closed = isClosedItemStatus(it.status, it.closedAt);
    if (itemMode === "open") return !closed;
    if (itemMode === "closed") return closed;
    return true;
  });

  let nextItemsCursor: string | null = null;
  if (itemMode === "closed") {
    if (opts.cursor) {
      const [tsRaw, cid] = opts.cursor.split("|");
      const ts = Number(tsRaw);
      if (Number.isFinite(ts) && cid) {
        selectedItems = selectedItems.filter(
          (it) => it.updatedAt.getTime() < ts || (it.updatedAt.getTime() === ts && it.id > cid),
        );
      }
    }
    if (selectedItems.length > pageLimit) {
      selectedItems = selectedItems.slice(0, pageLimit);
      const last = selectedItems[selectedItems.length - 1];
      nextItemsCursor = `${last.updatedAt.getTime()}|${last.id}`;
    }
  }

  const workerRefs = selectedItems.flatMap((it) => it.links.filter((l) => isWorkerItemLinkKind(l.kind)).map((l) => l.ref));
  const workerRows = workerRefs.length ? await client.orcaWorker.findMany({ where: { dispatchId: { in: workerRefs } } }) : [];
  // 关联到无权 Bot 会话的 Worker 整条隐藏：不进 workerByDispatch，其事项链接也整条丢弃，
  // 因为链接自身的 title 就是 Worker 标题的拷贝，保留即泄漏
  const workerAccess = await resolveV3Access(client, user);
  // Fail-closed：Worker 链接只有在「Worker 行已同步入库、带有 orcaSessionId、其会话已入库、且通过会话访问校验」时才输出：
  // Bot 会话按 Bot 访问权，无 Bot 会话按主机节点所有权，否则须已共享到当前用户可见的项目（与会话详情同一判定）。
  // 会话的存在性与权限由同一次查询判定；Worker 行未同步、orcaSessionId 为空或会话行未同步时无法验证归属，
  // 链接（含标题拷贝与 dispatchId）一律隐藏
  const hiddenWorkerDispatchIds = await loadFailClosedHiddenWorkerDispatchIds(client, workerRows, {
    userId: user.id,
    sharedProjectIds: workerAccess.projectIds,
  });
  const workerByDispatch = new Map(
    workerRows
      .filter((w) => !hiddenWorkerDispatchIds.has(w.dispatchId))
      .map((w) => [w.dispatchId, w]),
  );
  const instIds = [...new Set(workerRows.flatMap((w) => [w.executorInstanceId, w.originInstanceId]).filter((x): x is string => !!x))];
  const instRows = instIds.length ? await client.orcaInstance.findMany({ where: { id: { in: instIds } }, select: { id: true, name: true } }) : [];
  const staleInstIds = await loadStaleInstanceIds(client, [...(b.instanceId ? [b.instanceId] : []), ...instIds]);
  const instName = new Map(instRows.filter((i) => !staleInstIds.has(i.id)).map((i) => [i.id, i.name]));
  const visibleInstance = instance && !staleInstIds.has(instance.id) ? instance : null;

  const instNode = visibleInstance?.nodeId ? await client.orcaBridgeNode.findUnique({ where: { id: visibleInstance.nodeId } }) : null;
  const hostOnline = visibleInstance ? isInstanceOnline(visibleInstance, instNode) : false;

  const decisions = new Map(selectedItems.map((it) => [it.id, normalizeDecision(it.questionJson)]));
  const replyStates = await loadBotItemReplyStates(
    client,
    selectedItems.map((it) => ({
      botId: b.id,
      uid: it.uid,
      eventId: decisions.get(it.id)?.eventId ?? null,
      hostOnline,
    })),
  );

  const itemChatOrcaIds = [...new Set(selectedItems.map((it) => it.chatOrcaId).filter((x): x is string => !!x))];
  const itemChatRows = itemChatOrcaIds.length
    ? await client.orcaSession.findMany({
        where: { orcaSessionId: { in: itemChatOrcaIds }, botId: b.id },
        select: { id: true, orcaSessionId: true },
        orderBy: { lastActivityAt: "desc" },
      })
    : [];
  const itemChatSessionByOrcaId = new Map<string, string>();
  for (const s of itemChatRows) {
    if (!itemChatSessionByOrcaId.has(s.orcaSessionId)) itemChatSessionByOrcaId.set(s.orcaSessionId, s.id);
  }

  const itemsByStatus: Record<string, unknown[]> = {};
  const mappedItems = selectedItems.map((it) => {
    const decision = decisions.get(it.id) ?? null;
    const chatSessionId = it.chatOrcaId ? itemChatSessionByOrcaId.get(it.chatOrcaId) ?? null : null;
    const dto = {
      uid: it.uid,
      number: it.number,
      title: cleanRequired(it.title),
      description: cleanText(it.description),
      doneMeans: cleanText(it.doneMeans),
      status: it.status,
      statusKey: itemStatusKey(it.status),
      version: it.version,
      waitNote: cleanText(it.waitNote),
      closeNote: cleanText(it.closeNote),
      closedAt: it.closedAt?.toISOString() ?? null,
      question: it.questionJson ? stripJsonHostPaths(JSON.parse(it.questionJson)) : null,
      decision,
      replyState: replyStates.get(`${b.id}|${it.uid}`) ?? null,
      questions: decisionToLegacyQuestions(decision),
      chat: it.chatOrcaId ? { id: chatSessionId ?? it.chatOrcaId, sessionId: chatSessionId, title: cleanText(it.chatTitle) } : null,
      links: it.links.filter((l) => !isWorkerItemLinkKind(l.kind) || workerByDispatch.has(l.ref)).map((l) => {
        const worker = isWorkerItemLinkKind(l.kind) ? workerByDispatch.get(l.ref) ?? null : null;
        return {
          kind: l.kind,
          ref: cleanRequired(l.ref),
          title: cleanText(l.title),
          state: l.state,
          agent: l.agent,
          executorHostLabel: cleanText(l.executorHostLabel ?? worker?.executorHostLabel ?? null),
          executorInstanceName: worker?.executorInstanceId ? instName.get(worker.executorInstanceId) ?? null : null,
          dispatchId: isWorkerItemLinkKind(l.kind) ? l.ref : null,
          durationMs: l.startedAt && l.settledAt ? l.settledAt.getTime() - l.startedAt.getTime() : null,
          report: worker ? cleanText(worker.lastSaid ?? worker.activity) : null,
          href: null,
          pr: l.prJson ? stripJsonHostPaths(JSON.parse(l.prJson)) : null,
          startedAt: l.startedAt?.toISOString() ?? null,
          settledAt: l.settledAt?.toISOString() ?? null,
        };
      }),
      updatedAt: it.updatedAt.toISOString(),
    };
    (itemsByStatus[itemStatusKey(it.status)] ??= []).push(dto);
    return dto;
  });

  // 与 listBotChats 共享同一套排序、去重与折叠过滤口径：默认严格排除折叠态（硬关闭 + inactive）
  const chatPartitions = partitionBotSessions(botSessions);
  const includeClosedChats = opts.includeClosed === true;
  const groupRows = includeClosedChats ? chatPartitions.allGroupRows : chatPartitions.openGroupRows;
  const topicRows = includeClosedChats ? chatPartitions.allTopics.slice(0, 100) : chatPartitions.openTopics.slice(0, 50);

  const groupsByKey = new Map<string, { groupKey: string; title: string; members: { sessionId: string; orcaSessionId: string; botName: string }[]; lastActivityAt: string; allOwnedByViewer: boolean }>();
  for (const s of groupRows) {
    const key = s.groupKey ?? s.orcaSessionId;
    const cur = groupsByKey.get(key) ?? { groupKey: key, title: cleanRequired(s.title), members: [], lastActivityAt: s.lastActivityAt.toISOString(), allOwnedByViewer: true };
    cur.members.push({ sessionId: s.id, orcaSessionId: s.orcaSessionId, botName: cleanRequired(s.title) });
    if (s.host?.node?.createdById !== user.id) cur.allOwnedByViewer = false;
    if (s.lastActivityAt.toISOString() > cur.lastActivityAt) cur.lastActivityAt = s.lastActivityAt.toISOString();
    groupsByKey.set(key, cur);
  }
  // 来源实例已失效（节点删除后会话仍留在存活主机上）或不属于查看者的分组键同样脱敏，与会话列表同一判定：
  // 按库里的完整分组解析，折叠掉的关闭会话照样参与，默认视图与展开关闭会话的视图得到同一个键
  const opaqueGroupKeys = await loadOpaqueGroupKeys(client, groupRows.map((s) => s.groupKey), workerAccess.scope);
  const chatRow = (s: (typeof botSessions)[number]) => ({
    id: s.id,
    orcaSessionId: s.orcaSessionId,
    title: cleanRequired(s.title),
    state: normalizeChatState(s.state),
    lastActivityAt: s.lastActivityAt.toISOString(),
    href: orcaBotChatHref(botId, { session: s.id }),
  });

  const detail = {
    id: botId,
    botKey: b.botKey,
    orcaBotId: b.orcaBotId,
    name: visibleBotName(visible, b.id, cleanRequired(b.name))!,
    agent: b.agent,
    specialty: cleanText(b.specialty),
    roleTag: b.roleTag,
    paused: b.paused,
    online: hostOnline,
    instance: visibleInstance ? { id: visibleInstance.id, name: cleanRequired(visibleInstance.name), platform: visibleInstance.platform } : null,
    tools: stripJsonHostPaths(arr(b.toolsJson)),
    itemCounts: b.itemCountsJson ? stripJsonHostPaths(JSON.parse(b.itemCountsJson)) : null,
    itemsByStatus,
    ...(itemMode === "closed" ? { closedItems: mappedItems } : {}),
    closedItemCount,
    closedTopicCount: chatPartitions.closedTopicCount,
    inactiveTopicCount: chatPartitions.inactiveTopicCount,
    archivedTopicCount: chatPartitions.archivedTopicCount,
    nextItemsCursor,
    chats: {
      home: chatPartitions.home.map(chatRow),
      topics: topicRows.map(chatRow),
      // 分组键带着外部 installationId：只有当组内每个成员会话所在主机都属于当前查看者节点时才原样返回，
      // 否则（含 Bot 所有者但主机是他人的情况）一律换成不可逆短哈希；内部归组仍用原始键，分组保持完整
      groups: [...groupsByKey.values()].map(({ allOwnedByViewer, ...g }) => ((allOwnedByViewer || !g.groupKey.includes(":group:")) && !opaqueGroupKeys.has(g.groupKey) ? g : { ...g, groupKey: opaqueGroupKey(g.groupKey)! })),
      closedTopicCount: chatPartitions.closedTopicCount,
      inactiveTopicCount: chatPartitions.inactiveTopicCount,
      archivedTopicCount: chatPartitions.archivedTopicCount,
    },
    automations: automations.map((a) => ({
      id: a.id,
      orcaAutomationId: a.orcaAutomationId,
      name: cleanRequired(a.name),
      agent: a.agent,
      rrule: a.rrule,
      timezone: a.timezone ?? null,
      enabled: a.enabled,
      nextRunAt: a.nextRunAt?.toISOString() ?? null,
      lastRunAt: a.lastRunAt?.toISOString() ?? null,
      lastRunStatus: a.lastRunStatus,
    })),
    isOwner,
    virtualUserId: b.virtualUserId ?? null,
  } satisfies BotIdentityDTO & Record<string, unknown>;
  // 主机内部字段（botKey 内嵌 nodeId、orcaBotId、localPath 等）只给节点接入人：Bot 所有者不等于节点接入人，
  // ownerUserId 与节点创建人不同的共享场景下，Bot 所有者拿到的也是剥离后的成员形态
  const hostNodeOwnerId = b.hostId
    ? (await client.orcaHost.findUnique({ where: { id: b.hostId }, select: { node: { select: { createdById: true } } } }))?.node?.createdById ?? null
    : null;
  const ownsHostNode = !!hostNodeOwnerId && hostNodeOwnerId === user.id;
  return isOwner && ownsHostNode ? detail : (stripInternalHostsDeep(stripMemberSensitive(detail)) as typeof detail);
}
