/** 把外部日历的变化写进 OA：冲突判断、重复日程展开、删除。每个条目一个事务，由 sync-engine.ts 调用 */
import "server-only";
import type { CalendarEvent, CalendarSyncLink } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { deleteEvent, respondEvent, updateEvent } from "@/lib/oa/calendar-service";
import type { RemoteResource, TimeWindow } from "./adapters/types";
import { changedFields, clampModified, logConflict, remoteWins } from "./conflict";
import type { CalendarUser } from "./credentials";
import { parseIcs, parseVevent, veventsOf, type ParsedVevent } from "./ics";
import { restoreEvent } from "./links";
import { expandResource, type Occurrence } from "./recurrence";
import { modifiedOf } from "./visibility";

export type SyncContext = { accountId: string; user: CalendarUser; window: TimeWindow; now: Date };
export type Applied = { pulled: number; removed: number };
type Link = CalendarSyncLink & { event: CalendarEvent };

const NOTHING: Applied = { pulled: 0, removed: 0 };
type Incoming = Omit<ParsedVevent, "attendees">;
const contentOf = (e: Incoming) => ({ title: e.title, description: e.description, location: e.location, startAt: e.startAt, endAt: e.endAt, allDay: e.allDay });
const linksAt = (tx: DbClient, ctx: SyncContext, externalHref: string): Promise<Link[]> =>
  tx.calendarSyncLink.findMany({ where: { accountId: ctx.accountId, externalHref }, include: { event: true } });

export const bury = (tx: DbClient, linkId: string, now: Date) =>
  tx.calendarSyncLink.update({ where: { id: linkId }, data: { state: "DELETED", tombstoneAt: now, etag: null, remoteIcs: null, attempts: 0, nextAttemptAt: null, lastErrorCode: null } });

const settle = async (tx: DbClient, link: { id: string; eventId: string }, r: RemoteResource, modified: Date | null, uid: string) => {
  const { syncVersion } = await tx.calendarEvent.findUniqueOrThrow({ where: { id: link.eventId }, select: { syncVersion: true } });
  await tx.calendarSyncLink.update({
    where: { id: link.id },
    data: { state: "SYNCED", etag: r.etag, remoteIcs: r.ics, remoteModifiedAt: modified, externalUid: uid, syncedVersion: syncVersion, tombstoneAt: null, attempts: 0, nextAttemptAt: null, lastErrorCode: null },
  });
};

/** 重复日程的某一次没有参会人，也不写回，直接改记录即可 */
const cancelOccurrence = async (tx: DbClient, ctx: SyncContext, link: Link) => {
  await tx.calendarEvent.updateMany({ where: { id: link.eventId, deletedAt: null }, data: { status: "CANCELLED", deletedAt: ctx.now, updatedAt: ctx.now, syncVersion: { increment: 1 } } });
  await bury(tx, link.id, ctx.now);
};

/** 确认对方已经删除：自己的日程跟着取消；别人组织的会议只算本人拒绝，和手机上删除一样 */
export async function applyDeletion(tx: DbClient, ctx: SyncContext, href: string): Promise<Applied> {
  let removed = 0;
  for (const link of await linksAt(tx, ctx, href)) {
    if (link.state === "DELETED") continue;
    const ev = link.event;
    if (!ev.deletedAt) {
      if (ev.readOnly) {
        await cancelOccurrence(tx, ctx, link);
        removed++;
        continue;
      }
      // 正在撤回的副本本来就要删，不影响 OA 里的日程
      if (link.state !== "PENDING_DELETE") {
        if (link.state === "PENDING_PUT" && link.remoteIcs !== null)
          await logConflict(tx, { accountId: ctx.accountId, eventId: ev.id, winner: "REMOTE", fields: ["deleted"], localModifiedAt: modifiedOf(ev), remoteModifiedAt: null });
        if (ev.organizerId === ctx.user.id) await deleteEvent(tx, ctx.user, ev.id);
        else if (await tx.eventAttendee.findUnique({ where: { eventId_userId: { eventId: ev.id, userId: ctx.user.id } } })) await respondEvent(tx, ctx.user, ev.id, "declined");
        removed++;
      }
    }
    await bury(tx, link.id, ctx.now);
  }
  return { pulled: 0, removed };
}

/** 写入对方的一个条目。内容无法识别时抛 IcsError，由调用方跳过这一条 */
export async function applyRemote(tx: DbClient, ctx: SyncContext, r: RemoteResource): Promise<Applied> {
  const cal = parseIcs(r.ics);
  if (!veventsOf(cal).length) return NOTHING;
  const { occurrences } = expandResource(cal, ctx.window);
  const links = await linksAt(tx, ctx, r.href);
  const single = occurrences.length === 1 && occurrences[0].recurrenceId === "" && !occurrences[0].recurring;
  let removed = 0;
  // 单次与重复互相转换：另一种形式留下的记录不再有效
  for (const link of links)
    if (link.state !== "DELETED" && (link.recurrenceId === "") !== single) {
      await cancelOccurrence(tx, ctx, link);
      removed++;
    }
  const same = links.filter((l) => (l.recurrenceId === "") === single);
  const done = single ? await applySingle(tx, ctx, r, occurrences[0], same[0] ?? null) : await applySeries(tx, ctx, r, occurrences, same);
  return { pulled: done.pulled, removed: done.removed + removed };
}

const importData = (ctx: SyncContext, e: Incoming, modified: Date | null) => ({ ...contentOf(e), status: e.status, timeZone: e.timeZone, rrule: e.rrule, organizerId: ctx.user.id, sourceAccountId: ctx.accountId, updatedAt: modified ?? ctx.now });

async function applySingle(tx: DbClient, ctx: SyncContext, r: RemoteResource, e: Occurrence, found: Link | null): Promise<Applied> {
  const modified = clampModified(e.modifiedAt, ctx.now);
  // 对方换了文件名：按 UID 认回原来的那条
  const link = found ?? (e.uid ? await tx.calendarSyncLink.findFirst({ where: { accountId: ctx.accountId, externalUid: e.uid, recurrenceId: "", state: { not: "DELETED" } }, include: { event: true } }) : null);
  if (link && link.externalHref !== r.href) await tx.calendarSyncLink.update({ where: { id: link.id }, data: { externalHref: r.href } });

  if (!link) {
    if (e.status === "CANCELLED" || e.endAt < ctx.window.start || e.startAt > ctx.window.end) return NOTHING;
    // 这是以前写出去的 OA 日程（如删掉账户后重新添加），不能再当作外部日程导入一遍
    const own = e.uid && (await tx.calendarEvent.findFirst({ where: { uid: e.uid, AND: [{ OR: [{ sourceAccountId: null }, { sourceAccountId: `phone:${ctx.user.id}` }] }, { OR: [{ organizerId: ctx.user.id }, { attendees: { some: { userId: ctx.user.id } } }] }] }, select: { id: true } }));
    if (own) return NOTHING;
    const ev = await tx.calendarEvent.create({ data: { ...importData(ctx, e, modified), uid: e.uid || null } });
    await tx.calendarSyncLink.create({ data: { accountId: ctx.accountId, eventId: ev.id, externalUid: e.uid, externalHref: r.href, etag: r.etag, remoteIcs: r.ics, remoteModifiedAt: modified, syncedVersion: ev.syncVersion } });
    return { pulled: 1, removed: 0 };
  }

  const ev = link.event;
  const mine = ev.organizerId === ctx.user.id;
  const keepOa = () => tx.calendarSyncLink.update({ where: { id: link.id }, data: { etag: r.etag, remoteIcs: r.ics, remoteModifiedAt: modified, nextAttemptAt: null } });

  if (ev.deletedAt) {
    if (link.state !== "DELETED" && r.etag !== null && r.etag === link.etag) return NOTHING;
    // 已经通知过参会人取消的会议不恢复
    const attendees = await tx.eventAttendee.count({ where: { eventId: ev.id } });
    const wins = mine && !attendees && e.status !== "CANCELLED" && remoteWins(ev.deletedAt, modified);
    if (link.state !== "DELETED" || wins) await logConflict(tx, { accountId: ctx.accountId, eventId: ev.id, winner: wins ? "REMOTE" : "OA", fields: ["deleted"], localModifiedAt: ev.deletedAt, remoteModifiedAt: modified });
    if (!wins) {
      if (link.state !== "DELETED") await keepOa();
      return NOTHING;
    }
    await restoreEvent(tx, ev.id, e, modified!);
    await settle(tx, link, r, modified, e.uid);
    return { pulled: 1, removed: 0 };
  }
  if (link.state === "DELETED") return NOTHING;
  if (link.state === "PENDING_DELETE") {
    await keepOa();
    return NOTHING;
  }
  if (e.status === "CANCELLED") return applyDeletion(tx, ctx, r.href);

  // 和上次看到的对方内容比，而不是和 OA 比：对方会自行改写写入的内容（如丢掉描述），那不算用户改动
  const baseline = link.remoteIcs === null ? null : parseBaseline(link.remoteIcs);
  const remoteChanged = baseline ? changedFields(baseline, e) : changedFields(ev, e);
  const different = changedFields(ev, e);
  if (!different.length) {
    await settle(tx, link, r, modified, e.uid);
    return NOTHING;
  }
  if (!remoteChanged.length || !mine) {
    await keepOa();
    return NOTHING;
  }
  const pending = link.state !== "SYNCED";
  if (pending) {
    const local = modifiedOf(ev);
    const wins = remoteWins(local, modified);
    await logConflict(tx, { accountId: ctx.accountId, eventId: ev.id, winner: wins ? "REMOTE" : "OA", fields: different, localModifiedAt: local, remoteModifiedAt: modified });
    if (!wins) {
      await keepOa();
      // 之前被拒绝写入的，现在对方内容变了，再试一次
      if (link.state === "FAILED") await tx.calendarSyncLink.update({ where: { id: link.id }, data: { state: "PENDING_PUT", lastErrorCode: null, attempts: 0 } });
      return NOTHING;
    }
  }
  // 没有冲突时只取对方真正改过的字段；有冲突时整条以对方为准
  const full = contentOf(e);
  const patch = pending ? full : Object.fromEntries(Object.entries(full).filter(([k]) => remoteChanged.includes(k)));
  await updateEvent(tx, ctx.user, ev.id, patch, { status: pending || remoteChanged.includes("status") ? e.status : undefined, modifiedAt: modified ?? ctx.now });
  await settle(tx, link, r, modified, e.uid);
  return { pulled: 1, removed: 0 };
}

function parseBaseline(ics: string): ParsedVevent | null {
  try {
    const cal = parseIcs(ics);
    const ev = veventsOf(cal)[0];
    return ev ? parseVevent(ev, cal) : null;
  } catch {
    return null;
  }
}

/** 重复日程：时间范围内的每一次各存一条只读日程 */
async function applySeries(tx: DbClient, ctx: SyncContext, r: RemoteResource, list: Occurrence[], links: Link[]): Promise<Applied> {
  const byKey = new Map(links.map((l) => [l.recurrenceId, l]));
  let [pulled, removed] = [0, 0];
  for (const e of list) {
    const modified = clampModified(e.modifiedAt, ctx.now);
    // recurrenceId 为空表示只被邀请参加其中几次时对方没有给出原定时间
    const key = e.recurrenceId || e.startAt.toISOString();
    const link = byKey.get(key);
    byKey.delete(key);
    const uid = `${e.uid}-${key}`;
    if (!link) {
      const ev = await tx.calendarEvent.create({ data: { ...importData(ctx, e, modified), uid, readOnly: true } });
      await tx.calendarSyncLink.create({ data: { accountId: ctx.accountId, eventId: ev.id, externalUid: e.uid, externalHref: r.href, recurrenceId: key, etag: r.etag, remoteModifiedAt: modified, syncedVersion: ev.syncVersion } });
      pulled++;
      continue;
    }
    if (link.event.deletedAt || changedFields(link.event, e).length) {
      await tx.calendarEvent.update({ where: { id: link.eventId }, data: { ...importData(ctx, e, modified), deletedAt: null, deletedById: null, syncVersion: { increment: 1 } } });
      pulled++;
    }
    await tx.calendarSyncLink.update({ where: { id: link.id }, data: { state: "SYNCED", etag: r.etag, remoteModifiedAt: modified, tombstoneAt: null } });
  }
  // 不在展开结果里的：早于时间范围的留作历史，其余是对方取消的
  for (const link of byKey.values()) {
    if (link.state === "DELETED") continue;
    if (link.event.endAt < ctx.window.start) await tx.calendarSyncLink.update({ where: { id: link.id }, data: { etag: r.etag } });
    else {
      await cancelOccurrence(tx, ctx, link);
      removed++;
    }
  }
  return { pulled, removed };
}

