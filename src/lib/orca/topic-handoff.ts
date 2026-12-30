/**
 * Bridge 3.7.2 的「直接转交」回执：规划 / 改稿 / 未绑定交付 / 会诊只负责在 Orca 开一个话题，回执带话题信息、没有方案正文。
 * 话题（标题、会话 id、链接）属于这只私有 Bot：只给它的所有者和被授权人；其他任务可见者只看到「已转交 Orca」（不依赖 next/*）。
 */
import type { DbClient } from "@/lib/db";
import { upsertIncrementalSession } from "./commands";
import { isSafeOrcaIdentifier, sanitizeOrcaText } from "./redact";
import type { TaskTopicHandoffDTO } from "./types";
import { orcaBotChatHref } from "./v3/ui-shared";
import { visibleBotId, type VisibleBotIds } from "./visible-bot-shared";

/** 任务事件 / 动态的通用说法：看不到 Bot 的人也读得到，不带话题标题 */
export const TOPIC_HANDOFF_EVENT_TITLE = "已转交 Orca，请在 Orca 中继续沟通";
const TOPIC_TITLE_MAX = 200;

export type StoredTopicHandoff = { botId: string; topicTitle: string; sessionId: string | null };

/** 回执是不是「只转交了话题」：新 Bridge 明说，或回执里没有任何约定的正文（旧 Bridge 有正文时照旧按方案 / 报告处理） */
export function isTopicHandoffReceipt(result: Record<string, unknown>, contentKeys: readonly string[]): boolean {
  if (result.handedOff === true) return true;
  return !contentKeys.some((key) => {
    const v = result[key];
    return typeof v === "string" ? v.trim() !== "" : Array.isArray(v) && v.length > 0;
  });
}

/** 把话题存成这只 Bot 的私有会话（不共享到项目），返回要记在运行 / 事件上的话题信息 */
export async function saveTopicHandoff(
  client: DbClient,
  home: { host: { id: string; hostKey: string } | null; instanceId: string | null },
  botId: string,
  result: Record<string, unknown>,
  now: Date,
): Promise<StoredTopicHandoff> {
  const rawTitle = typeof result.topicTitle === "string" ? result.topicTitle.replace(/\s+/g, " ").trim() : "";
  const topicTitle = sanitizeOrcaText(rawTitle).slice(0, TOPIC_TITLE_MAX);
  const orcaSessionId = result.orcaSessionId;
  if (!home.host || typeof orcaSessionId !== "string" || !isSafeOrcaIdentifier(orcaSessionId)) return { botId, topicTitle, sessionId: null };
  const session = await upsertIncrementalSession(
    client,
    home.host,
    { orcaSessionId, sessionKind: "bot_chat", botId, title: topicTitle || undefined, state: "waiting" },
    now,
    { instanceId: home.instanceId },
  );
  return { botId, topicTitle, sessionId: session.id };
}

export function readStoredTopicHandoff(raw: unknown): StoredTopicHandoff | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.botId !== "string") return null;
  return { botId: v.botId, topicTitle: typeof v.topicTitle === "string" ? v.topicTitle : "", sessionId: typeof v.sessionId === "string" ? v.sessionId : null };
}

/** 查看者能看到的话题信息；看不到这只 Bot 时为 null */
export function visibleTopicHandoff(scope: { botIds: VisibleBotIds }, visibleSessionIds: ReadonlySet<string>, stored: StoredTopicHandoff | null): TaskTopicHandoffDTO | null {
  const botId = stored ? visibleBotId(scope, stored.botId) : null;
  if (!stored || !botId) return null;
  const sessionId = stored.sessionId && visibleSessionIds.has(stored.sessionId) ? stored.sessionId : null;
  return { topicTitle: sanitizeOrcaText(stored.topicTitle), sessionId, href: orcaBotChatHref(botId, { session: sessionId }) };
}
