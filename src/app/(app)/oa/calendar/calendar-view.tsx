"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  addDays,
  addMonths,
  addWeeks,
  differenceInMinutes,
  eachDayOfInterval,
  endOfDay,
  endOfMonth,
  endOfWeek,
  format,
  isSameDay,
  isSameMonth,
  parse,
  setHours,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import { toast } from "sonner";
import {
  CalendarDays,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Eye,
  HelpCircle,
  Link2,
  MessagesSquare,
  Palette,
  Plus,
  RefreshCw,
  Trash2,
  UserCheck,
  Video,
  X,
} from "lucide-react";
import type { MemberOption } from "@/lib/oa/types";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { normalizeActionItems, toSheetActions } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { startOrJoinConversationCall } from "@/components/call/store";
import { copyWithToast } from "@/lib/clipboard";
import { sourceInText, type CalendarSource } from "@/lib/calendar/shared";
import { cn } from "@/lib/utils";
import { openBizGroup } from "@/app/(app)/messages/actions";
import { deleteEvent, respondEvent, saveEvent } from "./actions";
import {
  buildCalendarCellMenuItems,
  buildCalendarEventMenuItems,
  computePastedEventTimes,
  type CalendarEventMenuIcons,
  type CalendarRsvpStatus,
} from "./calendar-menu-model";
import { EventDialog, isExternal, type CalEvent, type EventDraft } from "./event-dialog";
import { MobileCalendar, type CalendarViewKind, type ParsedEvent } from "./mobile-calendar";
import { SourceFilter, useHiddenSources } from "./source-filter";
import { EventMark } from "./event-mark";
import { SyncDrawer, useSyncDrawer } from "./sync-drawer";

type View = CalendarViewKind;
type Parsed = ParsedEvent;

const HOUR = 48;
const WEEK = { weekStartsOn: 1 as const };
const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

// 会话内日程剪贴板（跨周/跨月翻页时保留，供任意空白日期/时段格右键粘贴）
let copiedEventClip: CalEvent | null = null;
const clipListeners = new Set<() => void>();
function setCopiedEventClip(ev: CalEvent | null) {
  copiedEventClip = ev;
  for (const fn of clipListeners) fn();
}
function subscribeCopiedEventClip(fn: () => void) {
  clipListeners.add(fn);
  return () => {
    clipListeners.delete(fn);
  };
}
function getCopiedEventClip() {
  return copiedEventClip;
}

const RSVP_LABEL: Record<CalendarRsvpStatus, string> = {
  accepted: "已接受日程邀请",
  tentative: "已回复待定",
  declined: "已拒绝日程邀请",
};

const EVENT_MENU_ICONS: CalendarEventMenuIcons = {
  open: <Eye />,
  rsvp: <UserCheck />,
  rsvpAccepted: <Check className="text-tag-green-ink" />,
  rsvpTentative: <HelpCircle className="text-accent" />,
  rsvpDeclined: <X className="text-danger" />,
  meetingGroup: <MessagesSquare />,
  videoCall: <Video />,
  copyEvent: <Copy />,
  duplicateDraft: <CopyPlus />,
  copyLink: <Link2 />,
  color: <Palette />,
  colorSwatch: (hex) => <span className="size-3 rounded-full" style={{ backgroundColor: hex }} />,
  delete: <Trash2 />,
};

function tint(hex: string, alpha: string) {
  return `${hex}${alpha}`;
}

export function CalendarView({
  view,
  anchor,
  events,
  members,
  sources,
  waiting,
  meId,
  openEventId,
}: {
  view: View;
  anchor: string;
  events: CalEvent[];
  members: MemberOption[];
  sources: CalendarSource[];
  /** 还没写回外部日历的条数，含已在 OA 删除的 */
  waiting: number;
  meId: string;
  openEventId?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { run, pending } = useAction();
  const sync = useSyncDrawer();
  const hidden = useHiddenSources();
  const copiedEvent = useSyncExternalStore(subscribeCopiedEventClip, getCopiedEventClip, () => null);
  const anchorDate = useMemo(() => parse(anchor, "yyyy-MM-dd", new Date()), [anchor]);
  const [dialog, setDialog] = useState<{ kind: "new"; draft: EventDraft } | { kind: "event"; id: string } | null>(
    openEventId ? { kind: "event", id: openEventId } : null,
  );
  const [deleteTarget, setDeleteTarget] = useState<Parsed | null>(null);
  const [sheetEvent, setSheetEvent] = useState<Parsed | null>(null);
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    const tick = () => setNow(new Date());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, []);

  const parsed = useMemo<Parsed[]>(
    () =>
      events
        .map((e) => {
          const start = new Date(e.startAt);
          const end = new Date(e.endAt);
          return { ...e, start, end, multiDay: !isSameDay(start, end) };
        })
        .sort((a, b) => Number(b.allDay || b.multiDay) - Number(a.allDay || a.multiDay) || a.start.getTime() - b.start.getTime()),
    [events],
  );

  const go = (v: View, d: Date) => router.push(`${pathname}?view=${v}&date=${format(d, "yyyy-MM-dd")}`);
  // 桌面只有月 / 周网格：日视图按周显示，列表按月显示
  const desktopView: "month" | "week" = view === "week" || view === "day" ? "week" : "month";
  const step = (dir: -1 | 1) => go(desktopView, desktopView === "month" ? addMonths(anchorDate, dir) : addWeeks(anchorDate, dir));
  // 手机上切换视图 / 翻页不进浏览历史，返回键直接回上一级
  const goMobile = (v: View, d: Date) => router.replace(`${pathname}?view=${v}&date=${format(d, "yyyy-MM-dd")}`, { scroll: false });
  const stepMobile = (dir: -1 | 1) =>
    goMobile(view, view === "day" ? addDays(anchorDate, dir) : view === "week" ? addWeeks(anchorDate, dir) : addMonths(anchorDate, dir));

  const shown = useMemo(() => parsed.filter((e) => !hidden.has(e.source.id)), [parsed, hidden]);
  const counts = useMemo(() => parsed.reduce<Record<string, number>>((n, e) => ({ ...n, [e.source.id]: (n[e.source.id] ?? 0) + 1 }), {}), [parsed]);
  const eventsOn = (day: Date) => shown.filter((e) => e.start <= endOfDay(day) && e.end >= startOfDay(day));

  const closeDialog = () => {
    setDialog(null);
    if (openEventId) router.replace(`${pathname}?view=${view}&date=${anchor}`, { scroll: false });
  };

  const newAt = (day: Date, hour = 9) => {
    const start = setHours(startOfDay(day), hour);
    setDialog({ kind: "new", draft: { start, end: setHours(startOfDay(day), Math.min(hour + 1, 23)), allDay: false } });
  };

  const newAllDayAt = (day: Date) => {
    const d = startOfDay(day);
    setDialog({ kind: "new", draft: { start: d, end: endOfDay(d), allDay: true } });
  };

  const pasteEventAt = (day: Date, hour?: number) => {
    if (!copiedEvent) return;
    const times = computePastedEventTimes(copiedEvent, day, hour);
    void run(
      () =>
        saveEvent({
          title: copiedEvent.title,
          description: copiedEvent.description ?? undefined,
          location: copiedEvent.location ?? undefined,
          startAt: times.startAt,
          endAt: times.endAt,
          allDay: times.allDay,
          color: copiedEvent.color,
          attendeeIds: copiedEvent.attendees.map((a) => a.userId),
        }),
      { success: `已粘贴日程「${copiedEvent.title}」` },
    );
  };

  const getEventMenuItems = (e: Parsed) =>
    buildCalendarEventMenuItems(
      { ...e, external: isExternal(e) },
      meId,
      {
        onOpen: () => setDialog({ kind: "event", id: e.id }),
        onRespond: (status) => {
          void run(() => respondEvent(e.id, status), { success: RSVP_LABEL[status] });
        },
        onOpenMeetingGroup: () => {
          void run(() => openBizGroup({ bizType: "event", bizId: e.id }), {
            refresh: false,
            onSuccess: (res) => router.push(`/messages/${res.conversationId}`),
          });
        },
        onStartVideoCall: () => {
          void run(() => openBizGroup({ bizType: "event", bizId: e.id }), {
            refresh: false,
            onSuccess: (res) => {
              void startOrJoinConversationCall(res.conversationId, "video");
            },
          });
        },
        onCopyEvent: () => {
          setCopiedEventClip(e);
          toast.success(`已复制日程「${e.title}」，可在任意日期或时段格右键粘贴`);
        },
        onDuplicateDraft: () => {
          setDialog({
            kind: "new",
            draft: {
              start: e.start,
              end: e.end,
              allDay: e.allDay,
              title: `${e.title}（副本）`,
              location: e.location,
              description: e.description,
              color: e.color,
              attendeeIds: e.attendees.map((a) => a.userId),
            },
          });
        },
        onCopyLink: (href) => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "日程链接已复制", { label: "日程链接" });
        },
        onChangeColor: (color) => {
          void run(
            () =>
              saveEvent({
                id: e.id,
                title: e.title,
                description: e.description ?? undefined,
                location: e.location ?? undefined,
                startAt: e.startAt,
                endAt: e.endAt,
                allDay: e.allDay,
                color,
                attendeeIds: e.attendees.map((a) => a.userId),
              }),
            { success: "日程颜色已更新" },
          );
        },
        onDelete: () => setDeleteTarget(e),
      },
      EVENT_MENU_ICONS,
    );

  const onEventContextMenu = (e: Parsed) => (ev: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(ev)) return;
    const items = normalizeActionItems(getEventMenuItems(e));
    if (!items.length) return;
    ev.preventDefault();
    ev.stopPropagation();
    openGlobalContextMenu({
      x: ev.clientX,
      y: ev.clientY,
      items,
      preventCloseAutoFocus: true,
    });
  };

  const onCellContextMenu = (cellView: "month" | "week", day: Date, hour?: number) => (ev: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(ev)) return;
    const items = normalizeActionItems(
      buildCalendarCellMenuItems(
        { view: cellView, day, hour, copiedEvent },
        {
          onNewTimed: () => newAt(day, hour ?? 9),
          onNewAllDay: () => newAllDayAt(day),
          onViewInWeek: cellView === "month" ? () => go("week", day) : undefined,
          onPaste: copiedEvent ? () => pasteEventAt(day, hour) : undefined,
        },
        {
          newTimed: <CalendarPlus />,
          newAllDay: <CalendarDays />,
          viewInWeek: <Eye />,
          paste: <ClipboardPaste />,
        },
      ),
    );
    if (!items.length) return;
    ev.preventDefault();
    ev.stopPropagation();
    openGlobalContextMenu({
      x: ev.clientX,
      y: ev.clientY,
      items,
      preventCloseAutoFocus: true,
    });
  };

  const weekStart = startOfWeek(anchorDate, WEEK);
  const title =
    desktopView === "month"
      ? format(anchorDate, "yyyy年 M月")
      : `${format(weekStart, "yyyy年 M月d日")} – ${format(addDays(weekStart, 6), isSameMonth(weekStart, addDays(weekStart, 6)) ? "d日" : "M月d日")}`;

  const current = dialog?.kind === "event" ? parsed.find((e) => e.id === dialog.id) : undefined;

  return (
    <div>
      <div className="md:hidden">
        <div className="mb-2 flex items-start gap-2">
          <SourceFilter sources={sources} counts={counts} hidden={hidden} className="min-w-0 flex-1" />
          <Button variant="ghost" className="ml-auto shrink-0" onClick={sync.show}>
            <RefreshCw className="size-3.5" />
            {waiting ? <>待写回 <span className="font-mono">{waiting}</span></> : "同步设置"}
          </Button>
        </div>
        <MobileCalendar
          view={view}
          anchor={anchorDate}
          now={now}
          eventsOn={eventsOn}
          events={shown}
          meId={meId}
          onNavigate={goMobile}
          onStep={stepMobile}
          onNew={(d, h) => newAt(d, h ?? Math.min(((now ?? d).getHours() || 8) + 1, 22))}
          onOpen={(id) => setDialog({ kind: "event", id })}
          onEventMore={(e) => setSheetEvent(e)}
        />
      </div>
      <div className="max-md:hidden">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="mr-2 text-xl font-semibold text-ink">{title}</h2>
        <div className="flex items-center">
          <Button variant="ghost" size="sm" aria-label="上一页" onClick={() => step(-1)}>
            <ChevronLeft className="size-4" />
          </Button>
          <Button size="sm" onClick={() => go(view, new Date())}>
            今天
          </Button>
          <Button variant="ghost" size="sm" aria-label="下一页" onClick={() => step(1)}>
            <ChevronRight className="size-4" />
          </Button>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <div className="flex rounded-md bg-hover p-0.5 text-[13px]">
            {(["month", "week"] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => go(v, anchorDate)}
                className={cn("rounded px-3 py-1 transition-colors", desktopView === v ? "bg-canvas font-medium text-ink shadow-card" : "text-ink-2 hover:text-ink")}
              >
                {v === "month" ? "月" : "周"}
              </button>
            ))}
          </div>
          <Button onClick={sync.show}>
            <RefreshCw className="size-3.5" />
            日历联动
            {waiting > 0 && <span className="text-ink-3">待写回 <span className="font-mono">{waiting}</span></span>}
          </Button>
          <Button variant="primary" onClick={() => newAt(now ?? anchorDate, Math.min(((now ?? anchorDate).getHours() || 8) + 1, 22))}>
            <Plus className="size-3.5" />
            新建日程
          </Button>
        </div>
      </div>
      <SourceFilter sources={sources} counts={counts} hidden={hidden} className="mb-3" />

      {desktopView === "month" ? (
        <MonthGrid
          anchor={anchorDate}
          now={now}
          eventsOn={eventsOn}
          meId={meId}
          onNew={(d) => newAt(d)}
          onOpen={(id) => setDialog({ kind: "event", id })}
          onMore={(d) => go("week", d)}
          onCellContextMenu={(d) => onCellContextMenu("month", d)}
          onEventContextMenu={onEventContextMenu}
        />
      ) : (
        <WeekGrid
          weekStart={weekStart}
          now={now}
          eventsOn={eventsOn}
          meId={meId}
          onNew={newAt}
          onOpen={(id) => setDialog({ kind: "event", id })}
          onCellContextMenu={(d, h) => onCellContextMenu("week", d, h)}
          onEventContextMenu={onEventContextMenu}
        />
      )}
      </div>

      {dialog?.kind === "new" && (
        <EventDialog
          key={`new-${dialog.draft.start.getTime()}-${dialog.draft.allDay}-${dialog.draft.title ?? ""}`}
          draft={dialog.draft}
          members={members}
          meId={meId}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === "event" && current && (
        <EventDialog key={current.id} event={current} members={members} meId={meId} onClose={closeDialog} />
      )}

      <SyncDrawer {...sync.props} />

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent
          size="sm"
          title="删除日程"
          description={
            deleteTarget
              ? isExternal(deleteTarget)
                ? `「${deleteTarget.title}」也会从${sourceInText(deleteTarget.source)}中删除。`
                : deleteTarget.attendees.length
                ? `删除日程「${deleteTarget.title}」后将通知所有参会人日程已取消。`
                : `确定删除日程「${deleteTarget.title}」吗？`
              : undefined
          }
          footer={
            <>
              <Button onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() => {
                  if (!deleteTarget) return;
                  void run(() => deleteEvent(deleteTarget.id), {
                    success: isExternal(deleteTarget) ? `已删除，待写回${sourceInText(deleteTarget.source, true)}` : "日程已删除",
                    onSuccess: () => setDeleteTarget(null),
                  });
                }}
              >
                删除
              </Button>
            </>
          }
        />
      </Dialog>

      <ActionSheet
        open={sheetEvent !== null}
        onOpenChange={(open) => {
          if (!open) setSheetEvent(null);
        }}
        title={sheetEvent ? `日程操作：${sheetEvent.title}` : "日程操作"}
        header={
          sheetEvent ? (
            <div className="flex items-center gap-2 text-sm font-medium text-ink">
              <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: sheetEvent.color }} />
              <span className="truncate">{sheetEvent.title}</span>
            </div>
          ) : undefined
        }
        actions={sheetEvent ? toSheetActions(getEventMenuItems(sheetEvent), () => setSheetEvent(null)).actions : []}
      />
    </div>
  );
}

function isDeclined(e: Parsed, meId: string) {
  return e.attendees.some((a) => a.userId === meId && a.status === "declined");
}

function isPendingForMe(e: Parsed, meId: string) {
  return e.attendees.some((a) => a.userId === meId && a.status === "pending");
}

function MonthGrid({
  anchor,
  now,
  eventsOn,
  meId,
  onNew,
  onOpen,
  onMore,
  onCellContextMenu,
  onEventContextMenu,
}: {
  anchor: Date;
  now: Date | null;
  eventsOn: (d: Date) => Parsed[];
  meId: string;
  onNew: (d: Date) => void;
  onOpen: (id: string) => void;
  onMore: (d: Date) => void;
  onCellContextMenu: (d: Date) => (ev: ReactMouseEvent<HTMLElement>) => void;
  onEventContextMenu: (e: Parsed) => (ev: ReactMouseEvent<HTMLElement>) => void;
}) {
  const days = eachDayOfInterval({ start: startOfWeek(startOfMonth(anchor), WEEK), end: endOfWeek(endOfMonth(anchor), WEEK) });
  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="grid grid-cols-7 border-b border-line bg-sidebar">
        {WEEKDAYS.map((d) => (
          <div key={d} className="px-2 py-1.5 text-right text-xs text-ink-2">
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {days.map((day, i) => {
          const list = eventsOn(day);
          const today = now && isSameDay(day, now);
          const inMonth = isSameMonth(day, anchor);
          return (
            <div
              key={day.toISOString()}
              data-cal-day={format(day, "yyyy-MM-dd")}
              onClick={() => onNew(day)}
              onContextMenu={onCellContextMenu(day)}
              className={cn(
                "group min-h-[116px] cursor-pointer border-line p-1 transition-colors duration-instant hover:bg-sidebar/70",
                i % 7 !== 6 && "border-r",
                i < days.length - 7 && "border-b",
                !inMonth && "bg-sidebar/50",
              )}
            >
              <div className="mb-0.5 flex items-center justify-between px-1">
                <Plus className="size-3.5 text-ink-3 opacity-0 group-hover:opacity-100" />
                <span
                  className={cn(
                    "flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[13px] tabular-nums",
                    today ? "bg-dot-red font-semibold text-white" : inMonth ? "text-ink" : "text-ink-3",
                  )}
                >
                  {day.getDate() === 1 ? format(day, "M月d日") : day.getDate()}
                </span>
              </div>
              <div className="space-y-0.5">
                {list.slice(0, 3).map((e) => {
                  const bar = e.allDay || e.multiDay;
                  return (
                    <button
                      key={e.id}
                      type="button"
                      data-cal-event={e.id}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onOpen(e.id);
                      }}
                      onContextMenu={onEventContextMenu(e)}
                      title={e.title}
                      className={cn(
                        "flex w-full items-center gap-1 truncate rounded px-1.5 py-[2px] text-left text-xs transition-colors duration-instant",
                        bar ? "font-medium" : "hover:bg-hover",
                        isDeclined(e, meId) && "line-through opacity-50",
                      )}
                      style={bar ? { backgroundColor: tint(e.color, "2e"), color: "var(--ink-1)" } : undefined}
                    >
                      {!bar && <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: e.color }} />}
                      {!bar && <span className="shrink-0 tabular-nums text-ink-3">{format(e.start, "HH:mm")}</span>}
                      <span className={cn("truncate", isPendingForMe(e, meId) && "italic")}>{e.title}</span>
                      <EventMark event={e} className="ml-auto" />
                    </button>
                  );
                })}
                {list.length > 3 && (
                  <button
                    type="button"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onMore(day);
                    }}
                    className="w-full rounded px-1.5 text-left text-xs text-ink-2 hover:bg-hover"
                  >
                    还有 {list.length - 3} 项
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function layoutDay(list: Parsed[]) {
  const lanes: Date[] = [];
  const placed = list.map((e) => {
    let lane = lanes.findIndex((end) => end <= e.start);
    if (lane === -1) {
      lane = lanes.length;
      lanes.push(e.end);
    } else lanes[lane] = e.end;
    return { e, lane };
  });
  return { placed, lanes: Math.max(1, lanes.length) };
}

function WeekGrid({
  weekStart,
  now,
  eventsOn,
  meId,
  onNew,
  onOpen,
  onCellContextMenu,
  onEventContextMenu,
}: {
  weekStart: Date;
  now: Date | null;
  eventsOn: (d: Date) => Parsed[];
  meId: string;
  onNew: (d: Date, hour: number) => void;
  onOpen: (id: string) => void;
  onCellContextMenu: (d: Date, hour?: number) => (ev: ReactMouseEvent<HTMLElement>) => void;
  onEventContextMenu: (e: Parsed) => (ev: ReactMouseEvent<HTMLElement>) => void;
}) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = HOUR * 8 - 8;
  }, []);
  const allDayRows = days.map((d) => eventsOn(d).filter((e) => e.allDay || e.multiDay));
  const hasAllDay = allDayRows.some((r) => r.length);

  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="grid grid-cols-[56px_repeat(7,1fr)] border-b border-line bg-sidebar">
        <div />
        {days.map((d, i) => {
          const today = now && isSameDay(d, now);
          return (
            <div key={i} className="flex items-center justify-center gap-1.5 border-l border-line py-2 text-[13px]">
              <span className="text-ink-2">{WEEKDAYS[i]}</span>
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full tabular-nums",
                  today ? "bg-dot-red font-semibold text-white" : "text-ink",
                )}
              >
                {d.getDate()}
              </span>
            </div>
          );
        })}
      </div>
      {hasAllDay && (
        <div className="grid grid-cols-[56px_repeat(7,1fr)] border-b border-line">
          <div className="px-1 py-1.5 text-right text-[11px] text-ink-3">全天</div>
          {allDayRows.map((list, i) => (
            <div key={i} onContextMenu={onCellContextMenu(days[i])} className="space-y-0.5 border-l border-line p-1">
              {list.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  data-cal-event={e.id}
                  onClick={() => onOpen(e.id)}
                  onContextMenu={onEventContextMenu(e)}
                  title={e.title}
                  className={cn("flex w-full items-center gap-1 rounded px-1.5 py-[2px] text-left text-xs font-medium text-ink", isDeclined(e, meId) && "line-through opacity-50")}
                  style={{ backgroundColor: tint(e.color, "2e") }}
                >
                  <span className="truncate">{e.title}</span>
                  <EventMark event={e} className="ml-auto" />
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
      <div ref={scrollRef} className="h-[620px] overflow-y-auto">
        <div className="relative grid grid-cols-[56px_repeat(7,1fr)]" style={{ height: HOUR * 24 }}>
          <div className="relative">
            {Array.from({ length: 24 }, (_, h) => (
              <div key={h} className="absolute right-2 -translate-y-1/2 text-[11px] tabular-nums text-ink-3" style={{ top: h * HOUR }}>
                {h === 0 ? "" : `${String(h).padStart(2, "0")}:00`}
              </div>
            ))}
          </div>
          {days.map((day, di) => {
            const { placed, lanes } = layoutDay(eventsOn(day).filter((e) => !e.allDay && !e.multiDay));
            const today = now && isSameDay(day, now);
            return (
              <div key={di} className={cn("relative border-l border-line", today && "bg-accent-soft/30")}>
                {Array.from({ length: 24 }, (_, h) => (
                  <div
                    key={h}
                    data-cal-slot={`${format(day, "yyyy-MM-dd")}-${h}`}
                    onClick={() => onNew(day, h)}
                    onContextMenu={onCellContextMenu(day, h)}
                    className="cursor-pointer border-b border-line/70 transition-colors duration-instant hover:bg-hover/60"
                    style={{ height: HOUR }}
                  />
                ))}
                {placed.map(({ e, lane }) => {
                  const top = (differenceInMinutes(e.start, startOfDay(day)) / 60) * HOUR;
                  const height = Math.max(20, (differenceInMinutes(e.end, e.start) / 60) * HOUR - 2);
                  return (
                    <button
                      key={e.id}
                      type="button"
                      data-cal-event={e.id}
                      onClick={() => onOpen(e.id)}
                      onContextMenu={onEventContextMenu(e)}
                      className={cn(
                        "absolute overflow-hidden rounded-md border-l-[3px] px-1.5 py-0.5 text-left text-xs leading-tight transition-shadow hover:shadow-pop",
                        isDeclined(e, meId) && "line-through opacity-50",
                      )}
                      style={{
                        top,
                        height,
                        left: `calc(${(lane / lanes) * 100}% + 2px)`,
                        width: `calc(${100 / lanes}% - 4px)`,
                        backgroundColor: tint(e.color, "24"),
                        borderLeftColor: e.color,
                      }}
                    >
                      <div className="flex items-center gap-1 font-medium text-ink">
                        <span className="truncate">{e.title}</span>
                        <EventMark event={e} className="ml-auto" />
                      </div>
                      {height > 30 && (
                        <div className="truncate text-[11px] text-ink-2">
                          {format(e.start, "HH:mm")} - {format(e.end, "HH:mm")}
                          {e.location ? ` · ${e.location}` : ""}
                        </div>
                      )}
                    </button>
                  );
                })}
                {today && now && (
                  <div className="pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-dot-red" style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR }}>
                    <span className="absolute -left-[3.5px] -top-[2.5px] size-[7px] rounded-full bg-dot-red" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
