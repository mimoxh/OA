import type { DbClient } from "@/lib/db";
import { assertOrcaAdmin, assertOrcaPluginEnabled, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { cleanRequired, resolveV3Access, stripJsonHostPaths } from "@/lib/orca/v3/access";

function arr(raw: string | null | undefined): unknown[] { try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; } }

export async function loadV3Hosts(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "v3_hosts");
  const access = await resolveV3Access(client, user);
  const visibleSetupRows = access.admin ? [] : await client.orcaHostSetup.findMany({ where: { projectId: { in: [...(access.orcaProjectIds ?? [])] }, removedAt: null }, select: { instanceId: true } });
  const visibleInstanceIds = new Set(visibleSetupRows.map((s) => s.instanceId));
  const rows = await client.orcaInstance.findMany({ where: { authority: "bridge" }, include: { peerLinks: true, hostSetups: { where: { removedAt: null }, select: { id: true } } }, orderBy: { name: "asc" } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: rows.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const bots = await client.orcaBot.groupBy({ by: ["instanceId"], _count: { _all: true } });
  const botCount = new Map(bots.map((b) => [b.instanceId, b._count._all]));
  const scopedRows = access.admin ? rows : rows.filter((i) => visibleInstanceIds.has(i.id));
  if (!access.admin) return { instances: scopedRows.map((i) => ({ id: i.id, name: cleanRequired(i.name), online: isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null) })), peerLinks: [] };
  const pendingByInstance = new Map((await client.orcaCommand.groupBy({ by: ["targetInstanceId"], where: { targetInstanceId: { in: rows.map((i) => i.id) }, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, _count: { _all: true } })).map((g) => [g.targetInstanceId, g._count._all]));
  const nameById = new Map(rows.map((i) => [i.id, i.name]));
  return {
    instances: scopedRows.map((i) => ({
      id: i.id,
      installationId: access.admin ? i.installationId : undefined,
      installationIdShort: i.installationId.slice(0, 8),
      name: cleanRequired(i.name),
      platform: i.platform,
      online: isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null),
      protocolVersion: i.protocolVersion,
      bridgeVersion: i.bridgeVersion,
      orcaVersion: i.orcaVersion ?? null,
      runtimeChangedAt: i.runtimeChangedAt?.toISOString() ?? null,
      lastActivitySyncAt: i.lastActivitySyncAt?.toISOString() ?? null,
      node: i.nodeId ? { id: i.nodeId, name: nodeById.get(i.nodeId)?.name ?? null, enabled: nodeById.get(i.nodeId)?.enabled ?? true, tokenPrefix: nodeById.get(i.nodeId)?.tokenPrefix ?? null, bridgeVersion: nodeById.get(i.nodeId)?.bridgeVersion ?? null, protocolVersion: nodeById.get(i.nodeId)?.protocolVersion ?? null } : null,
      pendingCommands: pendingByInstance.get(i.id) ?? 0,
      lastHeartbeatAt: i.lastHeartbeatAt?.toISOString() ?? null,
      lastInventoryAt: i.lastInventoryAt?.toISOString() ?? null,
      counts: { setups: i.hostSetups.length, bots: botCount.get(i.id) ?? 0 },
      ...(access.admin ? { usage: stripJsonHostPaths(arr(i.usageJson)), ports: stripJsonHostPaths(arr(i.portsJson)), agents: stripJsonHostPaths(arr(i.agentsJson)) } : {}),
    })),
    peerLinks: rows.flatMap((i) => i.peerLinks.map((l) => ({
      id: l.id,
      fromInstanceId: l.fromInstanceId,
      fromInstanceName: cleanRequired(nameById.get(l.fromInstanceId) ?? ""),
      peerInstanceName: l.peerInstanceId ? cleanRequired(nameById.get(l.peerInstanceId) ?? "") || null : null,
      environmentId: l.environmentId,
      name: cleanRequired(l.name),
      endpointHost: access.admin ? l.endpointHost : null,
      reachable: l.reachable,
      peerInstanceId: l.peerInstanceId,
      state: l.peerInstanceId ? "linked" : l.reachable ? "reachable_unmanaged" : "offline",
      note: !l.reachable ? "目标机器未开机或不可达，仅保留配对记录，不计入实例总数" : null,
      lastReachableAt: l.lastReachableAt?.toISOString() ?? null,
    }))),
  };
}
