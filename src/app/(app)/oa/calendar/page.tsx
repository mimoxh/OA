import { endOfMonth, endOfWeek, format, isValid, parse, startOfMonth, startOfWeek } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth/dal";
import { getMemberOptions } from "@/lib/oa/server";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { CalendarView } from "./calendar-view";
import type { CalEvent } from "./event-dialog";
import { RegisterPageContext } from "@/components/ai-studio/page-context";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

const eventInclude = {
  organizer: { select: { id: true, name: true, avatarColor: true } },
  attendees: { include: { user: { select: { name: true, avatarColor: true } } } },
} satisfies Prisma.CalendarEventInclude;

type Row = Prisma.CalendarEventGetPayload<{ include: typeof eventInclude }>;

function serialize(e: Row, meetingGroupId: string | null): CalEvent {
  return {
    id: e.id,
    title: e.title,
    description: e.description,
    location: e.location,
    startAt: e.startAt.toISOString(),
    endAt: e.endAt.toISOString(),
    allDay: e.allDay,
    color: e.color,
    organizer: e.organizer,
    attendees: e.attendees.map((a) => ({ userId: a.userId, name: a.user.name, avatarColor: a.user.avatarColor, status: a.status })),
    meetingGroupId,
  };
}

export default async function CalendarPage({ searchParams }: PageProps<"/oa/calendar">) {
  const user = await requireUser();
  const sp = await searchParams;
  const v = str(sp.view);
  // day / list 是手机视图；桌面分别按周 / 月网格显示，所以按周 / 月取数
  const view = v === "week" || v === "day" || v === "list" ? v : "month";
  const byWeek = view === "week" || view === "day";
  const parsed = parse(str(sp.date), "yyyy-MM-dd", new Date());
  const anchor = isValid(parsed) ? parsed : new Date();
  const opts = { weekStartsOn: 1 as const };
  const rangeStart = byWeek ? startOfWeek(anchor, opts) : startOfWeek(startOfMonth(anchor), opts);
  const rangeEnd = byWeek ? endOfWeek(anchor, opts) : endOfWeek(endOfMonth(anchor), opts);
  const mine: Prisma.CalendarEventWhereInput = { OR: [{ organizerId: user.id }, { attendees: { some: { userId: user.id } } }] };
  const eventId = str(sp.event);

  const [rows, members, pendingCount] = await Promise.all([
    db.calendarEvent.findMany({
      where: { AND: [mine, { startAt: { lte: rangeEnd } }, { endAt: { gte: rangeStart } }] },
      include: eventInclude,
      orderBy: { startAt: "asc" },
    }),
    getMemberOptions(),
    db.eventAttendee.count({ where: { userId: user.id, status: "pending", event: { endAt: { gte: new Date() } } } }),
  ]);
  if (eventId && !rows.some((r) => r.id === eventId)) {
    const extra = await db.calendarEvent.findFirst({ where: { AND: [mine, { id: eventId }] }, include: eventInclude });
    if (extra) rows.push(extra);
  }

  const eventIds = rows.map((r) => r.id);
  const groups = eventIds.length
    ? await db.conversation.findMany({
        where: { bizType: "event", bizId: { in: eventIds } },
        select: { id: true, bizId: true },
      })
    : [];
  const groupByEvent = new Map(groups.filter((g) => g.bizId).map((g) => [g.bizId!, g.id]));

  return (
    <>
      <RegisterPageContext entityType="calendar" />
      <TopBar crumbs={[{ label: "OA 办公", href: "/oa" }, { label: "日程会议" }]} />
      <Page wide>
        {/* 手机上标题已在顶栏，省下的高度留给日历 */}
        <div className="max-md:hidden">
          <PageHeader
            icon="📅"
            title="日程会议"
            description={pendingCount ? `你有 ${pendingCount} 个日程邀请待回复（斜体显示）` : "我组织和参与的日程，点击日期即可快速新建"}
          />
        </div>
        <div className="h-2 md:hidden" />
        <CalendarView
          key={`${view}-${format(anchor, "yyyy-MM-dd")}-${eventId}`}
          view={view}
          anchor={format(anchor, "yyyy-MM-dd")}
          events={rows.map((r) => serialize(r, groupByEvent.get(r.id) ?? null))}
          members={members}
          meId={user.id}
          openEventId={eventId || undefined}
        />
      </Page>
    </>
  );
}
