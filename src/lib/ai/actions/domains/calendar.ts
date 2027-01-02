/**
 * 日历日程域动作：查询我的日程、查询同事忙闲（只返回脱敏的忙碌时段）、新建 / 修改 / 取消日程（L2）、回复邀请（L1 可撤销）。
 * 业务规则与通知复用 @/lib/oa/calendar-service（修改会同步会议群）。
 */
import { addDays, addMinutes, differenceInCalendarDays, endOfDay, startOfDay } from "date-fns";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { isImported, myEventsWhere } from "@/lib/calendar/visibility";
import * as cal from "@/lib/oa/calendar-service";
import { EVENT_STATUS } from "@/lib/oa/types";
import { prepareEventDraft, type EventDraftPayload } from "../../drafts";
import { defineReadAction, defineWriteAction, type ActionContext, type DiffRow } from "../types";
import { actorOf, allowed, clip, hasReceiptChannel, iso, limitField, limitOf, names, requireAccess, resolveUser, timeInput, ToolDenied } from "./common";

const canUse = (ctx: ActionContext) => allowed(ctx, "oa:view", "oa");
const guard = (ctx: ActionContext) => requireAccess(ctx, "oa:view", "oa", "OA 日程", "使用");
const RSVP = ["accepted", "tentative", "declined"] as const;
const rsvpLabel = (s: string) => EVENT_STATUS[s]?.label ?? s;
const RSVP_VERB: Record<string, string> = { accepted: "接受", tentative: "待定", declined: "拒绝" };
const MAX_RANGE_DAYS = 62;

function rangeOf(ctx: ActionContext, from?: string, to?: string) {
  const now = ctx.now ?? new Date();
  const start = timeInput(from, "开始时间") ?? startOfDay(now);
  let end = timeInput(to, "结束时间") ?? endOfDay(addDays(start, 7));
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to.trim())) end = endOfDay(end);
  if (end < start) throw new ToolDenied("结束时间不能早于开始时间");
  if (differenceInCalendarDays(end, start) > MAX_RANGE_DAYS) throw new ToolDenied(`时间范围最多 ${MAX_RANGE_DAYS} 天`);
  return { start, end };
}

const listEvents = defineReadAction({
  name: "calendar_list_events",
  access: "read",
  schema: z
    .object({
      from: z.string().max(40).optional().describe("开始时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm；默认今天"),
      to: z.string().max(40).optional().describe("结束时间；默认开始后 7 天"),
      keyword: z.string().max(100).optional().describe("按标题过滤"),
      limit: limitField(20),
    })
    .strict(),
  available: canUse,
  async run(ctx, input) {
    guard(ctx);
    const { start, end } = rangeOf(ctx, input.from, input.to);
    const where: Prisma.CalendarEventWhereInput = {
      AND: [myEventsWhere(ctx.user.id), { startAt: { lte: end } }, { endAt: { gte: start } }, ...(input.keyword ? [{ title: { contains: input.keyword.trim() } }] : [])],
    };
    const rows = await ctx.client.calendarEvent.findMany({
      where,
      orderBy: { startAt: "asc" },
      take: limitOf(input.limit, 20),
      include: { organizer: { select: { id: true, name: true } }, attendees: { select: { userId: true, status: true } } },
    });
    return {
      range: { from: iso(start), to: iso(end) },
      count: rows.length,
      items: rows.map((e) => {
        const mine = e.attendees.find((a) => a.userId === ctx.user.id);
        const count = (s: string) => e.attendees.filter((a) => a.status === s).length;
        return {
          id: e.id,
          title: e.title,
          startAt: iso(e.startAt),
          endAt: iso(e.endAt),
          allDay: e.allDay,
          location: e.location,
          description: e.description ? clip(e.description, 200) : null,
          organizer: e.organizer.name,
          isOrganizer: e.organizerId === ctx.user.id,
          myStatus: e.organizerId === ctx.user.id ? "organizer" : (mine?.status ?? null),
          attendees: { total: e.attendees.length, accepted: count("accepted"), tentative: count("tentative"), declined: count("declined"), pending: count("pending") },
          href: cal.eventLink(e.id, e.startAt),
        };
      }),
    };
  },
});

/** 合并重叠的忙碌时段：只暴露时间，不暴露日程本身 */
export function mergeSlots(slots: { start: Date; end: Date }[]): { startAt: string; endAt: string }[] {
  const sorted = [...slots].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: { start: Date; end: Date }[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end) {
      if (s.end > last.end) last.end = s.end;
    } else out.push({ ...s });
  }
  return out.map((s) => ({ startAt: s.start.toISOString(), endAt: s.end.toISOString() }));
}

const checkAvailability = defineReadAction({
  name: "calendar_check_availability",
  access: "read",
  schema: z
    .object({
      users: z.array(z.string().min(1).max(100)).min(1).max(20).describe("同事姓名（或邮箱），可包含「我」"),
      from: z.string().max(40).describe("开始时间 YYYY-MM-DD HH:mm（或 YYYY-MM-DD 表示当天 0 点）"),
      to: z.string().max(40).describe("结束时间 YYYY-MM-DD HH:mm（或 YYYY-MM-DD 表示当天结束）"),
    })
    .strict(),
  available: canUse,
  async run(ctx, input) {
    guard(ctx);
    const { start, end } = rangeOf(ctx, input.from, input.to);
    const people: { id: string; name: string }[] = [];
    for (const q of input.users) {
      const u = await resolveUser(ctx, q, "同事");
      if (!people.some((p) => p.id === u.id)) people.push(u);
    }
    const out = [];
    for (const p of people) {
      // 只查询时间字段：标题、描述、地点、参会人一律不读取
      const rows = await ctx.client.calendarEvent.findMany({
        where: {
          deletedAt: null,
          AND: [
            { OR: [{ organizerId: p.id }, { attendees: { some: { userId: p.id, status: { not: "declined" } } } }] },
            { startAt: { lt: end } },
            { endAt: { gt: start } },
          ],
        },
        select: { startAt: true, endAt: true },
        take: 500,
      });
      out.push({ userId: p.id, name: p.name, busySlots: mergeSlots(rows.map((r) => ({ start: r.startAt < start ? start : r.startAt, end: r.endAt > end ? end : r.endAt }))) });
    }
    return { range: { from: iso(start), to: iso(end) }, users: out, note: "仅包含忙碌时段，不含日程标题与详情" };
  },
});

const createEvent = defineWriteAction({
  name: "calendar_create_event",
  access: "write",
  schema: z
    .object({
      title: z.string().trim().min(1).max(100).describe("日程标题"),
      startAt: z.string().max(40).describe("开始时间 YYYY-MM-DD HH:mm（全天日程可只写日期）"),
      endAt: z.string().max(40).optional().describe("结束时间 YYYY-MM-DD HH:mm；不填按 durationMinutes 或默认 1 小时"),
      durationMinutes: z.number().int().min(5).max(1440).optional(),
      allDay: z.boolean().optional(),
      location: z.string().max(100).optional(),
      attendees: z.array(z.string().min(1).max(50)).max(50).optional().describe("参会人姓名（不含自己）"),
      description: z.string().max(2000).optional(),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const p = await prepareEventDraft(ctx, input);
    return {
      risk: "L2",
      payload: p,
      preview: {
        title: p.title,
        summary: p.description ? clip(p.description) : null,
        fields: [
          { label: "时间", value: cal.timeText(new Date(p.startAt), new Date(p.endAt), p.allDay) },
          ...(p.location ? [{ label: "地点", value: p.location }] : []),
          { label: "组织者", value: ctx.user.name },
          { label: "参会人", value: p.attendees.length ? clip(names(p.attendees.map((a) => a.name)), 80) : "仅自己" },
        ],
        confirmLabel: "确认创建",
      },
      context: { entityType: "event", entityId: null },
    };
  },
  async execute(ctx, p: EventDraftPayload) {
    const ev = await cal.createEvent(ctx.client, actorOf(ctx), {
      title: p.title,
      description: p.description,
      location: p.location,
      startAt: p.startAt,
      endAt: p.endAt,
      allDay: p.allDay,
      attendeeIds: p.attendees.map((a) => a.id),
    });
    return { result: { title: ev.title, href: cal.eventLink(ev.id, ev.startAt), data: { id: ev.id, eventId: ev.id, startAt: iso(ev.startAt), endAt: iso(ev.endAt) } } };
  },
});

type UpdatePayload = { eventId: string; title: string; cancel: boolean; patch: cal.EventPatch };

const updateEvent = defineWriteAction({
  name: "calendar_update_event",
  access: "write",
  schema: z
    .object({
      eventId: z.string().min(1).max(100).describe("日程 id（先用 calendar_list_events 获取）"),
      title: z.string().trim().min(1).max(100).optional(),
      startAt: z.string().max(40).optional().describe("新的开始时间 YYYY-MM-DD HH:mm"),
      endAt: z.string().max(40).optional().describe("新的结束时间 YYYY-MM-DD HH:mm；只改开始时间时默认保持原时长"),
      allDay: z.boolean().optional(),
      location: z.string().max(100).optional().describe("新的地点；空字符串清除"),
      description: z.string().max(2000).optional(),
      addAttendees: z.array(z.string().min(1).max(50)).max(50).optional().describe("新增参会人姓名"),
      removeAttendees: z.array(z.string().min(1).max(50)).max(50).optional().describe("移除的参会人姓名"),
      cancel: z.boolean().optional().describe("true 取消（删除）该日程并通知参会人"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const ev = await ctx.client.calendarEvent.findFirst({
      where: { AND: [{ id: input.eventId }, myEventsWhere(ctx.user.id)] },
      include: { attendees: { include: { user: { select: { id: true, name: true } } } } },
    });
    if (!ev) throw new ToolDenied("日程不存在或当前用户无权查看");
    if (ev.organizerId !== ctx.user.id && (isImported(ev) || !ctx.user.permissions.includes("admin"))) throw new ToolDenied("只有组织者可以修改或取消日程");
    if (ev.readOnly) throw new ToolDenied("重复日程请在原日历里修改");
    const when = cal.timeText(ev.startAt, ev.endAt, ev.allDay);
    if (input.cancel) {
      return {
        risk: "L2",
        payload: { eventId: ev.id, title: ev.title, cancel: true, patch: {} } satisfies UpdatePayload,
        preview: {
          title: ev.title,
          summary: when,
          diff: [{ label: "状态", before: "正常", after: "已取消" }],
          warning: ev.attendees.length ? `取消后将删除该日程并通知 ${ev.attendees.length} 位参会人` : "取消后将删除该日程",
          href: cal.eventLink(ev.id, ev.startAt),
          confirmLabel: "确认取消日程",
        },
        context: { entityType: "event", entityId: ev.id },
      };
    }
    const patch: cal.EventPatch = {};
    const diff: DiffRow[] = [];
    let start = ev.startAt;
    let end = ev.endAt;
    const allDay = input.allDay ?? ev.allDay;
    if (input.startAt) {
      start = timeInput(input.startAt, "开始时间")!;
      if (!input.endAt) end = addMinutes(start, Math.max(0, (ev.endAt.getTime() - ev.startAt.getTime()) / 60_000));
    }
    if (input.endAt) end = timeInput(input.endAt, "结束时间")!;
    if (allDay) {
      start = startOfDay(start);
      end = endOfDay(end);
    }
    if (end < start) throw new ToolDenied("结束时间不能早于开始时间");
    if (start.getTime() !== ev.startAt.getTime() || end.getTime() !== ev.endAt.getTime() || allDay !== ev.allDay) {
      Object.assign(patch, { startAt: start.toISOString(), endAt: end.toISOString(), allDay });
      diff.push({ label: "时间", before: when, after: cal.timeText(start, end, allDay) });
    }
    if (input.title && input.title.trim() !== ev.title) {
      patch.title = input.title.trim();
      diff.push({ label: "标题", before: ev.title, after: patch.title });
    }
    if (input.location !== undefined && (input.location.trim() || null) !== (ev.location ?? null)) {
      patch.location = input.location.trim() || null;
      diff.push({ label: "地点", before: ev.location ?? "无", after: patch.location ?? "无" });
    }
    if (input.description !== undefined && (input.description.trim() || null) !== (ev.description ?? null)) {
      patch.description = input.description.trim() || null;
      diff.push({ label: "备注", before: clip(ev.description, 80) || "无", after: clip(patch.description, 80) || "无" });
    }
    const existing = ev.attendees.map((a) => a.user);
    const add: { id: string; name: string }[] = [];
    for (const q of input.addAttendees ?? []) {
      const u = await resolveUser(ctx, q, "参会人");
      if (u.id !== ev.organizerId && !existing.some((x) => x.id === u.id) && !add.some((x) => x.id === u.id)) add.push(u);
    }
    const remove: { id: string; name: string }[] = [];
    for (const q of input.removeAttendees ?? []) {
      const hit = existing.filter((x) => x.name === q.trim() || x.name.includes(q.trim()));
      if (hit.length !== 1) throw new ToolDenied(hit.length ? `参会人「${q}」匹配到多位：${names(hit.map((h) => h.name))}` : `「${q}」不是该日程的参会人`);
      if (!remove.some((x) => x.id === hit[0].id)) remove.push(hit[0]);
    }
    if (add.length || remove.length) {
      patch.addAttendeeIds = add.map((a) => a.id);
      patch.removeAttendeeIds = remove.map((a) => a.id);
      const after = [...existing.filter((x) => !remove.some((r) => r.id === x.id)), ...add];
      diff.push({ label: "参会人", before: clip(names(existing.map((x) => x.name)), 80), after: clip(names(after.map((x) => x.name)), 80) });
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的内容（与当前日程相同）");
    return {
      risk: "L2",
      payload: { eventId: ev.id, title: patch.title ?? ev.title, cancel: false, patch } satisfies UpdatePayload,
      preview: { title: ev.title, summary: when, diff, href: cal.eventLink(ev.id, ev.startAt), confirmLabel: "确认修改" },
      context: { entityType: "event", entityId: ev.id },
    };
  },
  async execute(ctx, p: UpdatePayload) {
    const actor = actorOf(ctx);
    if (p.cancel) {
      await cal.deleteEvent(ctx.client, actor, p.eventId);
      return { result: { title: `已取消「${p.title}」`, href: "/oa/calendar", data: { id: p.eventId, eventId: p.eventId } } };
    }
    const { after } = await cal.updateEvent(ctx.client, actor, p.eventId, p.patch);
    return { result: { title: after.title, href: cal.eventLink(after.id, after.startAt), data: { id: after.id, eventId: after.id } } };
  },
});

const respondEvent = defineWriteAction({
  name: "calendar_respond_event",
  access: "write",
  schema: z
    .object({
      eventId: z.string().min(1).max(100).describe("日程 id"),
      status: z.enum(RSVP).describe("accepted 接受 / tentative 待定 / declined 拒绝"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const att = await ctx.client.eventAttendee.findFirst({
      where: { eventId: input.eventId, userId: ctx.user.id, event: { deletedAt: null } },
      include: { event: { select: { id: true, title: true, startAt: true, endAt: true, allDay: true, organizer: { select: { name: true } } } } },
    });
    if (!att) throw new ToolDenied("你不是该日程的参会人（或日程不存在）");
    if (att.status === input.status) throw new ToolDenied(`你已经回复「${RSVP_VERB[input.status]}」该日程`);
    return {
      risk: "L1",
      payload: { eventId: att.eventId, title: att.event.title, status: input.status },
      preview: {
        title: att.event.title,
        summary: `${cal.timeText(att.event.startAt, att.event.endAt, att.event.allDay)} · 组织者 ${att.event.organizer.name}`,
        diff: [{ label: "我的回复", before: rsvpLabel(att.status), after: rsvpLabel(input.status) }],
        href: cal.eventLink(att.eventId, att.event.startAt),
      },
      context: { entityType: "event", entityId: att.eventId },
    };
  },
  async execute(ctx, p: { eventId: string; title: string; status: (typeof RSVP)[number] }) {
    const r = await cal.respondEvent(ctx.client, actorOf(ctx), p.eventId, p.status);
    const ev = await ctx.client.calendarEvent.findUniqueOrThrow({ where: { id: p.eventId }, select: { startAt: true } });
    return {
      result: { title: r.title, href: cal.eventLink(p.eventId, ev.startAt), summary: `已回复「${RSVP_VERB[p.status]}」`, data: { id: p.eventId, eventId: p.eventId } },
      undo: { type: "event_rsvp", eventId: p.eventId, before: r.before, after: r.after },
    };
  },
});

export const calendarActions = [listEvents, checkAvailability, createEvent, updateEvent, respondEvent];
