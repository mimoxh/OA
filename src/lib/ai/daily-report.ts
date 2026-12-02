/**
 * 工作台「智能日报」：以提问人本人的身份取数（权限点、应用启停、数据范围与工具一致），
 * 再交给模型整理成日报；也可以不经模型直接生成基础版。
 */
import { endOfDay, format, startOfDay } from "date-fns";
import { zhCN } from "date-fns/locale";
import type { Prisma } from "@/generated/prisma/client";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import type { AiToolContext } from "./tools";
import type { AssistMessage } from "./shared";

const TASK_STATUS: Record<string, string> = { TODO: "待办", IN_PROGRESS: "进行中", REVIEW: "待验收", DONE: "已完成" };
const PRIORITY: Record<string, string> = { LOW: "低", MEDIUM: "中", HIGH: "高", URGENT: "紧急" };

export type DailyReportData = {
  user: string;
  date: string;
  weekday: string;
  /** 因无权限或应用停用而没有取数的模块：日报中不出现这些模块，也不能让模型编造 */
  unavailable: string[];
  tasks?: {
    open: number;
    overdue: number;
    dueToday: number;
    doneToday: number;
    items: { title: string; project: string; status: string; priority: string; due: string | null; overdue: boolean; href: string }[];
  };
  approvals?: { count: number; items: { title: string; flow: string; applicant: string; createdAt: string; href: string }[] };
  events?: { title: string; time: string; location: string | null }[];
  projects?: {
    active: number;
    updates: { project: string; task: string; status: string; assignee: string | null; time: string; href: string }[];
  };
  announcements?: { unread: number; items: { title: string; category: string; pinned: boolean; read: boolean; publishedAt: string; href: string }[] };
};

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
    const mine: Prisma.TaskWhereInput = { assigneeId: user.id, project: scope };
    const open: Prisma.TaskWhereInput = { ...mine, status: { not: "DONE" } };
    const [openCount, overdue, dueToday, doneToday, tasks, active, updates] = await Promise.all([
      client.task.count({ where: open }),
      client.task.count({ where: { ...open, dueDate: { lt: dayStart } } }),
      client.task.count({ where: { ...open, dueDate: { gte: dayStart, lte: dayEnd } } }),
      client.task.count({ where: { ...mine, status: "DONE", completedAt: { gte: dayStart } } }),
      client.task.findMany({
        where: open,
        orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
        take: 10,
        select: { id: true, projectId: true, title: true, status: true, priority: true, dueDate: true, project: { select: { name: true } } },
      }),
      client.project.count({ where: { AND: [scope, { status: "ACTIVE" }] } }),
      client.task.findMany({
        where: { project: scope, updatedAt: { gte: dayStart } },
        orderBy: { updatedAt: "desc" },
        take: 10,
        select: { id: true, projectId: true, title: true, status: true, updatedAt: true, project: { select: { name: true } }, assignee: { select: { name: true } } },
      }),
    ]);
    out.tasks = {
      open: openCount,
      overdue,
      dueToday,
      doneToday,
      items: tasks.map((t) => ({
        title: t.title,
        project: t.project.name,
        status: TASK_STATUS[t.status] ?? t.status,
        priority: PRIORITY[t.priority] ?? t.priority,
        due: t.dueDate ? format(t.dueDate, "M月d日") : null,
        overdue: !!t.dueDate && t.dueDate < dayStart,
        href: `/pms/projects/${t.projectId}?task=${t.id}`,
      })),
    };
    out.projects = {
      active,
      updates: updates.map((t) => ({
        project: t.project.name,
        task: t.title,
        status: TASK_STATUS[t.status] ?? t.status,
        assignee: t.assignee?.name ?? null,
        time: hm(t.updatedAt),
        href: `/pms/projects/${t.projectId}?task=${t.id}`,
      })),
    };
  } else {
    out.unavailable.push("待办任务", "项目动态");
  }

  if (oa) {
    const todo: Prisma.ApprovalInstanceWhereInput = { status: "PENDING", tasks: { some: { approverId: user.id, status: "PENDING" } } };
    const [count, approvals, events, unread, announcements] = await Promise.all([
      client.approvalInstance.count({ where: todo }),
      client.approvalInstance.findMany({
        where: todo,
        orderBy: { createdAt: "desc" },
        take: 8,
        select: { id: true, title: true, createdAt: true, flow: { select: { name: true } }, applicant: { select: { name: true } } },
      }),
      client.calendarEvent.findMany({
        where: {
          AND: [{ OR: [{ organizerId: user.id }, { attendees: { some: { userId: user.id } } }] }, { startAt: { lte: dayEnd } }, { endAt: { gte: dayStart } }],
        },
        orderBy: { startAt: "asc" },
        take: 10,
        select: { title: true, startAt: true, endAt: true, allDay: true, location: true },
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
      items: approvals.map((a) => ({ title: a.title, flow: a.flow.name, applicant: a.applicant.name, createdAt: format(a.createdAt, "M月d日 HH:mm"), href: `/oa/approvals/${a.id}` })),
    };
    out.events = events.map((e) => ({ title: e.title, time: e.allDay ? "全天" : `${hm(e.startAt)}-${hm(e.endAt)}`, location: e.location }));
    out.announcements = {
      unread,
      items: announcements.map((a) => ({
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

export function dailyReportMessages(data: DailyReportData): AssistMessage[] {
  const sections = ["今日概览", "待办任务", "待我审批", "今日日程", "项目动态", "最新公告", "建议"].filter((s) => !data.unavailable.includes(s));
  return [
    {
      role: "system",
      content: [
        "你是企业 OA 的日报助手，根据给定的 JSON 数据为用户撰写「今日日报」。",
        "严格只使用数据中的事实，不要编造任何任务、审批、日程、项目或公告；数据为空的模块写「暂无」。",
        `用 Markdown 输出，标题为「# ${data.date} ${data.weekday} 日报」，依次使用二级标题：${sections.join("、")}。`,
        data.unavailable.length ? `用户无权查看以下模块，不要输出也不要提及：${data.unavailable.join("、")}。` : "",
        "列表项可以使用数据里的 href 生成站内链接，例如 [标题](/oa/approvals/xxx)。「建议」给出 1~3 条按优先级排序的今日行动建议。语言简洁，使用简体中文。",
      ]
        .filter(Boolean)
        .join("\n"),
    },
    { role: "user", content: `今日数据（用户：${data.user}）：\n${JSON.stringify(data)}` },
  ];
}

const link = (title: string, href: string) => `[${title.replace(/([\\[\]])/g, "\\$1")}](${href})`;

/** 不经过模型的基础版日报 */
export function dailyReportMarkdown(data: DailyReportData): string {
  const lines: string[] = [`# ${data.date} ${data.weekday} 日报`, ""];
  const overview: string[] = [];
  if (data.tasks) overview.push(`未完成任务 ${data.tasks.open} 项（逾期 ${data.tasks.overdue}，今日到期 ${data.tasks.dueToday}），今日已完成 ${data.tasks.doneToday} 项`);
  if (data.approvals) overview.push(`待我审批 ${data.approvals.count} 项`);
  if (data.events) overview.push(`今日日程 ${data.events.length} 个`);
  if (data.announcements) overview.push(`未读公告 ${data.announcements.unread} 条`);
  lines.push("## 今日概览", "", overview.length ? overview.join("；") + "。" : "暂无可汇总的数据。", "");
  const section = (title: string, items: string[]) => lines.push(`## ${title}`, "", ...(items.length ? items : ["暂无"]), "");
  if (data.tasks)
    section(
      "待办任务",
      data.tasks.items.map((t) => `- ${link(t.title, t.href)}（${t.project} · ${t.status} · 优先级${t.priority}${t.due ? ` · ${t.overdue ? "已逾期，" : ""}${t.due}截止` : ""}）`),
    );
  if (data.approvals) section("待我审批", data.approvals.items.map((a) => `- ${link(a.title, a.href)}（${a.flow} · ${a.applicant} · ${a.createdAt}）`));
  if (data.events) section("今日日程", data.events.map((e) => `- ${e.time} ${e.title}${e.location ? `（${e.location}）` : ""}`));
  if (data.projects)
    section(
      "项目动态",
      [`进行中的项目 ${data.projects.active} 个`, ...data.projects.updates.map((u) => `- ${u.time} ${u.project}：${link(u.task, u.href)} → ${u.status}${u.assignee ? `（${u.assignee}）` : ""}`)].map((l, i) =>
        i === 0 ? `- ${l}` : l,
      ),
    );
  if (data.announcements)
    section("最新公告", data.announcements.items.map((a) => `- ${a.pinned ? "📌 " : ""}${link(a.title, a.href)}（${a.category} · ${a.publishedAt}${a.read ? "" : " · 未读"}）`));
  return lines.join("\n").trim() + "\n";
}
