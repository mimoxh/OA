/**
 * 通讯录「Orca Bot」分组数据加载（v5 Module 4）。
 * 纯数据层（无 server-only），页面与测试共用。
 * 插件关闭或用户无可访问 bot 时零查询早退 —— 对通讯录完全零侵入。
 */
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { accessibleBotWhere, isBotOwner, orcaBotOwnerId, visibleBotIdsOf } from "@/lib/orca/ownership";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { cleanText } from "@/lib/orca/v3/access";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "@/lib/orca/visible-bot-shared";

export type ContactsOrcaBotRow = {
  botId: VisibleBotId;
  botName: VisibleBotName;
  virtualUserId: string;
  avatarColor: string | null;
  online: boolean;
  hostName: string | null;
  specialty: string | null;
  roleTag: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  isOwner: boolean;
};

export async function loadContactsOrcaBots(client: DbClient, user: { id: string }, opts: { q?: string } = {}): Promise<ContactsOrcaBotRow[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const q = opts.q?.trim() ?? "";
  const rows = await client.orcaBot.findMany({
    where: {
      AND: [
        accessibleBotWhere(user.id),
        ...(q ? [{ OR: [{ name: { contains: q } }, { specialty: { contains: q } }] }] : []),
      ],
    },
    include: {
      virtualUser: { select: { userId: true, user: { select: { avatarColor: true } } } },
      host: { select: { name: true, node: { select: { createdById: true } } } },
      grants: { where: { granteeUserId: user.id }, select: { granteeUserId: true, level: true } },
    },
    orderBy: { name: "asc" },
  });
  if (!rows.length) return [];
  const ensured = new Map<string, { userId: string; avatarColor: string }>();
  for (const bot of rows) {
    if (bot.virtualUser) ensured.set(bot.id, { userId: bot.virtualUser.userId, avatarColor: bot.virtualUser.user?.avatarColor ?? "" });
    else ensured.set(bot.id, await ensureOrcaBotVirtualUser(client, bot));
  }
  const instanceIds = rows.map((b) => b.instanceId).filter((x): x is string => !!x);
  const instances = instanceIds.length ? await client.orcaInstance.findMany({ where: { id: { in: instanceIds } } }) : [];
  const instanceById = new Map(instances.map((i) => [i.id, i]));
  const nodeIds = instances.map((i) => i.nodeId).filter((x): x is string => !!x);
  const nodes = nodeIds.length ? await client.orcaBridgeNode.findMany({ where: { id: { in: nodeIds } } }) : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const effectiveOwnerIdOf = orcaBotOwnerId;
  const ownerIds = [...new Set(rows.map((b) => effectiveOwnerIdOf(b)).filter((x): x is string => !!x))];
  const owners = ownerIds.length ? await client.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } }) : [];
  const ownerNameById = new Map(owners.map((u) => [u.id, u.name]));
  const now = new Date();
  const visibleIds = visibleBotIdsOf(rows, user.id);
  return rows.map((b) => {
    const inst = b.instanceId ? instanceById.get(b.instanceId) : undefined;
    return {
      botId: visibleBotId(visibleIds, b.id)!,
      botName: visibleBotName(visibleIds, b.id, b.name)!,
      virtualUserId: ensured.get(b.id)!.userId,
      avatarColor: ensured.get(b.id)!.avatarColor || null,
      online: inst ? isInstanceOnline(inst, inst.nodeId ? nodeById.get(inst.nodeId) : null, now) : false,
      hostName: b.host?.name ? (cleanText(b.host.name) ?? null) : null,
      specialty: cleanText(b.specialty),
      roleTag: b.roleTag ?? null,
      ownerUserId: effectiveOwnerIdOf(b),
      ownerName: effectiveOwnerIdOf(b) ? (ownerNameById.get(effectiveOwnerIdOf(b)!) ?? null) : null,
      isOwner: isBotOwner(b, user),
    };
  });
}
