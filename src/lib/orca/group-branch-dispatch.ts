/**
 * Orca v5 #15：普通群私密支线 ↔ Orca（不依赖 next/*）。
 *
 * - 有 use 能力的人在普通群里 @ 群里的私有 Bot（#14 拉入）→ 入队 `session.send_message`（mode = "im_branch"）：
 *   同一群 × 同一 Bot 共用一个 Orca 话题（首轮由 Bridge 新建，回执里的会话 id 记在 OrcaGroupBotMember 上，后续续聊）；
 * - Bot 的回复以 Bot 虚拟用户身份写回群里，同样是支线消息（orcaBranchBotId）；挂在该话题上的待拍板事项写成支线拍板卡；
 * - v5 Phase 3：Bot 在该话题上主动发出的后续消息（Bridge 同步回来的助手条目）也写回支线，按会话条目指纹幂等；
 *   OA 发出的用户消息不回写，回复路径已写过的回复按正文一一对应跳过；
 * - 「正在思考」气泡、回复事件与推送都只到群成员中能 view 该 Bot 的人。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { conversationUserIds } from "@/lib/im/queries";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";
import { extractLinks } from "@/lib/im/content";
import { activateOutboundBotStatus, clearBotWorkingStatusInBuffer } from "@/lib/im/webhook-bot-status";
import { hasRealtimeBuffer, withRealtimeBuffer } from "@/lib/realtime/buffer";
import { enqueueOrcaCommand, resolveCommandTarget } from "./commands";
import { branchAudience, canOperateGroupBot, publicConversationIdOf } from "./group-branch";
import { isOrcaPluginEnabled } from "./guard";
import { orcaDecisionCard } from "./native-group-messaging";
import { orcaBotAclSelect, orcaBotOwnerId, visibleBotIdsOf } from "./ownership";
import { sanitizeOrcaText } from "./redact";
import { runSqliteImmediateTx } from "./v3/tx";
import { visibleBotId, visibleBotName } from "./visible-bot-shared";

export const GROUP_BRANCH_COMMAND_MODE = "im_branch";
const MESSAGE_TEXT_MAX = 4900;

function parseMentions(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function withOwnRealtimeBuffer<T>(fn: () => Promise<T>): Promise<T> {
  if (hasRealtimeBuffer()) return fn();
  const { result, flush } = await withRealtimeBuffer(fn);
  await flush().catch(() => undefined);
  return result;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** 支线消息落库后（sendMessage 的 after 回调）：消息 @ 了支线 Bot 且发送者仍有 use 能力时入队投递指令 */
export async function dispatchGroupBranchMessage(
  client: DbClient,
  messageId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string } | null> {
  try {
    if (!(await isOrcaPluginEnabled(client))) return null;
    const msg = await client.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        conversationId: true,
        senderId: true,
        type: true,
        text: true,
        mentions: true,
        recalledAt: true,
        threadRootId: true,
        orcaBranchBotId: true,
        sender: { select: { name: true, isBot: true } },
      },
    });
    if (!msg?.orcaBranchBotId || !msg.senderId || msg.sender?.isBot || msg.type !== "TEXT" || msg.recalledAt) return null;
    // v5 Phase 3：支线消息在伴生会话里，投递、气泡与回写都按它所属的公开群
    const conversationId = await publicConversationIdOf(client, msg.conversationId);
    const conversation = await client.conversation.findUnique({ where: { id: conversationId }, select: { type: true, name: true } });
    if (conversation?.type !== "GROUP") return null;
    const botId = msg.orcaBranchBotId;
    const row = await client.orcaGroupBotMember.findUnique({
      where: { conversationId_botId: { conversationId, botId } },
      select: {
        id: true,
        orcaSessionId: true,
        sessionId: true,
        bot: {
          select: {
            name: true,
            orcaBotId: true,
            paused: true,
            host: { select: { id: true, nodeId: true, node: { select: { enabled: true } } } },
            virtualUser: { select: { userId: true, user: { select: { avatarColor: true } } } },
          },
        },
      },
    });
    const vu = row?.bot.virtualUser;
    // 只有真正 @ 了 Bot 的支线消息才投递（回复 / 跟随支线但不 @ 的消息只在支线里可见）
    if (!row || !vu || !parseMentions(msg.mentions).includes(vu.userId)) return null;
    if (row.bot.paused || row.bot.host.node?.enabled === false) return null;
    if (!(await canOperateGroupBot(client, msg.senderId, botId))) return null;

    const instruction = sanitizeOrcaText(msg.text);
    const senderName = msg.sender?.name ?? "成员";
    const groupName = (conversation.name ?? "群聊").slice(0, 40);
    const cmd = await withOwnRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) =>
        enqueueOrcaCommand(tx, {
          nodeId: row.bot.host.nodeId,
          targetInstanceId: (await resolveCommandTarget(tx, { botId })).instanceId,
          hostId: row.bot.host.id,
          sessionId: row.sessionId,
          commandType: "session.send_message",
          payload: {
            mode: GROUP_BRANCH_COMMAND_MODE,
            groupBotMemberId: row.id,
            conversationId,
            threadRootId: msg.threadRootId,
            triggerMessageId: msg.id,
            botId,
            orcaBotId: row.bot.orcaBotId,
            botName: row.bot.name,
            botUserId: vu.userId,
            orcaSessionId: row.orcaSessionId,
            subject: sanitizeOrcaText(`[群聊私密] ${groupName}`).slice(0, 120),
            instruction,
            messageText: `来自 OA 群聊「${groupName}」的 ${senderName}（私密对话，只有你的所有者与被授权人可见）：\n${instruction}`,
            senderName,
          },
          requestedById: msg.senderId,
          wakeFetch: opts.wakeFetch,
        }),
      ),
    );

    const recipients = await branchAudience(client, await conversationUserIds(client, conversationId), botId);
    if (recipients.length) {
      await activateOutboundBotStatus({
        conversationId,
        threadRootId: msg.threadRootId,
        botUserId: vu.userId,
        botName: `Orca · ${row.bot.name}`,
        botAvatar: vu.user?.avatarColor ?? "#1E293B",
        triggerMessageId: msg.id,
        runToken: randomUUID(),
        recipientUserIds: recipients,
      }).catch(() => undefined);
    }
    return { commandId: cmd.id, botId };
  } catch (e) {
    console.error("[orca] 群聊私密支线投递失败", e);
    return null;
  }
}

async function branchRecipientsOf(client: DbClient, payload: Record<string, unknown>): Promise<string[]> {
  const conversationId = str(payload.conversationId);
  const botId = str(payload.botId);
  if (!conversationId || !botId) return [];
  return branchAudience(client, await conversationUserIds(client, conversationId), botId);
}

/** 支线指令完成：记住 Orca 话题、清气泡、把回复与拍板卡写回群里（支线消息）。须在实时缓冲内调用。 */
export async function completeGroupBranchCommand(
  client: DbClient,
  cmd: { id: string },
  payload: Record<string, unknown>,
  result: { replyText: string; orcaSessionId: string | null; sessionId: string | null },
): Promise<void> {
  if (payload.mode !== GROUP_BRANCH_COMMAND_MODE) return;
  const conversationId = str(payload.conversationId);
  const botId = str(payload.botId);
  const botUserId = str(payload.botUserId);
  if (!conversationId || !botId || !botUserId) return;
  const threadRootId = str(payload.threadRootId);
  clearBotWorkingStatusInBuffer({ conversationId, threadRootId, botUserId, recipientUserIds: await branchRecipientsOf(client, payload), alwaysBroadcast: true });

  const row = await client.orcaGroupBotMember.findUnique({ where: { conversationId_botId: { conversationId, botId } }, select: { id: true } });
  // Bot 已被移出群（或插件关闭）：不再写回
  if (!row || !(await isOrcaPluginEnabled(client))) return;
  if (result.orcaSessionId || result.sessionId) {
    await client.orcaGroupBotMember.update({
      where: { id: row.id },
      data: {
        ...(result.orcaSessionId ? { orcaSessionId: result.orcaSessionId } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      },
    });
  }
  const stillMember = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: botUserId } }, select: { userId: true } });
  if (!stillMember) return;
  const text = result.replyText.replace(/\r\n?/g, "\n").trim().slice(0, MESSAGE_TEXT_MAX);
  if (text) {
    const triggerId = str(payload.triggerMessageId);
    const [trigger, root] = await Promise.all([
      triggerId ? client.message.findUnique({ where: { id: triggerId }, select: { conversationId: true, orcaBranchBotId: true } }) : null,
      threadRootId ? client.message.findUnique({ where: { id: threadRootId }, select: { conversationId: true, orcaBranchBotId: true } }) : null,
    ]);
    // 回复 / 话题只挂到同群同支线的消息上，绝不挂到公开消息下（支线消息在伴生会话里，按公开群归属判定）
    const sameGroup = async (m: { conversationId: string } | null) => !!m && (await publicConversationIdOf(client, m.conversationId)) === conversationId;
    const sameBranch = (m: { orcaBranchBotId: string | null } | null, inGroup: boolean) => inGroup && !!m && m.orcaBranchBotId === botId;
    const [triggerInGroup, rootInGroup] = await Promise.all([sameGroup(trigger), sameGroup(root)]);
    // 同步先于回执到达时，这条回复已由后续消息回写写进支线（同一 Bot、同一正文、触发消息之后）：不再重复写
    const mirrored = triggerId
      ? await client.message.findFirst({
          where: {
            senderId: botUserId,
            orcaBranchBotId: botId,
            clientMsgId: { startsWith: FOLLOWUP_CLIENT_MSG_PREFIX },
            text,
            createdAt: { gte: (await client.message.findUnique({ where: { id: triggerId }, select: { createdAt: true } }))?.createdAt ?? new Date(0) },
          },
          select: { id: true },
        })
      : null;
    if (!mirrored) await appendMessage(client, {
      conversationId,
      senderId: botUserId,
      type: "TEXT",
      content: buildPlainTiptapDoc(text),
      text,
      links: extractLinks(text),
      clientMsgId: `orca-branch-${cmd.id}`,
      replyToId: sameBranch(trigger, triggerInGroup) ? triggerId : null,
      threadRootId: sameBranch(root, rootInGroup) ? threadRootId : null,
      orcaBranchBotId: botId,
      readBy: null,
    });
  }
  await mirrorBranch(client, conversationId, botId);
}

/** 支线指令失败：只清除气泡（不向群里刷错误） */
export async function failGroupBranchCommand(client: DbClient, payload: Record<string, unknown>): Promise<void> {
  if (payload.mode !== GROUP_BRANCH_COMMAND_MODE) return;
  const conversationId = str(payload.conversationId);
  const botUserId = str(payload.botUserId);
  if (!conversationId || !botUserId) return;
  clearBotWorkingStatusInBuffer({
    conversationId,
    threadRootId: str(payload.threadRootId),
    botUserId,
    recipientUserIds: await branchRecipientsOf(client, payload),
    alwaysBroadcast: true,
  });
}

const FOLLOWUP_CLIENT_MSG_PREFIX = "obr:";
const FOLLOWUP_ENTRIES_PER_SESSION = 50;
const REPLY_CLIENT_MSG_PREFIX = "orca-branch-";

const normalizeBranchText = (raw: string) => sanitizeOrcaText(raw).replace(/\r\n?/g, "\n").trim().slice(0, MESSAGE_TEXT_MAX);

/** 一个群 × Bot：先回写支线话题上的新 Bot 消息，再回写待拍板事项 */
async function mirrorBranch(client: DbClient, conversationId: string, botId: string): Promise<number> {
  return (await mirrorBranchFollowups(client, conversationId, botId)) + (await mirrorBranchDecisions(client, conversationId, botId));
}

/**
 * 支线话题（OrcaGroupBotMember.sessionId；缺省时按 orcaSessionId 在该 Bot 的主机上找到并回填）上 Bot 主动发出的后续消息 → 支线消息。
 * 只看助手条目（OA 发出的用户消息不回写）；按会话条目指纹幂等（clientMsgId = obr:<会话>:<指纹>）；
 * 回复路径（clientMsgId = orca-branch-<指令>）已写过的回复按正文、按先后一一对应跳过。受众 = 群成员中能 view 该 Bot 的人。
 */
async function mirrorBranchFollowups(client: DbClient, conversationId: string, botId: string): Promise<number> {
  const row = await client.orcaGroupBotMember.findUnique({
    where: { conversationId_botId: { conversationId, botId } },
    select: { id: true, sessionId: true, orcaSessionId: true, bot: { select: { hostId: true, virtualUser: { select: { userId: true } } } } },
  });
  const botUserId = row?.bot.virtualUser?.userId;
  if (!row?.orcaSessionId || !botUserId) return 0;
  const isMember = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: botUserId } }, select: { userId: true } });
  if (!isMember) return 0;
  let sessionId = row.sessionId;
  if (!sessionId) {
    const session = await client.orcaSession.findFirst({
      where: { orcaSessionId: row.orcaSessionId, hostId: row.bot.hostId },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    });
    if (!session) return 0;
    sessionId = session.id;
    await client.orcaGroupBotMember.update({ where: { id: row.id }, data: { sessionId } });
  }
  const entries = (
    await client.orcaSessionEntry.findMany({
      where: { sessionId, kind: "message", role: "assistant" },
      orderBy: { seq: "desc" },
      take: FOLLOWUP_ENTRIES_PER_SESSION,
      select: { seq: true, fingerprint: true, content: true },
    })
  ).reverse();
  if (!entries.length) return 0;
  const branch = await client.orcaGroupBranch.findUnique({ where: { conversationId_botId: { conversationId, botId } }, select: { branchConversationId: true } });
  const branchConvIds = [conversationId, ...(branch ? [branch.branchConversationId] : [])];
  const written = await client.message.findMany({
    where: { conversationId: { in: branchConvIds }, senderId: botUserId, orcaBranchBotId: botId, clientMsgId: { startsWith: FOLLOWUP_CLIENT_MSG_PREFIX } },
    select: { clientMsgId: true },
  });
  const writtenIds = new Set(written.map((m) => m.clientMsgId));
  // 回复路径写过的回复：按先后排成待对应的正文池
  const replies = await client.message.findMany({
    where: { conversationId: { in: branchConvIds }, senderId: botUserId, orcaBranchBotId: botId, clientMsgId: { startsWith: REPLY_CLIENT_MSG_PREFIX } },
    orderBy: [{ createdAt: "asc" }, { seq: "asc" }],
    select: { text: true },
  });
  const replyPool = replies.map((m) => m.text);
  let count = 0;
  for (const e of entries) {
    const clientMsgId = `${FOLLOWUP_CLIENT_MSG_PREFIX}${sessionId}:${e.fingerprint}`.slice(0, 190);
    // 回执自带的本地占位条目（session-chat 写的 cmd_<指令>_a）就是回复路径那条回复本身
    if (writtenIds.has(clientMsgId) || e.fingerprint.startsWith("cmd_")) continue;
    const text = normalizeBranchText(e.content);
    if (!text) continue;
    const matched = replyPool.indexOf(text);
    if (matched >= 0) {
      replyPool.splice(0, matched + 1);
      continue;
    }
    const res = await appendMessage(client, {
      conversationId,
      senderId: botUserId,
      type: "TEXT",
      content: buildPlainTiptapDoc(text),
      text,
      links: extractLinks(text),
      clientMsgId,
      orcaBranchBotId: botId,
      readBy: null,
    });
    writtenIds.add(clientMsgId);
    if (res.created) count++;
  }
  return count;
}

/** 一个群 × Bot 的支线话题上挂着的待拍板事项 → 支线拍板卡（按事项版本幂等） */
async function mirrorBranchDecisions(client: DbClient, conversationId: string, botId: string): Promise<number> {
  const row = await client.orcaGroupBotMember.findUnique({
    where: { conversationId_botId: { conversationId, botId } },
    select: { orcaSessionId: true, bot: { select: { id: true, name: true, ...orcaBotAclSelect([]), virtualUser: { select: { userId: true } } } } },
  });
  const botUserId = row?.bot.virtualUser?.userId;
  if (!row?.orcaSessionId || !botUserId) return 0;
  const isMember = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: botUserId } }, select: { userId: true } });
  if (!isMember) return 0;
  // 支线消息只对能 view 该 Bot 的人存在，其中必有 Bot 所有者：卡片里的 Bot 身份按所有者的可见性给（无主 Bot 没有观众）
  const visible = visibleBotIdsOf([row.bot], orcaBotOwnerId(row.bot) ?? "");
  const cardBotId = visibleBotId(visible, row.bot.id);
  const cardBotName = visibleBotName(visible, row.bot.id, row.bot.name);
  if (!cardBotId || !cardBotName) return 0;
  const items = await client.orcaBotItem.findMany({
    where: { botId, status: "needs_you", chatOrcaId: row.orcaSessionId, closedAt: null },
    select: { uid: true, number: true, title: true, questionJson: true, version: true },
    take: 20,
  });
  let written = 0;
  for (const item of items) {
    const built = orcaDecisionCard(item, cardBotId, cardBotName);
    if (!built) continue;
    const res = await appendMessage(client, {
      conversationId,
      senderId: botUserId,
      type: "CARD",
      content: built.card,
      text: built.text,
      clientMsgId: `ob-item:${botId}:${item.uid}:${item.version}`.slice(0, 190),
      orcaBranchBotId: botId,
      readBy: null,
    });
    if (res.created) written++;
  }
  return written;
}

async function mirrorEachBranch(
  client: DbClient,
  opts: { hostId?: string },
  mirror: (tx: DbClient, conversationId: string, botId: string) => Promise<number>,
): Promise<number> {
  if (!(await isOrcaPluginEnabled(client))) return 0;
  const rows = await client.orcaGroupBotMember.findMany({
    where: { orcaSessionId: { not: null }, ...(opts.hostId ? { bot: { hostId: opts.hostId } } : {}) },
    select: { conversationId: true, botId: true },
  });
  let written = 0;
  for (const r of rows) {
    written += await withOwnRealtimeBuffer(() => runSqliteImmediateTx(client, (tx) => mirror(tx, r.conversationId, r.botId)));
  }
  return written;
}

/** Bridge 同步后：把各普通群支线话题上的新 Bot 消息与新待拍板事项写回支线（幂等；hostId 给出时只看该主机的 Bot） */
export async function mirrorGroupBranches(client: DbClient, opts: { hostId?: string } = {}): Promise<number> {
  return mirrorEachBranch(client, opts, mirrorBranch);
}

/** 只回写各支线话题上的新待拍板事项（支线拍板卡，幂等） */
export async function mirrorGroupBranchDecisions(client: DbClient, opts: { hostId?: string } = {}): Promise<number> {
  return mirrorEachBranch(client, opts, mirrorBranchDecisions);
}
