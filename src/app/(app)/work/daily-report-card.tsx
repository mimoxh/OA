"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CalendarDays,
  ChevronUp,
  Copy,
  FolderKanban,
  ListTodo,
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
import { Button } from "@/components/ui/button";
import { useAiStream } from "@/components/ai/use-ai-stream";
import { AgentSelect, useAssistAgents } from "@/components/ai/agent-select";
import { dailyReportText, type DailyReportData } from "@/lib/ai/daily-report-data";
import { TASK_PRIORITY, TASK_STATUS, type StatusMeta, type TagColor } from "@/lib/labels";
import { CATEGORY_COLOR } from "@/lib/oa/types";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { setDailyReportCollapsed, useDailyReportCollapsed } from "./daily-report-collapse";

const ENDPOINT = "/api/ai/daily-report";
/** 每个分区最多显示的条目数，其余通过「查看全部」进入列表页 */
const VISIBLE = 5;

type SectionKey = "tasks" | "approvals" | "events" | "projects" | "announcements";

const SECTIONS: Record<SectionKey, { title: string; icon: LucideIcon; href: string; empty: string; emptyHint: string }> = {
  tasks: { title: "我的任务", icon: ListTodo, href: "/pms/tasks", empty: "没有未完成的任务", emptyHint: "当前指派任务已全部完成" },
  approvals: { title: "待我审批", icon: Stamp, href: "/oa/approvals", empty: "暂无待我审批事项", emptyHint: "所有审批流程均已处理完毕" },
  events: { title: "今日日程", icon: CalendarDays, href: "/oa/calendar?view=week", empty: "今天没有日程安排", emptyHint: "适合专注推进手头工作" },
  projects: { title: "项目动态", icon: FolderKanban, href: "/pms", empty: "今天项目里还没有更新", emptyHint: "项目任务流转后会在此同步" },
  announcements: { title: "公告", icon: Megaphone, href: "/oa/announcements", empty: "暂无公告", emptyHint: "最新公司通知将展示于此" },
};

const anchorId = (k: SectionKey) => `daily-report-${k}`;

const metaOf = (map: Record<string, StatusMeta>, key: string, label: string): StatusMeta => map[key] ?? { label, color: "gray" };

function ApprovalEmptyMark() {
  return (
    <svg width="36" height="36" viewBox="0 0 44 44" fill="none" className="text-ink-4" aria-hidden>
      <circle cx="22" cy="22" r="16" stroke="currentColor" strokeWidth="1.25" strokeDasharray="3 3" />
      <path d="M17.5 22.3L20.6 25.3L26.8 18.8" stroke="var(--dot-teal)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * 工作台智能日报（曜石冷银单层去盒化排布）：
 * 数字概览与各分区明细由服务端按本人权限取数后直接渲染；
 * 有 AI 权限且有可用助手时，额外提供流式生成的「AI 总结 / 今日建议」。
 */
export function DailyReportCard({ data, canUseAi, initialCollapsed }: { data: DailyReportData; canUseAi: boolean; initialCollapsed: boolean }) {
  const ai = useAiStream();
  const collapsed = useDailyReportCollapsed(initialCollapsed);
  const [flash, setFlash] = useState<SectionKey | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);

  const jump = (k: SectionKey) => {
    if (collapsed) setDailyReportCollapsed(false);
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
    approvals && { key: "approvals" as const, label: "待我审批", value: approvals.count, hint: approvals.count ? "等待你拍板" : "已全部处理" },
    events && {
      key: "events" as const,
      label: "今日日程",
      value: events.count,
      hint: !events.count ? "今天没有日程" : nextEvent ? `${nextEvent.state === "ongoing" ? "进行中" : "下一场"} ${nextEvent.time}` : "今日日程已结束",
    },
    announcements && { key: "announcements" as const, label: "未读公告", value: announcements.unread, hint: announcements.unread ? "有新公告待阅" : "全部已读" },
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
          <Row
            key={t.id}
            href={t.href}
            title={t.title}
            trailing={
              <span className="flex shrink-0 items-center gap-3">
                <Tag color={s.color} className="max-sm:hidden">{s.label}</Tag>
                <Tag color={p.color}>{p.label}</Tag>
                {t.due && (
                  <span className={cn("font-mono text-[12px] tabular-nums", t.overdue ? "font-medium text-danger" : t.dueToday ? "text-[var(--dot-amber)]" : "text-ink-3")}>
                    {t.due}
                  </span>
                )}
              </span>
            }
            data-daily-item="task"
          >
            <span className="truncate">{t.project}</span>
            {t.overdue && <span className="font-medium text-danger">· 已逾期</span>}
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
        <Row
          key={a.id}
          href={a.href}
          title={a.title}
          trailing={<span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-4">{a.createdAt}</span>}
          data-daily-item="approval"
        >
          <Tag color="blue">{a.flow}</Tag>
          <span>发起人 {a.applicant}</span>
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
          lead={<span className="mt-1 block h-4 w-[3px] rounded-full" style={{ backgroundColor: e.color }} />}
          title={e.title}
          muted={e.state === "ended"}
          trailing={<span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-3">{e.time}</span>}
          data-daily-item="event"
        >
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
          <p className="px-2 pt-2 pb-1 text-[12px] text-ink-4">
            进行中的项目 <span className="font-mono tabular-nums text-ink-2">{projects.active}</span> 个 · 今日更新的任务
          </p>
          {projects.updates.slice(0, VISIBLE).map((u) => {
            const s = metaOf(TASK_STATUS, u.statusKey, u.status);
            return (
              <Row
                key={u.id}
                href={u.href}
                title={u.task}
                trailing={
                  <span className="flex shrink-0 items-center gap-2.5">
                    <Tag color={s.color}>{s.label}</Tag>
                    <span className="font-mono text-[12px] tabular-nums text-ink-4">{u.time}</span>
                  </span>
                }
                data-daily-item="project"
              >
                <span className="min-w-0 truncate">{u.project}</span>
                {u.assignee && <span>· {u.assignee}</span>}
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
          lead={!a.read ? <span className="mt-2 block size-[7px] rounded-full bg-[var(--dot-blue)]" title="未读" /> : undefined}
          title={
            <>
              {a.pinned && <Pin className="mr-1 inline size-3.5 -translate-y-px text-[var(--dot-amber)]" aria-label="置顶" />}
              {a.title}
            </>
          }
          strong={!a.read}
          trailing={<span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-4">{a.publishedAt}</span>}
          data-daily-item="announcement"
        >
          <Tag color={(CATEGORY_COLOR[a.category] ?? "gray") as TagColor}>{a.category}</Tag>
          {!a.read && <span className="font-medium text-ink">未读</span>}
        </Row>
      )),
    });

  return (
    <section className="mt-6 max-md:mt-4" data-daily-report={collapsed ? "collapsed" : "expanded"}>
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="size-4 shrink-0 text-ink" />
          <h2 className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink">今日速览</h2>
          <span className="text-[12.5px] text-ink-4 max-sm:hidden">· 仅展示本人权限范围内的数据</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="xs" variant="default" onClick={copy}>
            <Copy className="size-3" />
            复制日报
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setDailyReportCollapsed(!collapsed)}>
            <ChevronUp className={cn("size-3.5 transition-transform duration-[220ms]", collapsed && "rotate-180")} />
            {collapsed ? "展开明细" : "收起"}
          </Button>
        </div>
      </div>

      <div className="space-y-6">
        {/* 精简指标条：单层水平分隔，无厚重花哨横幅 */}
        {stats.length > 0 && (
          <div
            className={cn(
              "grid divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel-soft/55 sm:divide-y-0 sm:divide-x",
              stats.length === 1 ? "grid-cols-1" : "grid-cols-2",
              STAT_COLS[stats.length],
            )}
            data-daily-stats
          >
            {stats.map((s) => {
              const m = SECTIONS[s.key];
              const Icon = m.icon;
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => jump(s.key)}
                  aria-label={`${s.label} ${s.value}，查看明细`}
                  className="oa-row-hover min-w-0 px-4 py-3 text-left"
                >
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-3">
                    <Icon className="size-3.5 shrink-0 text-ink-4" />
                    {s.label}
                  </span>
                  <span className="mt-1.5 block font-mono text-[24px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-ink">
                    {s.value}
                  </span>
                  <span className="mt-1.5 flex min-h-[18px] min-w-0 flex-wrap items-center gap-2 text-[12px] text-ink-3">
                    {typeof s.hint === "string" ? <span className="min-w-0 truncate">{s.hint}</span> : s.hint}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className={cn("space-y-6", collapsed && "hidden")}>
          {canUseAi && <AiSummary ai={ai} />}
          <div className="grid grid-cols-1 gap-x-10 gap-y-8 min-[820px]:grid-cols-2" data-daily-sections>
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
                    "flex min-w-0 scroll-mt-20 flex-col rounded-[8px] transition-shadow duration-500",
                    wide && "min-[820px]:col-span-2",
                    flash === s.key && "ring-2 ring-ink/20",
                  )}
                >
                  <div className="flex items-center gap-2 border-b border-line pb-2.5">
                    <Icon className="size-4 shrink-0 text-ink-3" />
                    <span className="text-[14px] font-semibold tracking-[-0.01em] text-ink">{m.title}</span>
                    {s.count > 0 && (
                      <span className="rounded-full bg-sunken px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums text-ink-2">
                        {s.count}
                      </span>
                    )}
                    <Link
                      href={m.href}
                      className="group ml-auto flex shrink-0 items-center gap-0.5 text-[12.5px] text-ink-3 transition-colors duration-[70ms] hover:text-ink"
                    >
                      全部
                      <ArrowRight className="size-3.5 transition-transform duration-[175ms] group-hover:translate-x-0.5" />
                    </Link>
                  </div>
                  <div className="flex-1 divide-y divide-line">
                    {s.empty ? (
                      <div className="flex min-h-[116px] flex-col items-center justify-center gap-1.5 py-5 text-center" data-daily-empty={s.key}>
                        {s.key === "approvals" ? <ApprovalEmptyMark /> : <Icon className="size-5 stroke-[1.5] text-ink-4" />}
                        <span className="text-[13.5px] font-medium text-ink-2">{m.empty}</span>
                        <span className="text-[12px] text-ink-4">{m.emptyHint}</span>
                      </div>
                    ) : (
                      s.body
                    )}
                  </div>
                  {s.more > 0 && (
                    <Link href={m.href} className="mt-2 self-start text-[12.5px] font-medium text-ink-3 hover:text-ink">
                      还有 <span className="font-mono tabular-nums">{s.more}</span> 项，查看全部 →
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
  if (!agents?.length) return null;
  const generate = () => ai.start(ENDPOINT, { agentId });
  return (
    <div className="rounded-[10px] border border-line bg-panel-soft/75 px-4 py-3.5" data-daily-ai aria-live="polite">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
          <Sparkles className="size-3.5 text-ink" />
          AI 摘要与今日建议
        </span>
        {streaming && <span className="oa-shimmer-text text-[12.5px] font-medium">正在整理今日要点…</span>}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <AgentSelect agents={agents} value={agentId} onChange={setAgentId} disabled={streaming} />
          {streaming ? (
            <Button size="xs" variant="default" onClick={ai.stop}>
              <Square className="size-3 fill-current" />
              停止
            </Button>
          ) : ai.status === "idle" ? (
            <Button size="xs" variant="primary" onClick={generate}>
              <Sparkles className="size-3" />
              生成建议
            </Button>
          ) : (
            <Button size="xs" variant="default" onClick={generate}>
              <RefreshCw className="size-3" />
              重新生成
            </Button>
          )}
        </span>
      </div>
      <div className="mt-2 text-[14px] leading-relaxed text-ink-2">
        {ai.text.trim() ? (
          <SimpleMarkdown source={ai.text} streaming={streaming} compact className="[&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1" />
        ) : ai.status === "idle" ? (
          <p className="text-[13.5px] text-ink-3">基于今日待办任务、审批与日程，生成简洁的优先级执行建议。</p>
        ) : streaming ? (
          <p className="oa-shimmer-text text-[13.5px]">正在分析今日待办与节奏…</p>
        ) : null}
        {ai.status === "stopped" && <p className="mt-1 text-xs text-ink-3">已停止生成</p>}
        {ai.status === "error" && <p className="mt-1 text-xs text-danger">{ai.error}</p>}
      </div>
    </div>
  );
}

function Tag({ color, children, className }: { color: TagColor; children: ReactNode; className?: string }) {
  return (
    <Badge color={color} className={cn("text-[12px]", className)}>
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
  trailing,
  children,
  ...rest
}: {
  href: string;
  lead?: ReactNode;
  title: ReactNode;
  strong?: boolean;
  muted?: boolean;
  trailing?: ReactNode;
  children: ReactNode;
  "data-daily-item"?: string;
}) {
  return (
    <Link href={href} className="oa-row-hover group flex items-center gap-2.5 px-2 py-2.5" {...rest}>
      {lead && <span className="flex w-3 shrink-0 justify-center">{lead}</span>}
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[14px] leading-snug", muted ? "text-ink-3" : "text-ink", strong ? "font-semibold" : "font-medium")}>
          {title}
        </span>
        <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-3">{children}</span>
      </span>
      {trailing}
      <ArrowRight className="size-3.5 shrink-0 text-ink-4 opacity-0 transition-[opacity,transform] duration-[120ms] group-hover:translate-x-0.5 group-hover:opacity-100 max-md:hidden" />
    </Link>
  );
}
