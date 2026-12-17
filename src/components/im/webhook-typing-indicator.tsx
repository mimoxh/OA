"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Clock, X } from "lucide-react";
import { botSettingsHref } from "@/lib/bots/settings-shared";
import { Avatar } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { formatElapsedDuration, TIMEOUT_NOTICE_TEXT } from "@/lib/bots/status-shared";
import { dismissBotStatus, displayName, useBotStatuses, useRemarks, type ClientBotStatus } from "./store";

function elapsedSecondsOf(startedAt: string, nowMs: number): number {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, Math.floor((nowMs - start) / 1000));
}

function StatusRow({
  status,
  meId,
  botLabel,
  nowMs,
  inThread,
}: {
  status: ClientBotStatus;
  meId: string;
  botLabel: string;
  nowMs: number;
  inThread: boolean;
}) {
  const isFailed = status.state === "failed";
  const isTimedOut = Boolean(status.timedOut);
  const elapsed = elapsedSecondsOf(status.startedAt, nowMs);

  return (
    <div
      data-webhook-bot-status={isTimedOut ? "timeout" : status.state}
      data-bot-id={status.botUserId}
      className={cn(
        "flex justify-start px-4 pt-2.5 animate-[fade-in_150ms_ease-out]",
        inThread && "px-3 pt-2",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 max-w-full gap-2 max-md:max-w-[92%]",
          !inThread && "md:max-w-[calc(75%+2.5rem)]",
        )}
      >
        <div className="w-8 shrink-0 pt-0.5">
          <Avatar name={botLabel} color={status.botAvatar} size={32} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-0.5 truncate px-0.5 text-xs text-ink-3" data-bot-status-name>
            {botLabel}
          </div>

          {isFailed ? (
            <div
              role="status"
              className="flex min-w-0 max-w-full items-start gap-2 rounded-xl rounded-tl-sm border border-red-200/80 bg-tag-red/55 px-3 py-2 text-[13px] leading-snug text-tag-red-ink shadow-card"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
              <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                <span>
                  未能送达机器人（{status.errorText || "投递失败"}），请检查机器人服务是否在线
                </span>
                {status.botOwnerId === meId && (
                  <Link
                    href={botSettingsHref({ kind: "webhook", bot: status.botUserId, tab: "logs" })}
                    className="ml-1.5 inline-flex items-center font-medium text-danger underline underline-offset-2 hover:opacity-80"
                  >
                    查看投递日志
                  </Link>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismissBotStatus(status.conversationId, status.botUserId, status.threadRootId)}
                aria-label="关闭投递失败提示"
                title="关闭"
                className="-mr-1 -mt-0.5 shrink-0 rounded p-1 text-tag-red-ink/70 transition-colors hover:bg-red-200/50 hover:text-tag-red-ink"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : isTimedOut ? (
            <div
              role="status"
              className="flex min-w-0 max-w-full items-start gap-2 rounded-xl rounded-tl-sm border border-amber-200/80 bg-amber-50/75 px-3 py-2 text-[13px] leading-snug text-amber-900 shadow-card"
            >
              <Clock className="mt-0.5 size-4 shrink-0 text-amber-600" />
              <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{TIMEOUT_NOTICE_TEXT}</div>
              <button
                type="button"
                onClick={() => dismissBotStatus(status.conversationId, status.botUserId, status.threadRootId)}
                aria-label="关闭超时提示"
                title="关闭"
                className="-mr-1 -mt-0.5 shrink-0 rounded p-1 text-amber-800/70 transition-colors hover:bg-amber-200/50 hover:text-amber-950"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : (
            <div
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-[11px] rounded-tl-[4px] border border-line bg-white px-3.5 py-2 text-[13.5px] leading-snug text-ink shadow-card"
            >
              <span className="inline-flex shrink-0 items-center gap-1" aria-hidden="true">
                <span className="size-1.5 rounded-full bg-[var(--glow-1)] animate-[bot-dot-pulse_1.4s_ease-in-out_infinite] [animation-delay:0ms]" />
                <span className="size-1.5 rounded-full bg-[var(--glow-2)] animate-[bot-dot-pulse_1.4s_ease-in-out_infinite] [animation-delay:180ms]" />
                <span className="size-1.5 rounded-full bg-[var(--glow-3)] animate-[bot-dot-pulse_1.4s_ease-in-out_infinite] [animation-delay:360ms]" />
              </span>
              <span className="oa-shimmer-text min-w-0 flex-1 break-words font-medium [overflow-wrap:anywhere]" data-bot-status-text>
                {status.statusText}
              </span>
              <span
                data-bot-elapsed
                className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums text-ink-3"
              >
                {formatElapsedDuration(elapsed)}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Webhook 机器人消息流内联状态气泡（用于主消息流底部与话题抽屉底部）：
 * - dispatching / working：展示机器人头像、名称、三点呼吸动画、阶段文案与连续计时秒数徽章；
 * - timeout：TTL 超期收敛为温和超时提示 + 关闭按钮；
 * - failed：出站投递失败时展示非阻塞错误提示条 + 关闭按钮，仅对机器人所有者展示投递日志入口。
 */
export function WebhookBotTypingIndicator({
  conversationId,
  threadRootId = null,
  meId,
  inThread = false,
}: {
  conversationId: string;
  threadRootId?: string | null;
  meId: string;
  inThread?: boolean;
}) {
  const statuses = useBotStatuses(conversationId, threadRootId);
  const remarks = useRemarks();
  const hasRunning = statuses.some((s) => !s.timedOut && s.state !== "failed");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasRunning) return;
    const sync = () => setNowMs(Date.now());
    const init = requestAnimationFrame(sync);
    const timer = setInterval(sync, 1000);
    return () => {
      cancelAnimationFrame(init);
      clearInterval(timer);
    };
  }, [hasRunning]);

  if (!statuses.length) return null;

  return (
    <div data-webhook-typing-list className="flex flex-col">
      {statuses.map((s) => (
        <StatusRow
          key={`${s.conversationId}:${s.threadRootId ?? ""}:${s.botUserId}`}
          status={s}
          meId={meId}
          botLabel={displayName(remarks, s.botUserId, s.botName)}
          nowMs={nowMs}
          inThread={inThread}
        />
      ))}
    </div>
  );
}
