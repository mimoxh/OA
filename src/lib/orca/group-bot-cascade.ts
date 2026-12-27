/**
 * v5 Phase 3：普通群里的私有 Bot 跟「拉它进群的人」（OrcaGroupBotMember.addedById；为空按所有者）绑定（不依赖 next/*）。
 * 拉入人离开 / 被移出群（introducer_left）、拉入人的授权降到 use 以下（grant_revoked）、所有者账号停用（owner_deactivated）时，
 * Bot 自动退出该群：删除 Bot 的虚拟成员行与 OrcaGroupBotMember 行，记一条 Bot 专属审计（只有 Bot 的可见者能看到），
 * 成员变更的实时事件只推给群里能看到该 Bot 的人。支线历史（伴生会话）保留；群解散时这些行随群 FK 级联删除。
 * 节点记录被删除时，它的 Bot 也退出所有非原生群（cascadeNodeRemovedGroups）。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { hasRealtimeBuffer, queueEvent, withRealtimeBuffer } from "@/lib/realtime/buffer";
import type { BotLeaveReason } from "./bot-member-cascade";
import { orcaBotAudienceIds, orcaBotsAudienceIds, ownedBotWhere } from "./ownership";
import { runSqliteImmediateTx } from "./v3/tx";

const GROUP_REASON_TEXT: Record<BotLeaveReason, string> = {
  introducer_left: "拉它进群的人已离开群聊",
  grant_revoked: "拉它进群的人的使用授权已被收回",
  owner_deactivated: "AI 助手的所有者账号已停用",
};

/** 一只 Bot 退出一个普通群；既无 OrcaGroupBotMember 行也无虚拟成员行时什么都不做。返回是否有改动 */
export async function cascadeBotLeavesGroup(
  client: DbClient,
  input: { conversationId: string; botId: string; actorId: string | null; reason: BotLeaveReason },
): Promise<boolean> {
  // 收回授权等入口不在实时缓冲里：自带缓冲，事务提交后再投递
  if (!hasRealtimeBuffer()) {
    const { result, flush } = await withRealtimeBuffer(() => cascadeBotLeavesGroup(client, input));
    await flush().catch(() => undefined);
    return result;
  }
  return runSqliteImmediateTx(client, async (tx) => {
    const bot = await tx.orcaBot.findUnique({ where: { id: input.botId }, select: { name: true, virtualUser: { select: { userId: true } } } });
    if (!bot) return false;
    const virtualUserId = bot.virtualUser?.userId ?? null;
    const row = await tx.orcaGroupBotMember.deleteMany({ where: { conversationId: input.conversationId, botId: input.botId } });
    const member = virtualUserId ? await tx.conversationMember.deleteMany({ where: { conversationId: input.conversationId, userId: virtualUserId } }) : { count: 0 };
    if (!row.count && !member.count) return false;
    await audit(tx, {
      entityType: "orca_bot",
      entityId: input.botId,
      action: "group_bot_removed",
      // 只写 Bot 名与原因：审计只给 Bot 的可见者看，他们未必在这个群里，因此不写群名
      detail: `Bot「${bot.name}」已退出一个群聊（${GROUP_REASON_TEXT[input.reason]}）`,
      userId: input.actorId,
    });
    const audience = new Set(await orcaBotAudienceIds(tx, input.botId));
    const members = await tx.conversationMember.findMany({ where: { conversationId: input.conversationId }, select: { userId: true } });
    const recipients = members.map((m) => m.userId).filter((id) => audience.has(id));
    if (recipients.length) queueEvent(recipients, { type: "conversation.updated", conversationId: input.conversationId });
    return true;
  });
}

/** 拉入人离开 / 被移出群：他拉进来的 Bot（addedById 为空时按所有者是拉入人）全部退出该群 */
export async function cascadeIntroducerLeftGroup(client: DbClient, input: { conversationId: string; userId: string; actorId: string | null }): Promise<void> {
  const rows = await client.orcaGroupBotMember.findMany({
    where: { conversationId: input.conversationId, OR: [{ addedById: input.userId }, { addedById: null, bot: ownedBotWhere(input.userId) }] },
    select: { botId: true },
  });
  for (const r of rows) await cascadeBotLeavesGroup(client, { conversationId: input.conversationId, botId: r.botId, actorId: input.actorId, reason: "introducer_left" });
}

/** 拉入人对 Bot 的授权降到 use 以下：他拉进各群的这只 Bot 全部退出（所有者本人拉入的不受影响；所有者永远不会被收回） */
export async function cascadeGrantRevokedGroups(client: DbClient, input: { botId: string; granteeUserId: string; actorId: string | null }): Promise<void> {
  const owned = await client.orcaBot.count({ where: { id: input.botId, ...ownedBotWhere(input.granteeUserId) } });
  if (owned) return;
  const rows = await client.orcaGroupBotMember.findMany({ where: { botId: input.botId, addedById: input.granteeUserId }, select: { conversationId: true } });
  for (const r of rows) await cascadeBotLeavesGroup(client, { conversationId: r.conversationId, botId: input.botId, actorId: input.actorId, reason: "grant_revoked" });
}

/** 所有者账号停用：他名下的 Bot 退出所有普通群（恢复账号不会自动回群） */
export async function cascadeOwnerDeactivatedGroups(client: DbClient, input: { botIds: readonly string[]; actorId: string | null }): Promise<void> {
  if (!input.botIds.length) return;
  const rows = await client.orcaGroupBotMember.findMany({ where: { botId: { in: [...input.botIds] } }, select: { conversationId: true, botId: true } });
  for (const r of rows) await cascadeBotLeavesGroup(client, { conversationId: r.conversationId, botId: r.botId, actorId: input.actorId, reason: "owner_deactivated" });
}

/**
 * 节点记录被删除：它的 Bot 退出所有非原生群（普通群，以及项目群里静默加入、没有 OrcaGroupBotMember 行的）。
 * 必须在删节点之前、同一事务里调用：映射和授权随节点级联删除，之后既认不出哪些成员行是它的 Bot，也不知道该通知谁。
 * 原生群按席位收敛（reconcileOrcaNativeGroups）；单聊的成员行留着，门控靠它认出对端是已移除的 Bot（isOrcaDirectAllowed）。
 */
export async function cascadeNodeRemovedGroups(tx: DbClient, nodeId: string): Promise<void> {
  const where = {
    conversation: { type: "GROUP", orcaNativeGroup: null },
    user: { orcaVirtualBot: { bot: { host: { nodeId } } } },
  } satisfies Prisma.ConversationMemberWhereInput;
  const rows = await tx.conversationMember.findMany({
    where,
    select: { conversationId: true, user: { select: { orcaVirtualBot: { select: { botId: true } } } } },
  });
  if (!rows.length) return;
  await tx.conversationMember.deleteMany({ where });
  const botsByConv = new Map<string, Set<string>>();
  for (const r of rows) {
    const botId = r.user.orcaVirtualBot?.botId;
    if (!botId) continue;
    let ids = botsByConv.get(r.conversationId);
    if (!ids) botsByConv.set(r.conversationId, (ids = new Set()));
    ids.add(botId);
  }
  for (const [conversationId, botIds] of botsByConv) {
    // 不写审计：已删除 Bot 的审计行对所有人都隐藏
    const audience = new Set(await orcaBotsAudienceIds(tx, [...botIds]));
    if (!audience.size) continue;
    const members = await tx.conversationMember.findMany({ where: { conversationId }, select: { userId: true } });
    const recipients = members.map((m) => m.userId).filter((id) => audience.has(id));
    if (recipients.length) queueEvent(recipients, { type: "conversation.updated", conversationId });
  }
}
