import { endOfDay, format, isValid, startOfDay } from "date-fns";
import { z } from "zod";
import type { CalendarEvent } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { notify } from "@/lib/services/notify";
import { syncEventToMeetingGroup } from "@/lib/im/biz";
import { parseInput } from "@/lib/oa/validate";

export type ServiceActor = ScopeSubject & { name: string; permissions: readonly string[] };

export const eventSchema = z.object({
  id: z.string().optional(),
  title: z.string().trim().min(1, "请填写日程标题").max(100, "标题不能超过 100 字"),
  description: z.string().trim().max(2000, "描述不能超过 2000 字").optional(),
  location: z.string().trim().max(100, "地点不能超过 100 字").optional(),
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

export function eventLink(id: string, start: Date) {
  return `/oa/calendar?date=${format(start, "yyyy-MM-dd")}&event=${id}`;
}

export function timeText(start: Date, end: Date, allDay: boolean) {
  if (allDay) {
    const s = format(start, "M月d日");
    const e = format(end, "M月d日");
    return s === e ? `${s} 全天` : `${s} - ${e} 全天`;
  }
  const sameDay = format(start, "yyyy-MM-dd") === format(end, "yyyy-MM-dd");
  return `${format(start, "M月d日 HH:mm")} - ${format(end, sameDay ? "HH:mm" : "M月d日 HH:mm")}`;
}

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
) {
  const when = timeText(data.startAt, data.endAt, data.allDay);
  const ev = await client.calendarEvent.create({
    data: { ...data, organizerId: user.id, attendees: { create: attendeeIds.map((userId) => ({ userId })) } },
  });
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
    const ev = await createEventCore(client, user, data, attendeeIds);
    return { id: ev.id };
  }
  const ev = await client.calendarEvent.findUnique({ where: { id: v.id }, include: { attendees: true } });
  if (!ev) throw new Error("日程不存在");
  if (ev.organizerId !== user.id && !user.permissions.includes("admin")) throw new Error("只有组织者可以编辑日程");
  const existing = ev.attendees.map((a) => a.userId);
  const added = attendeeIds.filter((id) => !existing.includes(id) && id !== ev.organizerId);
  const removed = existing.filter((id) => !attendeeIds.includes(id));
  const kept = existing.filter((id) => attendeeIds.includes(id));
  await client.calendarEvent.update({ where: { id: ev.id }, data });
  if (removed.length) await client.eventAttendee.deleteMany({ where: { eventId: ev.id, userId: { in: removed } } });
  if (added.length) await client.eventAttendee.createMany({ data: added.map((userId) => ({ eventId: ev.id, userId })) });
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

export async function createEvent(client: DbClient, user: ServiceActor, input: EventCreate): Promise<CalendarEvent> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写日程标题");
  if (title.length > 100) throw new Error("标题不能超过 100 字");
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
  );
}

export async function updateEvent(client: DbClient, user: ServiceActor, id: string, patch: EventPatch): Promise<{ before: CalendarEvent; after: CalendarEvent; added: string[]; removed: string[]; changed: boolean }> {
  const before = await client.calendarEvent.findUnique({ where: { id }, include: { attendees: true } });
  if (!before) throw new Error("日程不存在");
  if (before.organizerId !== user.id && !user.permissions.includes("admin")) throw new Error("只有组织者可以编辑日程");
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
  };
  const existing = before.attendees.map((a) => a.userId);
  const remove = [...new Set(patch.removeAttendeeIds ?? [])].filter((id) => existing.includes(id));
  const add = [...new Set(patch.addAttendeeIds ?? [])].filter((id) => !existing.includes(id) && id !== before.organizerId);
  await validateAttendees(client, add);
  const after = await client.calendarEvent.update({ where: { id }, data });
  if (remove.length) await client.eventAttendee.deleteMany({ where: { eventId: id, userId: { in: remove } } });
  if (add.length) await client.eventAttendee.createMany({ data: add.map((userId) => ({ eventId: id, userId })) });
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

export async function deleteEvent(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  const ev = await client.calendarEvent.findUnique({ where: { id: parseInput(z.string().min(1), id) }, include: { attendees: true } });
  if (!ev) throw new Error("日程不存在");
  if (ev.organizerId !== user.id && !user.permissions.includes("admin")) throw new Error("只有组织者可以删除日程");
  await client.calendarEvent.delete({ where: { id: ev.id } });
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
  const ev = await client.calendarEvent.findUnique({ where: { id: parseInput(z.string().min(1), id) } });
  if (!ev) throw new Error("日程不存在");
  const att = await client.eventAttendee.findUnique({ where: { eventId_userId: { eventId: ev.id, userId: user.id } } });
  if (!att) throw new Error("你不是该日程的参会人");
  await client.eventAttendee.update({ where: { id: att.id }, data: { status: s } });
  if (att.status !== s) {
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
}
