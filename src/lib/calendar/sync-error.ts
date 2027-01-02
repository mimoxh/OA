export type SyncErrorCode = "AUTH" | "SECRET" | "BLOCKED" | "TLS" | "NETWORK" | "RATE_LIMIT" | "NOT_FOUND" | "CONFLICT" | "DENIED" | "INVALID" | "INTERNAL";

/** 同步失败只带错误码。对方返回的原文可能含账号或日程内容，不进消息、日志和数据库 */
export class CalendarSyncError extends Error {
  constructor(readonly code: SyncErrorCode) {
    super(`calendar sync: ${code}`);
    this.name = "CalendarSyncError";
  }
}
