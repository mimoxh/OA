import Link from "next/link";
import { CheckCircle2, Clock, Inbox, RotateCcw, Zap, type LucideIcon } from "lucide-react";
import type { StudioOverview } from "@/lib/ai/studio/center";

const ITEMS: { key: keyof StudioOverview; label: string; hint: string; icon: LucideIcon; href: string }[] = [
  { key: "pending", label: "待我拍板", hint: "单步卡 + 复合计划卡", icon: Inbox, href: "/studio" },
  { key: "executedToday", label: "今日已执行", hint: "AI 动作（含直执与确认）", icon: CheckCircle2, href: "/studio?tab=activity&status=executed" },
  { key: "undoable", label: "可一键撤销", hint: "10 分钟撤销窗口内", icon: RotateCcw, href: "/studio?tab=activity" },
  { key: "trusted", label: "已开启免确认", hint: "个人 L2 信任策略", icon: Zap, href: "/studio?tab=trust" },
  { key: "inspections", label: "启用中的巡检", hint: "定时巡检 / 提醒", icon: Clock, href: "/studio?tab=agents" },
];

/** 概览：单层精简指标条（去盒化水平分隔，等宽数字） */
export function StudioOverviewCards({ overview }: { overview: StudioOverview }) {
  return (
    <div
      className="grid grid-cols-2 divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel-soft/55 sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:grid-cols-5"
      data-studio-overview
    >
      {ITEMS.map((i) => {
        const Icon = i.icon;
        return (
          <Link
            key={i.key}
            href={i.href}
            className="oa-row-hover flex min-w-0 flex-col px-4 py-3"
            data-studio-stat={i.key}
          >
            <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink-3">
              <Icon className="size-3.5 shrink-0 text-ink-4" aria-hidden />
              <span className="truncate">{i.label}</span>
            </span>
            <span className="mt-1.5 font-mono text-[22px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-ink">
              {overview[i.key]}
            </span>
            <span className="mt-1.5 truncate text-[11.5px] text-ink-4">{i.hint}</span>
          </Link>
        );
      })}
    </div>
  );
}
