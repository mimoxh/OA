/**
 * Orca Bot DM ↔ IM 集成（v5 Phase 1 Module 4）
 * 纯数据层：批量化解析 Orca 虚拟用户对端、可见性门控、DTO 装配。
 * 不依赖 next、不依赖 im/service（避免环）。
 */
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { itemStatusKey } from "@/lib/orca/v3/view-helpers";
import { cleanText } from "@/lib/orca/v3/access";
import { canAccessOrcaNativeGroup, hasOrcaBotCapability, loadVisibleBotIds, NO_VISIBLE_BOTS, ORCA_VIRTUAL_USER_SELECT, ORCA_VIRTUAL_USER_WHERE, orcaBotIdOfUser } from "@/lib/orca/ownership";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotIds, type VisibleBotName } from "@/lib/orca/visible-bot-shared";

export type OrcaDmBotMeta = {
  botId: VisibleBotId;
  botName: VisibleBotName;
  online: boolean;
  pendingDecisionCount: number;
  ownerUserId: string | null;
  virtualUserId: string;
};

/** 批量：给定一组对端 userId，返回其中 Orca 虚拟用户的 userId → botId 映射 */
export async function resolveOrcaVirtualPeers(client: DbClient, userIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!userIds.length) return map;
  const rows = await client.user.findMany({ where: { id: { in: userIds }, ...ORCA_VIRTUAL_USER_WHERE }, select: { id: true, ...ORCA_VIRTUAL_USER_SELECT } });
  for (const r of rows) {
    const botId = orcaBotIdOfUser(r);
    if (botId) map.set(r.id, botId);
  }
  return map;
}

/**
 * 批量门控：viewer 对一组 Orca botId 的可用性（插件开启 + 所有者/被授权）。
 * 返回可访问的 botId 集合。插件关闭时为空集 —— 所有 Orca DM 对所有人不可见。
 */
export async function accessibleOrcaBotIds(client: DbClient, viewerId: string, botIds: string[]): Promise<VisibleBotIds> {
  if (!botIds.length || !(await isOrcaPluginEnabled(client))) return NO_VISIBLE_BOTS;
  return loadVisibleBotIds(client, viewerId, botIds);
}

/** 批量装配 DM 所需的 bot 元数据（不含 preview，preview 装配见 loadOrcaDmPreviews）；requested 里 viewer 看不到的 Bot 不返回 */
export async function loadOrcaDmBotMeta(client: DbClient, visible: VisibleBotIds, requested: readonly string[]): Promise<Map<string, OrcaDmBotMeta>> {
  const out = new Map<string, OrcaDmBotMeta>();
  const botIds = requested.filter((id) => visible.has(id));
  if (!botIds.length) return out;
  const rows = await client.orcaBot.findMany({
    where: { id: { in: botIds } },
    include: { virtualUser: { select: { userId: true } } },
  });
  const instanceIds = rows.map((b) => b.instanceId).filter((x): x is string => !!x);
  const instances = instanceIds.length ? await client.orcaInstance.findMany({ where: { id: { in: instanceIds } } }) : [];
  const instanceById = new Map(instances.map((i) => [i.id, i]));
  const nodeIds = instances.map((i) => i.nodeId).filter((x): x is string => !!x);
  const nodes = nodeIds.length ? await client.orcaBridgeNode.findMany({ where: { id: { in: nodeIds } } }) : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const now = new Date();
  const itemCounts = await client.orcaBotItem.groupBy({ by: ["botId", "status"], where: { botId: { in: botIds } }, _count: { _all: true } });
  const needsByBot = new Map<string, number>();
  for (const g of itemCounts) {
    if (itemStatusKey(g.status) === "needs_you") needsByBot.set(g.botId, (needsByBot.get(g.botId) ?? 0) + g._count._all);
  }
  for (const b of rows) {
    if (!b.virtualUser) continue;
    const inst = b.instanceId ? instanceById.get(b.instanceId) : undefined;
    out.set(b.id, {
      botId: visibleBotId(visible, b.id)!,
      botName: visibleBotName(visible, b.id, b.name)!,
      online: inst ? isInstanceOnline(inst, inst.nodeId ? nodeById.get(inst.nodeId) : null, now) : false,
      pendingDecisionCount: needsByBot.get(b.id) ?? 0,
      ownerUserId: b.ownerUserId,
      virtualUserId: b.virtualUser.userId,
    });
  }
  return out;
}

/** 批量装配 preview：每个 bot 取最近有活动的未关闭 session 的 lastSaid（≤80 字符）；返回 botId → { preview, lastMessageAt } */
export async function loadOrcaDmPreviews(client: DbClient, botIds: string[]): Promise<Map<string, { preview: string | null; lastMessageAt: Date | null }>> {
  const out = new Map<string, { preview: string | null; lastMessageAt: Date | null }>();
  if (!botIds.length) return out;
  const rows = await client.orcaSession.findMany({
    where: { botId: { in: botIds }, state: { not: "closed" } },
    orderBy: { lastActivityAt: "desc" },
    select: { botId: true, lastSaid: true, lastActivityAt: true },
  });
  for (const r of rows) {
    if (!r.botId || out.has(r.botId)) continue;
    const cleaned = r.lastSaid ? cleanText(r.lastSaid) : null;
    out.set(r.botId, { preview: cleaned ? cleaned.slice(0, 80) : null, lastMessageAt: r.lastActivityAt });
  }
  return out;
}

/** 单会话判定：该 DIRECT 会话的对端是否为 Orca 虚拟用户；是则返回 { botId, peerUserId }（群聊里的 Bot 成员不算单聊对端） */
export async function orcaDirectPeer(client: DbClient, conversationId: string, userId: string): Promise<{ botId: string; peerUserId: string } | null> {
  const peer = await client.conversationMember.findFirst({
    where: { conversationId, userId: { not: userId }, conversation: { type: "DIRECT" }, user: ORCA_VIRTUAL_USER_WHERE },
    select: { userId: true, user: { select: ORCA_VIRTUAL_USER_SELECT } },
  });
  const botId = peer?.user ? orcaBotIdOfUser(peer.user) : null;
  if (!peer || !botId) return null;
  return { botId, peerUserId: peer.userId };
}

/** v5 #12：该会话是否为 Orca 原生群聊；是则返回群组 id 与所有者 */
export async function orcaNativeGroupOf(client: DbClient, conversationId: string): Promise<{ id: string; ownerUserId: string } | null> {
  return client.orcaNativeGroup.findUnique({ where: { conversationId }, select: { id: true, ownerUserId: true } });
}

/**
 * v5 #13 发送前校验（IM 发送事务内）：原生群聊里的消息必须 @ 至少一个成员 Bot，否则到不了 Orca —— 直接拒绝，不落库。
 * 只在 viewer 已通过中央门控（群组所有者）之后调用。
 */
export async function assertNativeGroupMessageTargets(client: DbClient, conversationId: string, mentionIds: readonly string[]): Promise<void> {
  const group = await client.orcaNativeGroup.findUnique({
    where: { conversationId },
    select: { members: { select: { bot: { select: { virtualUser: { select: { userId: true } } } } } } },
  });
  if (!group) return;
  // 一个席位都没有 = 群已离开 Orca：@ 谁也到不了，发送前就拒掉
  if (!group.members.length) throw new Error("这个群已经不在 Orca 里了，不能再发送消息");
  const memberUserIds = new Set(group.members.map((m) => m.bot.virtualUser?.userId).filter((x): x is string => !!x));
  if (!mentionIds.some((id) => memberUserIds.has(id))) throw new Error("请 @ 群里的 Bot，消息会发到它在 Orca 群组里的会话");
}

/** Orca 原生群聊的名称与成员由 Orca 同步：OA 里不能改名、加减成员、转让或退出 */
export async function assertNotOrcaNativeGroup(client: DbClient, conversationId: string): Promise<void> {
  if (await orcaNativeGroupOf(client, conversationId)) throw new Error("Orca 原生群聊的名称与成员由 Orca 同步，不能在 OA 中修改");
}

/**
 * 中央成员门控（所有 IM 读写路径经此门；成员行被强行插入也不足以获得可见性）：
 * - Orca 原生群聊：插件开启且 viewer 是群组所有者本人（canAccessOrcaNativeGroup）；
 * - Orca DM：插件开启且 viewer 可访问该 bot（Bot 已移除则没有人可访问，靠留下的成员行认出对端）；
 * - 其余会话恒 true（成员资格由调用方检查）。
 */
export async function isOrcaDirectAllowed(client: DbClient, conversationId: string, userId: string): Promise<boolean> {
  const group = await orcaNativeGroupOf(client, conversationId);
  if (group) return canAccessOrcaNativeGroup(group, { id: userId }) && (await isOrcaPluginEnabled(client));
  const peer = await orcaDirectPeer(client, conversationId, userId);
  if (!peer) return true;
  if (!(await isOrcaPluginEnabled(client))) return false;
  return hasOrcaBotCapability(client, { id: userId }, peer.botId, "view");
}
