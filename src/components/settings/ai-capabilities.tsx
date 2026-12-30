"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AudioLines, Binary, Check, ListOrdered, MessageSquare, PlugZap, Plus, Wand2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { controlRowClass, Input, Select } from "@/components/ui/input";
import { Card } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import {
  AI_CAPABILITY_COLORS,
  AI_CAPABILITY_DESCRIPTIONS,
  AI_CAPABILITY_LABELS,
  AI_EXTRA_CAPABILITIES,
  AI_MODEL_CAPABILITIES,
  classifyModelId,
  normalizeTypedModels,
  type AiExtraCapability,
  type AiModelCapabilityType,
  type TypedModel,
} from "@/lib/ai/model-capabilities";
import type { CapabilityModelOption, CapabilityModelView, CapabilityProbeResult, CapabilitySettingsData } from "@/lib/ai/model-registry";
import { setAiModelDefaultAction, testAiCapabilityModelAction } from "@/app/(app)/settings/ai/actions";

const CAP_ICON = { CHAT: MessageSquare, STT: AudioLines, EMBEDDING: Binary, RERANK: ListOrdered } as const;

export function CapabilityBadge({ capability, className }: { capability: AiModelCapabilityType; className?: string }) {
  const Icon = CAP_ICON[capability];
  return (
    <Badge color={AI_CAPABILITY_COLORS[capability]} className={className}>
      <Icon className="mr-0.5 size-3" />
      {AI_CAPABILITY_LABELS[capability]}
    </Badge>
  );
}

// ── 常见服务的地址与模型预设（只是快速填写，保存前都可以改） ──

export type EndpointPreset = {
  key: string;
  label: string;
  name: string;
  baseUrl: string;
  allowPrivateNetwork?: boolean;
  models: TypedModel[];
  hint: string;
};

export const ENDPOINT_PRESETS: EndpointPreset[] = [
  {
    key: "siliconflow",
    label: "硅基流动",
    name: "硅基流动 SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: [
      { model: "Qwen/Qwen3-8B", capability: "CHAT" },
      { model: "FunAudioLLM/SenseVoiceSmall", capability: "STT" },
      { model: "BAAI/bge-m3", capability: "EMBEDDING" },
      { model: "BAAI/bge-reranker-v2-m3", capability: "RERANK" },
    ],
    hint: "对话、语音识别（SenseVoice / TeleSpeech）、嵌入（bge-m3，1024 维）与重排序（bge-reranker-v2-m3）共用同一个地址与 API Key。",
  },
  {
    key: "openai",
    label: "OpenAI",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    models: [
      { model: "gpt-4o-mini", capability: "CHAT" },
      { model: "whisper-1", capability: "STT" },
      { model: "text-embedding-3-small", capability: "EMBEDDING" },
    ],
    hint: "支持 Whisper / gpt-4o-transcribe 语音识别与 text-embedding-3 嵌入；OpenAI 没有重排序接口。",
  },
  {
    key: "dashscope",
    label: "阿里云百炼",
    name: "阿里云百炼（通义）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: [
      { model: "qwen-plus", capability: "CHAT" },
      { model: "text-embedding-v3", capability: "EMBEDDING" },
    ],
    hint: "兼容模式支持对话与嵌入（text-embedding-v3，默认 1024 维）；通义的语音识别与重排序不是 OpenAI 兼容接口，可经 OneAPI / NewAPI 转接后使用。",
  },
  {
    key: "oneapi",
    label: "OneAPI / NewAPI",
    name: "OneAPI 网关",
    baseUrl: "http://127.0.0.1:3000/v1",
    allowPrivateNetwork: true,
    models: [],
    hint: "网关转发 /v1/audio/transcriptions、/v1/embeddings 与 /v1/rerank；模型名以网关渠道配置为准，可点「拉取模型」自动归类。",
  },
  {
    key: "ollama",
    label: "Ollama",
    name: "Ollama 本地模型",
    baseUrl: "http://127.0.0.1:11434/v1",
    allowPrivateNetwork: true,
    models: [
      { model: "qwen3:8b", capability: "CHAT" },
      { model: "bge-m3", capability: "EMBEDDING" },
    ],
    hint: "Ollama 支持对话与嵌入（/v1/embeddings），不提供语音识别与重排序接口。",
  },
  {
    key: "vllm",
    label: "vLLM",
    name: "vLLM 推理服务",
    baseUrl: "http://127.0.0.1:8000/v1",
    allowPrivateNetwork: true,
    models: [],
    hint: "vLLM 用 --task embed / score 启动嵌入与重排序模型（/v1/embeddings、/v1/rerank），Whisper 模型提供 /v1/audio/transcriptions。",
  },
  {
    key: "localai",
    label: "LocalAI",
    name: "LocalAI",
    baseUrl: "http://127.0.0.1:8080/v1",
    allowPrivateNetwork: true,
    models: [
      { model: "whisper-1", capability: "STT" },
      { model: "text-embedding-ada-002", capability: "EMBEDDING" },
      { model: "jina-reranker-v1-base-en", capability: "RERANK" },
    ],
    hint: "LocalAI 同时提供语音识别、嵌入与重排序（/v1/rerank）；模型名以 LocalAI 的模型配置为准。",
  },
  {
    key: "groq",
    label: "Groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    models: [
      { model: "llama-3.3-70b-versatile", capability: "CHAT" },
      { model: "whisper-large-v3-turbo", capability: "STT" },
    ],
    hint: "Groq 提供高速 Whisper 语音识别（whisper-large-v3 / turbo）。",
  },
  {
    key: "jina",
    label: "Jina AI",
    name: "Jina AI",
    baseUrl: "https://api.jina.ai/v1",
    models: [
      { model: "jina-embeddings-v3", capability: "EMBEDDING" },
      { model: "jina-reranker-v2-base-multilingual", capability: "RERANK" },
    ],
    hint: "Jina 提供多语言嵌入与重排序（/v1/embeddings、/v1/rerank）。",
  },
  {
    key: "cohere",
    label: "Cohere",
    name: "Cohere Rerank",
    baseUrl: "https://api.cohere.com/v2",
    models: [{ model: "rerank-v3.5", capability: "RERANK" }],
    hint: "重排序使用 v2 接口（…/v2/rerank，地址以 /v2 结尾时不再补 /v1）；Cohere 嵌入请另建一条地址为 https://api.cohere.com/compatibility/v1 的服务。",
  },
];

export function EndpointPresetPicker({ active, onPick }: { active: string | null; onPick: (p: EndpointPreset) => void }) {
  const preset = ENDPOINT_PRESETS.find((p) => p.key === active);
  return (
    <div className="sm:col-span-2" data-endpoint-presets>
      <div className="mb-1 flex items-center gap-1 text-xs font-medium text-ink-2">
        <Wand2 className="size-3.5" />
        快速填写常见服务
      </div>
      <div className="flex flex-wrap gap-1.5">
        {ENDPOINT_PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            data-endpoint-preset={p.key}
            onClick={() => onPick(p)}
            className={cn(
              "h-7 rounded-full border px-2.5 text-xs transition-colors duration-instant",
              active === p.key ? "border-accent bg-accent-soft/60 text-ink" : "border-line text-ink-2 hover:bg-hover",
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      {preset && <p className="mt-1.5 text-xs leading-relaxed text-ink-3">{preset.hint}</p>}
    </div>
  );
}

// ── 类型化模型列表（编辑模型服务） ──

export type TypedModelRow = TypedModel & { enabled?: boolean };

export type ProbeEndpoint = { providerId?: string; baseUrl: string; apiKey?: string; allowPrivateNetwork: boolean };

export function probeSummary(r: CapabilityProbeResult, capability: AiExtraCapability): string {
  if (!r.ok) return r.message;
  if (capability === "EMBEDDING" && r.dimensions) return `${r.dimensions} 维`;
  if (capability === "RERANK" && r.scores?.length) return `相关 ${r.scores[0].toFixed(4)} / 无关 ${(r.scores[1] ?? 0).toFixed(4)}`;
  return r.message;
}

function ProbeResult({ r, capability }: { r: CapabilityProbeResult; capability: AiExtraCapability }) {
  return (
    <span className={cn("text-xs", r.ok ? "text-tag-green-ink" : "text-danger")} data-probe-result={r.ok ? "ok" : "fail"} title={r.message}>
      {r.ok ? "✓ " : "✗ "}
      {probeSummary(r, capability)}
      {r.latencyMs ? ` · ${r.latencyMs}ms` : ""}
    </span>
  );
}

function splitInput(s: string) {
  return s
    .split(/[\n,，]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function TypedModelEditor({
  rows,
  onChange,
  allowExtra,
  endpoint,
}: {
  rows: TypedModelRow[];
  onChange: (rows: TypedModelRow[]) => void;
  /** 只有 OpenAI 兼容协议支持语音识别 / 嵌入 / 重排序 */
  allowExtra: boolean;
  endpoint: ProbeEndpoint;
}) {
  const { run, pending } = useAction();
  const [draft, setDraft] = useState("");
  const [draftCap, setDraftCap] = useState<AiModelCapabilityType | "AUTO">("AUTO");
  const [probing, setProbing] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, CapabilityProbeResult>>({});
  const caps = allowExtra ? AI_MODEL_CAPABILITIES : (["CHAT"] as const);

  const add = () => {
    const ids = splitInput(draft);
    if (!ids.length) return;
    const next = normalizeTypedModels([
      ...rows,
      ...ids.map((model) => ({ model, capability: draftCap === "AUTO" || !allowExtra ? (allowExtra ? classifyModelId(model) : "CHAT") : draftCap })),
    ]);
    onChange(next.map((m) => ({ ...m, enabled: rows.find((r) => r.model === m.model)?.enabled ?? true })));
    setDraft("");
  };
  const update = (i: number, patch: Partial<TypedModelRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const probe = (row: TypedModelRow) => {
    if (row.capability === "CHAT") return;
    const capability = row.capability;
    setProbing(row.model);
    run(() => testAiCapabilityModelAction({ ...endpoint, model: row.model, capability }), {
      refresh: false,
      onSuccess: (r) => {
        setResults((m) => ({ ...m, [`${capability}:${row.model}`]: r }));
        if (r.ok) toast.success(`${AI_CAPABILITY_LABELS[capability]}测试通过：${probeSummary(r, capability)}`);
        else toast.error(r.message);
      },
    }).finally(() => setProbing(null));
  };
  const counts = AI_MODEL_CAPABILITIES.map((c) => [c, rows.filter((r) => r.capability === c).length] as const).filter(([, n]) => n > 0);

  return (
    <div className="sm:col-span-2" data-typed-models data-form-value={rows.map((r) => `${r.model}:${r.capability}`).join()}>
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-ink-2">模型与类型</span>
        {counts.map(([c, n]) => (
          <span key={c} className="text-xs text-ink-3" data-model-count={c}>
            {AI_CAPABILITY_LABELS[c]} {n}
          </span>
        ))}
      </div>
      {rows.length > 0 && (
        <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {rows.map((row, i) => {
            const key = `${row.capability}:${row.model}`;
            const r = results[key];
            return (
              <li key={row.model} className="flex flex-wrap items-center gap-1.5 px-2 py-1.5" data-model-row={row.model} data-capability={row.capability}>
                <span className="min-w-0 flex-1 basis-40 truncate font-mono text-xs text-ink" title={row.model}>
                  {row.model}
                </span>
                <Select
                  aria-label={`${row.model} 的类型`}
                  className="h-7 w-[104px] text-xs"
                  value={row.capability}
                  disabled={!allowExtra}
                  onChange={(e) => update(i, { capability: e.target.value as AiModelCapabilityType })}
                >
                  {caps.map((c) => (
                    <option key={c} value={c}>
                      {AI_CAPABILITY_LABELS[c]}
                    </option>
                  ))}
                </Select>
                {row.capability !== "CHAT" && (
                  <Button size="xs" variant="ghost" loading={pending && probing === row.model} disabled={pending && probing !== row.model} onClick={() => probe(row)}>
                    {!(pending && probing === row.model) && <PlugZap className="size-3" />}
                    测试
                  </Button>
                )}
                <IconButton aria-label={`移除 ${row.model}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                  <X className="size-3.5" />
                </IconButton>
                {r && row.capability !== "CHAT" && (
                  <div className="basis-full pl-0.5">
                    <ProbeResult r={r} capability={row.capability} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className={cn(controlRowClass, "mt-1.5 flex-wrap gap-1.5")}>
        <Input
          value={draft}
          className="min-w-0 flex-1 basis-48 font-mono text-xs"
          placeholder="输入模型 ID，多个用逗号或换行分隔"
          aria-label="添加模型 ID"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (/[\n,]/.test(text)) {
              e.preventDefault();
              setDraft((d) => (d ? `${d},${text}` : text));
            }
          }}
        />
        {allowExtra && (
          <Select aria-label="新模型的类型" className="w-[112px] text-xs" value={draftCap} onChange={(e) => setDraftCap(e.target.value as AiModelCapabilityType | "AUTO")}>
            <option value="AUTO">自动识别</option>
            {AI_MODEL_CAPABILITIES.map((c) => (
              <option key={c} value={c}>
                {AI_CAPABILITY_LABELS[c]}
              </option>
            ))}
          </Select>
        )}
        <Button onClick={add} disabled={!draft.trim()}>
          <Plus className="size-3.5" />
          添加
        </Button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-ink-3">
        {allowExtra
          ? "拉取模型时按名称自动归类（rerank → 重排序；whisper / sensevoice / asr → 语音识别；embed / bge-m3 → 嵌入），可随时改。只有「对话」模型会出现在 Agent 与聊天的模型下拉框里。"
          : "该协议只支持对话模型；共享 Agent 的成员只能在此列表内切换模型。"}
      </p>
    </div>
  );
}

/** 拉取到的模型按名称归类后并入现有列表：已有模型保留用户选择的类型 */
export function mergeFetchedModels(rows: TypedModelRow[], fetched: string[], allowExtra: boolean): TypedModelRow[] {
  const known = new Map(rows.map((r) => [r.model, r]));
  const merged: TypedModelRow[] = [...rows];
  for (const id of fetched) {
    if (known.has(id)) continue;
    merged.push({ model: id, capability: allowExtra ? classifyModelId(id) : "CHAT", enabled: true });
  }
  return normalizeTypedModels(merged).map((m) => ({ ...m, enabled: known.get(m.model)?.enabled ?? true }));
}

export function summarizeCapabilities(rows: TypedModel[]): string {
  return AI_MODEL_CAPABILITIES.map((c) => [c, rows.filter((r) => r.capability === c).length] as const)
    .filter(([, n]) => n > 0)
    .map(([c, n]) => `${AI_CAPABILITY_LABELS[c]} ${n}`)
    .join("、");
}

// ── 模型服务卡片中的非对话模型 ──

export function CapabilityModelList({ providerId, baseUrl, models }: { providerId: string; baseUrl: string; models: CapabilityModelView[] }) {
  const { run, pending } = useAction();
  const [probing, setProbing] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, CapabilityProbeResult>>({});
  if (!models.length) return null;
  return (
    <ul className="mt-2 space-y-1" data-capability-models>
      {models.map((m) => {
        const r = results[m.id];
        return (
          <li key={m.id} className="flex flex-wrap items-center gap-1.5 text-xs" data-capability-model={m.model} data-capability={m.capability}>
            <CapabilityBadge capability={m.capability} />
            <span className="min-w-0 truncate font-mono text-ink-2" title={m.model}>
              {m.model}
            </span>
            {m.dimensions ? <span className="text-ink-3">{m.dimensions} 维</span> : null}
            {!m.enabled && <Badge color="red">已停用</Badge>}
            {r ? (
              <ProbeResult r={r} capability={m.capability} />
            ) : m.lastTestOk !== null ? (
              <span className={m.lastTestOk ? "text-tag-green-ink" : "text-danger"} title={m.lastTestMessage ?? undefined}>
                {m.lastTestOk ? <Check className="inline size-3" /> : "✗"} 上次测试{m.lastTestOk ? "通过" : "失败"}
              </span>
            ) : (
              <span className="text-ink-3">未测试</span>
            )}
            <Button
              size="xs"
              variant="ghost"
              loading={pending && probing === m.id}
              disabled={pending && probing !== m.id}
              onClick={() => {
                setProbing(m.id);
                run(() => testAiCapabilityModelAction({ providerId, baseUrl, model: m.model, capability: m.capability }), {
                  onSuccess: (res) => {
                    setResults((x) => ({ ...x, [m.id]: res }));
                    if (res.ok) toast.success(`${AI_CAPABILITY_LABELS[m.capability]}测试通过：${probeSummary(res, m.capability)}`);
                    else toast.error(res.message);
                  },
                }).finally(() => setProbing(null));
              }}
            >
              {!(pending && probing === m.id) && <PlugZap className="size-3" />}
              测试
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

// ── 默认模型 ──

const SOURCE_LABEL = { explicit: "指定", personal: "我的偏好", system: "系统默认", auto: "自动选择" } as const;

function optionLabel(o: CapabilityModelOption) {
  return `${o.model} · ${o.providerName}（${o.providerScope === "SYSTEM" ? "系统" : "个人"}）${o.dimensions ? ` · ${o.dimensions} 维` : ""}`;
}

export function CapabilityDefaultsSection({ caps, canManageShared, canUseAi }: { caps: CapabilitySettingsData; canManageShared: boolean; canUseAi: boolean }) {
  const { run, pending } = useAction();
  const save = (scope: "SYSTEM" | "PERSONAL", capability: AiExtraCapability, modelId: string) =>
    run(() => setAiModelDefaultAction({ scope, capability, modelId: modelId || null }), {
      success: scope === "SYSTEM" ? "系统默认已保存" : "我的偏好已保存",
    });
  return (
    <Card className="divide-y divide-line" data-capability-defaults>
      {AI_EXTRA_CAPABILITIES.map((cap) => {
        const eff = caps.effective[cap];
        const personal = caps.personalDefaults[cap];
        const system = caps.systemDefaults[cap];
        const personalOptions = caps.personalOptions.filter((o) => o.capability === cap);
        const systemOptions = caps.systemOptions.filter((o) => o.capability === cap);
        return (
          <div key={cap} className="grid grid-cols-1 gap-3 p-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)]" data-capability-default={cap}>
            <div className="min-w-0">
              <CapabilityBadge capability={cap} />
              <p className="mt-1 text-xs leading-relaxed text-ink-3">{AI_CAPABILITY_DESCRIPTIONS[cap]}</p>
              <p className="mt-1.5 text-xs text-ink-2" data-effective-model>
                {eff ? (
                  <>
                    当前生效：<span className="font-mono text-ink">{eff.model}</span> · {eff.providerName}
                    <span className="text-ink-3">（{SOURCE_LABEL[eff.source]}）</span>
                  </>
                ) : (
                  <span className="text-tag-orange-ink">未配置：在下方添加带{AI_CAPABILITY_LABELS[cap]}模型的服务后即可使用</span>
                )}
              </p>
            </div>
            {canUseAi && (
              <label className="block min-w-0">
                <span className="mb-1 block text-xs font-medium text-ink-2">我的偏好（仅自己）</span>
                <Select
                  aria-label={`我的${AI_CAPABILITY_LABELS[cap]}模型偏好`}
                  value={personal?.modelId ?? ""}
                  disabled={pending}
                  onChange={(e) => save("PERSONAL", cap, e.target.value)}
                >
                  <option value="">跟随系统默认</option>
                  {personal && !personalOptions.some((o) => o.id === personal.modelId) && (
                    <option value={personal.modelId}>
                      {personal.model} · {personal.providerName}（不可用）
                    </option>
                  )}
                  {personalOptions.map((o) => (
                    <option key={o.id} value={o.id}>
                      {optionLabel(o)}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            <label className="block min-w-0">
              <span className="mb-1 block text-xs font-medium text-ink-2">系统默认（全员）</span>
              {canManageShared ? (
                <Select
                  aria-label={`系统默认${AI_CAPABILITY_LABELS[cap]}模型`}
                  value={system?.modelId ?? ""}
                  disabled={pending}
                  onChange={(e) => save("SYSTEM", cap, e.target.value)}
                >
                  <option value="">未设置</option>
                  {system && !systemOptions.some((o) => o.id === system.modelId) && (
                    <option value={system.modelId}>
                      {system.model} · {system.providerName}（不可用）
                    </option>
                  )}
                  {systemOptions.map((o) => (
                    <option key={o.id} value={o.id}>
                      {optionLabel(o)}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input disabled value={system ? `${system.model} · ${system.providerName}${system.usable ? "" : "（不可用）"}` : "未设置"} />
              )}
              {canManageShared && <span className="mt-1 block text-xs text-ink-3">只能选择系统级服务中的模型</span>}
            </label>
          </div>
        );
      })}
    </Card>
  );
}
