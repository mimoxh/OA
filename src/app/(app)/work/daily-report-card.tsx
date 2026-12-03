"use client";

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CalendarDays,
  ChevronUp,
  Copy,
  FolderKanban,
  ListTodo,
  Loader2,
  Megaphone,
  Pin,
  RefreshCw,
  Sparkles,
  Square,
  Stamp,
  type LucideIcon,
} from "lucide-react";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { Badge } from "@/components/ui/badge";
import { useAiStream } from "@/components/ai/use-ai-stream";
import { AgentSelect, useAssistAgents } from "@/components/ai/agent-select";
import { dailyReportText, type DailyReportData } from "@/lib/ai/daily-report-data";
import { TASK_PRIORITY, TASK_STATUS, type StatusMeta, type TagColor } from "@/lib/labels";
import { CATEGORY_COLOR } from "@/lib/oa/types";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

const ENDPOINT = "/api/ai/daily-report";
/** 每个分区最多显示的条目数，其余通过「查看全部」进入列表页 */
const VISIBLE = 5;

type SectionKey = "tasks" | "approvals" | "events" | "projects" | "announcements";

const SECTIONS: Record<SectionKey, { title: string; icon: LucideIcon; color: string; href: string; empty: string }> = {
  tasks: { title: "待办任务", icon: ListTodo, color: "#2383e2", href: "/pms/my-tasks", empty: "没有未完成的任务" },
  approvals: { title: "待我审批", icon: Stamp, color: "#448361", href: "/oa/approvals", empty: "没有待审批事项" },
  events: { title: "今日日程", icon: CalendarDays, color: "#9065b0", href: "/oa/calendar?view=week", empty: "今天没有日程安排" },
  projects: { title: "项目动态", icon: FolderKanban, color: "#cb912f", href: "/pms", empty: "今天项目里还没有更新" },
  announcements: { title: "公告", icon: Megaphone, color: "#d9730d", href: "/oa/announcements", empty: "暂无公告" },
};

const anchorId = (k: SectionKey) => `daily-report-${k}`;

const COLLAPSE_KEY = "oa.dailyReport.collapsed";
const collapseListeners = new Set<() => void>();
function subscribeCollapsed(cb: () => void) {
  collapseListeners.add(cb);
  window.addEventListener("storage", cb);
  return () => {
    collapseListeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}
function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}
function writeCollapsed(v: boolean) {
  try {
    if (v) localStorage.setItem(COLLAPSE_KEY, "1");
    else localStorage.removeItem(COLLAPSE_KEY);
  } catch {}
  collapseListeners.forEach((l) => l());
}

const metaOf = (map: Record<string, StatusMeta>, key: string, label: string): StatusMeta => map[key] ?? { label, color: "gray" };

/**
 * 工作台智能日报：数字概览与各分区明细由服务端按本人权限取数后直接渲染；
 * 有 AI 权限且有可用助手时，额外提供流式生成的「AI 总结 / 今日建议」。
 */
export function DailyReportCard({ data, canUseAi }: { data: DailyReportData; canUseAi: boolean }) {
  const ai = useAiStream();
  const collapsed = useSyncExternalStore(subscribeCollapsed, readCollapsed, () => false);
  const [flash, setFlash] = useState<SectionKey | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);

  const jump = (k: SectionKey) => {
    if (collapsed) writeCollapsed(false);
    requestAnimationFrame(() => document.getElementById(anchorId(k))?.scrollIntoView({ behavior: "smooth", block: "start" }));
    setFlash(k);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 1600);
  };
  const copy = () => copyWithToast(dailyReportText(data, ai.status === "done" || ai.status === "stopped" ? ai.text : null), "日报已复制");

  const { tasks, approvals, events, projects, announcements } = data;
  const nextEvent = events?.items.find((e) => e.state !== "ended");
  const stats = [
    tasks && {
      key: "tasks" as const,
      label: "待办任务",
      value: tasks.open,
      hint:
        tasks.overdue || tasks.dueToday ? (
          <>
            {tasks.overdue > 0 && <Tag color="red">逾期 {tasks.overdue}</Tag>}
            {tasks.dueToday > 0 && <Tag color="orange">今日到期 {tasks.dueToday}</Tag>}
          </>
        ) : (
          `今日已完成 ${tasks.doneToday} 项`
        ),
    },
    approvals && { key: "approvals" as const, label: "待我审批", value: approvals.count, hint: approvals.count ? "等待你处理" : "已全部处理" },
    events && {
      key: "events" as const,
      label: "今日日程",
      value: events.count,
      hint: !events.count ? "今天没有日程" : nextEvent ? `${nextEvent.state === "ongoing" ? "进行中" : "下一个"} ${nextEvent.time} ${nextEvent.title}` : "今日日程已结束",
    },
    announcements && { key: "announcements" as const, label: "未读公告", value: announcements.unread, hint: announcements.unread ? "有新公告待阅读" : "全部已读" },
  ].filter((s) => !!s);

  const sections: { key: SectionKey; count: number; more: number; empty: boolean; body: ReactNode }[] = [];
  if (tasks)
    sections.push({
      key: "tasks",
      count: tasks.open,
      empty: !tasks.items.length,
      more: tasks.open - Math.min(VISIBLE, tasks.items.length),
      body: tasks.items.slice(0, VISIBLE).map((t) => {
        const p = metaOf(TASK_PRIORITY, t.priorityKey, t.priority);
        const s = metaOf(TASK_STATUS, t.statusKey, t.status);
        return (
          <Row key={t.id} href={t.href} lead={t.projectIcon} title={t.title} data-daily-item="task">
            <Tag color={p.color}>优先级 {p.label}</Tag>
            <Tag color={s.color}>{s.label}</Tag>
            {t.overdue ? (
              <Tag color="red">已逾期 · {t.due}</Tag>
            ) : t.dueToday ? (
              <Tag color="orange">今日到期</Tag>
            ) : (
              t.due && <span>{t.due}截止</span>
            )}
            <span className="min-w-0 truncate">{t.project}</span>
          </Row>
        );
      }),
    });
  if (approvals)
    sections.push({
      key: "approvals",
      count: approvals.count,
      empty: !approvals.items.length,
      more: approvals.count - Math.min(VISIBLE, approvals.items.length),
      body: approvals.items.slice(0, VISIBLE).map((a) => (
        <Row key={a.id} href={a.href} lead={a.flowIcon} title={a.title} data-daily-item="approval">
          <Tag color="blue">{a.flow}</Tag>
          <span>发起人 {a.applicant}</span>
          <span>{a.createdAt}</span>
        </Row>
      )),
    });
  if (events)
    sections.push({
      key: "events",
      count: events.count,
      empty: !events.items.length,
      more: events.count - Math.min(VISIBLE, events.items.length),
      body: events.items.slice(0, VISIBLE).map((e) => (
        <Row
          key={e.id}
          href={e.href}
          lead={<span className="mt-0.5 block h-4 w-1 rounded-full" style={{ backgroundColor: e.color }} />}
          title={e.title}
          muted={e.state === "ended"}
          data-daily-item="event"
        >
          <Tag color={e.state === "ongoing" ? "green" : "gray"}>{e.time}</Tag>
          {e.state === "ongoing" && <Tag color="green">进行中</Tag>}
          {e.state === "ended" && <span>已结束</span>}
          {e.location && <span className="min-w-0 truncate">{e.location}</span>}
        </Row>
      )),
    });
  if (projects)
    sections.push({
      key: "projects",
      count: projects.updates.length,
      empty: !projects.updates.length,
      more: projects.updates.length - Math.min(VISIBLE, projects.updates.length),
      body: (
        <>
          <p className="px-2 pb-1 text-[11px] text-ink-3">进行中的项目 {projects.active} 个 · 今日更新的任务</p>
          {projects.updates.slice(0, VISIBLE).map((u) => {
            const s = metaOf(TASK_STATUS, u.statusKey, u.status);
            return (
              <Row key={u.id} href={u.href} lead={<span className="text-[11px] tabular-nums text-ink-3">{u.time}</span>} title={u.task} data-daily-item="project">
                <Tag color={s.color}>{s.label}</Tag>
                <span className="min-w-0 truncate">{u.project}</span>
                {u.assignee && <span>{u.assignee}</span>}
              </Row>
            );
          })}
        </>
      ),
    });
  if (announcements)
    sections.push({
      key: "announcements",
      count: announcements.unread,
      empty: !announcements.items.length,
      more: 0,
      body: announcements.items.slice(0, VISIBLE).map((a) => (
        <Row
          key={a.id}
          href={a.href}
          lead={!a.read && <span className="mt-1.5 block size-2 rounded-full bg-accent" title="未读" />}
          title={
            <>
              {a.pinned && <Pin className="mr-1 inline size-3 -translate-y-px fill-current text-[#d9730d]" aria-label="置顶" />}
              {a.title}
            </>
          }
          strong={!a.read}
          data-daily-item="announcement"
        >
          <Tag color={(CATEGORY_COLOR[a.category] ?? "gray") as TagColor}>{a.category}</Tag>
          <span>{a.publishedAt}</span>
          {!a.read && <span className="text-accent">未读</span>}
        </Row>
      )),
    });

  return (
    <section className="mt-8 rounded-xl border border-line bg-white max-md:mt-5" data-daily-report>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          <Sparkles className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ink">智能日报</div>
          <div className="text-xs text-ink-3">
            {data.date} {data.weekday} · 只包含你有权查看的数据
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Btn onClick={copy} icon={<Copy className="size-3.5" />}>
            复制
          </Btn>
          <Btn onClick={() => writeCollapsed(!collapsed)} icon={<ChevronUp className={cn("size-3.5 transition-transform", collapsed && "rotate-180")} />}>
            {collapsed ? "展开" : "收起"}
          </Btn>
        </div>
      </div>

      <div className="space-y-3 border-t border-line px-4 pt-3 pb-4">
        {stats.length > 0 && (
          <div className={cn("grid gap-2.5", stats.length === 1 ? "grid-cols-1" : "grid-cols-2", STAT_COLS[stats.length])} data-daily-stats>
            {stats.map((s) => {
              const m = SECTIONS[s.key];
              const Icon = m.icon;
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => jump(s.key)}
                  aria-label={`${s.label} ${s.value}，查看明细`}
                  className="min-w-0 rounded-lg border border-line bg-white px-3 py-2.5 text-left transition-colors hover:border-line-strong hover:bg-sidebar"
                >
                  <span className="flex items-center gap-1.5 text-xs text-ink-2">
                    <span className="flex size-5 shrink-0 items-center justify-center rounded" style={{ backgroundColor: `${m.color}1f`, color: m.color }}>
                      <Icon className="size-3" />
                    </span>
                    {s.label}
                  </span>
                  <span className="mt-2 block text-[26px] font-semibold leading-none tabular-nums text-ink">{s.value}</span>
                  <span className="mt-2 flex min-h-[18px] min-w-0 flex-wrap items-center gap-1 text-[11px] leading-[18px] text-ink-3">
                    {typeof s.hint === "string" ? <span className="min-w-0 truncate">{s.hint}</span> : s.hint}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className={cn("space-y-3", collapsed && "hidden")}>
          {canUseAi && <AiSummary ai={ai} />}
          <div className="grid grid-cols-1 gap-3 min-[641px]:grid-cols-2" data-daily-sections>
            {sections.map((s, i) => {
              const m = SECTIONS[s.key];
              const Icon = m.icon;
              const wide = i === sections.length - 1 && sections.length % 2 === 1;
              return (
                <section
                  key={s.key}
                  id={anchorId(s.key)}
                  aria-label={m.title}
                  className={cn(
                    "flex min-w-0 scroll-mt-20 flex-col rounded-lg border border-line bg-white transition-shadow duration-500",
                    wide && "min-[641px]:col-span-2",
                    flash === s.key && "ring-2 ring-accent/40",
                  )}
                >
                  <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: `${m.color}1f`, color: m.color }}>
                      <Icon className="size-3.5" />
                    </span>
                    <span className="text-[13px] font-semibold text-ink">{m.title}</span>
                    {s.count > 0 && <span className="rounded-full bg-hover px-1.5 text-[11px] leading-4 tabular-nums text-ink-2">{s.count}</span>}
                    <Link href={m.href} className="ml-auto flex shrink-0 items-center gap-0.5 text-xs text-ink-3 hover:text-ink">
                      全部
                      <ArrowRight className="size-3" />
                    </Link>
                  </div>
                  <div className="flex-1 px-1.5 pb-1.5">
                    {s.empty ? (
                      <div className="flex min-h-[84px] flex-col items-center justify-center gap-1.5 text-[13px] text-ink-3" data-daily-empty={s.key}>
                        <Icon className="size-5 opacity-40" />
                        {m.empty}
                      </div>
                    ) : (
                      s.body
                    )}
                  </div>
                  {s.more > 0 && (
                    <Link href={m.href} className="mx-3.5 mb-2.5 self-start text-xs text-accent hover:underline">
                      还有 {s.more} 项，查看全部
                    </Link>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

const STAT_COLS: Record<number, string> = { 1: "sm:grid-cols-1", 2: "sm:grid-cols-2", 3: "sm:grid-cols-3", 4: "sm:grid-cols-4" };

function AiSummary({ ai }: { ai: ReturnType<typeof useAiStream> }) {
  const { agents, agentId, setAgentId } = useAssistAgents();
  const streaming = ai.status === "streaming";
  // 没有可用助手（或列表尚未加载）时不显示 AI 总结，卡片其余部分照常显示
  if (!agents?.length) return null;
  const generate = () => ai.start(ENDPOINT, { agentId });
  return (
    <div className="rounded-lg border border-[#d3e5ef] bg-[#f5f9fd] px-3.5 py-3" data-daily-ai aria-live="polite">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
          <Sparkles className="size-3.5 text-accent" />
          AI 总结 · 今日建议
        </span>
        {streaming && (
          <span className="flex items-center gap-1 text-xs text-ink-3">
            <Loader2 className="size-3 animate-spin" />
            生成中…
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <AgentSelect agents={agents} value={agentId} onChange={setAgentId} disabled={streaming} />
          {streaming ? (
            <Btn onClick={ai.stop} icon={<Square className="size-3 fill-current" />}>
              停止
            </Btn>
          ) : ai.status === "idle" ? (
            <Btn primary onClick={generate} icon={<Sparkles className="size-3.5" />}>
              生成
            </Btn>
          ) : (
            <Btn onClick={generate} icon={<RefreshCw className="size-3.5" />}>
              重新生成
            </Btn>
          )}
        </span>
      </div>
      <div className="mt-1.5 text-[13px] leading-6 text-ink">
        {ai.text.trim() ? (
          <SimpleMarkdown source={streaming ? hidePartialLink(ai.text) : ai.text} compact className="[&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1" />
        ) : ai.status === "idle" ? (
          <p className="text-ink-3">让 AI 根据下面的数据，用几句话总结今天的情况，并给出优先处理的建议。</p>
        ) : streaming ? (
          <p className="text-ink-3">正在分析今天的数据…</p>
        ) : null}
        {ai.status === "stopped" && <p className="text-xs text-ink-3">已停止生成</p>}
        {ai.status === "error" && <p className="text-xs text-danger">{ai.error}</p>}
      </div>
    </div>
  );
}

/** 流式输出到一半的 Markdown 链接先只显示文字，避免闪出原始的 [标题](/路径 */
const hidePartialLink = (md: string) => md.replace(/\[([^\]\n]*)(\]\([^)\n]*)?$/, "$1");

function Tag({ color, children }: { color: TagColor; children: ReactNode }) {
  return (
    <Badge color={color} className="h-[18px] px-1.5 text-[11px]">
      {children}
    </Badge>
  );
}

function Row({
  href,
  lead,
  title,
  strong,
  muted,
  children,
  ...rest
}: {
  href: string;
  lead?: ReactNode;
  title: ReactNode;
  strong?: boolean;
  muted?: boolean;
  children: ReactNode;
  "data-daily-item"?: string;
}) {
  return (
    <Link href={href} className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-hover" {...rest}>
      <span className="flex w-6 shrink-0 justify-center text-[15px] leading-5">{lead}</span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[13px] leading-5", muted ? "text-ink-3" : "text-ink", strong && "font-semibold")}>{title}</span>
        <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] leading-[18px] text-ink-3">{children}</span>
      </span>
    </Link>
  );
}

function Btn({ onClick, icon, children, primary }: { onClick: () => void; icon?: ReactNode; children: ReactNode; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1 rounded-md px-3 text-[13px] pointer-coarse:h-9",
        primary ? "bg-accent font-medium text-white hover:bg-accent-hover" : "border border-line-strong bg-white text-ink hover:bg-hover",
      )}
    >
      {icon}
      {children}
    </button>
  );
}
