/**
 * 工作台「智能日报」：以本人的身份取数（权限点、应用启停、数据范围与工具一致）。
 * 卡片直接渲染这些结构化数据；模型只在此基础上写一段简短的总结与今日建议。
 */
import { endOfDay, format, startOfDay } from "date-fns";
import { zhCN } from "date-fns/locale";
import type { Prisma } from "@/generated/prisma/client";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { maskHiddenTaskAssignees } from "@/lib/orca/bot-identity";
import { STANDALONE_TASK_LABEL } from "@/lib/pms/task-project";
import { getTaskHref } from "@/lib/pms/links";
import type { AiToolContext } from "./tools";
import type { AssistMessage } from "./shared";
import { dailyReportModelJson, type DailyReportData } from "./daily-report-data";

export type { DailyReportData } from "./daily-report-data";
export { dailyReportText } from "./daily-report-data";

const TASK_STATUS: Record<string, string> = { TODO: "待办", IN_PROGRESS: "进行中", REVIEW: "待验收", DONE: "已完成" };
const PRIORITY: Record<string, string> = { LOW: "低", MEDIUM: "中", HIGH: "高", URGENT: "紧急" };

function allowed(ctx: AiToolContext, perm: Permission, app: ModuleKey) {
  return !ctx.disabledApps.has(app) && hasPermission(ctx.user.permissions, perm);
}

const hm = (d: Date) => format(d, "HH:mm");

export async function collectDailyReport(ctx: AiToolContext): Promise<DailyReportData> {
  const { client, user } = ctx;
  const now = ctx.now ?? new Date();
  const dayStart = startOfDay(now);
  const dayEnd = endOfDay(now);
  const out: DailyReportData = { user: user.name, date: format(now, "yyyy-MM-dd"), weekday: format(now, "EEEE", { locale: zhCN }), unavailable: [] };
  const oa = allowed(ctx, "oa:view", "oa");
  const pms = allowed(ctx, "pms:view", "pms");

  if (pms) {
    const scope = await projectScopeWhere(client, user);
    const visible = await taskVisibleWhere(client, user);
    const mine: Prisma.TaskWhereInput = { AND: [visible, { assigneeId: user.id }] };
    const open: Prisma.TaskWhereInput = { AND: [visible, { assigneeId: user.id, status: { not: "DONE" } }] };
    const [openCount, overdue, dueToday, doneToday, tasks, active, updates] = await Promise.all([
      client.task.count({ where: open }),
      client.task.count({ where: { AND: [open, { dueDate: { lt: dayStart } }] } }),
      client.task.count({ where: { AND: [open, { dueDate: { gte: dayStart, lte: dayEnd } }] } }),
      client.task.count({ where: { AND: [mine, { status: "DONE", completedAt: { gte: dayStart } }] } }),
      client.task.findMany({
        where: open,
        orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
        take: 10,
        select: { id: true, projectId: true, title: true, status: true, priority: true, dueDate: true, project: { select: { name: true, icon: true } } },
      }),
      client.project.count({ where: { AND: [scope, { status: "ACTIVE" }] } }),
      client.task.findMany({
        where: { AND: [visible, { updatedAt: { gte: dayStart } }] },
        orderBy: { updatedAt: "desc" },
        take: 10,
        select: { id: true, projectId: true, title: true, status: true, updatedAt: true, project: { select: { name: true } }, assigneeId: true, assignee: { select: { name: true } } },
      }).then((rows) => maskHiddenTaskAssignees(client, user, rows)),
    ]);
    out.tasks = {
      open: openCount,
      overdue,
      dueToday,
      doneToday,
      items: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        project: t.project?.name ?? STANDALONE_TASK_LABEL,
        projectIcon: t.project?.icon ?? "✅",
        status: TASK_STATUS[t.status] ?? t.status,
        statusKey: t.status,
        priority: PRIORITY[t.priority] ?? t.priority,
        priorityKey: t.priority,
        due: t.dueDate ? format(t.dueDate, "M月d日") : null,
        overdue: !!t.dueDate && t.dueDate < dayStart,
        dueToday: !!t.dueDate && t.dueDate >= dayStart && t.dueDate <= dayEnd,
        href: getTaskHref(t),
      })),
    };
    out.projects = {
      active,
      updates: updates.map((t) => ({
        id: t.id,
        project: t.project?.name ?? STANDALONE_TASK_LABEL,
        task: t.title,
        status: TASK_STATUS[t.status] ?? t.status,
        statusKey: t.status,
        assignee: t.assignee?.name ?? null,
        time: hm(t.updatedAt),
        href: getTaskHref(t),
      })),
    };
  } else {
    out.unavailable.push("待办任务", "项目动态");
  }

  if (oa) {
    const todo: Prisma.ApprovalInstanceWhereInput = { status: "PENDING", tasks: { some: { approverId: user.id, status: "PENDING" } } };
    const mineToday: Prisma.CalendarEventWhereInput = {
      AND: [{ OR: [{ organizerId: user.id }, { attendees: { some: { userId: user.id } } }] }, { startAt: { lte: dayEnd } }, { endAt: { gte: dayStart } }],
    };
    const [count, approvals, eventCount, events, unread, announcements] = await Promise.all([
      client.approvalInstance.count({ where: todo }),
      client.approvalInstance.findMany({
        where: todo,
        orderBy: { createdAt: "desc" },
        take: 8,
        select: { id: true, title: true, createdAt: true, flow: { select: { name: true, icon: true } }, applicant: { select: { name: true } } },
      }),
      client.calendarEvent.count({ where: mineToday }),
      client.calendarEvent.findMany({
        where: mineToday,
        orderBy: { startAt: "asc" },
        take: 10,
        select: { id: true, title: true, startAt: true, endAt: true, allDay: true, location: true, color: true },
      }),
      client.announcement.count({ where: { reads: { none: { userId: user.id } } } }),
      client.announcement.findMany({
        orderBy: [{ pinned: "desc" }, { publishedAt: "desc" }],
        take: 5,
        select: { id: true, title: true, category: true, pinned: true, publishedAt: true, reads: { where: { userId: user.id }, select: { id: true } } },
      }),
    ]);
    out.approvals = {
      count,
      items: approvals.map((a) => ({
        id: a.id,
        title: a.title,
        flow: a.flow.name,
        flowIcon: a.flow.icon,
        applicant: a.applicant.name,
        createdAt: format(a.createdAt, "M月d日 HH:mm"),
        href: `/oa/approvals/${a.id}`,
      })),
    };
    out.events = {
      count: eventCount,
      items: events.map((e) => ({
        id: e.id,
        title: e.title,
        time: e.allDay ? "全天" : `${hm(e.startAt)}-${hm(e.endAt)}`,
        location: e.location,
        color: e.color,
        state: e.endAt < now ? "ended" : e.startAt <= now ? "ongoing" : "upcoming",
        href: `/oa/calendar?date=${format(e.startAt, "yyyy-MM-dd")}&event=${e.id}`,
      })),
    };
    out.announcements = {
      unread,
      items: announcements.map((a) => ({
        id: a.id,
        title: a.title,
        category: a.category,
        pinned: a.pinned,
        read: a.reads.length > 0,
        publishedAt: format(a.publishedAt, "M月d日"),
        href: `/oa/announcements/${a.id}`,
      })),
    };
  } else {
    out.unavailable.push("待我审批", "今日日程", "最新公告");
  }
  return out;
}

/** AI 总结的提示词：明细已由卡片展示，模型只写简短的总结与今日建议 */
export function dailyReportMessages(data: DailyReportData): AssistMessage[] {
  return [
    {
      role: "system",
      content: [
        "你是企业 OA 的日报助手。工作台已经用卡片列出了用户今天的任务、审批、日程、项目动态和公告的明细，你只负责写一段简短的「AI 总结 / 今日建议」。",
        "严格只使用数据中的事实，不要编造任何任务、审批、日程、项目或公告。",
        "输出格式：Markdown，不要标题、不要表格、不要逐条复述明细。先用 1~2 句话总结今天的整体情况，突出逾期、今日到期、待审批等需要尽快处理的事项；再用有序列表给出 1~3 条按优先级排序的今日行动建议。",
        "提到具体条目时可以用数据里的 href 生成站内链接，例如 [标题](/oa/approvals/xxx)。全文不超过 200 字，使用简体中文。",
        data.unavailable.length ? `用户无权查看以下模块，不要输出也不要提及：${data.unavailable.join("、")}。` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    },
    { role: "user", content: `今日数据（用户：${data.user}）：\n${dailyReportModelJson(data)}` },
  ];
}
