import "server-only";
import { randomUUID } from "node:crypto";
import { endOfDay, format, isValid, startOfDay } from "date-fns";
import { z } from "zod";
import type { CalendarEvent, EventAttendee } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { notify } from "@/lib/services/notify";
import { syncEventToMeetingGroup } from "@/lib/im/biz";
import { parseInput } from "@/lib/oa/validate";
import { formatEventTime as timeText } from "@/lib/format";
import { IMPORT_LIMITS } from "@/lib/calendar/ics";
import { PHONE, queueEventSync } from "@/lib/calendar/outbox";
import { isImported } from "@/lib/calendar/visibility";

export type ServiceActor = ScopeSubject & { name: string; permissions: readonly string[] };

export const eventSchema = z.object({
  id: z.string().optional(),
  // 外部日程的文字可能比 OA 表单长，这里按外部上限收，OA 日程在 assertOaLimits 里再查一次
  title: z.string().trim().min(1, "请填写日程标题").max(IMPORT_LIMITS.title, `标题不能超过 ${IMPORT_LIMITS.title} 字`),
  description: z.string().trim().max(IMPORT_LIMITS.description, `描述不能超过 ${IMPORT_LIMITS.description} 字`).optional(),
  location: z.string().trim().max(IMPORT_LIMITS.location, `地点不能超过 ${IMPORT_LIMITS.location} 字`).optional(),
  startAt: z.string().min(1, "请选择开始时间"),
  endAt: z.string().min(1, "请选择结束时间"),
  allDay: z.boolean(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确"),
  attendeeIds: z.array(z.string()).max(200, "参会人过多"),
});
export type EventInput = z.input<typeof eventSchema>;

export type EventCreate = {
  title: string;
  description?: string | null;
  location?: string | null;
  startAt: string | Date;
  endAt: string | Date;
  allDay: boolean;
  color?: string;
  attendeeIds?: string[];
};

export type EventPatch = {
  title?: string;
  description?: string | null;
  location?: string | null;
  startAt?: string | Date;
  endAt?: string | Date;
  allDay?: boolean;
  addAttendeeIds?: string[];
  removeAttendeeIds?: string[];
};

function assertOaLimits(v: { title: string; description?: string | null; location?: string | null }) {
  if (v.title.length > 100) throw new Error("标题不能超过 100 字");
  if ((v.location?.length ?? 0) > 100) throw new Error("地点不能超过 100 字");
  if ((v.description?.length ?? 0) > 2000) throw new Error("描述不能超过 2000 字");
}

/** 手机写入时附带的来源信息 */
export type EventOrigin = { uid?: string; sourceAccountId?: string | null; status?: string; modifiedAt?: Date };

export function eventLink(id: string, start: Date) {
  return `/oa/calendar?date=${format(start, "yyyy-MM-dd")}&event=${id}`;
}

export { timeText };

function normalizeTimes(startInput: string | Date, endInput: string | Date, allDay: boolean) {
  let start = new Date(startInput);
  let end = new Date(endInput);
  if (!isValid(start) || !isValid(end)) throw new Error("时间格式不正确");
  if (allDay) {
    start = startOfDay(start);
    end = endOfDay(end);
  }
  if (end < start) throw new Error("结束时间不能早于开始时间");
  return { start, end };
}

async function validateAttendees(client: DbClient, attendeeIds: string[]) {
  if (attendeeIds.length) {
    const n = await client.user.count({ where: { id: { in: attendeeIds }, active: true } });
    if (n !== attendeeIds.length) throw new Error("部分参会人不存在或已停用");
  }
}

async function createEventCore(
  client: DbClient,
  user: ServiceActor,
  data: {
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    color: string;
  },
  attendeeIds: string[],
  origin: EventOrigin = {},
) {
  const when = timeText(data.startAt, data.endAt, data.allDay);
  const ev = await client.calendarEvent.create({
    data: {
      ...data,
      uid: origin.uid ?? `${randomUUID()}@oa-suite`,
      sourceAccountId: origin.sourceAccountId ?? null,
      status: origin.status ?? "CONFIRMED",
      updatedAt: origin.modifiedAt ?? new Date(),
      organizerId: user.id,
      attendees: { create: attendeeIds.map((userId) => ({ userId })) },
    },
  });
  await queueEventSync(client, ev.id, "put");
  await notify(client, {
    userIds: attendeeIds,
    actorId: user.id,
    type: "event",
    title: `${user.name} 邀请你参加「${ev.title}」`,
    body: [when, ev.location].filter(Boolean).join(" · "),
    link: eventLink(ev.id, data.startAt),
  });
  return ev;
}

type EventWithAttendees = CalendarEvent & { attendees: EventAttendee[] };

/** 取出要修改的日程。导入的日程只有本人能改，别人（包括管理员）看到的和不存在一样 */
async function editableEvent(client: DbClient, user: ServiceActor, id: string, verb: "编辑" | "删除"): Promise<EventWithAttendees> {
  const ev = await client.calendarEvent.findFirst({ where: { id, deletedAt: null }, include: { attendees: true } });
  const mine = ev?.organizerId === user.id;
  if (!ev || (!mine && isImported(ev) && !ev.attendees.some((a) => a.userId === user.id))) throw new Error("日程不存在");
  if (!mine && (isImported(ev) || !user.permissions.includes("admin"))) throw new Error(`只有组织者可以${verb}日程`);
  if (ev.readOnly) throw new Error(`重复日程请在原日历里${verb === "编辑" ? "修改" : "删除"}`);
  return ev;
}

/** 外部账户里的日程没有 OA 参会人：对方日历不认识 OA 成员 */
async function assertCanInvite(client: DbClient, ev: CalendarEvent, attendeeIds: string[]) {
  if (!attendeeIds.length || !ev.sourceAccountId) return;
  const source = await client.calendarAccount.findUnique({ where: { id: ev.sourceAccountId }, select: { provider: true } });
  if (source?.provider !== PHONE) throw new Error("外部日历的日程不能添加 OA 参会人");
}

type EventContent = Pick<CalendarEvent, "title" | "description" | "location" | "startAt" | "endAt" | "allDay"> & { status?: string };

/** 内容变了才升版本号、改修改时间；只改颜色不算，免得触发写回，也不影响「最后修改优先」 */
function versionData(before: CalendarEvent, next: EventContent, attendeesChanged: boolean, modifiedAt?: Date) {
  const changed =
    attendeesChanged ||
    before.title !== next.title ||
    (before.description ?? null) !== (next.description ?? null) ||
    (before.location ?? null) !== (next.location ?? null) ||
    before.startAt.getTime() !== next.startAt.getTime() ||
    before.endAt.getTime() !== next.endAt.getTime() ||
    before.allDay !== next.allDay ||
    (next.status !== undefined && before.status !== next.status);
  return { changed, data: changed ? { syncVersion: { increment: 1 }, updatedAt: modifiedAt ?? new Date() } : { updatedAt: before.updatedAt } };
}

export async function saveEvent(client: DbClient, user: ServiceActor, input: EventInput): Promise<{ id: string }> {
  const v = parseInput(eventSchema, input);
  const { start, end } = normalizeTimes(v.startAt, v.endAt, v.allDay);
  const attendeeIds = [...new Set(v.attendeeIds)].filter((id) => id !== user.id);
  await validateAttendees(client, attendeeIds);
  const data = {
    title: v.title,
    description: v.description || null,
    location: v.location || null,
    startAt: start,
    endAt: end,
    allDay: v.allDay,
    color: v.color,
  };
  const when = timeText(start, end, v.allDay);

  if (!v.id) {
    assertOaLimits(v);
    const ev = await createEventCore(client, user, data, attendeeIds);
    return { id: ev.id };
  }
  const ev = await editableEvent(client, user, v.id, "编辑");
  if (!isImported(ev)) assertOaLimits(v);
  await assertCanInvite(client, ev, attendeeIds);
  const existing = ev.attendees.map((a) => a.userId);
  const added = attendeeIds.filter((id) => !existing.includes(id) && id !== ev.organizerId);
  const removed = existing.filter((id) => !attendeeIds.includes(id));
  const kept = existing.filter((id) => attendeeIds.includes(id));
  const version = versionData(ev, data, added.length + removed.length > 0);
  await client.calendarEvent.update({ where: { id: ev.id }, data: { ...data, ...version.data } });
  if (removed.length) await client.eventAttendee.deleteMany({ where: { eventId: ev.id, userId: { in: removed } } });
  if (added.length) await client.eventAttendee.createMany({ data: added.map((userId) => ({ eventId: ev.id, userId })) });
  if (version.changed) await queueEventSync(client, ev.id, "put");
  const link = eventLink(ev.id, start);
  await notify(client, {
    userIds: added,
    actorId: user.id,
    type: "event",
    title: `${user.name} 邀请你参加「${data.title}」`,
    body: [when, data.location].filter(Boolean).join(" · "),
    link,
  });
  const changed = ev.startAt.getTime() !== start.getTime() || ev.endAt.getTime() !== end.getTime() || (ev.location ?? null) !== data.location;
  if (changed) {
    await notify(client, {
      userIds: kept,
      actorId: user.id,
      type: "event",
      title: `日程「${data.title}」时间或地点已变更`,
      body: [when, data.location].filter(Boolean).join(" · "),
      link,
    });
  }
  await syncEventToMeetingGroup(client, {
    eventId: ev.id,
    actorId: user.id,
    actorName: user.name,
    title: data.title,
    addedUserIds: added,
    changeSummary: changed ? [when, data.location].filter(Boolean).join(" · ") : null,
  });
  return { id: ev.id };
}

export async function createEvent(client: DbClient, user: ServiceActor, input: EventCreate, origin?: EventOrigin): Promise<CalendarEvent> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写日程标题");
  if (!origin) assertOaLimits({ ...input, title });
  const { start, end } = normalizeTimes(input.startAt, input.endAt, input.allDay);
  const attendeeIds = [...new Set(input.attendeeIds ?? [])].filter((id) => id !== user.id);
  await validateAttendees(client, attendeeIds);
  return createEventCore(
    client,
    user,
    {
      title,
      description: input.description?.trim() || null,
      location: input.location?.trim() || null,
      startAt: start,
      endAt: end,
      allDay: input.allDay,
      color: input.color ?? "#2383e2",
    },
    attendeeIds,
    origin,
  );
}

export async function updateEvent(client: DbClient, user: ServiceActor, id: string, patch: EventPatch, origin: Pick<EventOrigin, "status" | "modifiedAt"> = {}): Promise<{ before: CalendarEvent; after: CalendarEvent; added: string[]; removed: string[]; changed: boolean }> {
  const before = await editableEvent(client, user, id, "编辑");
  const allDay = patch.allDay ?? before.allDay;
  const { start, end } = normalizeTimes(patch.startAt ?? before.startAt, patch.endAt ?? before.endAt, allDay);
  const title = patch.title?.trim() ?? before.title;
  if (!title) throw new Error("请填写日程标题");
  const data = {
    title,
    description: patch.description !== undefined ? patch.description?.trim() || null : before.description,
    location: patch.location !== undefined ? patch.location?.trim() || null : before.location,
    startAt: start,
    endAt: end,
    allDay,
    ...(origin.status && { status: origin.status }),
  };
  const existing = before.attendees.map((a) => a.userId);
  const remove = [...new Set(patch.removeAttendeeIds ?? [])].filter((id) => existing.includes(id));
  const add = [...new Set(patch.addAttendeeIds ?? [])].filter((id) => !existing.includes(id) && id !== before.organizerId);
  await validateAttendees(client, add);
  await assertCanInvite(client, before, add);
  const version = versionData(before, data, add.length + remove.length > 0, origin.modifiedAt);
  const after = await client.calendarEvent.update({ where: { id }, data: { ...data, ...version.data } });
  if (remove.length) await client.eventAttendee.deleteMany({ where: { eventId: id, userId: { in: remove } } });
  if (add.length) await client.eventAttendee.createMany({ data: add.map((userId) => ({ eventId: id, userId })) });
  if (version.changed) await queueEventSync(client, id, "put");
  const when = timeText(start, end, allDay);
  const link = eventLink(id, start);
  await notify(client, {
    userIds: add,
    actorId: user.id,
    type: "event",
    title: `${user.name} 邀请你参加「${data.title}」`,
    body: [when, data.location].filter(Boolean).join(" · "),
    link,
  });
  const changed = before.startAt.getTime() !== start.getTime() || before.endAt.getTime() !== end.getTime() || (before.location ?? null) !== data.location;
  if (changed) {
    const kept = existing.filter((uid) => !remove.includes(uid));
    await notify(client, {
      userIds: kept,
      actorId: user.id,
      type: "event",
      title: `日程「${data.title}」时间或地点已变更`,
      body: [when, data.location].filter(Boolean).join(" · "),
      link,
    });
  }
  await syncEventToMeetingGroup(client, {
    eventId: id,
    actorId: user.id,
    actorName: user.name,
    title: data.title,
    addedUserIds: add,
    changeSummary: changed ? [when, data.location].filter(Boolean).join(" · ") : null,
  });
  return { before, after, added: add, removed: remove, changed };
}

/** 取消或删除都是软删除：手机和外部日历要据此删掉对应条目，180 天后才真正清除 */
export async function deleteEvent(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  const ev = await editableEvent(client, user, parseInput(z.string().min(1), id), "删除");
  const now = new Date();
  await client.calendarEvent.update({ where: { id: ev.id }, data: { status: "CANCELLED", deletedAt: now, deletedById: user.id, updatedAt: now, syncVersion: { increment: 1 } } });
  await queueEventSync(client, ev.id, "delete");
  await notify(client, {
    userIds: ev.attendees.map((a) => a.userId),
    actorId: user.id,
    type: "event",
    title: `${user.name} 取消了日程「${ev.title}」`,
    body: timeText(ev.startAt, ev.endAt, ev.allDay),
    link: `/oa/calendar?date=${format(ev.startAt, "yyyy-MM-dd")}`,
  });
}

const RSVP_TEXT: Record<string, string> = { accepted: "接受", tentative: "待定", declined: "拒绝" };

export async function respondEvent(client: DbClient, user: ServiceActor, id: string, status: "accepted" | "tentative" | "declined"): Promise<{ eventId: string; title: string; before: string; after: string }> {
  const s = parseInput(z.enum(["accepted", "tentative", "declined"]), status);
  const ev = await client.calendarEvent.findFirst({ where: { id: parseInput(z.string().min(1), id), deletedAt: null } });
  if (!ev) throw new Error("日程不存在");
  const att = await client.eventAttendee.findUnique({ where: { eventId_userId: { eventId: ev.id, userId: user.id } } });
  if (!att) throw new Error("你不是该日程的参会人");
  await client.eventAttendee.update({ where: { id: att.id }, data: { status: s } });
  if (att.status !== s) {
    await queueEventSync(client, ev.id, "put");
    await notify(client, {
      userIds: [ev.organizerId],
      actorId: user.id,
      type: "event",
      title: `${user.name} ${RSVP_TEXT[s]}了日程「${ev.title}」`,
      link: eventLink(ev.id, ev.startAt),
    });
  }
  return { eventId: ev.id, title: ev.title, before: att.status, after: s };
}

/** 撤销 RSVP 用：只改状态，不发通知 */
export async function setAttendeeStatus(client: DbClient, userId: string, eventId: string, status: string): Promise<void> {
  await client.eventAttendee.updateMany({ where: { eventId, userId }, data: { status } });
  await queueEventSync(client, eventId, "put");
}
