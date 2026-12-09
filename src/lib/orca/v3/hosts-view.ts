import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { cleanRequired, resolveV3Access, stripJsonHostPaths } from "@/lib/orca/v3/access";

function arr(raw: string | null | undefined): unknown[] { try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; } }

export async function loadV3Hosts(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client); await assertOrcaView(client, user, "v3_hosts");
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
  return {
    instances: scopedRows.map((i) => ({
      id: i.id,
      installationId: access.admin ? i.installationId : undefined,
      name: cleanRequired(i.name),
      platform: i.platform,
      online: isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null),
      protocolVersion: i.protocolVersion,
      bridgeVersion: i.bridgeVersion,
      lastHeartbeatAt: i.lastHeartbeatAt?.toISOString() ?? null,
      lastInventoryAt: i.lastInventoryAt?.toISOString() ?? null,
      counts: { setups: i.hostSetups.length, bots: botCount.get(i.id) ?? 0 },
      ...(access.admin ? { usage: stripJsonHostPaths(arr(i.usageJson)), ports: stripJsonHostPaths(arr(i.portsJson)), agents: stripJsonHostPaths(arr(i.agentsJson)) } : {}),
    })),
    peerLinks: rows.flatMap((i) => i.peerLinks.map((l) => ({
      id: l.id,
      fromInstanceId: l.fromInstanceId,
      environmentId: l.environmentId,
      name: cleanRequired(l.name),
      endpointHost: access.admin ? l.endpointHost : null,
      reachable: l.reachable,
      peerInstanceId: l.peerInstanceId,
      lastReachableAt: l.lastReachableAt?.toISOString() ?? null,
    }))),
  };
}
