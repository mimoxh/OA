"use client";

import Link from "next/link";
import { ArrowRight, BotMessageSquare } from "lucide-react";
import { useAiPendingCount } from "./pending-count";

/** 手机工作台上的「AI 协作」一级入口（手机布局没有左侧导航）：实时显示待拍板数量 */
export function AiStudioMobileEntry({ href, ai }: { href: string; /** 有 ai:use；否则入口直接通往工作流 */ ai: boolean }) {
  const pending = useAiPendingCount(ai);
  return (
    <Link href={href} className="flex items-center gap-3 rounded-xl border border-line bg-canvas/40 p-3 active:bg-active" data-mobile-ai-studio>
      <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-active text-ink-2">
        <BotMessageSquare className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-ink">AI 协作</span>
        <span className="block truncate text-xs text-ink-3">{!ai ? "AI 工作流" : pending > 0 ? `${pending} 项待我拍板` : "待拍板、定时巡检、执行轨迹与信任策略"}</span>
      </span>
      {pending > 0 && (
        <span className="rounded-full oa-obsidian-badge px-2 py-0.5 text-xs font-medium" data-mobile-ai-pending>
          {pending > 99 ? "99+" : pending}
        </span>
      )}
      <ArrowRight className="size-4 text-ink-3" />
    </Link>
  );
}
