import "server-only";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { OutgoingEvent } from "./ics";
import { PHONE } from "./outbox";
import { DEFAULT_PREFERENCE, type SyncPreference } from "./shared";
import { modifiedOf, uidOf } from "./visibility";

/** 手机能看到多久以前的日程 */
const PAST_DAYS = 365;
const MAX_EVENTS = 5000;

export async function loadPreference(client: DbClient, userId: string): Promise<SyncPreference & { version: number }> {
  const row = await client.calendarSyncPreference.findUnique({ where: { userId } });
  return row ? { shareAttendees: row.shareAttendees, onlyMineOrAccepted: row.onlyMineOrAccepted, version: row.version } : { ...DEFAULT_PREFERENCE, version: 0 };
}

const include = {
  organizer: { select: { name: true, email: true } },
  attendees: { select: { userId: true, status: true, user: { select: { name: true, email: true } } }, orderBy: { userId: "asc" } },
} satisfies Prisma.CalendarEventInclude;
export type ExposedEvent = Prisma.CalendarEventGetPayload<{ include: typeof include }>;

/** 本人在 OA 里的日程，按个人偏好决定带出哪些。已拒绝的始终不带出，否则手机上删掉别人的会议后又会出现 */
function oaWhere(userId: string, pref: SyncPreference): Prisma.CalendarEventWhereInput {
  const attending = { userId, status: pref.onlyMineOrAccepted ? "accepted" : { not: "declined" } };
  return { OR: [{ organizerId: userId }, { attendees: { some: attending } }] };
}

/** OA 集合：本地日程和手机新建的日程，不含我从外部账户导入的 */
async function oaSourceWhere(client: DbClient, userId: string): Promise<Prisma.CalendarEventWhereInput> {
  const external = await client.calendarAccount.findMany({ where: { userId, provider: { not: PHONE } }, select: { id: true } });
  return { OR: [{ sourceAccountId: null }, { sourceAccountId: { notIn: external.map((a) => a.id) } }] };
}

type Range = { from?: Date; to?: Date; now?: Date; eventId?: string };
const since = (o: Range) => o.from ?? new Date((o.now ?? new Date()).getTime() - PAST_DAYS * 86_400_000);

export async function exposedOaEvents(client: DbClient, userId: string, opts: Range = {}): Promise<ExposedEvent[]> {
  const pref = await loadPreference(client, userId);
  return client.calendarEvent.findMany({
    where: { AND: [{ id: opts.eventId, deletedAt: null, endAt: { gte: since(opts) }, ...(opts.to && { startAt: { lte: opts.to } }) }, oaWhere(userId, pref), await oaSourceWhere(client, userId)] },
    include,
    orderBy: { startAt: "asc" },
    take: MAX_EVENTS,
  });
}

/** 一个外部账户导入的日程 */
export async function exposedAccountEvents(client: DbClient, userId: string, accountId: string, opts: Range = {}): Promise<ExposedEvent[]> {
  return client.calendarEvent.findMany({
    where: { id: opts.eventId, deletedAt: null, organizerId: userId, sourceAccountId: accountId, endAt: { gte: since(opts) } },
    include,
    orderBy: { startAt: "asc" },
    take: MAX_EVENTS,
  });
}

/** 最近取消的日程，只给 .ics 订阅用 */
export async function recentlyCancelled(client: DbClient, userId: string, since: Date): Promise<ExposedEvent[]> {
  const pref = await loadPreference(client, userId);
  return client.calendarEvent.findMany({ where: { AND: [{ deletedAt: { gte: since } }, oaWhere(userId, pref), await oaSourceWhere(client, userId)] }, include, orderBy: { startAt: "asc" }, take: 500 });
}

export function toOutgoing(e: ExposedEvent, pref: SyncPreference): OutgoingEvent {
  return {
    uid: uidOf(e),
    title: e.title,
    description: e.description,
    location: e.location,
    startAt: e.startAt,
    endAt: e.endAt,
    allDay: e.allDay,
    status: e.status,
    syncVersion: e.syncVersion,
    createdAt: e.createdAt,
    updatedAt: modifiedOf(e),
    people:
      pref.shareAttendees && e.attendees.length
        ? { organizer: e.organizer, attendees: e.attendees.map((a) => ({ name: a.user.name, email: a.user.email, status: a.status })) }
        : null,
  };
}

/** 手机据此判断要不要重新拉取：内容、本人回复、带出的参会人、偏好任一变化都会变 */
export function etagOf(e: ExposedEvent, pref: SyncPreference & { version: number }, userId: string): string {
  const people = pref.shareAttendees ? e.attendees.map((a) => `${a.userId}:${a.status}`).join(",") : (e.attendees.find((a) => a.userId === userId)?.status ?? "");
  return `"${createHash("sha256").update(`${e.id}|${e.syncVersion}|${pref.version}|${people}`).digest("hex").slice(0, 24)}"`;
}
