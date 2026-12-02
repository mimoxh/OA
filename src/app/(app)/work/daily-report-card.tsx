"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronUp, Copy, FileText, Loader2, RefreshCw, Settings, Sparkles, Square } from "lucide-react";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { useAiStream } from "@/components/ai/use-ai-stream";
import { AgentSelect, useAssistAgents } from "@/components/ai/agent-select";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

const ENDPOINT = "/api/ai/daily-report";

/** 工作台智能日报：按本人权限取数后由 AI 整理；没有 AI 权限或未配置助手时提供不经 AI 的基础版 */
export function DailyReportCard({ canUseAi }: { canUseAi: boolean }) {
  const ai = useAiStream();
  const { agents, agentId, setAgentId } = useAssistAgents();
  const [open, setOpen] = useState(false);
  const streaming = ai.status === "streaming";
  const content = ai.text.trim() ? ai.text : ai.status === "error" && ai.fallback ? ai.fallback : "";

  const generate = (basic = false) => {
    setOpen(true);
    ai.start(ENDPOINT, basic ? { basic: true } : { agentId });
  };
  const fallbackNotice =
    ai.status === "error" && ai.fallback ? (
      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-sidebar px-3 py-2 text-xs text-ink-2">
        <span className="min-w-0 flex-1">{ai.error} 以下是不经 AI 整理的基础版日报。</span>
        {ai.code === "no_agent" && (
          <Link href="/settings/ai" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline">
            <Settings className="size-3" />
            前往 AI 设置
          </Link>
        )}
      </div>
    ) : null;

  return (
    <section className="mt-8 rounded-xl border border-line bg-white max-md:mt-5" data-daily-report>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          <Sparkles className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ink">智能日报</div>
          <div className="text-xs text-ink-3 sm:truncate">
            {canUseAi ? "汇总你今天的任务、审批、日程、项目动态和公告，只包含你有权查看的数据" : "你没有使用 AI 助手的权限，可以生成不经 AI 的基础版日报"}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 max-sm:w-full max-sm:justify-end">
          {canUseAi && <AgentSelect agents={agents} value={agentId} onChange={setAgentId} disabled={streaming} />}
          {streaming ? (
            <Btn onClick={ai.stop} icon={<Square className="size-3 fill-current" />}>
              停止
            </Btn>
          ) : content ? (
            <>
              <Btn onClick={() => copyWithToast(content, "日报已复制")} icon={<Copy className="size-3.5" />}>
                复制
              </Btn>
              <Btn onClick={() => generate(!canUseAi)} icon={<RefreshCw className="size-3.5" />}>
                重新生成
              </Btn>
              <Btn onClick={() => setOpen(!open)} icon={<ChevronUp className={cn("size-3.5 transition-transform", !open && "rotate-180")} />}>
                {open ? "收起" : "展开"}
              </Btn>
            </>
          ) : canUseAi ? (
            <Btn primary onClick={() => generate()} icon={<Sparkles className="size-3.5" />}>
              生成日报
            </Btn>
          ) : (
            <Btn primary onClick={() => generate(true)} icon={<FileText className="size-3.5" />}>
              生成基础版
            </Btn>
          )}
        </div>
      </div>
      {open && ai.status !== "idle" && (
        <div className="max-h-[520px] overflow-y-auto border-t border-line px-4 py-3 max-md:max-h-[60vh]" aria-live="polite">
          {fallbackNotice}
          {content ? (
            <>
              <SimpleMarkdown source={content} className="break-words text-[14px] leading-6 [&_[role=heading]]:mt-3 [&_[role=heading]]:text-base" />
              {ai.status === "stopped" && <p className="mt-2 text-xs text-ink-3">已停止生成</p>}
              {ai.status === "error" && !ai.fallback && <p className="mt-2 text-xs text-danger">{ai.error}</p>}
            </>
          ) : ai.status === "error" ? (
            <p className="text-[13px] text-danger">{ai.error}</p>
          ) : ai.status === "stopped" ? (
            <p className="text-[13px] text-ink-3">已停止生成</p>
          ) : (
            <span className="flex items-center gap-1.5 text-[13px] text-ink-3">
              <Loader2 className="size-3.5 animate-spin" />
              正在汇总今天的数据…
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function Btn({ onClick, icon, children, primary }: { onClick: () => void; icon?: ReactNode; children: ReactNode; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1 rounded-md px-3 text-[13px] pointer-coarse:h-9",
        primary ? "bg-accent font-medium text-white hover:bg-accent-hover" : "border border-line-strong text-ink hover:bg-hover",
      )}
    >
      {icon}
      {children}
    </button>
  );
}
