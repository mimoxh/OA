/**
 * Orca 会话状态统一规范化（纯函数、client-safe，服务端视图 / 入库与前端 Rail / 输入舱共用同一口径）：
 * - 先 `trim().toLowerCase()`；
 * - `closed` / `archived` 一律归入关闭态 `"closed"`；
 * - 空值回落为默认态 `"waiting"`，其余状态原样返回规范化小写值。
 */
const CLOSED_CHAT_STATE_ALIASES = new Set(["closed", "archived"]);

export function normalizeChatState(raw: string | null | undefined): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!s) return "waiting";
  return CLOSED_CHAT_STATE_ALIASES.has(s) ? "closed" : s;
}

/** 判定会话是否已在 Orca 中关闭（含 archived / 任意大小写与首尾空白）。 */
export function isClosedChatState(state: string | null | undefined): boolean {
  return normalizeChatState(state) === "closed";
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

/** 收到关闭态事件时同步把会话详情切为只读关闭态（禁用输入舱）；非关闭事件原样返回。 */
export function applySessionStateEvent<T extends { state: string; canReply?: boolean }>(detail: T, ev: Readonly<Record<string, unknown>>): T {
  if (typeof ev.state !== "string" || !isClosedChatState(ev.state)) return detail;
  if (detail.state === "closed" && detail.canReply === false) return detail;
  return { ...detail, state: "closed", canReply: false };
}
