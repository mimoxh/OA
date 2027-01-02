import {
  addDays,
  differenceInCalendarDays,
  endOfDay,
  format,
  setHours,
  setMilliseconds,
  setMinutes,
  setSeconds,
  startOfDay,
} from "date-fns";
import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { PALETTE } from "@/lib/oa/types";

export const CALENDAR_COLOR_OPTIONS: readonly { hex: string; label: string }[] = [
  { hex: PALETTE[0], label: "蓝色" },
  { hex: PALETTE[1], label: "青色" },
  { hex: PALETTE[2], label: "绿色" },
  { hex: PALETTE[3], label: "琥珀" },
  { hex: PALETTE[4], label: "橙色" },
  { hex: PALETTE[5], label: "红色" },
  { hex: PALETTE[6], label: "粉色" },
  { hex: PALETTE[7], label: "紫色" },
];

export type CalendarEventMenuTarget = {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  startAt: string;
  endAt: string;
  allDay: boolean;
  color: string;
  organizer: { id: string; name: string };
  attendees: { userId: string; status: string }[];
  meetingGroupId?: string | null;
  /** 来自外部账户：没有 OA 参会人，也不能建会议群 */
  external?: boolean;
  /** 外部重复日程的某一次，只能在原日历里改 */
  readOnly?: boolean;
};

export type CalendarRsvpStatus = "accepted" | "tentative" | "declined";

export type PastedEventTimes = {
  start: Date;
  end: Date;
  startAt: string;
  endAt: string;
  allDay: boolean;
};

export function computePastedEventTimes(
  source: Pick<CalendarEventMenuTarget, "startAt" | "endAt" | "allDay">,
  targetDay: Date,
  targetHour?: number,
): PastedEventTimes {
  const srcStart = new Date(source.startAt);
  const srcEnd = new Date(source.endAt);
  const baseDay = startOfDay(targetDay);

  if (source.allDay) {
    const spanDays = Math.max(0, differenceInCalendarDays(startOfDay(srcEnd), startOfDay(srcStart)));
    const start = baseDay;
    const endDay = addDays(baseDay, spanDays);
    return {
      start,
      end: endOfDay(endDay),
      startAt: `${format(start, "yyyy-MM-dd")}T00:00`,
      endAt: `${format(endDay, "yyyy-MM-dd")}T00:00`,
      allDay: true,
    };
  }

  const rawDuration = srcEnd.getTime() - srcStart.getTime();
  const durationMs = rawDuration > 0 ? rawDuration : 60 * 60_000;
  const hour = targetHour !== undefined ? targetHour : srcStart.getHours();
  const minute = targetHour !== undefined ? 0 : srcStart.getMinutes();
  const start = setMilliseconds(setSeconds(setMinutes(setHours(baseDay, hour), minute), 0), 0);
  const end = new Date(start.getTime() + durationMs);
  return {
    start,
    end,
    startAt: format(start, "yyyy-MM-dd'T'HH:mm"),
    endAt: format(end, "yyyy-MM-dd'T'HH:mm"),
    allDay: false,
  };
}

export function calendarEventHref(eventId: string, startAt: string | Date): string {
  const d = typeof startAt === "string" ? new Date(startAt) : startAt;
  return `/oa/calendar?date=${format(d, "yyyy-MM-dd")}&event=${eventId}`;
}

export type CalendarCellMenuOptions = {
  view: "month" | "week";
  day: Date;
  hour?: number;
  copiedEvent: CalendarEventMenuTarget | null;
};

export type CalendarCellMenuHandlers = {
  onNewTimed: () => void;
  onNewAllDay: () => void;
  onViewInWeek?: () => void;
  onPaste?: () => void;
};

export type CalendarCellMenuIcons = {
  newTimed?: ReactNode;
  newAllDay?: ReactNode;
  viewInWeek?: ReactNode;
  paste?: ReactNode;
};

export function buildCalendarCellMenuItems(
  options: CalendarCellMenuOptions,
  handlers: CalendarCellMenuHandlers,
  icons: CalendarCellMenuIcons = {},
): ActionMenuItem[] {
  const hourLabel = options.hour !== undefined ? `（${String(options.hour).padStart(2, "0")}:00）` : "";
  const items: ActionMenuItem[] = [
    {
      key: "new-timed",
      label: `在此时间新建日程${hourLabel}`,
      icon: icons.newTimed,
      onSelect: handlers.onNewTimed,
    },
    {
      key: "new-all-day",
      label: "在此日新建全天日程",
      icon: icons.newAllDay,
      onSelect: handlers.onNewAllDay,
    },
  ];

  if (options.view === "month" && handlers.onViewInWeek) {
    items.push({
      key: "view-week",
      label: "在周视图中查看当日",
      icon: icons.viewInWeek,
      onSelect: handlers.onViewInWeek,
    });
  }

  if (options.copiedEvent && handlers.onPaste) {
    items.push(
      { kind: "separator", key: "sep-paste" },
      {
        key: "paste",
        label: `粘贴日程「${options.copiedEvent.title}」到此时间`,
        icon: icons.paste,
        onSelect: handlers.onPaste,
      },
    );
  }

  return items;
}

export type CalendarEventMenuHandlers = {
  onOpen: () => void;
  onRespond: (status: CalendarRsvpStatus) => void;
  onOpenMeetingGroup: () => void;
  onStartVideoCall: () => void;
  onCopyEvent: () => void;
  onDuplicateDraft?: () => void;
  onCopyLink: (href: string) => void;
  onChangeColor: (color: string) => void;
  onDelete: () => void;
};

export type CalendarEventMenuIcons = {
  open?: ReactNode;
  rsvp?: ReactNode;
  rsvpAccepted?: ReactNode;
  rsvpTentative?: ReactNode;
  rsvpDeclined?: ReactNode;
  meetingGroup?: ReactNode;
  videoCall?: ReactNode;
  copyEvent?: ReactNode;
  duplicateDraft?: ReactNode;
  copyLink?: ReactNode;
  color?: ReactNode;
  colorSwatch?: (hex: string) => ReactNode;
  delete?: ReactNode;
};

export function buildCalendarEventMenuItems(
  event: CalendarEventMenuTarget,
  meId: string,
  handlers: CalendarEventMenuHandlers,
  icons: CalendarEventMenuIcons = {},
): ActionMenuItem[] {
  const isOrganizer = event.organizer.id === meId;
  const myAttendee = event.attendees.find((a) => a.userId === meId);
  const href = calendarEventHref(event.id, event.startAt);

  const items: ActionMenuItem[] = [
    {
      key: "open",
      label: isOrganizer && !event.readOnly ? "查看 / 编辑日程" : "查看日程详情",
      icon: icons.open,
      onSelect: handlers.onOpen,
    },
  ];

  if (myAttendee) {
    items.push({
      kind: "sub",
      key: "rsvp",
      label: "参会回复",
      icon: icons.rsvp,
      sheetVisible: false,
      children: [
        {
          key: "rsvp-accepted",
          label: "接受",
          icon: icons.rsvpAccepted,
          checked: myAttendee.status === "accepted",
          onSelect: () => handlers.onRespond("accepted"),
        },
        {
          key: "rsvp-tentative",
          label: "待定",
          icon: icons.rsvpTentative,
          checked: myAttendee.status === "tentative",
          onSelect: () => handlers.onRespond("tentative"),
        },
        {
          key: "rsvp-declined",
          label: "拒绝",
          icon: icons.rsvpDeclined,
          checked: myAttendee.status === "declined",
          onSelect: () => handlers.onRespond("declined"),
        },
      ],
    });
  }

  if (!event.external) items.push(
    { kind: "separator", key: "sep-meeting" },
    {
      key: "meeting-group",
      label: event.meetingGroupId ? "进入会议群" : "创建并进入会议群",
      icon: icons.meetingGroup,
      onSelect: handlers.onOpenMeetingGroup,
    },
    {
      key: "video-call",
      label: "发起视频会议",
      icon: icons.videoCall,
      onSelect: handlers.onStartVideoCall,
    },
  );
  items.push(
    { kind: "separator", key: "sep-copy" },
    {
      key: "copy-event",
      label: "复制日程",
      icon: icons.copyEvent,
      onSelect: handlers.onCopyEvent,
    },
  );

  if (handlers.onDuplicateDraft) {
    items.push({
      key: "duplicate-draft",
      label: "以副本新建日程",
      icon: icons.duplicateDraft,
      sheetVisible: false,
      onSelect: handlers.onDuplicateDraft,
    });
  }

  items.push({
    key: "copy-link",
    label: "复制日程链接",
    icon: icons.copyLink,
    onSelect: () => handlers.onCopyLink(href),
  });

  if (isOrganizer && !event.readOnly) {
    items.push(
      { kind: "separator", key: "sep-org" },
      {
        kind: "sub",
        key: "color",
        label: "更改颜色",
        icon: icons.color,
        sheetVisible: false,
        children: CALENDAR_COLOR_OPTIONS.map((c) => ({
          key: `color-${c.hex}`,
          label: c.label,
          icon: icons.colorSwatch?.(c.hex),
          checked: event.color.toLowerCase() === c.hex.toLowerCase(),
          onSelect: () => {
            if (event.color.toLowerCase() !== c.hex.toLowerCase()) {
              handlers.onChangeColor(c.hex);
            }
          },
        })),
      },
      {
        key: "delete",
        label: "删除日程",
        icon: icons.delete,
        danger: true,
        onSelect: handlers.onDelete,
      },
    );
  }

  return items;
}
