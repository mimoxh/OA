"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import Link from "next/link";
import { Loader2, RefreshCw } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { replyOrcaBotItemAction } from "@/app/(app)/orca/actions";
import type { TagColorName } from "@/lib/orca/v3/ui-shared";
import { navFromServerHref, useOrcaNav } from "./use-orca-nav";

export function Mono({ children, className, ...rest }: { children: ReactNode; className?: string } & Record<string, unknown>) {
  return <span className={cn("font-mono tabular-nums", className)} {...rest}>{children}</span>;
}

export function StateDot({ color, className }: { color: TagColorName; className?: string }) {
  return <Dot color={color as never} className={className} />;
}

/** 跨对象链接：/orca 内部深链走 pushState 导航（middle-click 仍是真实 href），外部路径用 next/link。 */
export function OrcaLink({ href, className, children, ...rest }: { href: string; className?: string; children: ReactNode } & Record<string, unknown>) {
  const { go } = useOrcaNav();
  const internal = navFromServerHref(href);
  if (internal) {
    return (
      <a
        href={href}
        className={className}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          go(internal);
        }}
        {...rest}
      >
        {children}
      </a>
    );
  }
  return (
    <Link href={href} className={className} {...rest}>
      {children}
    </Link>
  );
}

export function ErrorRow({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-[7px] border border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-3">
      <span className="min-w-0 truncate">加载失败：{error}</span>
      <Button size="xs" variant="ghost" onClick={onRetry}>
        <RefreshCw className="size-3" />
        重试
      </Button>
    </div>
  );
}

export function LoadingRow({ label = "正在加载…" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-[13px] text-ink-3">
      <Loader2 className="size-4 animate-spin" />
      {label}
    </div>
  );
}

export function Hairline() {
  return <div className="h-px w-full bg-line" />;
}

export function Chip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[11.5px] text-ink-2", className)}>
      {children}
    </span>
  );
}

export type NeedsYouQuestion = {
  id: string | null;
  text: string;
  options: { label: string; description: string | null; recommended: boolean }[];
};

/** 待拍板回复组件：overview 队列与 bot item 抽屉共用的唯一入口。 */
export function NeedsYouReply({
  botItem,
  onAnswered,
  onConflict,
}: {
  botItem: { botId: string; uid: string; number?: number | null; version: number; questions: NeedsYouQuestion[] };
  onAnswered?: () => void;
  onConflict?: () => void;
}) {
  const { run, pending } = useAction();
  const [freeText, setFreeText] = useState("");
  const [done, setDone] = useState(false);
  const [conflict, setConflict] = useState(false);

  if (done) {
    return (
      <div className="flex items-center gap-1.5 text-[12.5px] text-ink-2" data-orca-item-answered>
        <Dot color="green" />
        已回答，等待 Bot 继续
      </div>
    );
  }

  const submit = (optionLabel?: string) => {
    const answer = freeText.trim();
    if (!optionLabel && !answer) return;
    const itemNumber = botItem.number;
    if (!itemNumber) return;
    void run(() => replyOrcaBotItemAction({
      botId: botItem.botId,
      itemNumber,
      itemUid: botItem.uid,
      version: botItem.version,
      ...(optionLabel ? { decisionLabel: optionLabel } : {}),
      ...(answer ? { comment: answer } : {}),
    }), {
      refresh: false,
    }).then((r) => {
      if (r.ok) {
        setDone(true);
        onAnswered?.();
      } else if ((!r.ok && "code" in r && r.code === "version_conflict") || r.error.includes("已更新") || r.error.includes("刷新")) {
        setConflict(true);
        onConflict?.();
      }
    });
  };

  const questions = botItem.questions.length ? botItem.questions : [{ id: null, text: "需要你拍板", options: [] }];

  return (
    <div className="space-y-2.5" data-orca-needs-you-reply>
      {conflict && <div className="text-[12px] text-amber-600">该事项已更新，请刷新后重试</div>}
      {questions.map((q, qi) => (
        <div key={q.id ?? qi} className="space-y-2">
          {q.text && <div className="text-[13px] text-ink-2">{q.text}</div>}
          {q.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {[...q.options]
                .sort((a, b) => Number(b.recommended) - Number(a.recommended))
                .map((opt) => (
                  <Button key={opt.label} size="xs" variant={opt.recommended ? "primary" : "default"} loading={pending} onClick={() => submit(opt.label)}>
                    {opt.label}
                    {opt.recommended && <span className="ml-1 text-[10.5px] opacity-80">推荐</span>}
                  </Button>
                ))}
            </div>
          )}
        </div>
      ))}
      <div className="flex items-end gap-2">
        <Textarea
          rows={1}
          value={freeText}
          onChange={(e) => setFreeText(e.target.value)}
          placeholder="补充说明或直接文字回复…"
          className="min-h-[34px] flex-1 text-[12.5px]"
        />
        <Button size="xs" variant="primary" loading={pending} disabled={!freeText.trim()} onClick={() => submit()}>
          回复
        </Button>
      </div>
    </div>
  );
}

/** 区块标题（quiet）。 */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink">{children}</h2>
      {right}
    </div>
  );
}
