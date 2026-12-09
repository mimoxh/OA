import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { parseBotItemsJson } from "@/lib/orca/types";
import { cleanRequired, cleanText, resolveV3Access, stripJsonHostPaths } from "@/lib/orca/v3/access";

function arr(raw: string | null | undefined): unknown[] { try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; } }

async function visibleBotIds(client: DbClient, user: OrcaActor): Promise<Set<string> | null> {
  const access = await resolveV3Access(client, user);
  if (access.admin) return null;
  const ids = [...(access.projectIds ?? [])];
  if (!ids.length) return new Set();
  const mounts = await client.projectOrcaBot.findMany({ where: { projectId: { in: ids } }, select: { botId: true } });
  return new Set(mounts.map((m) => m.botId));
}

export async function listV3Bots(client: DbClient, user: OrcaActor, filters: { hostId?: string; roleTag?: string } = {}) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_bots");
  const access = await resolveV3Access(client, user);
  const visible = await visibleBotIds(client, user);
  const allRows = await client.orcaBot.findMany({
    where: { ...(visible ? { id: { in: [...visible] } } : {}), ...(filters.hostId ? { hostId: filters.hostId } : {}), ...(filters.roleTag ? { roleTag: filters.roleTag } : {}) },
    include: { host: { select: { name: true, online: true } }, projectBots: { include: { project: { select: { id: true, code: true, name: true } } } } },
    orderBy: { name: "asc" },
  });
  const instances = await client.orcaInstance.findMany({ where: { id: { in: allRows.map((b) => b.instanceId).filter((x): x is string => !!x) } } });
  const instanceById = new Map(instances.map((i) => [i.id, i]));
  const rows = allRows.filter((b) => b.instanceId && instanceById.get(b.instanceId)?.authority === "bridge");
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const byKey = new Map<string, typeof rows[number]>();
  for (const b of rows) if (!byKey.has(b.botKey) || (b.instanceId && !byKey.get(b.botKey)?.instanceId)) byKey.set(b.botKey, b);
  return [...byKey.values()].map((b) => {
    const instance = b.instanceId ? instanceById.get(b.instanceId) : null;
    const visibleMounts = access.admin ? b.projectBots : b.projectBots.filter((pb) => access.projectIds?.has(pb.projectId));
    return {
    id: b.id,
    ...(access.admin ? { botKey: b.botKey } : {}),
    orcaBotId: b.orcaBotId,
    name: cleanRequired(b.name),
    agent: b.agent,
    specialty: cleanText(b.specialty),
    roleTag: b.roleTag,
    paused: b.paused,
    deploymentInstance: instance ? { id: instance.id, name: cleanRequired(instance.name), platform: instance.platform } : null,
    schedulable: !!(instance && isInstanceOnline(instance, instance.nodeId ? nodeById.get(instance.nodeId) : null) && !b.paused),
    mountedProjectCount: visibleMounts.length,
    ...(access.admin ? { hostId: b.hostId, lastSyncedAt: b.lastSyncedAt.toISOString() } : {}),
    hostName: cleanRequired(b.host.name),
    hostOnline: b.host.online,
    chatCount: access.admin ? b.chatCount : 0,
    activeItems: access.admin ? stripJsonHostPaths(parseBotItemsJson(b.activeItemsJson)) : [],
    mountedProjects: visibleMounts.map((pb) => ({ projectId: pb.project.id, projectCode: pb.project.code, projectName: cleanRequired(pb.project.name), isPrimary: pb.isPrimary })),
  };
  });
}

export async function getV3Bot(client: DbClient, user: OrcaActor, id: string) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_bot_detail");
  const access = await resolveV3Access(client, user);
  const visible = await visibleBotIds(client, user);
  if (visible && !visible.has(id)) throw new OrcaPluginError(404, "not_found", "Bot 不存在或无权访问");
  const b = await client.orcaBot.findUnique({
    where: { id },
    include: {
      items: { include: { links: { orderBy: { position: "asc" } } }, orderBy: { updatedAt: "desc" }, take: 200 },
      sessions: { orderBy: { lastActivityAt: "desc" }, take: 200 },
    },
  });
  if (!b) throw new OrcaPluginError(404, "not_found", "Bot 不存在");
  const linkedRuns = access.admin ? [] : await client.taskOrcaRun.findMany({ where: { projectId: { in: [...(access.projectIds ?? [])] }, assignedBotId: b.id, botItemUid: { not: null } }, select: { botItemUid: true } });
  const visibleItemUids = new Set(linkedRuns.map((r) => r.botItemUid).filter((x): x is string => !!x));
  const instance = b.instanceId ? await client.orcaInstance.findUnique({ where: { id: b.instanceId } }) : null;
  const automations = access.admin && b.instanceId ? await client.orcaAutomation.findMany({ where: { instanceId: b.instanceId }, orderBy: { name: "asc" } }) : [];
  const itemsByStatus: Record<string, unknown[]> = {};
  for (const it of b.items) {
    if (!access.admin && !visibleItemUids.has(it.uid)) continue;
    const dto = { uid: it.uid, number: it.number, title: cleanRequired(it.title), description: access.admin ? cleanText(it.description) : null, doneMeans: access.admin ? cleanText(it.doneMeans) : null, status: it.status, version: it.version, question: it.questionJson ? stripJsonHostPaths(JSON.parse(it.questionJson)) : null, chat: it.chatOrcaId ? { id: it.chatOrcaId, title: cleanText(it.chatTitle) } : null, links: it.links.map((l) => ({ kind: l.kind, ref: cleanRequired(l.ref), title: cleanText(l.title), state: l.state, agent: l.agent, executorHostLabel: cleanText(l.executorHostLabel), pr: l.prJson ? stripJsonHostPaths(JSON.parse(l.prJson)) : null, startedAt: l.startedAt?.toISOString() ?? null, settledAt: l.settledAt?.toISOString() ?? null })), updatedAt: it.updatedAt.toISOString() };
    (itemsByStatus[it.status] ??= []).push(dto);
  }
  const visibleSessions = access.admin ? b.sessions : b.sessions.filter((s) => s.sharedProjectId && access.projectIds?.has(s.sharedProjectId));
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
    ...(access.admin ? { tools: stripJsonHostPaths(arr(b.toolsJson)), itemCounts: b.itemCountsJson ? stripJsonHostPaths(JSON.parse(b.itemCountsJson)) : null } : {}),
    itemsByStatus,
    chats: {
      home: visibleSessions.filter((s) => s.isHomeChat).map((s) => ({ id: s.id, orcaSessionId: s.orcaSessionId, title: cleanRequired(s.title), state: s.state, lastActivityAt: s.lastActivityAt.toISOString() })),
      topics: visibleSessions.filter((s) => !s.isHomeChat && s.chatKind !== "group").map((s) => ({ id: s.id, orcaSessionId: s.orcaSessionId, title: cleanRequired(s.title), state: s.state, lastActivityAt: s.lastActivityAt.toISOString() })),
      groups: visibleSessions.filter((s) => s.chatKind === "group" || s.groupKey).map((s) => ({ id: s.id, orcaSessionId: s.orcaSessionId, title: cleanRequired(s.title), groupKey: s.groupKey, state: s.state, lastActivityAt: s.lastActivityAt.toISOString() })),
    },
    ...(access.admin ? { automations: automations.map((a) => ({ id: a.id, orcaAutomationId: a.orcaAutomationId, name: cleanRequired(a.name), agent: a.agent, rrule: a.rrule, enabled: a.enabled, nextRunAt: a.nextRunAt?.toISOString() ?? null, lastRunAt: a.lastRunAt?.toISOString() ?? null, lastRunStatus: a.lastRunStatus })) } : {}),
  };
}
