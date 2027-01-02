import { endOfMonth, endOfWeek, format, isValid, parse, startOfMonth, startOfWeek } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth/dal";
import { getMemberOptions } from "@/lib/oa/server";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { CalendarView } from "./calendar-view";
import type { CalEvent } from "./event-dialog";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { PHONE } from "@/lib/calendar/outbox";
import { isProvider, PROVIDERS, SOURCE_OA, SOURCE_PHONE, type CalendarSource, type WritebackState } from "@/lib/calendar/shared";
import { myEventsWhere } from "@/lib/calendar/visibility";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

const eventInclude = {
  organizer: { select: { id: true, name: true, avatarColor: true } },
  attendees: { include: { user: { select: { name: true, avatarColor: true } } } },
  syncLinks: { select: { accountId: true, state: true } },
} satisfies Prisma.CalendarEventInclude;

type Row = Prisma.CalendarEventGetPayload<{ include: typeof eventInclude }>;

const OA_SOURCE: CalendarSource = { id: "oa", kind: "OA", label: SOURCE_OA.label, short: "OA", color: SOURCE_OA.color };

/** 可筛选的来源：OA、手机新建的、各个外部账户 */
async function loadSources(userId: string): Promise<CalendarSource[]> {
  const accounts = await db.calendarAccount.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { id: true, provider: true, username: true } });
  const external = accounts.filter((a) => a.provider !== PHONE);
  const phone = accounts.find((a) => a.provider === PHONE);
  return [
    OA_SOURCE,
    ...(phone ? [{ id: phone.id, kind: "PHONE" as const, label: SOURCE_PHONE.label, short: SOURCE_PHONE.label, color: SOURCE_PHONE.color }] : []),
    ...external.map((a) => {
      const kind = isProvider(a.provider) ? a.provider : "CALDAV";
      const { label, short, color } = PROVIDERS[kind];
      // 同一家连了多个账户时，带上账号区分
      const many = external.filter((x) => x.provider === a.provider).length > 1;
      return { id: a.id, kind, label: many ? `${label} ${a.username ?? ""}` : label, short, color };
    }),
  ];
}

/** 只看本人账户里的写回状态 */
function writebackOf(e: Row, mine: ReadonlySet<string>): WritebackState {
  const states = e.syncLinks.filter((l) => mine.has(l.accountId)).map((l) => l.state);
  return states.includes("FAILED") ? "failed" : states.some((s) => s.startsWith("PENDING_")) ? "pending" : null;
}

function serialize(e: Row, meetingGroupId: string | null, sources: CalendarSource[], mine: ReadonlySet<string>): CalEvent {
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
    // 别人从手机新建后邀请我的，对我来说就是 OA 日程
    source: sources.find((s) => s.id === e.sourceAccountId) ?? OA_SOURCE,
    readOnly: e.readOnly,
    writeback: writebackOf(e, mine),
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
  const mine = myEventsWhere(user.id);
  const eventId = str(sp.event);

  const [rows, members, pendingCount, sources, waiting] = await Promise.all([
    db.calendarEvent.findMany({
      where: { AND: [mine, { startAt: { lte: rangeEnd } }, { endAt: { gte: rangeStart } }] },
      include: eventInclude,
      orderBy: { startAt: "asc" },
    }),
    getMemberOptions(),
    db.eventAttendee.count({ where: { userId: user.id, status: "pending", event: { deletedAt: null, endAt: { gte: new Date() } } } }),
    loadSources(user.id),
    db.calendarSyncLink.count({ where: { account: { userId: user.id, provider: { not: PHONE } }, state: { in: ["PENDING_PUT", "PENDING_DELETE"] } } }),
  ]);
  const mySources = new Set(sources.map((s) => s.id));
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
          events={rows.map((r) => serialize(r, groupByEvent.get(r.id) ?? null, sources, mySources))}
          members={members}
          sources={sources}
          waiting={waiting}
          meId={user.id}
          openEventId={eventId || undefined}
        />
      </Page>
    </>
  );
}
