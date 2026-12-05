"use client";

import { Sparkles } from "lucide-react";
import { playbookByKey, type StudioPlaybook } from "@/lib/ai/studio/playbooks";
import { cn } from "@/lib/utils";
import { openAiStudio } from "./studio-provider";

/**
 * 高频协作场景模板卡片：「AI 协作中心」首页（点击后打开 AI Studio 侧栏并发送结构化引导提示词）与侧栏空状态 / 模板面板（直接发送）共用。
 * keys 为服务端按当前用户权限筛出的模板。
 */
export function PlaybookGrid({ keys, compact = false, onPick, disabled = false }: { keys: readonly string[]; compact?: boolean; onPick?: (p: StudioPlaybook) => void; disabled?: boolean }) {
  const list = keys.map(playbookByKey).filter((p): p is StudioPlaybook => !!p);
  if (!list.length) return null;
  const pick = (p: StudioPlaybook) => (onPick ? onPick(p) : openAiStudio({ action: "run", prompt: p.prompt }));
  return (
    <div className={cn("grid min-w-0 gap-2", compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3")} data-studio-playbooks>
      {list.map((p) => (
        <button
          key={p.key}
          type="button"
          disabled={disabled}
          onClick={() => pick(p)}
          title={p.prompt}
          className={cn(
            "group flex min-w-0 items-start gap-2 rounded-lg border border-line bg-white text-left transition-colors hover:border-accent/40 hover:bg-accent-soft disabled:opacity-50",
            compact ? "px-2.5 py-2" : "px-3 py-2.5",
          )}
          data-studio-playbook={p.key}
        >
          <span className={cn("shrink-0", compact ? "text-base" : "text-lg")} aria-hidden>
            {p.emoji}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1 text-[13px] font-medium text-ink">
              <span className="min-w-0 break-words">{p.title}</span>
              <Sparkles className="size-3 shrink-0 text-accent opacity-0 transition-opacity group-hover:opacity-100" />
            </span>
            <span className={cn("block break-words text-xs leading-relaxed text-ink-3", compact && "line-clamp-2")}>{p.description}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** 「AI 协作中心」首页的场景模板区 */
export function StudioPlaybooksSection({ keys }: { keys: readonly string[] }) {
  if (!keys.length) return null;
  return (
    <section className="mt-5 min-w-0" data-studio-playbook-section>
      <div className="mb-2 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h2 className="text-sm font-semibold text-ink">⚡ 高频协作场景模板</h2>
        <span className="min-w-0 break-words text-xs text-ink-3">一键交给 AI Studio：读取数据后生成多步复合计划卡，由你勾选批准后才执行</span>
      </div>
      <PlaybookGrid keys={keys} />
    </section>
  );
}
