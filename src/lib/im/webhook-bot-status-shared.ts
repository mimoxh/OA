// 客户端与服务端共用的 Webhook 机器人状态纯函数与常量（不得引入服务端依赖）

export const DEFAULT_BOT_STATUS_TTL_SECONDS = 180;
export const MIN_BOT_STATUS_TTL_SECONDS = 10;
export const MAX_BOT_STATUS_TTL_SECONDS = 300;
export const FAILED_BOT_STATUS_TTL_SECONDS = 300;
export const MAX_BOT_STATUS_TEXT_LENGTH = 60;

export const DEFAULT_DISPATCHING_STATUS_TEXT = "正在思考回复…";
export const DEFAULT_TYPING_STATUS_TEXT = "正在输入…";
export const TIMEOUT_NOTICE_TEXT = "机器人仍在后台处理或响应超时";

/** 唯一键：conversationId + threadRootId + botUserId */
export function botStatusKey(conversationId: string, threadRootId: string | null | undefined, botUserId: string): string {
  return `${conversationId}\0${threadRootId ?? ""}\0${botUserId}`;
}

/** 范围键：conversationId + threadRootId（用于消息列表 / 话题抽屉分组） */
export function botStatusScopeKey(conversationId: string, threadRootId: string | null | undefined): string {
  return `${conversationId}\0${threadRootId ?? ""}`;
}

/** 规范化阶段文案：去除控制字符、折叠空白，并限制长度 <= 60 字符 */
export function normalizeBotStatusText(raw: string | null | undefined, fallback = DEFAULT_TYPING_STATUS_TEXT): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_BOT_STATUS_TEXT_LENGTH) return cleaned;
  return `${chars.slice(0, MAX_BOT_STATUS_TEXT_LENGTH - 1).join("")}…`;
}

/** 将可选 TTL 秒数钳位到 [10, 300]，缺省为 180 */
export function clampBotStatusTtlSeconds(raw: number | null | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_BOT_STATUS_TTL_SECONDS;
  return Math.min(MAX_BOT_STATUS_TTL_SECONDS, Math.max(MIN_BOT_STATUS_TTL_SECONDS, Math.round(raw)));
}

/** 将出站投递错误收敛为简明且不泄露私有 URL 的用户提示 */
export function formatWebhookDeliveryError(rawError: string | null | undefined, httpStatus?: number | null): string {
  if (typeof httpStatus === "number" && httpStatus > 0) {
    if (httpStatus >= 300 && httpStatus < 400) return `HTTP ${httpStatus} 重定向`;
    return `HTTP ${httpStatus}`;
  }
  const err = (rawError ?? "").trim();
  if (!err) return "投递失败";
  if (/超时|TimeoutError|AbortError/i.test(err)) return "请求超时";
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|EAI_AGAIN|fetch failed|connect|socket|network/i.test(err)) {
    return "连接失败";
  }
  if (/凭据解密失败|AUTH_SECRET/i.test(err)) return "凭据解密失败";
  if (/私网|保留|公网|不允许|Outbound URL|安全|metadata/i.test(err)) return "目标地址不可用";
  if (/重定向/.test(err)) return "目标返回重定向";
  return normalizeBotStatusText(err, "投递失败");
}

/** 克制的耗时显示：小于 60s 显示 "12s"，满 60s 显示 "1m 05s" */
export function formatElapsedDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}
