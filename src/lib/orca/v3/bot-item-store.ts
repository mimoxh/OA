/** Bot 工作项 native 落库：inventory/activity 同步与 bot_item.reply 完成回传共用同一份 schema 与写入逻辑。 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { sanitizeOrcaJsonValue, sanitizeOrcaText } from "../redact";
import { safeExternalWebUrl } from "../remotes";
import { parseBotItemsJson, safeJsonObject, type BotItemReplyStateDTO } from "../types";
import { isClosedItemStatus } from "./view-helpers";
import { resolveExecutorInstanceId } from "./worker-store";

const dateish = z.union([z.string().max(80), z.number()]).nullish();
const clean = (v: string | null | undefined) => (v ? sanitizeOrcaText(v) : v);
const dt = (v: string | number | null | undefined): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export const botItemSnapshotSchema = z.object({
  uid: z.string().min(1).max(200),
  number: z.number().int().nullish(),
  title: z.string().max(500),
  description: z.string().max(5000).nullish(),
  doneMeans: z.string().max(2000).nullish(),
  status: z.string().max(60),
  question: z.unknown().nullish(),
  waitNote: z.string().max(2000).nullish(),
  closeNote: z.string().max(2000).nullish(),
  chat: z.object({ id: z.string().max(200), title: z.string().max(300).nullish() }).nullish(),
  version: z.number().int().min(0).optional().default(0),
  lastActivityAt: dateish,
  createdAt: dateish,
  updatedAt: dateish,
  closedAt: dateish,
  links: z.array(z.object({
    kind: z.string().max(60),
    ref: z.string().max(500),
    title: z.string().max(300).nullish(),
    state: z.string().max(80).nullish(),
    agent: z.string().max(100).nullish(),
    host: z.string().max(160).nullish(),
    startedAt: dateish,
    settledAt: dateish,
    pr: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), state: z.string().max(60).nullish(), title: z.string().max(300).nullish() }).nullish(),
  })).max(100).optional().default([]),
});

export type BotItemSnapshot = z.output<typeof botItemSnapshotSchema>;

/**
 * 按 (botId, uid) upsert 一条工作项快照；version 未变时不动（links 也不重写）。
 * reportingInstanceId：上报这份快照的实例，link.host === "local" 即归属到它。
 */
export async function applyBotItemSnapshot(client: DbClient, botRowId: string, reportingInstanceId: string | null, item: BotItemSnapshot): Promise<{ id: string; changed: boolean }> {
  const existing = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: botRowId, uid: item.uid } } });
  const itemData = {
    botId: botRowId,
    uid: item.uid,
    number: item.number ?? null,
    title: clean(item.title) ?? item.title,
    description: clean(item.description) ?? null,
    doneMeans: clean(item.doneMeans) ?? null,
    status: item.status,
    questionJson: item.question === null || item.question === undefined ? null : JSON.stringify(sanitizeOrcaJsonValue(item.question)),
    waitNote: clean(item.waitNote) ?? null,
    closeNote: clean(item.closeNote) ?? null,
    chatOrcaId: item.chat?.id ?? null,
    chatTitle: clean(item.chat?.title) ?? null,
    version: item.version,
    lastActivityAt: dt(item.lastActivityAt),
    orcaCreatedAt: dt(item.createdAt),
    orcaUpdatedAt: dt(item.updatedAt),
    closedAt: dt(item.closedAt),
  };
  if (existing && existing.version === item.version) {
    // 事项挂到哪个会话（如 Orca 原生群会话）可以不升版本就变化：只同步这一对字段，其余仍按版本不动
    if (existing.chatOrcaId !== itemData.chatOrcaId || existing.chatTitle !== itemData.chatTitle) {
      await client.orcaBotItem.update({ where: { id: existing.id }, data: { chatOrcaId: itemData.chatOrcaId, chatTitle: itemData.chatTitle } });
    }
    return { id: existing.id, changed: false };
  }
  const row = existing
    ? await client.orcaBotItem.update({ where: { id: existing.id }, data: itemData })
    : await client.orcaBotItem.create({ data: itemData });
  await client.orcaBotItemLink.deleteMany({ where: { itemId: row.id } });
  for (const [position, link] of item.links.entries()) {
    const hostLabel = clean(link.host) ?? null;
    await client.orcaBotItemLink.create({
      data: {
        itemId: row.id,
        kind: link.kind,
        ref: clean(link.ref) ?? link.ref,
        title: clean(link.title) ?? null,
        state: link.state ?? null,
        agent: link.agent ?? null,
        executorHostLabel: hostLabel,
        executorInstanceId: reportingInstanceId ? await resolveExecutorInstanceId(client, reportingInstanceId, hostLabel) : null,
        prJson: link.pr ? JSON.stringify({ ...link.pr, url: safeExternalWebUrl(link.pr.url), title: clean(link.pr.title) ?? null }) : null,
        startedAt: dt(link.startedAt),
        settledAt: dt(link.settledAt),
        position,
      },
    });
  }
  return { id: row.id, changed: true };
}

/** 把单条最新工作项快照合并进 OrcaBot.activeItemsJson（已关闭 / 完成 / 取消的移出活跃列表，不再存选项）。 */
export async function mergeBotActiveItem(client: DbClient, botRowId: string, item: BotItemSnapshot, now = new Date()): Promise<void> {
  const bot = await client.orcaBot.findUnique({ where: { id: botRowId }, select: { activeItemsJson: true } });
  if (!bot) return;
  const rest = parseBotItemsJson(bot.activeItemsJson)
    .filter((x) => x.uid !== item.uid && !isClosedItemStatus(x.status))
    .map((x) => ({
      uid: x.uid,
      number: x.number,
      title: x.title,
      status: x.status,
      gist: x.gist,
      updatedAt: x.updatedAt,
    }));
  const closed = isClosedItemStatus(item.status, dt(item.closedAt));
  const q = item.question && typeof item.question === "object" && !Array.isArray(item.question) ? sanitizeOrcaJsonValue(item.question) as Record<string, unknown> : null;
  const next = closed ? rest : [{
    uid: item.uid,
    number: item.number ?? null,
    title: clean(item.title) ?? item.title,
    status: item.status,
    gist: q && typeof q.gist === "string" ? q.gist : clean(item.description) ?? null,
    updatedAt: dt(item.updatedAt)?.toISOString() ?? now.toISOString(),
  }, ...rest];
  await client.orcaBot.update({ where: { id: botRowId }, data: { activeItemsJson: JSON.stringify(next), lastSyncedAt: now } });
}

/** 批量读取多个 Bot 事项最近一次 `bot_item.reply` 命令的送达状态（零迁移，从命令表推导）。 */
export async function loadBotItemReplyStates(
  client: DbClient,
  items: readonly { botId: string; uid: string; eventId?: string | null; hostOnline?: boolean | null }[],
): Promise<Map<string, BotItemReplyStateDTO>> {
  const out = new Map<string, BotItemReplyStateDTO>();
  if (items.length === 0) return out;
  const wantKeys = new Set(items.map((it) => `${it.botId}|${it.uid}`));
  const itemMeta = new Map(items.map((it) => [`${it.botId}|${it.uid}`, it]));

  const cmds = await client.orcaCommand.findMany({
    where: {
      commandType: "bot_item.reply",
      createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      status: true,
      payloadJson: true,
      resultJson: true,
      errorMessage: true,
      createdAt: true,
      lastProgressAt: true,
      completedAt: true,
      updatedAt: true,
    },
  });

  for (const c of cmds) {
    const p = safeJsonObject(c.payloadJson);
    const botId = typeof p?.botId === "string" ? p.botId : null;
    const uid = typeof p?.botItemUid === "string" ? p.botItemUid : typeof p?.itemUid === "string" ? p.itemUid : null;
    if (!botId || !uid) continue;
    const key = `${botId}|${uid}`;
    if (!wantKeys.has(key) || out.has(key)) continue;
    const meta = itemMeta.get(key)!;
    const cmdEventId = typeof p?.questionEventId === "string" ? p.questionEventId : null;
    if (cmdEventId && meta.eventId && cmdEventId !== meta.eventId) continue;

    if (c.status === "QUEUED" || c.status === "CLAIMED" || c.status === "RUNNING") {
      out.set(key, {
        status: c.status === "QUEUED" && meta.hostOnline === false ? "queued_offline" : "delivering",
        commandId: c.id,
        error: null,
        updatedAt: (c.lastProgressAt ?? c.createdAt).toISOString(),
        via: null,
      });
    } else if (c.status === "SUCCEEDED") {
      const r = safeJsonObject(c.resultJson);
      const via = r?.via === "chat" || r?.via === "mail" ? r.via : null;
      out.set(key, {
        status: "delivered",
        commandId: c.id,
        error: null,
        updatedAt: (c.completedAt ?? c.updatedAt).toISOString(),
        via,
      });
    } else if (c.status === "FAILED" || c.status === "CANCELED") {
      out.set(key, {
        status: "failed",
        commandId: c.id,
        error: c.errorMessage ? sanitizeOrcaText(c.errorMessage).slice(0, 500) : "送达失败",
        updatedAt: (c.completedAt ?? c.updatedAt).toISOString(),
        via: null,
      });
    }
  }
  return out;
}
