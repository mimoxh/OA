/**
 * Orca v5 #12：Orca 原生群组 → OA 群聊（不依赖 next/*）。
 *
 * Orca 的原生群组在同步载荷里表现为各成员 Bot 名下的群会话（chatKind = "group"，带群名与群工作区 key）。
 * 服务端按「所有者 + 群工作区 key（缺省用群名）」去重：同一 Orca 群组无论被几个 Bot、几个节点上报，所有者在 OA 里只有一个群聊。
 * 群聊只有所有者一个真人成员，成员 Bot 以受控虚拟用户入群（供 @ 候选与回复落库）；
 * 可见性由 im-dm 的中央门控按 ownership.canAccessOrcaNativeGroup 判定，被授权人、超管、群外任何人一律看不到。
 *
 * 席位（OrcaNativeGroupMember）决定哪些 Bot 在群里：查询层的成员列表与成员数都读席位，不读 ConversationMember。
 * 一个席位都没有 = 群组已离开 Orca（已失效）：这是推导出来的，不落库 —— 级联删除不可能忘记置位，
 * 升级前留下的孤儿群不需要迁移，重新上报时席位回来了群聊也就自己恢复了。
 */
import type { DbClient } from "@/lib/db";
import { appendMessage } from "@/lib/im/service";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
import { publish } from "@/lib/realtime/publish";
import { audit } from "@/lib/services/notify";
import { assertOrcaPluginEnabled, OrcaPluginError, recordOrcaDeniedAudit, reloadFreshUserForTx, withDeferredDeniedAudits, type OrcaActor } from "./guard";
import { canAccessOrcaNativeGroup, orcaBotOwnerId } from "./ownership";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { isHardClosedChatState } from "./v3/chat-state";
import { runSqliteImmediateTx } from "./v3/tx";

const GROUP_NAME_MAX = 40;

/** 同步载荷里一条会话中与群组归并相关的字段（v3 sessions[] 与 Bridge groups[] 共用） */
export type NativeGroupSessionReport = {
  orcaSessionId: string;
  orcaBotId?: string | null;
  chatKind?: string | null;
  groupName?: string | null;
  workspaceKey?: string | null;
  state?: string | null;
};

/** Bridge 3.6.0+ 载荷可选的 groups 段（与 sessions 同源归并，服务端两者取并集） */
export type NativeGroupReport = {
  groupKey?: string | null;
  workspaceKey?: string | null;
  name?: string | null;
  members: { orcaBotId: string; orcaSessionId: string }[];
};

export type DerivedNativeGroup = {
  groupKey: string;
  name: string;
  members: { orcaBotId: string; orcaSessionId: string }[];
};

/** 本轮上报落进群聊的席位（群组行 id + 会话行 id）：完整盘点对账缺失席位的依据 */
export type NativeGroupSeat = { groupId: string; sessionId: string };

function cleanGroupName(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** 去重键：有群工作区 key 用 ws:<key>，否则 name:<群名>；两者都没有不算群组 */
export function nativeGroupKeyOf(input: { workspaceKey?: string | null; groupName?: string | null }): { groupKey: string; name: string } | null {
  const workspaceKey = (input.workspaceKey ?? "").trim();
  const name = cleanGroupName(input.groupName);
  if (workspaceKey) return { groupKey: `ws:${workspaceKey}`, name: name || workspaceKey };
  if (name) return { groupKey: `name:${name}`, name };
  return null;
}

/** 纯函数：把载荷里的群会话（与可选 groups 段）归并成去重后的群组；硬关闭的席位不是群成员（3.6.0 及以前的 Bridge 会把它们一并归进 groups[]，这里两边都跳过） */
export function deriveNativeGroups(sessions: readonly NativeGroupSessionReport[], groups: readonly NativeGroupReport[] = []): DerivedNativeGroup[] {
  const closedSeatIds = new Set(sessions.filter((s) => s.orcaSessionId && isHardClosedChatState(s.state)).map((s) => s.orcaSessionId));
  const out = new Map<string, DerivedNativeGroup>();
  const add = (key: { groupKey: string; name: string }, member: { orcaBotId: string; orcaSessionId: string }) => {
    if (closedSeatIds.has(member.orcaSessionId)) return;
    const entry = out.get(key.groupKey) ?? { groupKey: key.groupKey, name: key.name, members: [] };
    if (!entry.members.some((m) => m.orcaSessionId === member.orcaSessionId)) entry.members.push(member);
    out.set(key.groupKey, entry);
  };
  for (const s of sessions) {
    if (s.chatKind !== "group" || !s.orcaBotId || !s.orcaSessionId) continue;
    const key = nativeGroupKeyOf({ workspaceKey: s.workspaceKey, groupName: s.groupName });
    if (key) add(key, { orcaBotId: s.orcaBotId, orcaSessionId: s.orcaSessionId });
  }
  for (const g of groups) {
    const key = nativeGroupKeyOf({ workspaceKey: g.workspaceKey, groupName: g.name });
    if (!key) continue;
    for (const m of g.members) if (m.orcaBotId && m.orcaSessionId) add(key, m);
  }
  return [...out.values()];
}

async function notifyOwner(ownerId: string, conversationId: string) {
  const event = { type: "conversation.updated", conversationId };
  try {
    if (hasRealtimeBuffer()) queueEvent([ownerId], event);
    else await publish([{ userIds: [ownerId], event }]);
  } catch {
    // 实时推送失败不影响同步
  }
}

/** 按「所有者 + 去重键」分好的一桶成员（botId/sessionId 都是数据库行 id） */
type Bucket = { ownerId: string; groupKey: string; name: string; members: { botId: string; sessionId: string }[] };

const groupRowSelect = { id: true, conversationId: true, name: true, _count: { select: { members: true } } } as const;

/**
 * 给一桶上报成员找它归属的群聊：先按所有者 + 去重键命中；找不到时按席位找 —— 一条席位只属于一个 Orca 群组，
 * 群改了名（或这轮没能读到群工作区）时同一批席位还在老群里。只认领席位全在本节点的群（多机共享的群不能把
 * 别人的席位一起搬走），键已在本轮报告里的群不重复认领。都找不到返回 null，由调用方新建。
 */
async function findReportedGroup(tx: DbClient, bucket: Bucket, input: { hostId: string; groupKeys: ReadonlySet<string> }) {
  const byKey = await tx.orcaNativeGroup.findUnique({
    where: { ownerUserId_groupKey: { ownerUserId: bucket.ownerId, groupKey: bucket.groupKey } },
    select: groupRowSelect,
  });
  if (byKey) return byKey;
  const sessionIds = [...new Set(bucket.members.map((m) => m.sessionId))];
  return tx.orcaNativeGroup.findFirst({
    where: {
      ownerUserId: bucket.ownerId,
      groupKey: { notIn: [...input.groupKeys] },
      members: { some: { sessionId: { in: sessionIds } }, every: { bot: { hostId: input.hostId } } },
    },
    orderBy: { createdAt: "asc" },
    select: groupRowSelect,
  });
}

/**
 * Bridge 同步后调用：把本节点上报的群会话归并进所有者的 OA 群聊（新建 / 改名 / 补成员），幂等。
 * complete = 本轮是权威完整盘点（complete.groups === true）：只有这时才把找到的群聊改写为本轮的去重键。
 * 不完整的一轮可能只是没读到群工作区，它给出的键不可信，写进去会让别的机器上的同名群组误认到这里。
 * 返回本轮落进群聊的席位（供完整盘点对账缺失席位）。
 */
export async function syncOrcaNativeGroups(
  client: DbClient,
  input: { hostId: string; hostKey: string; sessions: readonly NativeGroupSessionReport[]; groups?: readonly NativeGroupReport[]; complete?: boolean },
  now = new Date(),
): Promise<NativeGroupSeat[]> {
  const derived = deriveNativeGroups(input.sessions, input.groups ?? []);
  const orcaBotIds = [...new Set(derived.flatMap((g) => g.members.map((m) => m.orcaBotId)))];
  const bots = await client.orcaBot.findMany({
    where: { hostId: input.hostId, orcaBotId: { in: orcaBotIds } },
    select: { id: true, orcaBotId: true, name: true, roleTag: true, ownerUserId: true, host: { select: { node: { select: { createdById: true } } } } },
  });
  const botByOrcaId = new Map(bots.map((b) => [b.orcaBotId, b]));
  const sessionKeys = [...new Set(derived.flatMap((g) => g.members.map((m) => `${input.hostKey}:${m.orcaSessionId}`)))];
  const sessionRows = await client.orcaSession.findMany({ where: { sessionKey: { in: sessionKeys } }, select: { id: true, sessionKey: true, botId: true } });
  const sessionByKey = new Map(sessionRows.map((s) => [s.sessionKey, s]));

  // 按「所有者 + 去重键」分桶：同一节点的 Bot 归同一所有者；无主 Bot 的群会话不建群
  const buckets = new Map<string, Bucket>();
  for (const g of derived) {
    for (const m of g.members) {
      const bot = botByOrcaId.get(m.orcaBotId);
      const session = sessionByKey.get(`${input.hostKey}:${m.orcaSessionId}`);
      const ownerId = bot ? orcaBotOwnerId(bot) : null;
      if (!bot || !session || !ownerId || (session.botId && session.botId !== bot.id)) continue;
      const key = `${ownerId}\u0000${g.groupKey}`;
      const bucket = buckets.get(key) ?? { ownerId, groupKey: g.groupKey, name: g.name, members: [] };
      bucket.members.push({ botId: bot.id, sessionId: session.id });
      buckets.set(key, bucket);
    }
  }

  const virtualUserByBot = new Map<string, string>();
  for (const bot of bots) virtualUserByBot.set(bot.id, (await ensureOrcaBotVirtualUser(client, bot)).userId);

  const reportKeys = new Set(derived.map((g) => g.groupKey));
  const reportedSeats: NativeGroupSeat[] = [];
  const changed: { ownerId: string; conversationId: string }[] = [];
  for (const bucket of buckets.values()) {
    const displayName = bucket.name.slice(0, GROUP_NAME_MAX) || "Orca 群组";
    const result = await runSqliteImmediateTx(client, async (tx) => {
      let created = false;
      let renamed = false;
      let group = await findReportedGroup(tx, bucket, { hostId: input.hostId, groupKeys: reportKeys });
      const hadSeats = (group?._count.members ?? 0) > 0;
      if (!group) {
        const conv = await tx.conversation.create({
          data: { type: "GROUP", name: displayName, ownerId: bucket.ownerId, members: { create: [{ userId: bucket.ownerId, role: "OWNER" }] } },
        });
        group = await tx.orcaNativeGroup.create({
          data: { ownerUserId: bucket.ownerId, groupKey: bucket.groupKey, name: displayName, conversationId: conv.id, lastSyncedAt: now },
          select: groupRowSelect,
        });
        await appendMessage(tx, {
          conversationId: conv.id,
          senderId: null,
          type: "SYSTEM",
          content: { text: `已从 Orca 同步群组「${displayName}」` },
          text: `已从 Orca 同步群组「${displayName}」`,
          readBy: bucket.ownerId,
        });
        created = true;
      } else {
        if (group.name !== displayName) {
          await tx.conversation.update({ where: { id: group.conversationId }, data: { name: displayName } });
          renamed = true;
        }
        await tx.orcaNativeGroup.update({
          where: { id: group.id },
          data: { name: displayName, lastSyncedAt: now, ...(input.complete ? { groupKey: bucket.groupKey } : {}) },
        });
        // 所有者成员行被删（如退群前的历史数据）时补回，保证所有者始终能看到自己的群组
        await tx.conversationMember.upsert({
          where: { conversationId_userId: { conversationId: group.conversationId, userId: bucket.ownerId } },
          create: { conversationId: group.conversationId, userId: bucket.ownerId, role: "OWNER" },
          update: {},
        });
      }
      let membersAdded = false;
      for (const m of bucket.members) {
        const virtualUserId = virtualUserByBot.get(m.botId);
        if (virtualUserId) {
          const existing = await tx.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: group.conversationId, userId: virtualUserId } } });
          if (!existing) {
            await tx.conversationMember.create({ data: { conversationId: group.conversationId, userId: virtualUserId, lastReadSeq: 0 } });
            membersAdded = true;
          }
        }
        await tx.orcaNativeGroupMember.upsert({
          where: { groupId_sessionId: { groupId: group.id, sessionId: m.sessionId } },
          create: { groupId: group.id, botId: m.botId, sessionId: m.sessionId },
          update: { botId: m.botId },
        });
        reportedSeats.push({ groupId: group.id, sessionId: m.sessionId });
      }
      // 席位归零过的群重新来了席位，即使什么也没改也要通知所有者刷新掉「已失效」
      return { conversationId: group.conversationId, changed: created || renamed || membersAdded || !hadSeats };
    });
    if (result.changed) changed.push({ ownerId: bucket.ownerId, conversationId: result.conversationId });
  }
  for (const c of changed) await notifyOwner(c.ownerId, c.conversationId);
  return reportedSeats;
}

/**
 * 唯一的一致性收敛步骤（同步对账与移除节点记录共用）：把群里没有席位的 Bot 虚拟用户成员行删掉。
 * 真人成员与消息永远不动。返回删过行的群组（所有者 + 会话 id）。
 */
export async function reconcileOrcaNativeGroups(tx: DbClient, groupIds: readonly string[]): Promise<{ ownerUserId: string; conversationId: string }[]> {
  const groups = await tx.orcaNativeGroup.findMany({
    where: { id: { in: [...new Set(groupIds)] } },
    select: { ownerUserId: true, conversationId: true, members: { select: { bot: { select: { virtualUser: { select: { userId: true } } } } } } },
  });
  const out: { ownerUserId: string; conversationId: string }[] = [];
  for (const group of groups) {
    const seated = group.members.map((m) => m.bot.virtualUser?.userId).filter((x): x is string => !!x);
    const { count } = await tx.conversationMember.deleteMany({
      where: { conversationId: group.conversationId, user: { isBot: true }, userId: { notIn: seated } },
    });
    if (count > 0) out.push({ ownerUserId: group.ownerUserId, conversationId: group.conversationId });
  }
  return out;
}

/**
 * 完整盘点后对账本节点的席位：库里有、本轮没报上来的席位（群被删、Bot 被移出群）删掉，再删掉受影响群聊里没有席位的 Bot 成员行。
 * 只动本节点（hostId）的席位：别的机器上的群就算同名也互不干涉。提交后通知成员行有变化的群聊所有者。
 */
export async function retireMissingSeats(client: DbClient, input: { hostId: string; reported: readonly NativeGroupSeat[] }): Promise<void> {
  const reportedKeys = new Set(input.reported.map((r) => `${r.groupId}/${r.sessionId}`));
  const changed = await runSqliteImmediateTx(client, async (tx) => {
    const seats = await tx.orcaNativeGroupMember.findMany({ where: { bot: { hostId: input.hostId } }, select: { groupId: true, sessionId: true } });
    const missing = seats.filter((s) => !reportedKeys.has(`${s.groupId}/${s.sessionId}`));
    for (const seat of missing) {
      await tx.orcaNativeGroupMember.deleteMany({ where: { groupId: seat.groupId, sessionId: seat.sessionId } });
    }
    const groupIds = [...new Set([...input.reported.map((r) => r.groupId), ...missing.map((s) => s.groupId)])];
    return reconcileOrcaNativeGroups(tx, groupIds);
  });
  for (const c of changed) await notifyOwner(c.ownerUserId, c.conversationId);
}

/**
 * 手动删除已失效的 Orca 原生群聊（仅群组所有者本人；超管无旁路）。
 * 还在和 Orca 同步（还有席位）的群 409；他人的与不存在的群聊同一个 404，且他人尝试留一条不含群名的拒绝审计。
 */
export async function deleteStaleOrcaNativeGroup(client: DbClient, actor: OrcaActor, conversationId: string): Promise<void> {
  return withDeferredDeniedAudits(client, async () => {
    const check = async (c: DbClient, user: OrcaActor) => {
      await assertOrcaPluginEnabled(c);
      const group = await c.orcaNativeGroup.findUnique({
        where: { conversationId },
        select: { id: true, ownerUserId: true, _count: { select: { members: true } } },
      });
      if (!group || !canAccessOrcaNativeGroup(group, user)) {
        // 审计对其他管理员可见：绝不写群组或 Bot 的名字
        if (group) await recordOrcaDeniedAudit(c, user, "conversation", conversationId, "越权操作被拦截：删除已失效的 Orca 原生群聊（delete_stale_native_group）");
        throw new OrcaPluginError(404, "not_found", "群聊不存在或已删除");
      }
      if (group._count.members > 0) throw new OrcaPluginError(409, "native_group_active", "这个群还在和 Orca 同步，不能删除");
    };
    await check(client, actor);
    await runSqliteImmediateTx(client, async (tx) => {
      const fresh = await reloadFreshUserForTx(tx, actor);
      await check(tx, fresh);
      const messageCount = await tx.message.count({ where: { conversationId } });
      // 会话一删，群组行、席位、成员行、消息全部经外键级联随之删除
      await tx.conversation.delete({ where: { id: conversationId } });
      await audit(tx, {
        entityType: "conversation",
        entityId: conversationId,
        action: "delete",
        detail: `删除已失效的 Orca 原生群聊（消息 ${messageCount} 条）`,
        userId: fresh.id,
      });
      queueEvent([fresh.id], { type: "conversation.removed", conversationId });
    });
  });
}
