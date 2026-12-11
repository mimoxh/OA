/**
 * Orca 会话状态统一规范化（纯函数、client-safe，服务端视图 / 入库与前端 Rail / 输入舱共用同一口径）：
 * - 先 `trim().toLowerCase()`；
 * - `closed` / `archived` 一律归入硬关闭态 `"closed"`（在 Orca 中归档，不可回复）；
 * - `inactive` / `tab_closed` 归入 `"inactive"`（标签页已关闭但未归档：UI 折叠、仍可回复唤醒）；
 * - 空值回落为默认态 `"waiting"`，其余状态原样返回规范化小写值。
 */
const CLOSED_CHAT_STATE_ALIASES = new Set(["closed", "archived"]);
const INACTIVE_CHAT_STATE_ALIASES = new Set(["inactive", "tab_closed"]);

export function normalizeChatState(raw: string | null | undefined): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!s) return "waiting";
  if (CLOSED_CHAT_STATE_ALIASES.has(s)) return "closed";
  if (INACTIVE_CHAT_STATE_ALIASES.has(s)) return "inactive";
  return s;
}

/** 判定会话是否已在 Orca 中硬关闭（closed / archived，含任意大小写与首尾空白）：不可回复。 */
export function isHardClosedChatState(state: string | null | undefined): boolean {
  return normalizeChatState(state) === "closed";
}

/** 兼容别名：与 isHardClosedChatState 完全同义。 */
export const isClosedChatState = isHardClosedChatState;

/** 判定会话是否为 inactive（标签页已关闭、未归档，仍可回复唤醒）。 */
export function isInactiveChatState(state: string | null | undefined): boolean {
  return normalizeChatState(state) === "inactive";
}

/** 判定会话是否应折叠进「历史 / 已关闭话题」：硬关闭或 inactive。 */
export function isFoldedTopicState(state: string | null | undefined): boolean {
  const n = normalizeChatState(state);
  return n === "closed" || n === "inactive";
}

/** isFoldedTopicState 的别名（inactive 或 closed）。 */
export const isInactiveOrClosedChatState = isFoldedTopicState;

/** 会话状态分层：硬关闭 > inactive > 活跃。 */
export function chatStateTier(raw: string | null | undefined): "closed" | "inactive" | "active" {
  const n = normalizeChatState(raw);
  if (n === "closed") return "closed";
  if (n === "inactive") return "inactive";
  return "active";
}

/** 按 UTF-16 码元（对 ASCII cuid 即字节序）比较，与游标 `>` 比较保持完全一致的确定性全序。 */
export function compareIdBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `orca.session.updated` 实时事件是否命中当前打开的会话（按行 id，或按同一底层 orcaSessionId 的任意副本行）。 */
export function sessionEventHitsCurrent(
  ev: Readonly<Record<string, unknown>>,
  current: { sessionId: string | null; orcaSessionId: string | null },
): boolean {
  if (!current.sessionId) return false;
  if (ev.sessionId === current.sessionId) return true;
  return typeof ev.orcaSessionId === "string" && !!ev.orcaSessionId && ev.orcaSessionId === current.orcaSessionId;
}

/** 收到关闭 / inactive 事件时同步切换会话详情状态（硬关闭禁用输入舱；inactive 保持可回复）；其余事件原样返回。 */
export function applySessionStateEvent<T extends { state: string; canReply?: boolean }>(detail: T, ev: Readonly<Record<string, unknown>>): T {
  if (typeof ev.state !== "string") return detail;
  if (isHardClosedChatState(ev.state)) {
    if (detail.state === "closed" && detail.canReply === false) return detail;
    return { ...detail, state: "closed", canReply: false };
  }
  if (isInactiveChatState(ev.state)) {
    return detail.state === "inactive" ? detail : { ...detail, state: "inactive" };
  }
  return detail;
}
