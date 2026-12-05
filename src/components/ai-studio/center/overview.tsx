import Link from "next/link";
import type { StudioOverview } from "@/lib/ai/studio/center";

const ITEMS: { key: keyof StudioOverview; label: string; hint: string; emoji: string; href: string }[] = [
  { key: "pending", label: "待我拍板", hint: "单步卡 + 复合计划卡", emoji: "📥", href: "/studio" },
  { key: "executedToday", label: "今日已执行", hint: "AI 动作（含直执与确认）", emoji: "✅", href: "/studio?tab=activity&status=executed" },
  { key: "undoable", label: "可一键撤销", hint: "10 分钟撤销窗口内", emoji: "↩️", href: "/studio?tab=activity" },
  { key: "trusted", label: "已开启免确认", hint: "个人 L2 信任策略", emoji: "⚡", href: "/studio?tab=trust" },
  { key: "inspections", label: "启用中的巡检", hint: "定时巡检 / 提醒", emoji: "⏰", href: "/studio?tab=agents" },
];

/** 概览：五个数字（宽屏一行，手机两列） */
export function StudioOverviewCards({ overview }: { overview: StudioOverview }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" data-studio-overview>
      {ITEMS.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          className="flex min-w-0 flex-col rounded-lg border border-line bg-white px-3 py-2.5 transition-colors hover:bg-sidebar"
          data-studio-stat={i.key}
        >
          <span className="flex min-w-0 items-center gap-1 text-[12px] text-ink-2">
            <span aria-hidden>{i.emoji}</span>
            <span className="truncate">{i.label}</span>
          </span>
          <span className="mt-1 text-xl font-semibold tabular-nums text-ink">{overview[i.key]}</span>
          <span className="truncate text-[11px] text-ink-3">{i.hint}</span>
        </Link>
      ))}
    </div>
  );
}
