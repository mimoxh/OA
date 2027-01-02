/**
 * 外部日历同步引擎：定时拉取与写回。
 * 每个账户同一时间只有一个进程在同步（lockedUntil 条件更新抢占），可多实例运行；写回队列就是映射表里的 PENDING_* 行，重启不丢。
 */
import "server-only";
import { startOfDay } from "date-fns";
import type { CalendarAccount, CalendarSyncLink } from "@/generated/prisma/client";
import { decryptApiKey } from "@/lib/ai/secret";
import type { db, DbClient } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { adapterFor as defaultAdapterFor } from "./adapters";
import type { AdapterContext, CalendarAdapter, RemoteResource, TimeWindow } from "./adapters/types";
import { loadCalendarUser, type CalendarUser } from "./credentials";
import { exposedOaEvents, loadPreference, toOutgoing } from "./exposure";
import { buildCalendar, IcsError, patchCalendar } from "./ics";
import { linkNewRemote } from "./links";
import { PHONE } from "./outbox";
import { applyDeletion, applyRemote, bury, type Applied, type SyncContext } from "./sync-apply";
import { CalendarSyncError, type SyncErrorCode } from "./sync-error";

type RootClient = typeof db;
export type SyncDeps = { client: RootClient; adapterFor?: (provider: string) => CalendarAdapter; now?: () => Date };
export type SyncOutcome = { state: "done"; pulled: number; pushed: number; removed: number; failed: number } | { state: "error"; code: SyncErrorCode } | { state: "busy" } | { state: "skipped" };

const DAY = 86_400_000;
const MINUTE = 60_000;
const PAST_DAYS = 30;
const FUTURE_DAYS = 180;
const INTERVAL_MS = 5 * MINUTE;
const LOCK_MS = 10 * MINUTE;
/** 必须早于占用到期，否则另一个进程可能同时开始 */
const RUN_LIMIT_MS = 8 * MINUTE;
const MAX_BACKOFF_MS = 60 * MINUTE;
const MAX_PUSH = 200;
const TICK_MS = 15_000;
const MAX_CONCURRENT = 3;
const LINK_DAYS = 90;
const EVENT_DAYS = 180;
const CLEANUP_BATCH = 500;

export const syncWindow = (now: Date): TimeWindow => ({ start: new Date(startOfDay(now).getTime() - PAST_DAYS * DAY), end: new Date(startOfDay(now).getTime() + FUTURE_DAYS * DAY) });

/** 账户在同步途中被移除或被别的进程接管 */
class LostAccount extends Error {}
/** 这些错误说明整个账户暂时不可用；其余只影响单条日程 */
const ACCOUNT_ERRORS = new Set<SyncErrorCode>(["AUTH", "SECRET", "BLOCKED", "TLS", "NETWORK", "RATE_LIMIT"]);

export async function syncAccount(deps: SyncDeps, accountId: string, opts: { manual?: boolean } = {}): Promise<SyncOutcome> {
  const { client } = deps;
  const clock = deps.now ?? (() => new Date());
  const now = clock();
  const token = new Date(now.getTime() + LOCK_MS);
  const claimed = await client.calendarAccount.updateMany({
    where: { id: accountId, enabled: true, provider: { not: PHONE }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    data: { lockedUntil: token, status: "SYNCING" },
  });
  if (!claimed.count) return { state: "busy" };
  const account = await client.calendarAccount.findUnique({ where: { id: accountId } });
  if (!account) return { state: "skipped" };
  const release = (data: Partial<CalendarAccount>) => client.calendarAccount.updateMany({ where: { id: accountId, lockedUntil: token }, data: { ...data, lockedUntil: null } });

  const user = await loadCalendarUser(client, account.userId);
  if (!user || !account.calendarHref || !account.serverUrl || !account.username) {
    await release({ status: "IDLE", nextSyncAt: new Date(now.getTime() + MAX_BACKOFF_MS) });
    return { state: "skipped" };
  }
  const started = Date.now();
  try {
    const run = new AccountRun(client, deps.adapterFor ?? defaultAdapterFor, account, user, token, now);
    const done = await run.execute();
    const due = await client.calendarSyncLink.count({ where: { accountId, state: { in: ["PENDING_PUT", "PENDING_DELETE"] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] } });
    // 同步途中又有改动，或一次没写完：很快再来一轮
    const wait = due ? TICK_MS : INTERVAL_MS + Math.floor(Math.random() * MINUTE);
    const end = clock();
    await release({ status: "IDLE", cursorJson: done.cursor, lastSyncAt: end, nextSyncAt: new Date(end.getTime() + wait), failureCount: 0, lastErrorCode: null });
    const { pulled, pushed, removed, failed } = done;
    if (opts.manual || account.lastErrorCode || pulled + pushed + removed + failed > 0)
      await log(client, { accountId, kind: "SYNC", result: failed ? "PARTIAL" : "OK", pulled, pushed, removed, durationMs: Date.now() - started });
    return { state: "done", pulled, pushed, removed, failed };
  } catch (e) {
    if (e instanceof LostAccount) return { state: "skipped" };
    const code: SyncErrorCode = e instanceof CalendarSyncError ? e.code : "INTERNAL";
    // 只记错误类型：驱动的报错原文可能带上日程内容
    if (code === "INTERNAL") console.error(`[calendar] 同步中断：${e instanceof Error ? e.name : "未知错误"}`);
    const failures = account.failureCount + 1;
    const reauth = code === "AUTH" || code === "SECRET";
    const delay = Math.min(MAX_BACKOFF_MS, 2 ** Math.min(failures - 1, 10) * MINUTE);
    await release({ status: reauth ? "REAUTH" : "ERROR", failureCount: failures, lastErrorCode: code, nextSyncAt: reauth ? null : new Date(clock().getTime() + delay) });
    if (opts.manual || account.lastErrorCode !== code) await log(client, { accountId, kind: "SYNC", result: "ERROR", errorCode: code, durationMs: Date.now() - started });
    return { state: "error", code };
  }
}

/** 账户可能在同步途中被移除，日志写不进去也不算错 */
const log = (client: RootClient, data: { accountId: string; kind: string; result: string; pulled?: number; pushed?: number; removed?: number; errorCode?: string; durationMs: number }) =>
  client.calendarSyncLog.createMany({ data: [data] }).catch(() => undefined);

class AccountRun {
  private readonly adapter: CalendarAdapter;
  private readonly auth: AdapterContext;
  private readonly ctx: SyncContext;
  private pulled = 0;
  private removed = 0;
  private pushed = 0;
  private failed = 0;

  constructor(
    private readonly client: RootClient,
    adapterFor: (provider: string) => CalendarAdapter,
    private readonly account: CalendarAccount,
    user: CalendarUser,
    private readonly token: Date,
    now: Date,
  ) {
    this.adapter = adapterFor(account.provider);
    this.auth = { username: account.username!, secret: secretOf(account), serverUrl: account.serverUrl!, signal: AbortSignal.timeout(RUN_LIMIT_MS) };
    this.ctx = { accountId: account.id, user, window: syncWindow(now), now };
  }

  async execute() {
    const cursor = await this.pull();
    await this.reconcileMirror();
    await this.push();
    // 写过之后游标已经过时，下次要重新核对一遍列表
    return { cursor: this.pushed ? null : cursor, pulled: this.pulled, removed: this.removed, pushed: this.pushed, failed: this.failed };
  }

  /** 每个条目一个短事务，提交后才发通知；先确认账户还在且仍由本次占用 */
  private async commit<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const { result, flush } = await withRealtimeBuffer(() =>
      this.client.$transaction(
        async (tx) => {
          if (!(await tx.calendarAccount.count({ where: { id: this.account.id, lockedUntil: this.token } }))) throw new LostAccount();
          return fn(tx);
        },
        { timeout: 20_000 },
      ),
    );
    await flush();
    return result;
  }

  private add({ pulled, removed }: Applied) {
    this.pulled += pulled;
    this.removed += removed;
  }

  private async applyResource(r: RemoteResource): Promise<void> {
    try {
      this.add(await this.commit((tx) => applyRemote(tx, this.ctx, r)));
    } catch (e) {
      // 一条内容有问题不影响其余日程
      if (!(e instanceof IcsError)) throw e;
      this.failed++;
    }
  }

  private async pull(): Promise<string | null> {
    const { window, now } = this.ctx;
    const links = await this.client.calendarSyncLink.findMany({
      where: { accountId: this.account.id, state: { not: "DELETED" }, OR: [{ recurrenceId: { not: "" } }, { etag: { not: null } }, { remoteIcs: { not: null } }] },
      select: { externalHref: true, etag: true, recurrenceId: true, event: { select: { startAt: true, endAt: true } } },
    });
    const inWindow = links.filter((l) => l.event.endAt >= window.start && l.event.startAt <= window.end);
    const known = [...new Map(inWindow.map((l) => [l.externalHref, { href: l.externalHref, etag: l.etag }])).values()];
    // 时间范围每天前移一天，重复日程要重新展开
    const last = this.account.lastSyncAt;
    const newDay = !last || startOfDay(last).getTime() !== startOfDay(now).getTime();
    const refetch = new Set(newDay ? inWindow.filter((l) => l.recurrenceId !== "").map((l) => l.externalHref) : []);
    const result = await this.adapter.pull(this.auth, this.account.calendarHref!, { cursor: this.account.cursorJson, window, known, refetch });
    for (const r of result.upserts) await this.applyResource(r);
    for (const href of result.deletedHrefs) this.add(await this.commit((tx) => applyDeletion(tx, this.ctx, href)));
    return result.cursor;
  }

  /** 打开「把 OA 日程也写入该日历」时补齐缺的、撤回不该再出现的；关闭时撤回以前写入的副本。从对方导入的日程不受影响 */
  private async reconcileMirror(): Promise<void> {
    const { window, user } = this.ctx;
    const account = await this.client.calendarAccount.findUnique({ where: { id: this.account.id }, select: { mirrorOaEvents: true } });
    const wanted = account?.mirrorOaEvents ? await exposedOaEvents(this.client, user.id, { from: window.start, to: window.end }) : [];
    const links = await this.client.calendarSyncLink.findMany({
      where: { accountId: this.account.id, event: { OR: [{ sourceAccountId: null }, { sourceAccountId: { not: this.account.id } }] } },
      select: { id: true, eventId: true, state: true, event: { select: { deletedAt: true, endAt: true, startAt: true } } },
    });
    const active = new Map(links.filter((l) => l.state !== "DELETED" && l.state !== "PENDING_DELETE").map((l) => [l.eventId, l]));
    const ids = new Set(wanted.map((e) => e.id));
    for (const e of wanted) if (!active.has(e.id)) await this.commit((tx) => linkNewRemote(tx, this.account, e, e.uid ?? `${e.id}@oa-suite`));
    for (const l of active.values()) {
      if (ids.has(l.eventId) || l.event.deletedAt) continue;
      // 只是过了时间范围的留在对方日历里
      const outside = l.event.endAt < window.start || l.event.startAt > window.end;
      if (account?.mirrorOaEvents && outside) continue;
      await this.client.calendarSyncLink.updateMany({ where: { id: l.id, state: { not: "DELETED" } }, data: { state: "PENDING_DELETE", attempts: 0, nextAttemptAt: null } });
    }
  }

  private async push(): Promise<void> {
    const due = await this.client.calendarSyncLink.findMany({
      where: { accountId: this.account.id, state: { in: ["PENDING_PUT", "PENDING_DELETE"] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: this.ctx.now } }] },
      orderBy: { updatedAt: "asc" },
      take: MAX_PUSH,
      select: { id: true },
    });
    for (const { id } of due) {
      try {
        // 版本冲突时先读回对方内容并判断去留，仍需写入的再试一次
        if (!(await this.pushOne(id))) await this.pushOne(id, true);
      } catch (e) {
        if (!(e instanceof CalendarSyncError) || ACCOUNT_ERRORS.has(e.code)) throw e;
        this.failed++;
        await this.markFailed(id, e.code);
      }
    }
  }

  /** 对方明确拒绝的不再重试；其余按次数退避，5 次后停下等用户处理 */
  private async markFailed(id: string, code: SyncErrorCode): Promise<void> {
    const link = await this.client.calendarSyncLink.findUnique({ where: { id }, select: { attempts: true } });
    if (!link) return;
    const attempts = link.attempts + 1;
    const stop = code === "DENIED" || attempts >= 5;
    await this.client.calendarSyncLink.updateMany({
      where: { id, state: { in: ["PENDING_PUT", "PENDING_DELETE"] } },
      data: { attempts, lastErrorCode: code, nextAttemptAt: new Date(this.ctx.now.getTime() + 2 ** attempts * MINUTE), ...(stop && { state: "FAILED" }) },
    });
  }

  /** 返回 false 表示遇到版本冲突，已按对方最新内容处理过，可再试一次 */
  private async pushOne(id: string, retry = false): Promise<boolean> {
    const link = await this.client.calendarSyncLink.findUnique({ where: { id }, include: { event: { include: { organizer: { select: { name: true, email: true } }, attendees: { include: { user: { select: { name: true, email: true } } }, orderBy: { userId: "asc" } } } } } });
    if (!link || (link.state !== "PENDING_PUT" && link.state !== "PENDING_DELETE")) return true;
    const href = link.externalHref;
    // 从没见过对方有这一条时按新建写入，对方已有同名条目就会报冲突
    const etag = link.etag ?? (link.remoteIcs !== null ? "" : null);
    try {
      if (link.state === "PENDING_DELETE") {
        await this.adapter.remove(this.auth, href, etag);
        const buried = await this.client.calendarSyncLink.updateMany({ where: { id, state: "PENDING_DELETE", updatedAt: link.updatedAt }, data: { state: "DELETED", tombstoneAt: this.ctx.now, etag: null, remoteIcs: null, attempts: 0, nextAttemptAt: null, lastErrorCode: null } });
        // 删除途中日程又被恢复：对方那条已经没了，下次按新建写入
        if (!buried.count) await this.client.calendarSyncLink.updateMany({ where: { id }, data: { etag: null, remoteIcs: null } });
        this.pushed++;
        return true;
      }
      if (link.event.deletedAt || link.event.readOnly) return true;
      const imported = link.event.sourceAccountId === this.account.id;
      const pref = await loadPreference(this.client, this.ctx.user.id);
      const out = toOutgoing(link.event, imported ? { ...pref, shareAttendees: false } : pref);
      // 导入的日程在对方原文上改，保留提醒和参会人；OA 日程的副本整条生成，关掉「带出参会人」后不会残留名单
      const ics = imported && link.remoteIcs ? patchCalendar(link.remoteIcs, out) : buildCalendar([out]);
      const put = await this.adapter.put(this.auth, href, ics, etag);
      await this.recordPut(link, { href, etag: put.etag, ics });
      this.pushed++;
      return true;
    } catch (e) {
      if (!(e instanceof CalendarSyncError) || (e.code !== "CONFLICT" && e.code !== "NOT_FOUND") || retry) throw e;
    }
    const remote = await this.adapter.get(this.auth, href);
    if (remote) await this.applyResource(remote);
    else if (link.remoteIcs === null && link.state === "PENDING_PUT") throw new CalendarSyncError("DENIED");
    else if (link.state === "PENDING_DELETE") await this.commit((tx) => bury(tx, id, this.ctx.now));
    else this.add(await this.commit((tx) => applyDeletion(tx, this.ctx, href)));
    return false;
  }

  /** 写完再读一次：对方可能改写内容，以后要拿它存下来的版本作比较 */
  private async recordPut(link: CalendarSyncLink & { event: { syncVersion: number } }, sent: RemoteResource): Promise<void> {
    const back = await this.adapter.get(this.auth, sent.href).catch((e: unknown) => {
      if (e instanceof CalendarSyncError) return null;
      throw e;
    });
    // 版本号对不上说明写完又被别处改过，留给下次拉取判断
    const seen = back && (!sent.etag || !back.etag || back.etag === sent.etag) ? back : sent;
    const stored = { etag: seen.etag, remoteIcs: seen.ics, syncedVersion: link.event.syncVersion, attempts: 0, nextAttemptAt: null, lastErrorCode: null };
    // 写出途中日程又被改过时保留待写回状态
    const done = await this.client.calendarSyncLink.updateMany({ where: { id: link.id, updatedAt: link.updatedAt }, data: { ...stored, state: "SYNCED" } });
    if (!done.count) await this.client.calendarSyncLink.updateMany({ where: { id: link.id, state: { not: "DELETED" } }, data: stored });
  }
}

function secretOf(account: CalendarAccount): string {
  let secret: string | null = null;
  try {
    secret = decryptApiKey(account.secretEncrypted);
  } catch {}
  if (!secret) throw new CalendarSyncError("SECRET");
  return secret;
}

// ───────────── 清理 ─────────────

/** 映射墓碑保留 90 天，已删除的日程保留 180 天；还没写回对方的删除不清 */
export async function cleanupCalendar(client: RootClient, now = new Date()): Promise<{ links: number; events: number; logs: number }> {
  const before = (days: number) => new Date(now.getTime() - days * DAY);
  const old = before(LINK_DAYS);
  const links = await inBatches(
    () => client.calendarSyncLink.findMany({ where: { OR: [{ state: "DELETED", tombstoneAt: { lt: old } }, { account: { provider: PHONE }, event: { deletedAt: { lt: old } } }] }, select: { id: true }, take: CLEANUP_BATCH }),
    (ids) => client.calendarSyncLink.deleteMany({ where: { id: { in: ids } } }),
  );
  const events = await inBatches(
    () => client.calendarEvent.findMany({ where: { deletedAt: { lt: before(EVENT_DAYS) }, syncLinks: { none: { state: "PENDING_DELETE" } } }, select: { id: true }, take: CLEANUP_BATCH }),
    (ids) => client.calendarEvent.deleteMany({ where: { id: { in: ids } } }),
  );
  const logs = await inBatches(
    () => client.calendarSyncLog.findMany({ where: { createdAt: { lt: old } }, select: { id: true }, take: CLEANUP_BATCH }),
    (ids) => client.calendarSyncLog.deleteMany({ where: { id: { in: ids } } }),
  );
  return { links, events, logs };
}

async function inBatches(find: () => Promise<{ id: string }[]>, remove: (ids: string[]) => Promise<{ count: number }>): Promise<number> {
  let total = 0;
  for (;;) {
    const ids = (await find()).map((r) => r.id);
    if (ids.length) total += (await remove(ids)).count;
    if (ids.length < CLEANUP_BATCH) return total;
  }
}

// ───────────── 调度 ─────────────

/** 由实时服务启动；返回停止函数 */
export function startCalendarSync(opts: SyncDeps & { intervalMs?: number; log?: (...args: unknown[]) => void }): () => void {
  const { client } = opts;
  const running = new Set<string>();
  let polling = false;
  let cleanedAt = 0;
  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      const now = new Date();
      const free = MAX_CONCURRENT - running.size;
      const due = free > 0 ? await client.calendarAccount.findMany({ where: { id: { notIn: [...running] }, enabled: true, provider: { not: PHONE }, status: { not: "REAUTH" }, nextSyncAt: { lte: now }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] }, orderBy: { nextSyncAt: "asc" }, take: free, select: { id: true } }) : [];
      for (const { id } of due) {
        running.add(id);
        void syncAccount(opts, id)
          .catch((e: unknown) => console.error(`[calendar] 同步失败：${e instanceof Error ? e.name : "未知错误"}`))
          .finally(() => running.delete(id));
      }
      if (now.getTime() - cleanedAt > DAY) {
        cleanedAt = now.getTime();
        const done = await cleanupCalendar(client, now);
        if (done.links + done.events + done.logs) opts.log?.(`[calendar] 已清理 ${done.events} 条过期日程、${done.links} 条映射、${done.logs} 条同步记录`);
      }
    } catch (e) {
      console.error(`[calendar] 轮询失败：${e instanceof Error ? e.name : "未知错误"}`);
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
