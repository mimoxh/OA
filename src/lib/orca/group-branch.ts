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
import {
  hasOrcaBotCapability,
  loadVisibleBotIds,
  NO_VISIBLE_BOTS,
  ORCA_VIRTUAL_USER_SELECT,
  ORCA_VIRTUAL_USER_WHERE,
  orcaBotAclSelect,
  orcaBotCapabilityWhere,
  orcaBotIdOfUser,
  orcaBotsAudienceIds,
  REMOVED_ORCA_USER_WHERE,
  visibleBotIdsOf,
} from "./ownership";
import { HIDDEN_VISIBLE_BOT_ID, HIDDEN_VISIBLE_BOT_NAME, visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotIds, type VisibleBotName } from "./visible-bot-shared";

/** 支线发送规则被拒（调用方原样把 message 作为用户可读的错误） */
export class OrcaGroupBranchError extends Error {}

/** viewer 能看到（view）的全部 Bot id；插件关闭时为空 */
export async function viewerVisibleOrcaBotIds(client: DbClient, viewerId: string): Promise<VisibleBotIds> {
  return (await isOrcaPluginEnabled(client)) ? loadVisibleBotIds(client, viewerId) : NO_VISIBLE_BOTS;
}

/** 消息可见性条件（#15）：非支线消息，或支线 Bot 对 viewer 可见 */
export function branchVisibleWhere(visibleBotIds: VisibleBotIds): Prisma.MessageWhereInput {
  return visibleBotIds.size ? { OR: [{ orcaBranchBotId: null }, { orcaBranchBotId: { in: [...visibleBotIds] } }] } : { orcaBranchBotId: null };
}

export function isBranchVisible(msg: { orcaBranchBotId?: string | null }, visibleBotIds: VisibleBotIds): boolean {
  return !msg.orcaBranchBotId || visibleBotIds.has(msg.orcaBranchBotId);
}

/** 单条消息对 viewer 是否可见（非支线恒可见） */
export async function canViewBranchMessage(client: DbClient, viewerId: string, msg: { orcaBranchBotId?: string | null }): Promise<boolean> {
  if (!msg.orcaBranchBotId) return true;
  if (!(await isOrcaPluginEnabled(client))) return false;
  return hasOrcaBotCapability(client, { id: viewerId }, msg.orcaBranchBotId, "view");
}

/**
 * 会话成员能不能打开一个聊天附件（成员资格由调用方检查）：看得到某条带着它的消息才行，一条都找不到就不放行。
 * 不能反过来「没查到支线消息就当公开的」：Bot 一删，OrcaGroupBranch 跟着级联删除，伴生会话和里面的消息却还在，私密附件就谁都能打开了。
 */
export async function canViewChatAttachment(client: DbClient, viewerId: string, att: { id: string; uploaderId: string; conversationId: string }): Promise<boolean> {
  const visibleBotIds = await viewerVisibleOrcaBotIds(client, viewerId);
  const branches = await visibleBranchesOf(client, viewerId, [att.conversationId], visibleBotIds);
  // 附件只能由上传者发成图片 / 文件消息，正文或文件名里写着它的 id 不算（JSON 会转义引号，文件名里写不出 "attachmentId":"…" 这一段）。
  // 可见性取出来再判：写进 SQL 会让 SQLite 选错索引，每张图都扫一遍整个群
  const messages = await client.message.findMany({
    where: {
      conversationId: { in: [att.conversationId, ...branches.map((b) => b.branchConversationId)] },
      senderId: att.uploaderId,
      type: { in: ["IMAGE", "FILE"] },
      content: { contains: `"attachmentId":"${att.id}"` },
    },
    select: { orcaBranchBotId: true },
  });
  return messages.some((m) => isBranchVisible(m, visibleBotIds));
}

/** 支线消息的事件 / 推送受众：给定接收人中能 view 该 Bot 的人（插件关闭时为空） */
export async function branchAudience(client: DbClient, memberIds: readonly string[], botId: string): Promise<string[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const audience = new Set(await orcaBotsAudienceIds(client, [botId], "view"));
  return memberIds.filter((id) => audience.has(id));
}

// ───────────── 支线的独立编号（v5 Phase 3）─────────────
//
// 新的支线消息写在群 × Bot 的隐藏伴生会话（OrcaGroupBranch.branchConversationId，GROUP、无任何成员）里，
// 用伴生会话自己的 seq，绝不占用公开群的序号；Message.orcaBranchAnchorSeq 记写入时公开群的 lastSeq（锚点）。
// 对能 view 该 Bot 的人，支线消息经公开群呈现：conversationId = 公开群、seq = 锚点、orcaBranch.seq = 伴生会话 seq，
// 排序键 (seq, 支线标记, 支线序号)。存量支线消息（升级前写进公开群、orcaBranchAnchorSeq 为 NULL）原地保留，仍按 branchVisibleWhere 过滤。

/** 一条支线：公开群 × Bot → 伴生会话 */
export type GroupBranchRef = { id: string; conversationId: string; botId: string; branchConversationId: string };

const branchRefSelect = { id: true, conversationId: true, botId: true, branchConversationId: true } as const;

/** viewer 在这些公开群里能看到的支线（插件关闭 / 看不到任何 Bot 时为空，零额外查询） */
export async function visibleBranchesOf(
  client: DbClient,
  viewerId: string,
  conversationIds: readonly string[],
  visibleBotIds?: VisibleBotIds,
): Promise<GroupBranchRef[]> {
  if (!conversationIds.length) return [];
  const bots = visibleBotIds ?? (await viewerVisibleOrcaBotIds(client, viewerId));
  if (!bots.size) return [];
  return client.orcaGroupBranch.findMany({
    where: { conversationId: { in: [...new Set(conversationIds)] }, botId: { in: [...bots] } },
    select: branchRefSelect,
  });
}

/** 跨会话查询（全局搜索、AI 搜索）用：viewer 是其公开群成员、且能看到其 Bot 的伴生会话；看不到任何 Bot 时为 null */
export function visibleCompanionConversationWhere(viewerId: string, visibleBotIds: VisibleBotIds): Prisma.ConversationWhereInput | null {
  if (!visibleBotIds.size) return null;
  return { orcaBranchOf: { is: { botId: { in: [...visibleBotIds] }, conversation: { members: { some: { userId: viewerId } } } } } };
}

/** 伴生会话 id → 所属支线（不是伴生会话的 id 不出现） */
export async function branchesByCompanion(client: DbClient, conversationIds: readonly string[]): Promise<Map<string, GroupBranchRef>> {
  const ids = [...new Set(conversationIds)];
  if (!ids.length) return new Map();
  const rows = await client.orcaGroupBranch.findMany({ where: { branchConversationId: { in: ids } }, select: branchRefSelect });
  return new Map(rows.map((r) => [r.branchConversationId, r]));
}

/** 消息所在会话对应的公开会话：伴生会话 → 公开群，其余原样 */
export async function publicConversationIdOf(client: DbClient, conversationId: string): Promise<string> {
  const branch = await client.orcaGroupBranch.findUnique({ where: { branchConversationId: conversationId }, select: { conversationId: true } });
  return branch?.conversationId ?? conversationId;
}

/** 取得（必要时惰性建立）公开群 × Bot 的支线；伴生会话没有任何成员，所有按成员取会话的查询天然排除它 */
export async function ensureGroupBranch(client: DbClient, conversationId: string, botId: string): Promise<GroupBranchRef> {
  const existing = await client.orcaGroupBranch.findUnique({ where: { conversationId_botId: { conversationId, botId } }, select: branchRefSelect });
  if (existing) return existing;
  const companion = await client.conversation.create({ data: { type: "GROUP" }, select: { id: true } });
  return client.orcaGroupBranch.create({ data: { conversationId, botId, branchConversationId: companion.id }, select: branchRefSelect });
}

/** 消息的排序键 (seq|锚点, 支线标记, 支线序号)：公开消息排在同锚点的支线消息之前；存量支线消息为 (seq, 1, 0) */
export function branchSortKey(m: { seq: number; orcaBranchAnchorSeq?: number | null; orcaBranchBotId?: string | null }): [number, number, number] {
  if (m.orcaBranchAnchorSeq != null) return [m.orcaBranchAnchorSeq, 1, m.seq];
  return [m.seq, m.orcaBranchBotId ? 1 : 0, 0];
}

export function compareBranchSortKey(
  a: { seq: number; orcaBranchAnchorSeq?: number | null; orcaBranchBotId?: string | null },
  b: { seq: number; orcaBranchAnchorSeq?: number | null; orcaBranchBotId?: string | null },
): number {
  const ka = branchSortKey(a);
  const kb = branchSortKey(b);
  return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
}

/** 公开群分页游标 → 伴生会话消息的锚点条件（cursor.branchSeq 给出时游标是一条支线消息，同锚点按支线序号继续） */
export function branchAnchorWhere(
  dir: "before" | "after" | "beforeOrAt" | "atOrAfter",
  seq: number,
  branchSeq?: number | null,
): Prisma.MessageWhereInput {
  if (dir === "before") {
    return branchSeq != null && branchSeq > 0
      ? { OR: [{ orcaBranchAnchorSeq: { lt: seq } }, { orcaBranchAnchorSeq: seq, seq: { lt: branchSeq } }] }
      : { orcaBranchAnchorSeq: { lt: seq } };
  }
  if (dir === "after") {
    return branchSeq != null && branchSeq > 0
      ? { OR: [{ orcaBranchAnchorSeq: { gt: seq } }, { orcaBranchAnchorSeq: seq, seq: { gt: branchSeq } }] }
      : { orcaBranchAnchorSeq: { gte: seq } };
  }
  return dir === "beforeOrAt" ? { orcaBranchAnchorSeq: { lte: seq } } : { orcaBranchAnchorSeq: { gte: seq } };
}

export type BranchSummary = {
  /** viewer 在这些支线上的未读（不含自己发的） */
  unread: number;
  /** 最新一条可见支线消息（会话列表预览用） */
  last: { seq: number; anchorSeq: number; type: string; text: string; senderId: string | null; senderName: string | null; recalledAt: Date | null; createdAt: Date } | null;
};

/** viewer 能看到的支线在一批公开群里的摘要：未读数与最新一条（看不到任何支线的群不出现） */
export async function loadBranchSummaries(
  client: DbClient,
  viewerId: string,
  conversationIds: readonly string[],
  visibleBotIds?: VisibleBotIds,
): Promise<Map<string, BranchSummary>> {
  const out = new Map<string, BranchSummary>();
  const branches = await visibleBranchesOf(client, viewerId, conversationIds, visibleBotIds);
  if (!branches.length) return out;
  const reads = await client.orcaGroupBranchRead.findMany({
    where: { userId: viewerId, branchId: { in: branches.map((b) => b.id) } },
    select: { branchId: true, lastReadSeq: true },
  });
  const readOf = new Map(reads.map((r) => [r.branchId, r.lastReadSeq]));
  for (const b of branches) {
    const [unread, last] = await Promise.all([
      client.message.count({
        where: {
          conversationId: b.branchConversationId,
          seq: { gt: readOf.get(b.id) ?? 0 },
          OR: [{ senderId: null }, { senderId: { not: viewerId } }],
        },
      }),
      client.message.findFirst({
        where: { conversationId: b.branchConversationId, threadRootId: null },
        orderBy: { seq: "desc" },
        select: { seq: true, orcaBranchAnchorSeq: true, type: true, text: true, senderId: true, recalledAt: true, createdAt: true, sender: { select: { name: true } } },
      }),
    ]);
    const cur = out.get(b.conversationId) ?? { unread: 0, last: null };
    cur.unread += unread;
    if (last && (!cur.last || last.createdAt > cur.last.createdAt)) {
      cur.last = {
        seq: last.seq,
        anchorSeq: last.orcaBranchAnchorSeq ?? 0,
        type: last.type,
        text: last.text,
        senderId: last.senderId,
        senderName: last.sender?.name ?? null,
        recalledAt: last.recalledAt,
        createdAt: last.createdAt,
      };
    }
    out.set(b.conversationId, cur);
  }
  return out;
}

/**
 * 标记公开群已读到 publicSeq 时，同步推进 viewer 在其能看到的各支线上的已读位置：
 * 推到锚点不超过 publicSeq 的最后一条支线消息。返回是否有支线已读位置前进。
 */
export async function advanceBranchReads(client: DbClient, viewerId: string, conversationId: string, publicSeq: number): Promise<boolean> {
  const branches = await visibleBranchesOf(client, viewerId, [conversationId]);
  let advanced = false;
  for (const b of branches) {
    const last = await client.message.findFirst({
      where: { conversationId: b.branchConversationId, orcaBranchAnchorSeq: { lte: publicSeq } },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    if (!last) continue;
    if (await bumpBranchRead(client, b.id, viewerId, last.seq)) advanced = true;
  }
  return advanced;
}

/** 把某人在某支线上的已读位置推进到 seq（只前进不后退），返回是否前进 */
export async function bumpBranchRead(client: DbClient, branchId: string, userId: string, seq: number): Promise<boolean> {
  const cur = await client.orcaGroupBranchRead.findUnique({ where: { branchId_userId: { branchId, userId } }, select: { lastReadSeq: true } });
  if (cur && cur.lastReadSeq >= seq) return false;
  await client.orcaGroupBranchRead.upsert({
    where: { branchId_userId: { branchId, userId } },
    create: { branchId, userId, lastReadSeq: seq },
    update: { lastReadSeq: seq },
  });
  return true;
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
    if (!ref?.orcaBranchBotId || (await publicConversationIdOf(client, ref.conversationId)) !== input.conversationId) continue;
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

/** 一批会话里的 Orca 虚拟用户成员，含 Bot 已移除、只剩成员行的（对任何人都隐藏）：conversationId → (userId → botId) */
export async function orcaMembersOf(client: DbClient, conversationIds: readonly string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!conversationIds.length) return out;
  const rows = await client.conversationMember.findMany({
    where: { conversationId: { in: [...conversationIds] }, user: ORCA_VIRTUAL_USER_WHERE },
    select: { conversationId: true, userId: true, user: { select: ORCA_VIRTUAL_USER_SELECT } },
  });
  for (const r of rows) {
    const botId = orcaBotIdOfUser(r.user);
    if (!botId) continue;
    let m = out.get(r.conversationId);
    if (!m) out.set(r.conversationId, (m = new Map()));
    m.set(r.userId, botId);
  }
  return out;
}

/** 群成员 userId 是否对 viewer 隐藏（Orca 虚拟用户且 viewer 看不到该 Bot） */
export function isHiddenOrcaMember(userId: string, orcaMembers: ReadonlyMap<string, string> | undefined, visibleBotIds: VisibleBotIds): boolean {
  const botId = orcaMembers?.get(userId);
  return !!botId && !visibleBotIds.has(botId);
}

/** 普通群实时事件的真人接收人：去掉所有 Orca 虚拟用户（Bot 不连实时通道，也不该出现在接收人里） */
export async function withoutOrcaMembers(client: DbClient, conversationId: string, ids: readonly string[]): Promise<string[]> {
  const orca = (await orcaMembersOf(client, [conversationId])).get(conversationId);
  return orca?.size ? ids.filter((id) => !orca.has(id)) : [...ids];
}

type MessageView = { conversationId: string; type?: string; senderId: string | null; sender?: { id?: string; name: string } | null; text?: string; content?: string };

/** 旧版 removeGroupMember / transferGroupOwner 把残留的 Bot 当成同事，写进公开系统消息里的名字 */
const SYSTEM_TEXT_ABOUT_BOT = /^.*? 将(?:群主转让给)? (orca.*?)(?: 移出群聊)?$/i;

/**
 * 已移除的 Bot 在公开消息里的名字换成「Orca Bot」，正文保留（就地改写刚查出来的行）：它说过的话，和群主当时把残留的它移出群聊、把群转让给它的系统消息。
 * 授权随 Bot 一起删了，没有人还能被证明有权看到它是谁。Orca 原生群聊只有所有者看得到，历史里照旧显示是哪只 Bot。
 * 所有把群消息给人看的查询都要过这里（聊天文件除外：Bot 不发文件）。
 */
export async function maskRemovedOrcaBots(client: DbClient, rows: readonly (MessageView | null | undefined)[]): Promise<void> {
  // 虚拟用户的显示名都以 Orca 开头（orcaBotDisplayName）：没有这样的名字时一个查询都不发
  const suspects: { row: MessageView; name: string }[] = [];
  for (const row of rows) {
    if (!row) continue;
    if (row.sender && row.senderId && /^orca/i.test(row.sender.name)) suspects.push({ row, name: row.sender.name });
    else if (!row.sender && row.type === "SYSTEM" && row.text) {
      const m = SYSTEM_TEXT_ABOUT_BOT.exec(row.text);
      if (m) suspects.push({ row, name: m[1] });
    }
  }
  if (!suspects.length) return;
  const names = [...new Set(suspects.map((s) => s.name))];
  const conversationIds = [...new Set(suspects.map((s) => s.row.conversationId))];
  const [removed, nativeGroups] = await Promise.all([
    client.user.findMany({ where: { name: { in: names }, ...REMOVED_ORCA_USER_WHERE }, select: { id: true, name: true } }),
    client.orcaNativeGroup.findMany({ where: { conversationId: { in: conversationIds } }, select: { conversationId: true } }),
  ]);
  if (!removed.length) return;
  const removedIds = new Set(removed.map((u) => u.id));
  const removedNames = new Set(removed.map((u) => u.name));
  const nativeIds = new Set(nativeGroups.map((g) => g.conversationId));
  for (const { row, name } of suspects) {
    if (nativeIds.has(row.conversationId)) continue;
    if (row.sender) {
      if (!row.senderId || !removedIds.has(row.senderId)) continue;
      row.senderId = HIDDEN_VISIBLE_BOT_ID;
      if (row.sender.id !== undefined) row.sender.id = HIDDEN_VISIBLE_BOT_ID;
      row.sender.name = HIDDEN_VISIBLE_BOT_NAME;
    } else {
      if (!removedNames.has(name) || !row.text) continue;
      row.text = row.text.replace(name, HIDDEN_VISIBLE_BOT_NAME);
      if (row.content !== undefined) row.content = JSON.stringify({ text: row.text });
    }
  }
}

/** 当前 actor 能否把该 Bot 拉进 / 移出普通群：插件开启 + use 能力 */
export async function canOperateGroupBot(client: DbClient, actorId: string, botId: string): Promise<boolean> {
  if (!(await isOrcaPluginEnabled(client))) return false;
  return hasOrcaBotCapability(client, { id: actorId }, botId, "use");
}

export type GroupAddableOrcaBot = { botId: VisibleBotId; userId: string; name: VisibleBotName; avatarColor: string };

/** 群设置「拉入我的 Orca Bot」候选：viewer 有 use 能力、带虚拟用户的 Bot（插件关闭时为空） */
export async function listGroupAddableOrcaBots(client: DbClient, viewerId: string): Promise<GroupAddableOrcaBot[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const bots = await client.orcaBot.findMany({
    where: { AND: [orcaBotCapabilityWhere(viewerId, "use"), { virtualUser: { isNot: null } }] },
    select: {
      id: true,
      ...orcaBotAclSelect([viewerId]),
      virtualUser: { select: { userId: true, user: { select: { name: true, avatarColor: true, active: true } } } },
    },
    orderBy: { name: "asc" },
    take: 100,
  });
  const visible = visibleBotIdsOf(bots, viewerId);
  return bots
    .filter((b) => b.virtualUser?.user.active)
    .map((b) => ({ botId: visibleBotId(visible, b.id)!, userId: b.virtualUser!.userId, name: visibleBotName(visible, b.id, b.virtualUser!.user.name)!, avatarColor: b.virtualUser!.user.avatarColor }));
}
