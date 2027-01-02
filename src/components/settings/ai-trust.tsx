"use client";

import { useState } from "react";
import { resetTrustPoliciesAction, setTrustPolicyAction } from "@/app/(app)/settings/ai/trust-actions";
import { Switch } from "@/components/oa/switch";
import { Dot } from "@/components/ui/badge";
import { ConfirmButton } from "@/components/ui/common";
import { Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { TrustActionView, TrustSettingsView } from "@/lib/ai/actions/trust";
import { TRUST_MAX_PER_MINUTE, TRUST_MIN_PER_MINUTE, type TrustLayer } from "@/lib/ai/actions/trust-shared";

const LAYERS: { key: TrustLayer; order: string; title: string; hint: string; color: "red" | "orange" | "green" }[] = [
  { key: "red", order: "第一层", title: "红线，永远强确认", hint: "勾选核对后才能执行，没有开关可以跳过。", color: "red" },
  { key: "others", order: "第二层", title: "涉及他人，需要你确认", hint: "由你本人确认，不需要再找人审批。下面这些操作总会影响别人；改同事的任务、团队空间的文档、有其他参会人的日程、有其他成员的流程草稿也算。", color: "orange" },
  { key: "own", order: "第三层", title: "只影响你，直接执行", hint: "只动你自己的内容时直接执行，或者可以开启免确认。执行后有回执，10 分钟内可以撤销。", color: "green" },
];

/** 为什么需要确认：常见情况与判断依据 */
const EXAMPLES: { what: string; result: string; color: "red" | "orange" | "green"; why: string }[] = [
  { what: "改我自己的任务", result: "直接执行", color: "green", why: "任务只有你一人参与，10 分钟内可以撤销。" },
  { what: "改同事的任务", result: "需要你确认", color: "orange", why: "任务的负责人、创建人或协作人里有别人。开启免确认也不会跳过。" },
  { what: "给我的客户记跟进", result: "默认要确认，可以开启免确认", color: "green", why: "客户由你负责，属于你独占的内容；换成同事负责的客户就每次都要确认。" },
  { what: "发消息到群聊", result: "默认要确认，可以开启免确认", color: "orange", why: "消息会发给别人，本来每次都要确认。发消息是唯一可以免确认的例外。" },
  { what: "登记回款、同意审批", result: "勾选核对后才能执行", color: "red", why: "涉及资金或正式决定，属于红线。" },
];

function LayerColumn({ layer, view }: { layer: (typeof LAYERS)[number]; view: TrustSettingsView }) {
  const groups = view.groups.map((g) => ({ ...g, labels: g.actions.filter((a) => a.layer === layer.key).map((a) => a.label) })).filter((g) => g.labels.length);
  return (
    <section className="min-w-0 py-5 max-lg:border-b max-lg:border-line max-lg:last:border-b-0 lg:border-r lg:border-line lg:px-6 lg:first:pl-0 lg:last:border-r-0 lg:last:pr-0" data-trust-layer={layer.key}>
      <div className="flex items-center gap-2 text-[13px] text-ink-2">
        <Dot color={layer.color} />
        {layer.order}
      </div>
      <h3 className="mt-1.5 text-[15px] font-semibold text-ink">{layer.title}</h3>
      <p className="mt-1 text-[13px] leading-relaxed text-ink-3">{layer.hint}</p>
      <dl className="mt-3 space-y-1.5 text-[13px]">
        {groups.map((g) => (
          <div key={g.key} className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-2">
            <dt className="text-ink-3">{g.label}</dt>
            <dd className="min-w-0 break-words text-ink">{g.labels.join("、")}</dd>
          </div>
        ))}
        {!groups.length && <div className="text-ink-3">你的权限里没有这类操作。</div>}
      </dl>
    </section>
  );
}

function TrustRow({ a }: { a: TrustActionView }) {
  const { run, pending } = useAction();
  const [rate, setRate] = useState(String(a.maxPerMinute));
  const save = (autoApprove: boolean, maxPerMinute?: number) =>
    run(() => setTrustPolicyAction({ actionName: a.name, autoApprove, maxPerMinute: maxPerMinute ?? null }), {
      success: autoApprove ? `「${a.label}」已免确认，每分钟最多 ${maxPerMinute ?? a.maxPerMinute} 次` : `「${a.label}」已改回每次确认`,
    });
  const commitRate = () => {
    const n = Math.round(Number(rate));
    if (!Number.isFinite(n) || n < TRUST_MIN_PER_MINUTE || n > TRUST_MAX_PER_MINUTE) setRate(String(a.maxPerMinute));
    else if (n !== a.maxPerMinute) void save(a.autoApprove, n);
  };
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-3" data-trust-action={a.name} data-trust-enabled={a.autoApprove ? "1" : "0"}>
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-[14px] font-medium text-ink">{a.label}</div>
        <div className="mt-0.5 break-words text-[12.5px] text-ink-3">
          {a.scope}
          {a.recentAuto > 0 && (
            <>
              ，近 24 小时执行 <span className="font-mono">{a.recentAuto}</span> 次
            </>
          )}
        </div>
      </div>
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
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            className="h-7 w-16 px-1.5 text-center font-mono text-xs"
            aria-label={`${a.label}每分钟自动执行上限`}
            data-trust-rate
          />
          次
        </label>
      )}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-2">
        <span className="w-14 text-right">{a.autoApprove ? "免确认" : "每次确认"}</span>
        <Switch checked={a.autoApprove} disabled={pending} onChange={(v) => void save(v)} label={`${a.label}免确认`} />
      </label>
    </li>
  );
}

/** AI 权限与免确认：三层规则、判断依据，以及仍然有效的免确认开关 */
export function AiTrustTab({ view }: { view: TrustSettingsView }) {
  const { run } = useAction();
  const switches = view.groups.map((g) => ({ ...g, actions: g.actions.filter((a) => a.trustable) })).filter((g) => g.actions.length);
  return (
    <div className="min-w-0 pb-4" data-trust-settings>
      <div className="grid border-b border-line lg:grid-cols-3">
        {LAYERS.map((l) => (
          <LayerColumn key={l.key} layer={l} view={view} />
        ))}
      </div>

      <section className="pt-7" data-trust-why>
        <h3 className="text-[15px] font-semibold text-ink">为什么需要确认</h3>
        <ul className="mt-2 border-t border-line">
          {EXAMPLES.map((x) => (
            <li key={x.what} className="grid min-w-0 gap-x-5 gap-y-1 border-b border-line py-2.5 text-[13px] md:grid-cols-[160px_220px_minmax(0,1fr)]">
              <span className="font-medium text-ink">{x.what}</span>
              <span className="inline-flex items-center gap-2 text-ink-2">
                <Dot color={x.color} />
                {x.result}
              </span>
              <span className="min-w-0 text-ink-3">{x.why}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="pt-7" data-trust-switches>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-[680px]">
            <h3 className="text-[15px] font-semibold text-ink">免确认开关</h3>
            <p className="mt-1 text-[13px] leading-relaxed text-ink-3">
              只在你和 AI 助手对话时有效，并且只对你独占的内容生效，发消息除外。定时巡检和工作流不使用这些开关；外部 Agent 操作工作流时仍要你确认。超过每分钟上限时退回确认。
            </p>
          </div>
          <ConfirmButton
            size="sm"
            disabled={!view.enabledCount}
            title="全部改回每次确认"
            description={`将关闭你已开启的 ${view.enabledCount} 项免确认。`}
            confirmText="全部关闭"
            onConfirm={() => run(() => resetTrustPoliciesAction(), { success: "已全部改回每次确认" })}
            data-trust-reset
          >
            全部改回每次确认
          </ConfirmButton>
        </div>
        {view.retiredCount > 0 && (
          <p className="mt-3 text-[13px] text-ink-2" data-trust-retired>
            你以前开启的免确认里有 <span className="font-mono">{view.retiredCount}</span> 项不再使用：这些操作要么总会涉及他人，要么只影响你时已经直接执行。
          </p>
        )}
        {switches.map((g) => (
          <div key={g.key} className="mt-5 min-w-0" data-trust-group={g.key}>
            <h4 className="border-b border-line pb-1.5 text-[13px] font-medium text-ink-3">{g.label}</h4>
            <ul>
              {g.actions.map((a) => (
                <TrustRow key={`${a.name}:${a.autoApprove}:${a.maxPerMinute}`} a={a} />
              ))}
            </ul>
          </div>
        ))}
        {!switches.length && <p className="mt-4 text-[13px] text-ink-3">你的权限里没有可以免确认的操作。</p>}
      </section>
    </div>
  );
}
