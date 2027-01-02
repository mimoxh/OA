/** 手机经 CalDAV 读写日程的业务规则，与协议细节分开 */
import "server-only";
import { createHash } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { createEvent, deleteEvent, respondEvent, updateEvent } from "@/lib/oa/calendar-service";
import { changedFields, clampModified, logConflict, remoteWins } from "./conflict";
import type { CalendarUser } from "./credentials";
import { etagOf, exposedAccountEvents, exposedOaEvents, loadPreference, type ExposedEvent } from "./exposure";
import { parseIcs, parseVevent, veventsOf, type ParsedVevent } from "./ics";
import { linkNewRemote, phoneAccountId, restoreEvent } from "./links";
import { PHONE } from "./outbox";
import { PROVIDERS, isProvider } from "./shared";
import { modifiedOf, uidOf } from "./visibility";

export const OA_COLLECTION = "oa";
export type Collection = { id: string; name: string };
export type Resource = { name: string; event: ExposedEvent; etag: string };

/** 违反 CalDAV 前置条件时返回给客户端的状态与原因 */
export class DavError extends Error {
  constructor(
    readonly status: number,
    readonly condition?: string,
  ) {
    super(`caldav ${status}`);
  }
}

export async function listCollections(client: DbClient, userId: string): Promise<Collection[]> {
  const accounts = await client.calendarAccount.findMany({ where: { userId, provider: { not: PHONE }, enabled: true }, orderBy: { createdAt: "asc" }, select: { id: true, provider: true, username: true } });
  return [{ id: OA_COLLECTION, name: "OA 日程" }, ...accounts.map((a) => ({ id: a.id, name: `OA · ${isProvider(a.provider) ? PROVIDERS[a.provider].label : "外部日历"}` }))];
}

const hrefKey = (collection: string, name: string) => `${collection}/${name}`;
const load = (client: DbClient, userId: string, collection: string, opts: { eventId?: string; now?: Date }) =>
  collection === OA_COLLECTION ? exposedOaEvents(client, userId, opts) : exposedAccountEvents(client, userId, collection, opts);

/** 一个集合里的全部日程。手机新建的沿用它自己起的文件名，其余用日程 id */
export async function listResources(client: DbClient, userId: string, collection: string, now = new Date()): Promise<Resource[]> {
  const [events, pref, links] = await Promise.all([
    load(client, userId, collection, { now }),
    loadPreference(client, userId),
    client.calendarSyncLink.findMany({ where: { accountId: `phone:${userId}`, externalHref: { startsWith: `${collection}/` } }, select: { eventId: true, externalHref: true } }),
  ]);
  const names = new Map(links.map((l) => [l.eventId, l.externalHref.slice(collection.length + 1)]));
  return events.map((event) => ({ name: names.get(event.id) ?? `${event.id}.ics`, event, etag: etagOf(event, pref, userId) }));
}

export const collectionTag = (resources: Resource[]) =>
  createHash("sha256").update(resources.map((r) => `${r.name}:${r.etag}`).sort().join("\n")).digest("hex").slice(0, 32);

type Target = { eventId: string; linked: boolean } | null;
async function locate(client: DbClient, userId: string, collection: string, name: string): Promise<Target> {
  const link = await client.calendarSyncLink.findFirst({ where: { accountId: `phone:${userId}`, externalHref: hrefKey(collection, name) }, select: { eventId: true } });
  if (link) return { eventId: link.eventId, linked: true };
  return name.endsWith(".ics") ? { eventId: name.slice(0, -4), linked: false } : null;
}

export async function findResource(client: DbClient, userId: string, collection: string, name: string, now = new Date()): Promise<Resource | null> {
  const target = await locate(client, userId, collection, name);
  if (!target) return null;
  const [event] = await load(client, userId, collection, { eventId: target.eventId, now });
  return event ? { name, event, etag: etagOf(event, await loadPreference(client, userId), userId) } : null;
}

export type Preconditions = { ifMatch: string | null; ifNoneMatch: string | null };

const matches = (header: string, etag: string) => header.trim() === "*" || header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);

function parsePut(body: string): ParsedVevent {
  const cal = parseIcs(body);
  const events = veventsOf(cal);
  if (!events.length || cal.children.some((c) => c.name !== "VEVENT" && c.name !== "VTIMEZONE")) throw new DavError(403, "supported-calendar-component");
  if (events.length > 1) throw new DavError(403, "valid-calendar-object-resource");
  const e = parseVevent(events[0], cal);
  // 一期只支持单次日程双向编辑
  if (e.recurring || e.recurrenceId) throw new DavError(403, "valid-calendar-object-resource");
  if (!e.uid) throw new DavError(403, "valid-calendar-object-resource");
  return e;
}

const contentOf = (e: ParsedVevent) => ({ title: e.title, description: e.description, location: e.location, startAt: e.startAt, endAt: e.endAt, allDay: e.allDay });
const RSVP: Record<string, "accepted" | "tentative" | "declined"> = { ACCEPTED: "accepted", TENTATIVE: "tentative", DECLINED: "declined" };

/**
 * 手机写入一条日程。412 作为返回值而不是抛错：冲突记录要随事务一起提交。
 * 手机带着旧版本号、但修改时间更晚时照样接受并记一条冲突（最后修改优先）；没有可信的修改时间就返回 412。
 */
export async function putResource(client: DbClient, user: CalendarUser, collection: string, name: string, body: string, cond: Preconditions, now = new Date()): Promise<201 | 204 | 412> {
  const next = parsePut(body);
  const modified = clampModified(next.modifiedAt, now);
  const existing = await findResource(client, user.id, collection, name, now);
  if (existing) return updateExisting(client, user, existing, next, modified, cond, now);

  const target = await locate(client, user.id, collection, name);
  const old = target && (await client.calendarEvent.findFirst({ where: { id: target.eventId, organizerId: user.id, deletedAt: { not: null } }, include: { attendees: { select: { id: true } } } }));
  if (old && !cond.ifNoneMatch) {
    // 已在 OA 删除：手机的修改更晚就恢复。已经通知过参会人取消的会议不恢复
    const accountId = await phoneAccountId(client, user.id);
    const wins = !old.readOnly && !old.attendees.length && remoteWins(old.deletedAt!, modified) && next.status !== "CANCELLED";
    await logConflict(client, { accountId, eventId: old.id, winner: wins ? "REMOTE" : "OA", fields: ["deleted"], localModifiedAt: old.deletedAt!, remoteModifiedAt: modified });
    if (!wins) return 412;
    await restoreEvent(client, old.id, next, modified!);
    return 204;
  }
  if (cond.ifMatch) return 412;
  if (next.status === "CANCELLED") throw new DavError(403, "valid-calendar-object-resource");
  const sameUid = await client.calendarEvent.findFirst({
    where: { deletedAt: null, AND: [{ OR: [{ uid: next.uid }, { uid: null, id: next.uid.replace(/@oa-suite$/, "") }] }, { OR: [{ organizerId: user.id }, { attendees: { some: { userId: user.id } } }] }] },
    select: { id: true },
  });
  if (sameUid) throw new DavError(403, "no-uid-conflict");

  const phoneId = await phoneAccountId(client, user.id);
  const account = collection === OA_COLLECTION ? null : await client.calendarAccount.findFirstOrThrow({ where: { id: collection, userId: user.id } });
  const event = await createEvent(client, user, contentOf(next), { uid: next.uid, sourceAccountId: account?.id ?? phoneId, status: next.status, modifiedAt: modified ?? now });
  const href = hrefKey(collection, name);
  // 同名资源以前删过：让这个名字指向新日程
  await client.calendarSyncLink.deleteMany({ where: { accountId: phoneId, externalHref: href } });
  await client.calendarSyncLink.create({ data: { accountId: phoneId, eventId: event.id, externalUid: next.uid, externalHref: href } });
  if (account) await linkNewRemote(client, account, event, next.uid);
  return 201;
}

async function updateExisting(client: DbClient, user: CalendarUser, { event, etag }: Resource, next: ParsedVevent, modified: Date | null, cond: Preconditions, now: Date): Promise<204 | 412> {
  if (cond.ifNoneMatch && matches(cond.ifNoneMatch, etag)) return 412;
  if (event.readOnly) throw new DavError(403, "valid-calendar-object-resource");
  if (next.uid !== uidOf(event)) throw new DavError(403, "no-uid-conflict");
  const local = modifiedOf(event);
  const organizer = event.organizerId === user.id;
  if (cond.ifMatch && !matches(cond.ifMatch, etag)) {
    const wins = remoteWins(local, modified);
    const fields = organizer ? changedFields(event, next) : [];
    if (fields.length) await logConflict(client, { accountId: await phoneAccountId(client, user.id), eventId: event.id, winner: wins ? "REMOTE" : "OA", fields, localModifiedAt: local, remoteModifiedAt: modified });
    if (!wins) return 412;
  }
  if (!organizer) {
    // 参会人只能改自己的回复，其余改动忽略
    const reply = RSVP[next.attendees.find((a) => a.email === user.email.toLowerCase())?.partstat ?? ""];
    const mine = event.attendees.find((a) => a.userId === user.id)?.status;
    if (reply && reply !== mine) await respondEvent(client, user, event.id, reply);
    return 204;
  }
  if (next.status === "CANCELLED") await deleteEvent(client, user, event.id);
  else await updateEvent(client, user, event.id, contentOf(next), { status: next.status, modifiedAt: modified && modified > local ? modified : now });
  return 204;
}

/** 手机删除：自己的日程取消；别人组织的会议只算本人拒绝。删除没有修改时间可比，版本号过期就返回 412 */
export async function deleteResource(client: DbClient, user: CalendarUser, collection: string, name: string, cond: Preconditions, now = new Date()): Promise<204 | 404 | 412> {
  const found = await findResource(client, user.id, collection, name, now);
  if (!found) return 404;
  if (cond.ifMatch && !matches(cond.ifMatch, found.etag)) return 412;
  if (found.event.readOnly) throw new DavError(403, "valid-calendar-object-resource");
  if (found.event.organizerId === user.id) await deleteEvent(client, user, found.event.id);
  else await respondEvent(client, user, found.event.id, "declined");
  return 204;
}
