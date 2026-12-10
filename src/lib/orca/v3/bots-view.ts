import type { DbClient } from "@/lib/db";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { parseBotItemsJson } from "@/lib/orca/types";
import { canSeeOaProject, cleanRequired, cleanText, resolveV3Access, RESTRICTED_OA_PROJECT, stripJsonHostPaths } from "@/lib/orca/v3/access";
import { arr, itemStatusKey, normalizeItemQuestions } from "@/lib/orca/v3/view-helpers";
import { isWorkerItemLinkKind } from "@/lib/orca/v3/ui-shared";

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
  await assertOrcaAdmin(client, user, "v3_bots");
  const access = await resolveV3Access(client, user);
  const allRows = await client.orcaBot.findMany({
    where: { ...(filters.hostId ? { hostId: filters.hostId } : {}), ...(filters.roleTag ? { roleTag: filters.roleTag } : {}) },
    include: { host: { select: { name: true, online: true } }, projectBots: { include: { project: { select: { id: true, code: true, name: true } } } } },
    orderBy: { name: "asc" },
  });
  const instanceIds = allRows.map((b) => b.instanceId).filter((x): x is string => !!x);
  const { instanceById, online } = await onlineCtx(client, instanceIds);
  const rows = allRows.filter((b) => b.instanceId && instanceById.get(b.instanceId)?.authority === "bridge");
  const byKey = new Map<string, typeof rows[number]>();
  for (const b of rows) if (!byKey.has(b.botKey) || (b.instanceId && !byKey.get(b.botKey)?.instanceId)) byKey.set(b.botKey, b);
  const keys = [...byKey.values()];

  // E4：可调度实例（部署实例 + 其可达配对）、item 计数、home workspace。
  const botIds = keys.map((b) => b.id);
  const peerLinks = await client.orcaPeerLink.findMany({ where: { fromInstanceId: { in: instanceIds }, reachable: true, peerInstanceId: { not: null } }, include: { peerInstance: { select: { id: true, name: true } } } });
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
  // Home 工作区：worktree.botOrcaId 规范上是 Bot UUID，但旧 Bridge / 真实 `orca worktree ps` 的 wt.bot 是显示名，两者都要认。
  const homeWts = await client.orcaWorktree.findMany({ where: { instanceId: { in: instanceIds }, botOrcaId: { in: [...new Set(keys.flatMap((b) => [b.orcaBotId, b.name]))] }, removedAt: null }, select: { instanceId: true, botOrcaId: true } });
  const homeWtSet = new Set(homeWts.map((w) => `${w.instanceId}|${w.botOrcaId}`));
  const homeChatCounts = await client.orcaSession.groupBy({ by: ["botId"], where: { botId: { in: botIds }, isHomeChat: true }, _count: { _all: true } });
  const homeChatSet = new Set(homeChatCounts.map((x) => x.botId));

  return keys.map((b) => {
    const instance = b.instanceId ? instanceById.get(b.instanceId) : null;
    const instOnline = instance ? online.get(instance.id) === true : false;
    const schedulableInstances = instance ? [
      { id: instance.id, name: cleanRequired(instance.name), online: instOnline },
      ...(peersByFrom.get(instance.id) ?? []).filter((l) => l.peerInstance).map((l) => ({ id: l.peerInstance!.id, name: cleanRequired(l.peerInstance!.name), online: onlinePeers.get(l.peerInstance!.id) === true })),
    ] : [];
    const counts = countsByBot.get(b.id) ?? {};
    const toolsLen = arr(b.toolsJson).length;
    const botDeps = parseBotDependencies(b.dependenciesJson);
    return {
      id: b.id,
      botKey: b.botKey,
      orcaBotId: b.orcaBotId,
      name: cleanRequired(b.name),
      agent: b.agent,
      specialty: cleanText(b.specialty),
      roleTag: b.roleTag,
      paused: b.paused,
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
      activeItemCount: (counts.needs_you ?? 0) + (counts.in_progress ?? 0) + (counts.waiting ?? 0),
      mountedProjectCount: b.projectBots.length,
      hostId: b.hostId,
      lastSyncedAt: b.lastSyncedAt.toISOString(),
      hostName: cleanRequired(b.host.name),
      hostOnline: b.host.online,
      chatCount: b.chatCount,
      activeItems: stripJsonHostPaths(parseBotItemsJson(b.activeItemsJson)),
      // 挂载的 OA 项目按当前用户的 PMS 可见范围展示；无权查看的私有项目只给脱敏占位
      mountedProjects: b.projectBots.map((pb, index) => (canSeeOaProject(access, pb.project.id)
        ? { projectId: pb.project.id, projectCode: pb.project.code as string | null, projectName: cleanRequired(pb.project.name), isPrimary: pb.isPrimary, restricted: false }
        : { projectId: `restricted:${index}`, projectCode: RESTRICTED_OA_PROJECT.code, projectName: RESTRICTED_OA_PROJECT.name, isPrimary: pb.isPrimary, restricted: true })),
    };
  });
}

export async function getV3Bot(client: DbClient, user: OrcaActor, id: string) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "v3_bot_detail");
  const b = await client.orcaBot.findUnique({
    where: { id },
    include: {
      items: { include: { links: { orderBy: { position: "asc" } } }, orderBy: { updatedAt: "desc" } },
      sessions: { orderBy: { lastActivityAt: "desc" }, take: 500 },
    },
  });
  if (!b) throw new OrcaPluginError(404, "not_found", "Bot 不存在");
  const instance = b.instanceId ? await client.orcaInstance.findUnique({ where: { id: b.instanceId } }) : null;
  const automations = b.instanceId ? await client.orcaAutomation.findMany({ where: { instanceId: b.instanceId, removedAt: null }, orderBy: { name: "asc" } }) : [];

  // E5：worker link 丰富化需要 worker/instance 上下文
  const workerRefs = b.items.flatMap((it) => it.links.filter((l) => isWorkerItemLinkKind(l.kind)).map((l) => l.ref));
  const workerRows = workerRefs.length ? await client.orcaWorker.findMany({ where: { dispatchId: { in: workerRefs } } }) : [];
  const workerByDispatch = new Map(workerRows.map((w) => [w.dispatchId, w]));
  const instIds = [...new Set(workerRows.flatMap((w) => [w.executorInstanceId, w.originInstanceId]).filter((x): x is string => !!x))];
  const instRows = instIds.length ? await client.orcaInstance.findMany({ where: { id: { in: instIds } }, select: { id: true, name: true } }) : [];
  const instName = new Map(instRows.map((i) => [i.id, i.name]));

  const itemsByStatus: Record<string, unknown[]> = {};
  for (const it of b.items) {
    const dto = {
      uid: it.uid, number: it.number, title: cleanRequired(it.title),
      description: cleanText(it.description), doneMeans: cleanText(it.doneMeans),
      status: it.status, statusKey: itemStatusKey(it.status), version: it.version,
      waitNote: cleanText(it.waitNote), closeNote: cleanText(it.closeNote), closedAt: it.closedAt?.toISOString() ?? null,
      question: it.questionJson ? stripJsonHostPaths(JSON.parse(it.questionJson)) : null,
      questions: normalizeItemQuestions(it.questionJson),
      chat: it.chatOrcaId ? { id: it.chatOrcaId, title: cleanText(it.chatTitle) } : null,
      links: it.links.map((l) => {
        const worker = isWorkerItemLinkKind(l.kind) ? workerByDispatch.get(l.ref) ?? null : null;
        return {
          kind: l.kind, ref: cleanRequired(l.ref), title: cleanText(l.title), state: l.state, agent: l.agent,
          executorHostLabel: cleanText(l.executorHostLabel ?? worker?.executorHostLabel ?? null),
          executorInstanceName: worker?.executorInstanceId ? instName.get(worker.executorInstanceId) ?? null : null,
          dispatchId: isWorkerItemLinkKind(l.kind) ? l.ref : null,
          durationMs: l.startedAt && l.settledAt ? l.settledAt.getTime() - l.startedAt.getTime() : null,
          report: worker ? cleanText(worker.lastSaid ?? worker.activity) : null,
          href: isWorkerItemLinkKind(l.kind) ? `/orca?tab=runs&worker=${encodeURIComponent(l.ref)}` : null,
          pr: l.prJson ? stripJsonHostPaths(JSON.parse(l.prJson)) : null,
          startedAt: l.startedAt?.toISOString() ?? null, settledAt: l.settledAt?.toISOString() ?? null,
        };
      }),
      updatedAt: it.updatedAt.toISOString(),
    };
    (itemsByStatus[itemStatusKey(it.status)] ??= []).push(dto);
  }

  // E5：groups 按 groupKey 去重并排除出 topics
  const groupRows = b.sessions.filter((s) => s.chatKind === "group" || s.groupKey);
  const groupsByKey = new Map<string, { groupKey: string; title: string; members: { sessionId: string; orcaSessionId: string; botName: string }[]; lastActivityAt: string }>();
  for (const s of groupRows) {
    const key = s.groupKey ?? s.orcaSessionId;
    const cur = groupsByKey.get(key) ?? { groupKey: key, title: cleanRequired(s.title), members: [], lastActivityAt: s.lastActivityAt.toISOString() };
    cur.members.push({ sessionId: s.id, orcaSessionId: s.orcaSessionId, botName: cleanRequired(s.title) });
    if (s.lastActivityAt.toISOString() > cur.lastActivityAt) cur.lastActivityAt = s.lastActivityAt.toISOString();
    groupsByKey.set(key, cur);
  }
  const chatRow = (s: typeof b.sessions[number]) => ({ id: s.id, orcaSessionId: s.orcaSessionId, title: cleanRequired(s.title), state: s.state, lastActivityAt: s.lastActivityAt.toISOString(), href: `/orca?tab=sessions&session=${s.id}` });

  return {
    id: b.id,
    botKey: b.botKey,
    orcaBotId: b.orcaBotId,
    name: cleanRequired(b.name),
    agent: b.agent,
    specialty: cleanText(b.specialty),
    roleTag: b.roleTag,
    paused: b.paused,
    instance: instance ? { id: instance.id, name: cleanRequired(instance.name), platform: instance.platform } : null,
    tools: stripJsonHostPaths(arr(b.toolsJson)),
    itemCounts: b.itemCountsJson ? stripJsonHostPaths(JSON.parse(b.itemCountsJson)) : null,
    itemsByStatus,
    chats: {
      home: b.sessions.filter((s) => s.isHomeChat).map(chatRow),
      topics: b.sessions.filter((s) => !s.isHomeChat && s.chatKind !== "group" && !s.groupKey).map(chatRow),
      groups: [...groupsByKey.values()],
    },
    automations: automations.map((a) => ({ id: a.id, orcaAutomationId: a.orcaAutomationId, name: cleanRequired(a.name), agent: a.agent, rrule: a.rrule, timezone: a.timezone ?? null, enabled: a.enabled, nextRunAt: a.nextRunAt?.toISOString() ?? null, lastRunAt: a.lastRunAt?.toISOString() ?? null, lastRunStatus: a.lastRunStatus })),
  };
}
