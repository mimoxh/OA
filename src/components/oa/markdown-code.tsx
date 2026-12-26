"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { copyText, showCopyFallback } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/**
 * Markdown 围栏代码块：顶栏显示语言标识，右上角一键复制（复制 → 已复制），代码区单独横向滚动不撑破气泡。
 * 底色与描边用半透明墨色，收到的白色气泡和自己发出的浅蓝气泡里都清晰。
 */
export function MarkdownCodeBlock({ code, lang, className }: { code: string; lang: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    if (!(await copyText(code))) {
      toast.error("当前连接不允许写入剪贴板，请手动选择代码复制");
      showCopyFallback(code, "代码");
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className={cn("max-w-full overflow-hidden rounded-[8px] border border-ink/10 bg-ink/[0.04]", className)} data-md-code={lang || "text"}>
      <div className="flex h-7 items-center justify-between gap-2 border-b border-line bg-panel-soft/80 pr-1.5 pl-3 text-[11px] text-ink-3">
        <span className="min-w-0 truncate font-mono uppercase tracking-wider">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className={cn("flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 transition-colors duration-instant hover:bg-hover hover:text-ink", copied && "text-[var(--dot-teal)]")}
          aria-label={copied ? "已复制代码" : "复制代码"}
          data-md-code-copy
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre text-ink">
        <code>{code}</code>
      </pre>
    </div>
  );
}
