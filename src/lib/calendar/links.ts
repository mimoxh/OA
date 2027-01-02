import "server-only";
import { createHash } from "node:crypto";
import type { DbClient } from "@/lib/db";
import type { ParsedVevent } from "./ics";
import { PHONE, queueEventSync } from "./outbox";

/** 手机一侧每人一条；用固定 id，两台设备同时首次写入也不会建出两条 */
export async function phoneAccountId(client: DbClient, userId: string): Promise<string> {
  const id = `phone:${userId}`;
  await client.calendarAccount.upsert({ where: { id }, create: { id, userId, provider: PHONE, label: "手机", authKind: "NONE" }, update: {} });
  return id;
}

/** 写到对方日历时用的文件名。由 UID 决定，写到一半中断后重试仍是同一个地址，不会出现两条 */
export function remoteResourceName(uid: string): string {
  return `${/^[A-Za-z0-9@_-][A-Za-z0-9@._-]{0,119}$/.test(uid) ? encodeURIComponent(uid) : createHash("sha256").update(uid).digest("hex").slice(0, 40)}.ics`;
}

/** 为一条日程在外部账户里登记对应条目，等待写出 */
export async function linkNewRemote(client: DbClient, account: { id: string; calendarHref: string | null }, event: { id: string }, uid: string): Promise<void> {
  if (!account.calendarHref) throw new Error("外部账户还没有选定日历");
  const base = account.calendarHref.endsWith("/") ? account.calendarHref : `${account.calendarHref}/`;
  await client.calendarSyncLink.upsert({
    where: { accountId_eventId: { accountId: account.id, eventId: event.id } },
    create: { accountId: account.id, eventId: event.id, externalUid: uid, externalHref: base + remoteResourceName(uid), state: "PENDING_PUT" },
    update: { state: "PENDING_PUT", etag: null, remoteIcs: null, attempts: 0, nextAttemptAt: null, tombstoneAt: null },
  });
  await queueEventSync(client, event.id, "put");
}

/** 对方的修改比 OA 的删除更晚：恢复日程，其他外部日历也要重新写出 */
export async function restoreEvent(client: DbClient, eventId: string, content: Pick<ParsedVevent, "title" | "description" | "location" | "startAt" | "endAt" | "allDay" | "status">, modifiedAt: Date): Promise<number> {
  const { title, description, location, startAt, endAt, allDay, status } = content;
  const ev = await client.calendarEvent.update({
    where: { id: eventId },
    data: { title, description, location, startAt, endAt, allDay, status, deletedAt: null, deletedById: null, updatedAt: modifiedAt, syncVersion: { increment: 1 } },
  });
  // 已经在对方那边删掉的，按新条目重新写
  await client.calendarSyncLink.updateMany({ where: { eventId, state: "DELETED", account: { provider: { not: PHONE } } }, data: { state: "PENDING_PUT", etag: null, remoteIcs: null, tombstoneAt: null } });
  await queueEventSync(client, eventId, "put");
  return ev.syncVersion;
}
