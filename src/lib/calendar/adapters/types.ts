/**
 * 外部日历适配器的统一接口。一期只有 CalDAV；二期的 Google、Outlook、飞书、钉钉各实现一个，在 index.ts 登记。
 * 适配器只管协议：不访问数据库，不判断冲突，不决定删除什么。
 *
 * 二期授权路线：有公网 HTTPS 域名的部署用网页回调；没有的由 OA 桌面端在 127.0.0.1 随机端口接收回调（PKCE S256），
 * 再把授权码交给服务端换令牌。令牌与授权码一样加密存放在 secretEncrypted，authKind 为 OAUTH。
 */
import type { SyncErrorCode } from "../sync-error";

export type TimeWindow = { start: Date; end: Date };
export type RemoteCalendar = { href: string; name: string };
/** 对方的一个条目；etag 可能没有，此时只能按内容判断是否变化 */
export type RemoteResource = { href: string; etag: string | null; ics: string };
/** 已知条目的地址与版本，适配器据此跳过没变的 */
export type KnownResource = { href: string; etag: string | null };

export type PullResult = {
  upserts: RemoteResource[];
  /** 逐条确认过已经不存在的 */
  deletedHrefs: string[];
  /** 适配器自己的增量游标，对调用方不透明 */
  cursor: string | null;
  /** 为 false 表示这次没有读全，调用方不能据此推断删除 */
  complete: boolean;
};

export type AdapterContext = {
  username: string;
  secret: string;
  serverUrl: string;
  signal?: AbortSignal;
};

export interface CalendarAdapter {
  listCalendars(ctx: AdapterContext): Promise<RemoteCalendar[]>;
  pull(ctx: AdapterContext, calendarHref: string, opts: { cursor: string | null; window: TimeWindow; known: KnownResource[]; refetch: ReadonlySet<string> }): Promise<PullResult>;
  /** 读一个条目；不存在返回 null */
  get(ctx: AdapterContext, href: string): Promise<RemoteResource | null>;
  /** etag 为 null 表示新建，对方已有同名条目时按版本冲突处理 */
  put(ctx: AdapterContext, href: string, ics: string, etag: string | null): Promise<{ etag: string | null }>;
  /** 已经不存在也算成功 */
  remove(ctx: AdapterContext, href: string, etag: string | null): Promise<void>;
}

export type { SyncErrorCode };
