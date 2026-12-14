/**
 * Orca v5 #14：私有 Bot 在普通 OA 群里（不依赖 next/*、不依赖 im/service，供 im/queries 与 im/service 共用）。
 *
 * 私有 Bot 以受控虚拟用户进群，另记一行 OrcaGroupBotMember（谁拉进来的、私密支线话题）。
 * 群成员列表、成员数、@ 候选、已读回执只对能 view 该 Bot 的人（所有者 + 被授权人）包含它；
 * 群主、超管、其他成员看不到任何痕迹。能力判定一律经 ownership.ts（view / use），无超管旁路；
 * 插件关闭时 Bot 成员对所有人隐藏。
 */
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled } from "./guard";
import { hasOrcaBotCapability, orcaBotCapabilityWhere } from "./ownership";

/** viewer 能看到（view）的全部 Bot id；插件关闭时为空 */
export async function viewerVisibleOrcaBotIds(client: DbClient, viewerId: string): Promise<Set<string>> {
  if (!(await isOrcaPluginEnabled(client))) return new Set();
  const rows = await client.orcaBot.findMany({ where: orcaBotCapabilityWhere(viewerId, "view"), select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** 一批会话里的 Orca 虚拟用户成员：conversationId → (userId → botId) */
export async function orcaMembersOf(client: DbClient, conversationIds: readonly string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!conversationIds.length) return out;
  const rows = await client.conversationMember.findMany({
    where: { conversationId: { in: [...conversationIds] }, user: { orcaVirtualBot: { isNot: null } } },
    select: { conversationId: true, userId: true, user: { select: { orcaVirtualBot: { select: { botId: true } } } } },
  });
  for (const r of rows) {
    const botId = r.user.orcaVirtualBot?.botId;
    if (!botId) continue;
    let m = out.get(r.conversationId);
    if (!m) out.set(r.conversationId, (m = new Map()));
    m.set(r.userId, botId);
  }
  return out;
}

/** 群成员 userId 是否对 viewer 隐藏（Orca 虚拟用户且 viewer 看不到该 Bot） */
export function isHiddenOrcaMember(userId: string, orcaMembers: ReadonlyMap<string, string> | undefined, visibleBotIds: ReadonlySet<string>): boolean {
  const botId = orcaMembers?.get(userId);
  return !!botId && !visibleBotIds.has(botId);
}

/** 普通群实时事件的真人接收人：去掉所有 Orca 虚拟用户（Bot 不连实时通道，也不该出现在接收人里） */
export async function withoutOrcaMembers(client: DbClient, conversationId: string, ids: readonly string[]): Promise<string[]> {
  const orca = (await orcaMembersOf(client, [conversationId])).get(conversationId);
  return orca?.size ? ids.filter((id) => !orca.has(id)) : [...ids];
}

/** 当前 actor 能否把该 Bot 拉进 / 移出普通群：插件开启 + use 能力 */
export async function canOperateGroupBot(client: DbClient, actorId: string, botId: string): Promise<boolean> {
  if (!(await isOrcaPluginEnabled(client))) return false;
  return hasOrcaBotCapability(client, { id: actorId }, botId, "use");
}

export type GroupAddableOrcaBot = { botId: string; userId: string; name: string; avatarColor: string };

/** 群设置「拉入我的 Orca Bot」候选：viewer 有 use 能力、带虚拟用户的 Bot（插件关闭时为空） */
export async function listGroupAddableOrcaBots(client: DbClient, viewerId: string): Promise<GroupAddableOrcaBot[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const bots = await client.orcaBot.findMany({
    where: { AND: [orcaBotCapabilityWhere(viewerId, "use"), { virtualUser: { isNot: null } }] },
    select: { id: true, virtualUser: { select: { userId: true, user: { select: { name: true, avatarColor: true, active: true } } } } },
    orderBy: { name: "asc" },
    take: 100,
  });
  return bots
    .filter((b) => b.virtualUser?.user.active)
    .map((b) => ({ botId: b.id, userId: b.virtualUser!.userId, name: b.virtualUser!.user.name, avatarColor: b.virtualUser!.user.avatarColor }));
}
