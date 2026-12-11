"use client";

/**
 * Orca v4 AI 提供商用量右侧抽屉（仅 orca:admin 可见，曜石冷银克制风格）：
 * - 2px 精工细进度条（填充色 --ink-2、轨道 --line，阈值仅体现在 7px 圆点与数字）；
 * - 模型分组默认折叠可展开；跨机同账号合并展示并标注「N 台主机」；
 * - 未接入 / 无数据提供商折叠在底部；零邮箱、账号 ID、凭据信息。
 */
import { useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Server } from "lucide-react";
import type { OrcaUsageDTO } from "@/lib/orca/v3/dto";
import { fmtRelative } from "@/lib/orca/v3/ui-shared";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { OrcaDrawer } from "@/components/orca/workbench/orca-drawer";
import { ErrorRow, LoadingRow, Mono } from "@/components/orca/workbench/parts";

const WINDOW_LABELS: Record<"session" | "weekly" | "monthly", string> = {
  session: "5 小时窗口",
  weekly: "本周",
  monthly: "本月",
};

const UNAVAILABLE_REASONS: Record<"not_signed_in" | "error" | "no_data", string> = {
  not_signed_in: "未登录",
  error: "读取异常",
  no_data: "暂无数据",
};

function fmtClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtResetHint(iso: string | null): string | null {
  if (!iso) return null;
  const rel = fmtRelative(iso);
  if (!rel || rel === "—") return null;
  if (rel === "刚刚") return "即将重置";
  return rel.endsWith("后") ? `${rel}重置` : null;
}

function thresholdColor(pct: number): "gray" | "orange" | "red" {
  if (pct >= 90) return "red";
  if (pct >= 70) return "orange";
  return "gray";
}

function pctText(pct: number): string {
  return `${Math.round(pct)}%`;
}

function UsageBarRow({
  label,
  usedPercent,
  resetsAt,
}: {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}) {
  const clamped = Math.max(0, Math.min(100, usedPercent));
  const resetHint = fmtResetHint(resetsAt);
  const tone = thresholdColor(usedPercent);

  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)_44px] items-center gap-x-2.5 gap-y-0.5 py-1 text-[12.5px] sm:grid-cols-[88px_minmax(0,1fr)_44px_88px]">
      <span className="truncate text-ink-3">{label}</span>
      <div className="h-[2px] w-full overflow-hidden rounded-full bg-line">
        <div
          className="h-full rounded-full bg-ink-2 transition-[width] duration-[220ms]"
          style={{ width: `${clamped}%` }}
        />
      </div>
      <span className="inline-flex items-center justify-end gap-1 font-mono text-[12px] tabular-nums text-ink">
        {tone !== "gray" && <Dot color={tone} />}
        {pctText(usedPercent)}
      </span>
      <span className="col-span-3 text-right font-mono text-[11px] tabular-nums text-ink-4 sm:col-span-1">
        {resetHint ?? ""}
      </span>
    </div>
  );
}

function BucketsSection({
  buckets,
}: {
  buckets: OrcaUsageDTO["providers"][number]["accounts"][number]["buckets"];
}) {
  const [open, setOpen] = useState(false);
  if (buckets.length === 0) return null;

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="oa-row-hover inline-flex items-center gap-1 rounded-[5px] px-1 py-0.5 text-[12px] text-ink-3 hover:text-ink"
        data-orca-usage-buckets-toggle
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span>
          <Mono>{buckets.length}</Mono> 个模型分组
        </span>
      </button>
      {open && (
        <div className="mt-1 space-y-0.5 border-l border-line pl-3" data-orca-usage-buckets>
          {buckets.map((b) => (
            <UsageBarRow key={b.name} label={b.name} usedPercent={b.usedPercent} resetsAt={b.resetsAt} />
          ))}
        </div>
      )}
    </div>
  );
}

export function UsageDrawer({
  open,
  onClose,
  usage,
  loading,
  error,
  onRefresh,
}: {
  open: boolean;
  onClose: () => void;
  usage: OrcaUsageDTO | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const [showUnavailable, setShowUnavailable] = useState(false);

  const latestUpdateIso = (() => {
    if (!usage) return null;
    let latest = 0;
    let iso: string | null = null;
    for (const p of usage.providers) {
      for (const a of p.accounts) {
        if (!a.updatedAt) continue;
        const ts = new Date(a.updatedAt).getTime();
        if (ts > latest) {
          latest = ts;
          iso = a.updatedAt;
        }
      }
    }
    return iso ?? usage.generatedAt;
  })();

  return (
    <OrcaDrawer
      open={open}
      onClose={onClose}
      title="AI 提供商用量"
      width="min(520px, 100vw)"
    >
      <div className="space-y-4" data-orca-usage-drawer>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3 text-[12px] text-ink-3">
          <span>
            数据截至 <Mono className="text-ink-2">{fmtClock(latestUpdateIso)}</Mono> · 主机每 5 分钟上报
          </span>
          <Button size="xs" variant="ghost" onClick={onRefresh} disabled={loading}>
            <RefreshCw className={`size-3 ${loading ? "animate-spin" : ""}`} />
            刷新
          </Button>
        </div>

        {!usage && loading && <LoadingRow label="正在读取 AI 提供商用量…" />}
        {!usage && error && <ErrorRow error={error} onRetry={onRefresh} />}

        {usage && usage.providers.length === 0 && (
          <div className="py-8 text-center text-[13px] text-ink-4">
            暂无可展示的 AI 提供商用量数据（请确认在线主机 Bridge ≥ v3.4.0 且已登录提供商）。
          </div>
        )}

        {usage && usage.providers.length > 0 && (
          <div className="divide-y divide-line" data-orca-usage-providers>
            {usage.providers.map((p) => (
              <div key={p.provider} className="py-3.5 first:pt-0" data-orca-usage-provider={p.provider}>
                <div className="space-y-3">
                  {p.accounts.map((acct, idx) => {
                    const acctPeak = Math.max(
                      0,
                      ...acct.windows.map((w) => w.usedPercent),
                      ...acct.buckets.map((b) => b.usedPercent),
                    );
                    return (
                      <div key={acct.key} data-orca-usage-account={acct.key}>
                        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Dot color={thresholdColor(acctPeak)} />
                            <span className="text-[13.5px] font-semibold text-ink">
                              {p.label}
                              {p.accounts.length > 1 && (
                                <Mono className="ml-1 text-[11.5px] font-normal text-ink-4">#{idx + 1}</Mono>
                              )}
                            </span>
                            {acct.stale && (
                              <span
                                className="inline-flex items-center gap-1 text-[11.5px] text-[var(--dot-amber)]"
                                data-orca-usage-stale
                              >
                                <Dot color="orange" />
                                数据已过期
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-[11.5px] text-ink-4">
                            {acct.planType && <span className="text-ink-3">{acct.planType}</span>}
                            {acct.hosts.length > 1 && (
                              <span data-orca-usage-host-count>
                                <Mono>{acct.hosts.length}</Mono> 台主机
                              </span>
                            )}
                          </div>
                        </div>

                        {acct.hosts.length > 0 && (
                          <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5 pl-4" data-orca-usage-hosts>
                            {acct.hosts.map((host) => (
                              <span
                                key={host}
                                title={host}
                                className="inline-flex max-w-full items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11px] text-ink-3"
                                data-orca-usage-host={host}
                              >
                                <Server className="size-2.5 shrink-0 text-ink-4" />
                                <span className="truncate">{host}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="space-y-0.5 pl-4">
                          {acct.windows.map((w) => (
                            <UsageBarRow
                              key={w.kind}
                              label={WINDOW_LABELS[w.kind]}
                              usedPercent={w.usedPercent}
                              resetsAt={w.resetsAt}
                            />
                          ))}
                          <BucketsSection buckets={acct.buckets} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {usage && usage.unavailable.length > 0 && (
          <div className="border-t border-line pt-3" data-orca-usage-unavailable>
            <button
              type="button"
              onClick={() => setShowUnavailable((v) => !v)}
              className="oa-row-hover flex w-full items-center gap-1.5 rounded-[6px] px-1 py-1 text-left text-[12.5px] text-ink-3 hover:text-ink"
              data-orca-usage-unavailable-toggle
            >
              {showUnavailable ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>
                未接入或暂无数据 <Mono>{usage.unavailable.length}</Mono> 个
              </span>
            </button>
            {showUnavailable && (
              <div className="mt-2 divide-y divide-line rounded-[8px] border border-line">
                {usage.unavailable.map((u) => (
                  <div key={u.provider} className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px]">
                    <span className="text-ink-2">{u.label}</span>
                    <span className="text-ink-4">{UNAVAILABLE_REASONS[u.reason]}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </OrcaDrawer>
  );
}
