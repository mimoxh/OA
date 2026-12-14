/**
 * Orca v5 #14 / #15：私有 Bot 在普通 OA 群里（不依赖 next/*、不依赖 im/service，供 im/queries 与 im/service 共用）。
 *
 * 私有 Bot 以受控虚拟用户进群，另记一行 OrcaGroupBotMember（谁拉进来的、私密支线话题）。
 * 群成员列表、成员数、@ 候选、已读回执只对能 view 该 Bot 的人（所有者 + 被授权人）包含它；
 * 群主、超管、其他成员看不到任何痕迹。能力判定一律经 ownership.ts（view / use），无超管旁路；
 * 插件关闭时 Bot 成员对所有人隐藏。
 *
 * #15 私密支线：@ 该 Bot 的消息、回复 / 话题跟随它们的消息、Bot 的回复与拍板卡都打上 Message.orcaBranchBotId；
 * 消息列表、话题、搜索、未读数、最后一条消息、回执、实时事件与推送都只对能 view 该 Bot 的人包含这些消息。
 * 其他人（含群主、超管）给该 Bot 发消息或回复支线消息 → 拒绝、零写入、零推送（越权 @ 另记拒绝审计）。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled, recordOrcaDeniedAudit } from "./guard";
import { hasOrcaBotCapability, orcaBotCapabilityWhere, orcaBotsAudienceIds } from "./ownership";

/** 支线发送规则被拒（调用方原样把 message 作为用户可读的错误） */
export class OrcaGroupBranchError extends Error {}

/** viewer 能看到（view）的全部 Bot id；插件关闭时为空 */
export async function viewerVisibleOrcaBotIds(client: DbClient, viewerId: string): Promise<Set<string>> {
  if (!(await isOrcaPluginEnabled(client))) return new Set();
  const rows = await client.orcaBot.findMany({ where: orcaBotCapabilityWhere(viewerId, "view"), select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** 消息可见性条件（#15）：非支线消息，或支线 Bot 对 viewer 可见 */
export function branchVisibleWhere(visibleBotIds: ReadonlySet<string>): Prisma.MessageWhereInput {
  return visibleBotIds.size ? { OR: [{ orcaBranchBotId: null }, { orcaBranchBotId: { in: [...visibleBotIds] } }] } : { orcaBranchBotId: null };
}

export async function branchVisibleWhereFor(client: DbClient, viewerId: string): Promise<Prisma.MessageWhereInput> {
  return branchVisibleWhere(await viewerVisibleOrcaBotIds(client, viewerId));
}

export function isBranchVisible(msg: { orcaBranchBotId?: string | null }, visibleBotIds: ReadonlySet<string>): boolean {
  return !msg.orcaBranchBotId || visibleBotIds.has(msg.orcaBranchBotId);
}

/** 单条消息对 viewer 是否可见（非支线恒可见） */
export async function canViewBranchMessage(client: DbClient, viewerId: string, msg: { orcaBranchBotId?: string | null }): Promise<boolean> {
  if (!msg.orcaBranchBotId) return true;
  if (!(await isOrcaPluginEnabled(client))) return false;
  return hasOrcaBotCapability(client, { id: viewerId }, msg.orcaBranchBotId, "view");
}

/** 支线消息的事件 / 推送受众：给定接收人中能 view 该 Bot 的人（插件关闭时为空） */
export async function branchAudience(client: DbClient, memberIds: readonly string[], botId: string): Promise<string[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const audience = new Set(await orcaBotsAudienceIds(client, [botId], "view"));
  return memberIds.filter((id) => audience.has(id));
}

export type HiddenBranchStats = { hiddenUnread: number; lastVisibleSeq: number; lastVisibleAt: Date | null };

/**
 * 一批会话里 viewer 看不到的支线消息：已读位置之后的隐藏条数、最后一条可见消息的 seq 与时间。
 * 只对确有 viewer 看不到的支线消息的会话返回条目（其余会话零额外查询）。
 */
export async function loadHiddenBranchStats(
  client: DbClient,
  viewerId: string,
  convs: readonly { conversationId: string; lastReadSeq: number }[],
  visibleBotIds?: ReadonlySet<string>,
): Promise<Map<string, HiddenBranchStats>> {
  const out = new Map<string, HiddenBranchStats>();
  if (!convs.length) return out;
  const groups = await client.message.groupBy({
    by: ["conversationId", "orcaBranchBotId"],
    where: { conversationId: { in: convs.map((c) => c.conversationId) }, orcaBranchBotId: { not: null } },
  });
  if (!groups.length) return out;
  const visible = visibleBotIds ?? (await viewerVisibleOrcaBotIds(client, viewerId));
  const hiddenByConv = new Map<string, string[]>();
  for (const g of groups) {
    if (!g.orcaBranchBotId || visible.has(g.orcaBranchBotId)) continue;
    hiddenByConv.set(g.conversationId, [...(hiddenByConv.get(g.conversationId) ?? []), g.orcaBranchBotId]);
  }
  for (const c of convs) {
    const bots = hiddenByConv.get(c.conversationId);
    if (!bots) continue;
    const [hiddenUnread, last] = await Promise.all([
      client.message.count({ where: { conversationId: c.conversationId, orcaBranchBotId: { in: bots }, seq: { gt: c.lastReadSeq } } }),
      client.message.findFirst({
        where: { conversationId: c.conversationId, ...branchVisibleWhere(visible) },
        orderBy: { seq: "desc" },
        select: { seq: true, createdAt: true },
      }),
    ]);
    out.set(c.conversationId, { hiddenUnread, lastVisibleSeq: last?.seq ?? 0, lastVisibleAt: last?.createdAt ?? null });
  }
  return out;
}

type BranchInput = {
  conversationId: string;
  senderId: string;
  mentions: readonly string[];
  threadRootId?: string | null;
  replyToId?: string | null;
};

const BRANCH_NOT_FOUND = "@ 的成员不存在或你无权使用";

/**
 * 普通群（非 Orca 原生群）发消息前判定是否进入私密支线：返回支线 Bot id（OrcaBot.id）或 null；不合规则直接抛 OrcaGroupBranchError（不落库）。
 * - @ 了群里经 #14 拉入的私有 Bot：发送者须对它有 use（否则拒绝 + 拒绝审计；看不到的 Bot 与不存在同样措辞）；一条消息最多 @ 一个私有 Bot；
 *   不能发在公开话题里；
 * - @ 了 Orca Bot 虚拟用户但它不是本群 #14 成员：项目群里交给项目群 @Bot 话题（不进支线），其余群一律按不存在拒绝；
 * - 回复 / 话题跟随支线消息：继承其支线，发送者须能 view 该 Bot（否则与消息不存在同样拒绝）。
 */
export async function resolveGroupBranch(
  client: DbClient,
  conv: { type: string; bizType?: string | null },
  input: BranchInput,
): Promise<string | null> {
  if (conv.type !== "GROUP") return null;
  let inherited: string | null = null;
  let rootBranch: string | null = null;
  for (const [id, missing] of [
    [input.threadRootId, "话题根消息不存在"],
    [input.replyToId, "回复的消息不存在"],
  ] as const) {
    if (!id) continue;
    const ref = await client.message.findUnique({ where: { id }, select: { conversationId: true, orcaBranchBotId: true } });
    if (!ref?.orcaBranchBotId || ref.conversationId !== input.conversationId) continue;
    if (!(await canViewBranchMessage(client, input.senderId, ref))) throw new OrcaGroupBranchError(missing);
    if (inherited && inherited !== ref.orcaBranchBotId) throw new OrcaGroupBranchError(missing);
    inherited = ref.orcaBranchBotId;
    if (id === input.threadRootId) rootBranch = ref.orcaBranchBotId;
  }
  // 支线消息只能落在同一支线的话题里：公开话题里不能引用支线消息（否则话题回复数 / 参与人会泄露）
  if (inherited && input.threadRootId && rootBranch !== inherited) throw new OrcaGroupBranchError("私有 Bot 的支线消息不能发在公开话题里");

  const virtual = input.mentions.length
    ? await client.orcaBotVirtualUser.findMany({ where: { userId: { in: [...input.mentions] } }, select: { botId: true } })
    : [];
  const mentioned = [...new Set(virtual.map((v) => v.botId))];
  if (!mentioned.length) return inherited;

  const pluginOn = await isOrcaPluginEnabled(client);
  const groupBots = pluginOn
    ? new Set(
        (await client.orcaGroupBotMember.findMany({ where: { conversationId: input.conversationId, botId: { in: mentioned } }, select: { botId: true } })).map(
          (r) => r.botId,
        ),
      )
    : new Set<string>();
  const branchBots: string[] = [];
  for (const botId of mentioned) {
    if (!groupBots.has(botId)) {
      if (pluginOn && conv.bizType === "project") continue;
      throw new OrcaGroupBranchError(BRANCH_NOT_FOUND);
    }
    if (!(await hasOrcaBotCapability(client, { id: input.senderId }, botId, "use"))) {
      await recordOrcaDeniedAudit(client, { id: input.senderId }, "orca_bot", botId, "越权操作被拦截：无权在群聊里给该 Bot 发消息");
      throw new OrcaGroupBranchError(BRANCH_NOT_FOUND);
    }
    branchBots.push(botId);
  }
  if (!branchBots.length) return inherited;
  if (branchBots.length > 1) throw new OrcaGroupBranchError("一条消息只能 @ 一个私有 Bot");
  const botId = branchBots[0];
  if (inherited && inherited !== botId) throw new OrcaGroupBranchError("不能在另一个 Bot 的支线里 @ 这个 Bot");
  if (input.threadRootId && rootBranch !== botId) throw new OrcaGroupBranchError("私有 Bot 的支线消息不能发在公开话题里");
  return botId;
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
