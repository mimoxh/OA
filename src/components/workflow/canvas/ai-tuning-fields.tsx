"use client";

import { Button } from "@/components/ui/button";
import { modelLimits } from "@/lib/ai/model-limits";
import type { AiConfig } from "@/lib/workflow/core/ai-mode";
import { DEFAULT_AI_TIMEOUT_SEC, MAX_AI_TIMEOUT_SEC } from "@/lib/workflow/core/limits";
import { Frame, useFieldControl } from "./fields";
import { FixedControl } from "./param-form/fixed-control";

type Patch = Partial<Pick<AiConfig, "temperature" | "maxTokens" | "timeoutSec">>;

const MAX_TEMPERATURE = 2;

/** AI 节点的温度、输出上限与时限。model 为实际会用的模型，还不知道时为 null */
export function AiTuningFields({ config, model, onChange }: { config: AiConfig; model: string | null; onChange: (patch: Patch, field: string) => void }) {
  const limits = model ? modelLimits(model) : null;
  const number = (key: "maxTokens" | "timeoutSec", text: string) => {
    // 只写入正整数；清空恢复默认
    if (!text || Number(text) > 0) onChange({ [key]: text ? Number(text) : undefined }, key);
  };
  return (
    <>
      <Temperature value={config.temperature} supported={limits?.temperature ?? true} fallback={config.mode === "direct" ? "服务默认" : "助手的温度"} onChange={(temperature) => onChange({ temperature }, "temperature")} />
      <FixedControl
        control={{ kind: "number", integer: true, min: 1, max: limits?.maxOutputTokens ?? undefined }}
        field="config.maxTokens"
        label="输出上限（token）"
        required={false}
        hint="含模型的思考部分，达到上限这一步会失败。不填用服务默认，Anthropic 为 4096"
        value={String(config.maxTokens ?? "")}
        onChange={(text) => number("maxTokens", text)}
      />
      <FixedControl
        control={{ kind: "number", integer: true, min: 1, max: MAX_AI_TIMEOUT_SEC }}
        field="config.timeoutSec"
        label="每次调用最长等待（秒）"
        required={false}
        hint={`不填为 ${DEFAULT_AI_TIMEOUT_SEC} 秒`}
        value={String(config.timeoutSec ?? "")}
        onChange={(text) => number("timeoutSec", text)}
      />
    </>
  );
}

/** 不接受温度的模型：禁用但保留填过的值，换回别的模型还能用，请求里不会带上 */
function Temperature({ value, supported, fallback, onChange }: { value: number | undefined; supported: boolean; fallback: string; onChange: (value: number | undefined) => void }) {
  const c = useFieldControl("config.temperature");
  const set = supported && value !== undefined;
  return (
    <Frame
      id={c.id}
      errorId={c.errorId}
      errors={c.errors}
      label="温度"
      hint={supported ? "越低越稳定，越高越多样" : "该模型使用默认温度，暂不提供思考强度"}
      action={
        <span className="flex shrink-0 items-center gap-1 text-[13px] text-ink-2">
          {set ? <span className="font-mono">{value}</span> : supported ? fallback : "模型默认"}
          {set && (
            <Button variant="ghost" size="xs" onClick={() => onChange(undefined)}>
              恢复默认
            </Button>
          )}
        </span>
      }
    >
      <input {...c.props} type="range" min={0} max={MAX_TEMPERATURE} step={0.1} disabled={!supported} value={value ?? 1} className="block h-6 w-full accent-brand disabled:opacity-50" onChange={(e) => onChange(Number(e.target.value))} />
    </Frame>
  );
}
