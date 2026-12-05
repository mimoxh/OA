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

const TIER_CLS = { L1: "bg-tag-green text-tag-green-ink", L2: "bg-tag-blue text-tag-blue-ink", L3: "bg-tag-red text-tag-red-ink" } as const;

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
    <li className="flex min-w-0 flex-col gap-2 py-2.5 @2xl:flex-row @2xl:items-center" data-trust-action={a.name} data-trust-tier={a.tier} data-trust-enabled={a.autoApprove ? "1" : "0"}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span aria-hidden>{a.emoji}</span>
          <span className="min-w-0 break-words text-sm font-medium text-ink">{a.label}</span>
          <span className={cn("shrink-0 rounded px-1.5 py-px text-[11px]", TIER_CLS[a.tier])} data-trust-tier-label>
            {a.risk === "dynamic" ? `动态 · ${TRUST_TIER_META[a.tier].label}` : TRUST_TIER_META[a.tier].label}
          </span>
          {a.recentAuto > 0 && <span className="shrink-0 text-[11px] text-ink-3">近 24 小时自动执行 {a.recentAuto} 次</span>}
        </div>
        <div className="mt-0.5 break-words text-xs leading-relaxed text-ink-3">{a.riskHint ?? a.description}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {a.locked ? (
          <span className="inline-flex items-center gap-1 rounded-md bg-tag-red px-2 py-1 text-xs font-medium text-tag-red-ink" data-trust-locked>
            <Lock className="size-3.5" />🔒 永久强确认门禁
          </span>
        ) : a.trustable ? (
          <>
            {a.autoApprove && (
              <label className="flex items-center gap-1 text-xs text-ink-2">
                每分钟最多
                <Input
                  type="number"
                  min={TRUST_MIN_PER_MINUTE}
                  max={TRUST_MAX_PER_MINUTE}
                  value={rate}
                  onChange={(e) => setRate(e.target.value)}
                  onBlur={commitRate}
                  onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                  className="h-7 w-16 px-1.5 text-center text-xs"
                  aria-label={`${a.label}每分钟自动执行上限`}
                  data-trust-rate
                />
                次
              </label>
            )}
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <Switch checked={a.autoApprove} disabled={pending} onChange={(v) => void save(v)} label={`${a.label}免确认`} />
              <span data-trust-switch-label>{a.autoApprove ? "免确认直执" : "待拍板（默认）"}</span>
            </label>
          </>
        ) : (
          <span className="rounded-md bg-tag-green px-2 py-1 text-xs text-tag-green-ink">默认直接执行 · 10 分钟可撤销</span>
        )}
      </div>
    </li>
  );
}

/** 个人信任策略：按 7 大业务模块列出本人有权使用的 AI 写动作；L2 可开启交互态免确认（每分钟限流），L3 永久锁定强确认 */
export function TrustPanel({ view }: { view: TrustSettingsView }) {
  const { run } = useAction();
  return (
    <div className="@container min-w-0 space-y-4" data-studio-trust>
      <div className="rounded-lg border border-line bg-white p-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2">
            <ShieldCheck className="mt-0.5 size-5 shrink-0 text-accent" />
            <div className="min-w-0 text-xs leading-relaxed text-ink-2">
              <div className="text-sm font-medium text-ink">只在你本人发起的交互会话中生效</div>
              <div>IM 对话、AI Studio 侧栏与本人会话态 Hermes MCP 触发已开启的 L2 动作时，先按你的当前权限与数据范围二次校验，再免确认直接执行并发「⚡ 已按个人信任策略自动执行」回执（支持撤销的 10 分钟内可撤销）。</div>
              <div>定时巡检等后台无人值守任务一律只生成待拍板卡；超过每分钟上限自动退回待确认卡；信任策略绝不放大你原有的权限与数据范围。</div>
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
        <div className="mt-2.5 flex min-w-0 flex-wrap gap-1.5">
          {(["L1", "L2", "L3"] as const).map((t) => (
            <span key={t} className={cn("rounded px-1.5 py-0.5 text-[11px]", TIER_CLS[t])} title={TRUST_TIER_META[t].hint}>
              {TRUST_TIER_META[t].label}：{TRUST_TIER_META[t].hint}
            </span>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 items-start gap-3 @5xl:grid-cols-2">
        {view.groups.map((g) => (
          <section key={g.key} className="min-w-0 rounded-lg border border-line bg-white px-3 py-1" data-trust-group={g.key}>
            <h3 className="flex items-center gap-1.5 border-b border-line py-2 text-sm font-semibold text-ink">
              <span aria-hidden>{g.emoji}</span>
              {g.label}
              <span className="text-xs font-normal text-ink-3">{g.actions.length} 个写动作</span>
            </h3>
            <ul className="divide-y divide-line">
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
