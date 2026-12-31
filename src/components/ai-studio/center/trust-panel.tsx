"use client";

import { useState } from "react";
import { Lock, ShieldCheck } from "lucide-react";
import type { TrustActionView, TrustSettingsView } from "@/lib/ai/actions/trust";
import { TRUST_MAX_PER_MINUTE, TRUST_MIN_PER_MINUTE, TRUST_TIER_META } from "@/lib/ai/actions/trust-shared";
import { ConfirmButton } from "@/components/ui/common";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/oa/switch";
import { useAction } from "@/components/ui/use-action";
import { resetTrustPoliciesAction, setTrustPolicyAction } from "@/app/(app)/studio/actions";
import { cn } from "@/lib/utils";

const TIER_DOT = { L1: "bg-[var(--dot-teal)]", L2: "bg-[var(--dot-blue)]", L3: "bg-[var(--dot-red)]" } as const;

function TrustRow({ a }: { a: TrustActionView }) {
  const { run, pending } = useAction();
  const [rate, setRate] = useState(String(a.maxPerMinute));
  const save = (autoApprove: boolean, maxPerMinute?: number) =>
    run(() => setTrustPolicyAction({ actionName: a.name, autoApprove, maxPerMinute: maxPerMinute ?? null }), {
      success: autoApprove ? `已开启「${a.label}」免确认（每分钟最多 ${maxPerMinute ?? a.maxPerMinute} 次）` : `「${a.label}」已恢复为待确认`,
    });
  const commitRate = () => {
    const n = Math.round(Number(rate));
    if (!Number.isFinite(n) || n < TRUST_MIN_PER_MINUTE || n > TRUST_MAX_PER_MINUTE) {
      setRate(String(a.maxPerMinute));
      return;
    }
    if (n !== a.maxPerMinute) void save(a.autoApprove, n);
  };
  return (
    <li className="oa-row-hover flex min-w-0 flex-col gap-2.5 px-2 py-3 @2xl:flex-row @2xl:items-center" data-trust-action={a.name} data-trust-tier={a.tier} data-trust-enabled={a.autoApprove ? "1" : "0"}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words text-[14px] font-medium text-ink">{a.label}</span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-2" data-trust-tier-label>
            <span className={cn("size-[7px] rounded-full", TIER_DOT[a.tier])} aria-hidden />
            {a.risk === "dynamic" ? `动态 · ${TRUST_TIER_META[a.tier].label}` : TRUST_TIER_META[a.tier].label}
          </span>
          {a.recentAuto > 0 && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">
              近 24 小时自动执行 {a.recentAuto} 次
            </span>
          )}
        </div>
        <div className="mt-0.5 break-words text-[12.5px] leading-relaxed text-ink-3">{a.riskHint ?? a.description}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
        {a.locked ? (
          <span className="inline-flex items-center gap-1.5 rounded-[6px] border border-line bg-hover px-2.5 py-1 text-xs font-medium text-risk-ink" data-trust-locked>
            <Lock className="size-3.5" />
            永久强确认门禁
          </span>
        ) : a.trustable ? (
          <>
            {a.autoApprove && (
              <label className="flex items-center gap-1.5 text-xs text-ink-3">
                每分钟最多
                <Input
                  type="number"
                  min={TRUST_MIN_PER_MINUTE}
                  max={TRUST_MAX_PER_MINUTE}
                  value={rate}
                  onChange={(e) => setRate(e.target.value)}
                  onBlur={commitRate}
                  onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                  className="h-7 w-16 px-1.5 text-center font-mono text-xs tabular-nums"
                  aria-label={`${a.label}每分钟自动执行上限`}
                  data-trust-rate
                />
                次
              </label>
            )}
            <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-2">
              <Switch checked={a.autoApprove} disabled={pending} onChange={(v) => void save(v)} label={`${a.label}免确认`} />
              <span data-trust-switch-label className="w-[74px] text-ink-2">{a.autoApprove ? "免确认直执" : "待拍板"}</span>
            </label>
          </>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
            <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-[var(--dot-teal)]" aria-hidden />
            默认直执 · 10 分钟可撤销
          </span>
        )}
      </div>
    </li>
  );
}

/** 个人信任策略：按业务模块列出本人有权使用的 AI 写动作；L2 可开启交互态免确认（每分钟限流），L3 永久锁定强确认 */
export function TrustPanel({ view }: { view: TrustSettingsView }) {
  const { run } = useAction();
  return (
    <div className="@container min-w-0 space-y-5" data-studio-trust>
      <div className="rounded-[10px] border border-line bg-hover p-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <ShieldCheck className="mt-0.5 size-5 shrink-0 text-ink" />
            <div className="min-w-0 space-y-0.5 text-[12.5px] leading-relaxed text-ink-3">
              <div className="text-[14px] font-semibold text-ink">只在你本人发起的交互会话中生效</div>
              <div>IM 对话、AI Studio 侧栏与本人会话态 Hermes MCP 触发已开启的 L2 动作时，先按你的当前权限与数据范围二次校验，再免确认直接执行（支持撤销的 10 分钟内可撤销）。经 Hermes MCP 新建或修改工作流不适用，仍待你拍板。</div>
              <div>定时巡检一律只生成待拍板卡。工作流不使用信任策略：定时或事件触发时自动执行可撤销的 L1 动作（有频率上限，多次被撤销或失败会暂停），L2 与 L3 仍待你拍板。</div>
              <div>超过每分钟上限自动退回待确认卡；信任策略绝不放大你原有的权限与数据范围。</div>
            </div>
          </div>
          <ConfirmButton
            size="sm"
            disabled={!view.enabledCount}
            title="全部恢复默认待确认"
            description={`将关闭你已开启的 ${view.enabledCount} 个免确认动作，之后这些 L2 动作重新生成待确认卡。`}
            confirmText="恢复默认"
            onConfirm={() => run(() => resetTrustPoliciesAction(), { success: "已全部恢复默认待确认" })}
            data-trust-reset
          >
            全部恢复默认待确认{view.enabledCount ? `（${view.enabledCount}）` : ""}
          </ConfirmButton>
        </div>
        <div className="mt-3 flex min-w-0 flex-wrap gap-x-5 gap-y-1.5 border-t border-line pt-2.5">
          {(["L1", "L2", "L3"] as const).map((t) => (
            <span key={t} className="inline-flex items-center gap-1.5 text-[12px] text-ink-2" title={TRUST_TIER_META[t].hint}>
              <span className={cn("size-[7px] rounded-full", TIER_DOT[t])} aria-hidden />
              <span className="font-medium text-ink">{TRUST_TIER_META[t].label}</span>
              <span className="text-ink-3">{TRUST_TIER_META[t].hint}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 items-start gap-5 @5xl:grid-cols-2">
        {view.groups.map((g) => (
          <section key={g.key} className="min-w-0" data-trust-group={g.key}>
            <h3 className="flex items-center gap-2 border-b border-line pb-2 text-[14px] font-semibold text-ink">
              <span>{g.label}</span>
              <span className="font-mono text-[12px] font-normal tabular-nums text-ink-4">{g.actions.length} 项</span>
            </h3>
            <ul className="divide-y divide-line border-b border-line">
              {g.actions.map((a) => (
                <TrustRow key={`${a.name}:${a.autoApprove}:${a.maxPerMinute}`} a={a} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
