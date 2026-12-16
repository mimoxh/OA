/**
 * Orca v5 #13：Orca 原生群聊双向收发（不依赖 next/*）。
 *
 * - OA → Orca：所有者在原生群聊里 @ 成员 Bot 发消息后，按被 @ 的 Bot 找到它在该群里的群会话，入队 `session.send_message`
 *   （mode = "orca_group"，带 orcaSessionId，Bridge 用 `agent send --id=orca_session_id:<id>` 投递进 Orca 群会话）；
 *   正文里可见的任务编号（#任务）随指令下发 taskIds 与任务简报。
 * - Orca → OA：成员 Bot 群会话的助手消息、挂在群会话上的待拍板事项（Needs you）回写为群聊消息，发送者是该 Bot 的受控虚拟用户；
 *   幂等键是 clientMsgId（条目 / 事项版本），重复同步不重复落库。
 * - 群聊只有所有者一个真人成员：实时事件与推送经 appendMessage 的 Orca 成员过滤只到所有者；
 *   所有判定都以 ownership.canAccessOrcaNativeGroup 为准，非所有者在 IM 入口（requireMember）即被拒绝，这里再兜底一次。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";
import type { Card } from "@/lib/im/types";
import { activateOutboundBotStatus, clearBotWorkingStatusInBuffer } from "@/lib/im/webhook-bot-status";
import { extractLinks } from "@/lib/im/content";
import { hasRealtimeBuffer, withRealtimeBuffer } from "@/lib/realtime/buffer";
import { enqueueOrcaCommand, resolveCommandTarget } from "./commands";
import { isOrcaPluginEnabled, reloadFreshUserForTx, type OrcaActor } from "./guard";
import { canAccessOrcaNativeGroup, orcaBotAclSelect, visibleBotIdsOf } from "./ownership";
import { sanitizeOrcaText } from "./redact";
import { normalizeDecision } from "./v3/decision";
import { buildTaskBriefContext } from "./v3/task-links";
import { resolveTaskMentions } from "./v3/task-mentions";
import { runSqliteImmediateTx } from "./v3/tx";
import { orcaBotChatHref } from "./v3/ui-shared";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "./visible-bot-shared";

/** 每个群会话每轮最多回写的助手消息条数（防止首轮同步把长历史整段灌进群聊） */
const MIRROR_ENTRIES_PER_SESSION = 30;
const MESSAGE_TEXT_MAX = 4900;

export const NATIVE_GROUP_COMMAND_MODE = "orca_group";

function parseMentions(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 在实时缓冲中运行（调用方已有缓冲时直接复用，否则提交后自行下发） */
async function withOwnRealtimeBuffer<T>(fn: () => Promise<T>): Promise<T> {
  if (hasRealtimeBuffer()) return fn();
  const { result, flush } = await withRealtimeBuffer(fn);
  await flush().catch(() => undefined);
  return result;
}

async function loadNativeGroupMembers(client: DbClient, conversationId: string) {
  return client.orcaNativeGroup.findUnique({
    where: { conversationId },
    select: {
      id: true,
      ownerUserId: true,
      conversationId: true,
      members: {
        select: {
          botId: true,
          sessionId: true,
          createdAt: true,
          bot: {
            select: {
              id: true,
              name: true,
              orcaBotId: true,
              paused: true,
              ownerUserId: true,
              host: { select: { id: true, nodeId: true, node: { select: { enabled: true, createdById: true } } } },
              virtualUser: { select: { userId: true, user: { select: { name: true, avatarColor: true } } } },
            },
          },
          session: { select: { id: true, orcaSessionId: true, state: true } },
        },
      },
    },
  });
}

/**
 * 原生群聊新消息落库后（sendMessage 的 after 回调）调用：为每个被 @ 的成员 Bot 入队一条投递到其群会话的指令。
 * 发送者必须仍是群组所有者、插件开启；其余情况静默返回（入口已拒绝，这里只兜底）。
 */
export async function dispatchNativeGroupMessage(
  client: DbClient,
  messageId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string }[]> {
  try {
    if (!(await isOrcaPluginEnabled(client))) return [];
    const msg = await client.message.findUnique({
      where: { id: messageId },
      select: { id: true, conversationId: true, senderId: true, type: true, text: true, mentions: true, recalledAt: true, sender: { select: { name: true, isBot: true } } },
    });
    if (!msg || !msg.senderId || msg.sender?.isBot || msg.type !== "TEXT" || msg.recalledAt) return [];
    const group = await loadNativeGroupMembers(client, msg.conversationId);
    if (!group || !canAccessOrcaNativeGroup(group, { id: msg.senderId })) return [];

    const mentions = new Set(parseMentions(msg.mentions));
    const targets = new Map<string, (typeof group.members)[number]>();
    for (const m of group.members) {
      const vu = m.bot.virtualUser?.userId;
      if (!vu || !mentions.has(vu) || m.bot.paused || m.bot.host.node?.enabled === false) continue;
      // 同一 Bot 在群里有多条群会话（多节点）时取第一条可用的
      if (!targets.has(m.botId)) targets.set(m.botId, m);
    }
    if (!targets.size) return [];

    const actor = await reloadFreshUserForTx(client, { id: msg.senderId, permissions: [] } as unknown as OrcaActor).catch(() => null);
    if (!actor) return [];
    const instruction = sanitizeOrcaText(msg.text);
    const tasks = await resolveTaskMentions(client, actor, instruction).catch(() => []);
    const brief = tasks.length
      ? await buildTaskBriefContext(client, actor, { taskIds: tasks.map((t) => t.taskId) }).catch(() => ({ contextBlock: "", tasks: [] as { id: string }[] }))
      : { contextBlock: "", tasks: [] as { id: string }[] };
    const taskIds = [...new Set([...tasks.map((t) => t.taskId), ...brief.tasks.map((t) => t.id)])];
    const contextBlock = brief.contextBlock || null;

    const out: { commandId: string; botId: string }[] = [];
    for (const m of targets.values()) {
      const vu = m.bot.virtualUser!;
      await withOwnRealtimeBuffer(async () => {
        const cmd = await runSqliteImmediateTx(client, async (tx) =>
          enqueueOrcaCommand(tx, {
            nodeId: m.bot.host.nodeId,
            targetInstanceId: (await resolveCommandTarget(tx, { botId: m.botId })).instanceId,
            hostId: m.bot.host.id,
            sessionId: m.session.id,
            commandType: "session.send_message",
            payload: {
              mode: NATIVE_GROUP_COMMAND_MODE,
              nativeGroupId: group.id,
              conversationId: group.conversationId,
              triggerMessageId: msg.id,
              ownerUserId: group.ownerUserId,
              botId: m.botId,
              orcaBotId: m.bot.orcaBotId,
              botName: m.bot.name,
              botUserId: vu.userId,
              orcaSessionId: m.session.orcaSessionId,
              instruction,
              ...(contextBlock ? { contextBlock } : {}),
              messageText: contextBlock ? `${instruction}\n\n${contextBlock}` : instruction,
              ...(taskIds.length ? { taskIds } : {}),
              senderName: msg.sender?.name ?? "所有者",
            },
            requestedById: msg.senderId,
            wakeFetch: opts.wakeFetch,
          }),
        );
        out.push({ commandId: cmd.id, botId: m.botId });
      });
      // 「正在思考」气泡只给所有者
      await activateOutboundBotStatus({
        conversationId: group.conversationId,
        botUserId: vu.userId,
        botName: `Orca · ${m.bot.name}`,
        botAvatar: vu.user?.avatarColor ?? "#1E293B",
        triggerMessageId: msg.id,
        runToken: randomUUID(),
        recipientUserIds: [group.ownerUserId],
      }).catch(() => undefined);
    }
    return out;
  } catch (e) {
    console.error("[orca] 原生群聊消息投递失败", e);
    return [];
  }
}

/** 指令结束（完成或失败）后清除所有者端的思考气泡（须在实时缓冲内调用） */
export function clearNativeGroupBotStatus(payload: Record<string, unknown>): void {
  if (payload.mode !== NATIVE_GROUP_COMMAND_MODE) return;
  if (typeof payload.conversationId !== "string" || typeof payload.botUserId !== "string" || typeof payload.ownerUserId !== "string") return;
  clearBotWorkingStatusInBuffer({
    conversationId: payload.conversationId,
    botUserId: payload.botUserId,
    recipientUserIds: [payload.ownerUserId],
    alwaysBroadcast: true,
  });
}

/** 待拍板事项 → IM 通用卡片（原生群聊与 #15 普通群私密支线共用） */
export function orcaDecisionCard(item: { uid: string; number: number | null; title: string; questionJson: string | null }, botId: VisibleBotId, botName: VisibleBotName): { card: Card; text: string } | null {
  const decision = normalizeDecision(item.questionJson);
  const lines: string[] = [];
  if (decision?.context) lines.push(decision.context);
  for (const q of decision?.questions ?? []) {
    if (q.prompt && !lines.some((l) => l.includes(q.prompt))) lines.push(q.prompt);
    for (const o of q.options) lines.push(`- ${o.label}${o.recommended ? "（推荐）" : ""}`);
  }
  const body = sanitizeOrcaText(lines.join("\n")).slice(0, 3000);
  const title = sanitizeOrcaText(`待拍板${item.number != null ? ` #${item.number}` : ""} · ${item.title}`).slice(0, 200);
  if (!body && !title) return null;
  const card: Card = {
    template: "generic",
    title,
    body: body || null,
    link: orcaBotChatHref(botId, { item: item.uid }),
    status: { label: "等你拍板", color: "orange" },
    fields: [{ label: "Bot", value: botName }],
    actions: [],
    draft: null,
    plan: null,
  };
  return { card, text: [title, body].filter(Boolean).join("\n").slice(0, 5000) };
}

/**
 * 把原生群聊成员群会话上的新内容回写进 OA 群聊（幂等）：
 * - 助手消息（kind = message、role = assistant）→ Bot 虚拟用户发的文本消息；成员入群前的历史条目以已读历史写入，不提醒；
 * - 挂在群会话上的 Needs you 事项 → Bot 虚拟用户发的拍板卡（按事项版本幂等，版本变了再发一张）。
 * sessionIds 缺省时回写全部原生群组；给出时只回写包含这些会话的群组。
 */
export async function mirrorOrcaNativeGroups(client: DbClient, opts: { sessionIds?: readonly string[]; hostId?: string } = {}): Promise<number> {
  if (!(await isOrcaPluginEnabled(client))) return 0;
  const groups = await client.orcaNativeGroup.findMany({
    where: {
      AND: [
        opts.sessionIds ? { members: { some: { sessionId: { in: [...opts.sessionIds] } } } } : {},
        opts.hostId ? { members: { some: { bot: { hostId: opts.hostId } } } } : {},
      ],
    },
    select: { id: true },
  });
  let written = 0;
  for (const g of groups) {
    written += await withOwnRealtimeBuffer(() => runSqliteImmediateTx(client, (tx) => mirrorOneGroup(tx, g.id)));
  }
  return written;
}

async function mirrorOneGroup(tx: DbClient, groupId: string): Promise<number> {
  const group = await tx.orcaNativeGroup.findUnique({
    where: { id: groupId },
    select: {
      ownerUserId: true,
      conversationId: true,
      members: {
        select: {
          botId: true,
          createdAt: true,
          session: { select: { id: true, orcaSessionId: true } },
          bot: { select: { id: true, name: true, ...orcaBotAclSelect([]), virtualUser: { select: { userId: true } } } },
        },
      },
    },
  });
  if (!group) return 0;
  let written = 0;
  for (const m of group.members) {
    const botUserId = m.bot.virtualUser?.userId;
    // Bot 已换主（或无主）：不再以它的身份往旧所有者的群里写
    if (!botUserId || !canAccessOrcaNativeGroup(group, { id: m.bot.ownerUserId ?? m.bot.host.node?.createdById ?? "" })) continue;
    const isMember = await tx.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: group.conversationId, userId: botUserId } }, select: { userId: true } });
    if (!isMember) continue;

    const entries = await tx.orcaSessionEntry.findMany({
      where: { sessionId: m.session.id, kind: "message", role: "assistant" },
      orderBy: { seq: "desc" },
      take: MIRROR_ENTRIES_PER_SESSION,
      select: { seq: true, fingerprint: true, content: true, occurredAt: true, createdAt: true },
    });
    for (const e of entries.reverse()) {
      const text = sanitizeOrcaText(e.content).replace(/\r\n?/g, "\n").trim().slice(0, MESSAGE_TEXT_MAX);
      if (!text) continue;
      const history = (e.occurredAt ?? e.createdAt) < m.createdAt;
      const res = await appendMessage(tx, {
        conversationId: group.conversationId,
        senderId: botUserId,
        type: "TEXT",
        content: buildPlainTiptapDoc(text),
        text,
        links: extractLinks(text),
        clientMsgId: `og:${m.session.id}:${e.fingerprint}`.slice(0, 190),
        // 入群前的历史：按原时间写入、不提醒、不计未读
        ...(history ? { createdAt: e.occurredAt ?? e.createdAt, readBy: group.ownerUserId } : { readBy: null }),
      });
      if (res.created) written++;
    }

    const items = await tx.orcaBotItem.findMany({
      where: { botId: m.botId, status: "needs_you", chatOrcaId: m.session.orcaSessionId, closedAt: null },
      select: { uid: true, number: true, title: true, questionJson: true, version: true },
      take: 20,
    });
    // 原生群聊只有群主能看：卡片里的 Bot 身份按群主的可见性给
    const visible = visibleBotIdsOf([m.bot], group.ownerUserId);
    const botId = visibleBotId(visible, m.bot.id);
    const botName = visibleBotName(visible, m.bot.id, m.bot.name);
    for (const item of items) {
      const built = botId && botName ? orcaDecisionCard(item, botId, botName) : null;
      if (!built) continue;
      const res = await appendMessage(tx, {
        conversationId: group.conversationId,
        senderId: botUserId,
        type: "CARD",
        content: built.card,
        text: built.text,
        clientMsgId: `og-item:${m.botId}:${item.uid}:${item.version}`.slice(0, 190),
        readBy: null,
      });
      if (res.created) written++;
    }
  }
  return written;
}
