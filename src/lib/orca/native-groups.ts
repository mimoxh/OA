/**
 * Orca v5 #12：Orca 原生群组 → OA 群聊（不依赖 next/*）。
 *
 * Orca 的原生群组在同步载荷里表现为各成员 Bot 名下的群会话（chatKind = "group"，带群名与群工作区 key）。
 * 服务端按「所有者 + 群工作区 key（缺省用群名）」去重：同一 Orca 群组无论被几个 Bot、几个节点上报，所有者在 OA 里只有一个群聊。
 * 群聊只有所有者一个真人成员，成员 Bot 以受控虚拟用户入群（供 @ 候选与回复落库）；
 * 可见性由 im-dm 的中央门控按 ownership.canAccessOrcaNativeGroup 判定，被授权人、超管、群外任何人一律看不到。
 */
import type { DbClient } from "@/lib/db";
import { appendMessage } from "@/lib/im/service";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
import { publish } from "@/lib/realtime/publish";
import { orcaBotOwnerId } from "./ownership";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { runSqliteImmediateTx } from "./v3/tx";

const GROUP_NAME_MAX = 40;

/** 同步载荷里一条会话中与群组归并相关的字段（v3 sessions[] 与 Bridge groups[] 共用） */
export type NativeGroupSessionReport = {
  orcaSessionId: string;
  orcaBotId?: string | null;
  chatKind?: string | null;
  groupName?: string | null;
  workspaceKey?: string | null;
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

/** 纯函数：把载荷里的群会话（与可选 groups 段）归并成去重后的群组 */
export function deriveNativeGroups(sessions: readonly NativeGroupSessionReport[], groups: readonly NativeGroupReport[] = []): DerivedNativeGroup[] {
  const out = new Map<string, DerivedNativeGroup>();
  const add = (key: { groupKey: string; name: string }, member: { orcaBotId: string; orcaSessionId: string }) => {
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

/**
 * Bridge 同步后调用：把本节点上报的群会话归并进所有者的 OA 群聊（新建 / 改名 / 补成员），幂等。
 * 返回本次新建或变更的群聊 id。
 */
export async function syncOrcaNativeGroups(
  client: DbClient,
  input: { hostId: string; hostKey: string; sessions: readonly NativeGroupSessionReport[]; groups?: readonly NativeGroupReport[] },
  now = new Date(),
): Promise<string[]> {
  const derived = deriveNativeGroups(input.sessions, input.groups ?? []);
  if (!derived.length) return [];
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
  type Bucket = { ownerId: string; groupKey: string; name: string; members: { botId: string; sessionId: string }[] };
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
  if (!buckets.size) return [];

  const virtualUserByBot = new Map<string, string>();
  for (const bot of bots) virtualUserByBot.set(bot.id, (await ensureOrcaBotVirtualUser(client, bot)).userId);

  const changed: { ownerId: string; conversationId: string }[] = [];
  for (const bucket of buckets.values()) {
    const displayName = bucket.name.slice(0, GROUP_NAME_MAX) || "Orca 群组";
    const result = await runSqliteImmediateTx(client, async (tx) => {
      let created = false;
      let renamed = false;
      let group = await tx.orcaNativeGroup.findUnique({ where: { ownerUserId_groupKey: { ownerUserId: bucket.ownerId, groupKey: bucket.groupKey } } });
      if (!group) {
        const conv = await tx.conversation.create({
          data: { type: "GROUP", name: displayName, ownerId: bucket.ownerId, members: { create: [{ userId: bucket.ownerId, role: "OWNER" }] } },
        });
        group = await tx.orcaNativeGroup.create({
          data: { ownerUserId: bucket.ownerId, groupKey: bucket.groupKey, name: displayName, conversationId: conv.id, lastSyncedAt: now },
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
        group = await tx.orcaNativeGroup.update({ where: { id: group.id }, data: { name: displayName, lastSyncedAt: now } });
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
      }
      return { conversationId: group.conversationId, changed: created || renamed || membersAdded };
    });
    if (result.changed) changed.push({ ownerId: bucket.ownerId, conversationId: result.conversationId });
  }
  for (const c of changed) await notifyOwner(c.ownerId, c.conversationId);
  return changed.map((c) => c.conversationId);
}
