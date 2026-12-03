/**
 * 智能日报的数据结构与纯文本导出：服务端取数（daily-report.ts）与工作台卡片（客户端）共用，
 * 这里不能引入任何服务端模块。
 */

export type DailyTaskItem = {
  id: string;
  title: string;
  project: string;
  projectIcon: string | null;
  status: string;
  statusKey: string;
  priority: string;
  priorityKey: string;
  due: string | null;
  overdue: boolean;
  dueToday: boolean;
  href: string;
};

export type DailyApprovalItem = { id: string; title: string; flow: string; flowIcon: string | null; applicant: string; createdAt: string; href: string };

export type DailyEventItem = {
  id: string;
  title: string;
  time: string;
  location: string | null;
  color: string;
  /** 按取数时刻判断 */
  state: "ongoing" | "upcoming" | "ended";
  href: string;
};

export type DailyProjectUpdate = { id: string; project: string; task: string; status: string; statusKey: string; assignee: string | null; time: string; href: string };

export type DailyAnnouncementItem = { id: string; title: string; category: string; pinned: boolean; read: boolean; publishedAt: string; href: string };

export type DailyReportData = {
  user: string;
  date: string;
  weekday: string;
  /** 因无权限或应用停用而没有取数的模块：日报中不出现这些模块，也不能让模型编造 */
  unavailable: string[];
  tasks?: { open: number; overdue: number; dueToday: number; doneToday: number; items: DailyTaskItem[] };
  approvals?: { count: number; items: DailyApprovalItem[] };
  events?: { count: number; items: DailyEventItem[] };
  projects?: { active: number; updates: DailyProjectUpdate[] };
  announcements?: { unread: number; items: DailyAnnouncementItem[] };
};

/** 只用于界面渲染、对模型没有意义的字段 */
const MODEL_SKIP = new Set(["id", "statusKey", "priorityKey", "color", "projectIcon", "flowIcon"]);

export function dailyReportModelJson(data: DailyReportData): string {
  return JSON.stringify(data, (k, v) => (MODEL_SKIP.has(k) ? undefined : v));
}

const stripLinks = (md: string) => md.replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1");

/** 「复制」得到的日报：数字概览、AI 总结（如有）与各分区条目；不带站内链接，便于粘贴到别处 */
export function dailyReportText(data: DailyReportData, summary?: string | null): string {
  const lines: string[] = [`# ${data.date} ${data.weekday} 日报`, ""];
  const overview: string[] = [];
  if (data.tasks) overview.push(`待办任务 ${data.tasks.open} 项（逾期 ${data.tasks.overdue}，今日到期 ${data.tasks.dueToday}），今日已完成 ${data.tasks.doneToday} 项`);
  if (data.approvals) overview.push(`待我审批 ${data.approvals.count} 项`);
  if (data.events) overview.push(`今日日程 ${data.events.count} 个`);
  if (data.projects) overview.push(`进行中的项目 ${data.projects.active} 个`);
  if (data.announcements) overview.push(`未读公告 ${data.announcements.unread} 条`);
  lines.push("## 今日概览", "", ...(overview.length ? overview.map((o) => `- ${o}`) : ["暂无可汇总的数据"]), "");
  if (summary?.trim()) lines.push("## AI 总结", "", stripLinks(summary.trim()), "");
  const section = (title: string, items: string[]) => lines.push(`## ${title}`, "", ...(items.length ? items.map((i) => `- ${i}`) : ["暂无"]), "");
  if (data.tasks)
    section(
      "待办任务",
      data.tasks.items.map((t) => {
        const due = t.due ? ` · ${t.overdue ? "已逾期，" : t.dueToday ? "今日到期，" : ""}${t.due}截止` : "";
        return `${t.title}（${t.project} · ${t.status} · 优先级${t.priority}${due}）`;
      }),
    );
  if (data.approvals) section("待我审批", data.approvals.items.map((a) => `${a.title}（${a.flow} · 发起人 ${a.applicant} · ${a.createdAt}）`));
  if (data.events) section("今日日程", data.events.items.map((e) => `${e.time} ${e.title}${e.location ? `（${e.location}）` : ""}`));
  if (data.projects) section("项目动态", data.projects.updates.map((u) => `${u.time} ${u.project}：${u.task} → ${u.status}${u.assignee ? `（${u.assignee}）` : ""}`));
  if (data.announcements)
    section("公告", data.announcements.items.map((a) => `${a.pinned ? "[置顶] " : ""}${a.title}（${a.category} · ${a.publishedAt}${a.read ? "" : " · 未读"}）`));
  return lines.join("\n").trim() + "\n";
}
