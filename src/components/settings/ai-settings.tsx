"use client";

import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Bot, Download, MessageSquare, Pencil, Plus, Power, PlugZap, Server, Sparkles, Trash2 } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { Card, EmptyState, Section } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { ColorPicker } from "@/components/oa/color-picker";
import { PALETTE } from "@/lib/oa/types";
import { cn } from "@/lib/utils";
import {
  AI_DEFAULT_AGENT_TOOLS,
  AI_PROVIDER_DEFAULT_BASE_URL,
  AI_PROVIDER_KIND_LABELS,
  AI_TOOL_DEFS,
  AI_VISIBILITY_LABELS,
  BOT_KIND_BADGE,
  BOT_KIND_BADGE_COLOR,
  aiToolLabel,
  isBuiltinOnlyTool,
  type AiAgentVisibility,
  type AiModelProviderKind,
  type AiProviderKind,
  type AiProviderScope,
  type AiToolName,
} from "@/lib/ai/shared";
import type { AiAgentView, AiProviderOption, AiProviderView, AiSettingsData } from "@/lib/ai/admin";
import type { AiConnectionResult } from "@/lib/ai/client";
import type { CapabilityModelView, CapabilitySettingsData } from "@/lib/ai/model-registry";
import { splitTypedModels } from "@/lib/ai/model-capabilities";
import {
  CapabilityBadge,
  CapabilityDefaultsSection,
  CapabilityModelList,
  ENDPOINT_PRESETS,
  EndpointPresetPicker,
  TypedModelEditor,
  mergeFetchedModels,
  summarizeCapabilities,
  type TypedModelRow,
} from "@/components/settings/ai-capabilities";
import { PersonaEditor } from "@/components/ai/persona-editor";
import { useTextareaVoice, VoiceInputButton } from "@/components/im/voice-input-button";
import { HERMES_PERSONA_MAX, personaLength } from "@/lib/ai/persona";
import type { ProactiveSummary } from "@/lib/ai/agent-proactive-shared";
import { AgentProactiveButton, ProactiveBadge } from "@/components/settings/ai-agent-proactive";
import {
  createAiAgentAction,
  createAiProviderAction,
  deleteAiAgentAction,
  deleteAiProviderAction,
  setAiAgentEnabledAction,
  testAiProviderAction,
  updateAiAgentAction,
  updateAiProviderAction,
} from "@/app/(app)/settings/ai/actions";

const kindOf = (k: AiProviderKind): "hermes" | "ai" => (k === "HERMES" ? "hermes" : "ai");

function KindBadge({ kind }: { kind: AiProviderKind }) {
  const k = kindOf(kind);
  return (
    <Badge color={BOT_KIND_BADGE_COLOR[k]}>
      {k === "hermes" ? <Bot className="mr-0.5 size-3" /> : <Sparkles className="mr-0.5 size-3" />}
      {BOT_KIND_BADGE[k]}
    </Badge>
  );
}

function DL({ children }: { children: ReactNode }) {
  return <dl className="mt-3 grid grid-cols-[96px_1fr] gap-x-3 gap-y-1 text-xs sm:grid-cols-[110px_1fr]">{children}</dl>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 break-words text-ink-2">{children}</dd>
    </>
  );
}

// ── 模型服务 ──

type ProviderForm = {
  name: string;
  kind: AiModelProviderKind;
  scope: AiProviderScope;
  baseUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  /** 对话模型与语音识别 / 嵌入 / 重排序模型放在同一个列表里，按类型区分 */
  models: TypedModelRow[];
  defaultModel: string;
  endpointPreset: string | null;
  allowPrivateNetwork: boolean;
  enabled: boolean;
};

/** 模型服务页只放 OpenAI 兼容 / Anthropic / Gemini：Hermes 是「连接 + profile」，在单独的页签里管理 */
const PRESETS: { kind: AiModelProviderKind; title: string; description: string; baseUrl: string; name: string }[] = [
  {
    kind: "OPENAI_COMPATIBLE",
    title: "OpenAI 兼容",
    description: "OpenAI、硅基流动、通义、Ollama、vLLM 等 OpenAI 兼容服务；也可接入语音识别、嵌入与重排序模型。",
    baseUrl: AI_PROVIDER_DEFAULT_BASE_URL.OPENAI_COMPATIBLE,
    name: "OpenAI 兼容服务",
  },
  {
    kind: "ANTHROPIC",
    title: "Anthropic（Claude）",
    description: "Anthropic Messages API（/v1/messages），支持流式输出与工具调用。",
    baseUrl: AI_PROVIDER_DEFAULT_BASE_URL.ANTHROPIC,
    name: "Anthropic Claude",
  },
  {
    kind: "GEMINI",
    title: "Google Gemini",
    description: "Gemini API（generateContent / streamGenerateContent），支持流式输出与函数调用。",
    baseUrl: AI_PROVIDER_DEFAULT_BASE_URL.GEMINI,
    name: "Google Gemini",
  },
];

const URL_HINT: Record<AiModelProviderKind, string> = {
  OPENAI_COMPATIBLE: "Base URL，例如 https://api.openai.com/v1",
  ANTHROPIC: "默认 https://api.anthropic.com；使用代理网关时填写网关根地址",
  GEMINI: "默认 https://generativelanguage.googleapis.com；末尾的 /v1beta 可写可不写",
};

const MODEL_PLACEHOLDER: Record<AiModelProviderKind, string> = {
  OPENAI_COMPATIBLE: "例如 gpt-4o-mini",
  ANTHROPIC: "例如 claude-sonnet-4-5",
  GEMINI: "例如 gemini-2.5-flash",
};

function blankProvider(kind: AiModelProviderKind = "OPENAI_COMPATIBLE"): ProviderForm {
  const preset = PRESETS.find((p) => p.kind === kind)!;
  return {
    name: preset.name,
    kind,
    scope: "PERSONAL",
    baseUrl: preset.baseUrl,
    apiKey: "",
    clearApiKey: false,
    models: [],
    defaultModel: "",
    endpointPreset: null,
    allowPrivateNetwork: false,
    enabled: true,
  };
}

function ProviderFields({
  form,
  setForm,
  editing,
  canManageShared,
}: {
  form: ProviderForm;
  setForm: (f: ProviderForm) => void;
  editing?: AiProviderView;
  canManageShared: boolean;
}) {
  const { run, pending } = useAction();
  const [result, setResult] = useState<AiConnectionResult | null>(null);
  const allowExtra = form.kind === "OPENAI_COMPATIBLE";
  const models = form.models.filter((m) => m.capability === "CHAT").map((m) => m.model);
  const test = (fill: boolean) =>
    run(
      () =>
        testAiProviderAction({
          id: editing?.id,
          kind: form.kind,
          baseUrl: form.baseUrl,
          apiKey: form.clearApiKey ? undefined : form.apiKey || undefined,
          allowPrivateNetwork: form.allowPrivateNetwork,
        }),
      {
        refresh: false,
        onSuccess: (r) => {
          setResult(r);
          if (!r.ok) return void toast.error(r.message);
          if (fill && r.models.length) {
            const merged = mergeFetchedModels(form.models, r.models, allowExtra);
            const chat = merged.filter((m) => m.capability === "CHAT").map((m) => m.model);
            const def = form.defaultModel && chat.includes(form.defaultModel) ? form.defaultModel : (chat[0] ?? "");
            setForm({ ...form, models: merged, defaultModel: def });
            const fetched = merged.filter((m) => r.models.includes(m.model));
            toast.success(`已拉取 ${r.models.length} 个模型：${summarizeCapabilities(fetched)}`);
          } else toast.success(r.message);
        },
      },
    );
  return (
    <div className="grid grid-cols-1 gap-3 pb-2 sm:grid-cols-2">
      {!editing && (
        <div className="grid grid-cols-1 gap-2 sm:col-span-2 sm:grid-cols-2" role="radiogroup" aria-label="服务类型">
          {PRESETS.map((p) => (
            <button
              key={p.kind}
              type="button"
              role="radio"
              aria-checked={form.kind === p.kind}
              data-preset={p.kind}
              onClick={() => {
                if (form.kind !== p.kind) setForm({ ...blankProvider(p.kind), scope: form.scope });
                setResult(null);
              }}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                form.kind === p.kind ? "border-accent bg-accent-soft/60 ring-[3px] ring-accent/10" : "border-line hover:bg-hover",
              )}
            >
              <div className="flex items-center gap-1.5 text-sm font-medium text-ink">
                <Sparkles className="size-4 text-tag-blue-ink" />
                {p.title}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-ink-3">{p.description}</p>
            </button>
          ))}
        </div>
      )}
      {!editing && allowExtra && (
        <EndpointPresetPicker
          active={form.endpointPreset}
          onPick={(p) => {
            // 换预设时去掉上一个预设带进来的示例模型，保留用户自己添加的
            const prev = new Set(ENDPOINT_PRESETS.find((x) => x.key === form.endpointPreset)?.models.map((m) => m.model) ?? []);
            const kept = form.models.filter((m) => !prev.has(m.model));
            const models = [...kept, ...p.models.filter((m) => !kept.some((x) => x.model === m.model)).map((m) => ({ ...m, enabled: true }))];
            const chat = models.filter((m) => m.capability === "CHAT").map((m) => m.model);
            setForm({
              ...form,
              endpointPreset: p.key,
              name: p.name,
              baseUrl: p.baseUrl,
              allowPrivateNetwork: p.allowPrivateNetwork ?? false,
              models,
              defaultModel: chat.includes(form.defaultModel) ? form.defaultModel : (chat[0] ?? ""),
            });
          }}
        />
      )}
      <Field label="名称" required>
        <Input value={form.name} maxLength={40} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </Field>
      {canManageShared && !editing ? (
        <Field label="归属" hint="系统级服务可供共享 Agent 使用；个人服务与密钥仅你本人可见">
          <Select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value as AiProviderScope })}>
            <option value="PERSONAL">个人（仅自己）</option>
            <option value="SYSTEM">系统级（管理员维护）</option>
          </Select>
        </Field>
      ) : (
        <Field label="归属">
          <Input value={(editing?.scope ?? form.scope) === "SYSTEM" ? "系统级" : "个人（仅自己）"} disabled />
        </Field>
      )}
      <Field
        label="服务地址"
        required
        className="sm:col-span-2"
        hint={URL_HINT[form.kind]}
      >
        <Input value={form.baseUrl} className="font-mono" placeholder="https://…" onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />
      </Field>
      <Field
        label="API Key"
        className="sm:col-span-2"
        hint={editing?.apiKeyMask ? `${editing.apiKeyMask}，留空则保持不变；明文不会再次显示` : "加密保存，保存后不再显示明文"}
      >
        <Input
          type="password"
          autoComplete="new-password"
          value={form.apiKey}
          disabled={form.clearApiKey}
          className="font-mono"
          placeholder={editing?.apiKeyMask ? "已配置，留空则保持不变" : "未配置"}
          onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
        />
      </Field>
      {editing?.apiKeyMask && (
        <Checkbox className="-mt-1 sm:col-span-2" label="清除已保存的 API Key" checked={form.clearApiKey} onChange={(e) => setForm({ ...form, clearApiKey: e.target.checked })} />
      )}
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
        <Button type="button" loading={pending} onClick={() => test(false)}>
          <PlugZap className="size-3.5" />
          测试连接
        </Button>
        <Button type="button" loading={pending} onClick={() => test(true)}>
          <Download className="size-3.5" />
          拉取模型
        </Button>
        {result && (
          <span className={cn("text-xs", result.ok ? "text-emerald-700" : "text-danger")} data-test-result={result.ok ? "ok" : "fail"}>
            {result.ok ? "✓ " : "✗ "}
            {result.message}
            {result.latencyMs ? ` · ${result.latencyMs}ms` : ""}
          </span>
        )}
      </div>
      <TypedModelEditor
        rows={form.models}
        allowExtra={allowExtra}
        endpoint={{
          providerId: editing?.id,
          baseUrl: form.baseUrl,
          apiKey: form.clearApiKey ? undefined : form.apiKey || undefined,
          allowPrivateNetwork: form.allowPrivateNetwork,
        }}
        onChange={(rows) => {
          const chat = rows.filter((m) => m.capability === "CHAT").map((m) => m.model);
          setForm({ ...form, models: rows, defaultModel: chat.includes(form.defaultModel) ? form.defaultModel : (chat[0] ?? "") });
        }}
      />
      <Field label="默认对话模型">
        {models.length ? (
          <Select value={form.defaultModel} onChange={(e) => setForm({ ...form, defaultModel: e.target.value })}>
            <option value="">列表中的第一个</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        ) : (
          <Input value={form.defaultModel} className="font-mono" placeholder={MODEL_PLACEHOLDER[form.kind]} onChange={(e) => setForm({ ...form, defaultModel: e.target.value })} />
        )}
      </Field>
      <div className="flex flex-col justify-end gap-1.5 pb-1">
        <Checkbox
          label="允许内网 / 本机地址"
          checked={form.allowPrivateNetwork}
          onChange={(e) => setForm({ ...form, allowPrivateNetwork: e.target.checked })}
        />
        <Checkbox label="启用" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
      </div>
      <p className="text-xs text-ink-3 sm:col-span-2">云元数据地址（169.254.169.254 等链路本地地址）始终被拦截，且不跟随重定向。</p>
    </div>
  );
}

function providerPayload(form: ProviderForm) {
  const allowExtra = form.kind === "OPENAI_COMPATIBLE";
  const { chat, extra } = splitTypedModels(allowExtra ? form.models : form.models.map((m) => ({ ...m, capability: "CHAT" as const })));
  return {
    name: form.name,
    kind: form.kind,
    baseUrl: form.baseUrl,
    apiKey: form.clearApiKey ? undefined : form.apiKey || undefined,
    models: chat,
    capabilityModels: extra.map((e) => ({ ...e, enabled: form.models.find((m) => m.model === e.model)?.enabled ?? true })),
    defaultModel: form.defaultModel || null,
    allowPrivateNetwork: form.allowPrivateNetwork,
    enabled: form.enabled,
  };
}

export function NewProviderButton({ canManageShared, label = "添加模型服务" }: { canManageShared: boolean; label?: string }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(blankProvider());
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(blankProvider());
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary" aria-label="添加模型服务">
          <Plus className="size-3.5" />
          <span>{label}</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title="添加模型服务"
        description="选择服务类型，填写地址与 API Key 后可测试连接并拉取模型列表。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(() => createAiProviderAction({ ...providerPayload(form), scope: form.scope }), {
                  success: `已添加「${form.name}」`,
                  onSuccess: () => setOpen(false),
                })
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ProviderFields form={form} setForm={setForm} canManageShared={canManageShared} />
      </DialogContent>
    </Dialog>
  );
}

function EditProviderButton({ provider, canManageShared, capabilityModels }: { provider: AiProviderView; canManageShared: boolean; capabilityModels: CapabilityModelView[] }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const initial: ProviderForm = {
    name: provider.name,
    kind: provider.kind as AiModelProviderKind,
    scope: provider.scope,
    baseUrl: provider.baseUrl,
    apiKey: "",
    clearApiKey: false,
    models: [
      ...provider.models.map((model): TypedModelRow => ({ model, capability: "CHAT", enabled: true })),
      ...capabilityModels.map((m): TypedModelRow => ({ model: m.model, capability: m.capability, enabled: m.enabled })),
    ],
    defaultModel: provider.defaultModel ?? "",
    endpointPreset: null,
    allowPrivateNetwork: provider.allowPrivateNetwork,
    enabled: provider.enabled,
  };
  const [form, setForm] = useState(initial);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(initial);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost">
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`编辑「${provider.name}」`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(() => updateAiProviderAction({ ...providerPayload(form), id: provider.id, clearApiKey: form.clearApiKey }), {
                  success: "已保存",
                  onSuccess: () => setOpen(false),
                })
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ProviderFields form={form} setForm={setForm} editing={provider} canManageShared={canManageShared} />
      </DialogContent>
    </Dialog>
  );
}

function ProviderCard({ provider, canManageShared, capabilityModels }: { provider: AiProviderView; canManageShared: boolean; capabilityModels: CapabilityModelView[] }) {
  const { run, pending } = useAction();
  const extraCaps = [...new Set(capabilityModels.map((m) => m.capability))];
  return (
    <Card className="p-4" data-provider-card={provider.name}>
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-sidebar text-ink-2">
          <Server className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{provider.name}</span>
            <KindBadge kind={provider.kind} />
            <Badge color={provider.scope === "SYSTEM" ? "orange" : "gray"}>{provider.scope === "SYSTEM" ? "系统级" : "个人"}</Badge>
            {provider.enabled ? <Badge color="green">已启用</Badge> : <Badge color="red">已停用</Badge>}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1" data-provider-capabilities>
            {provider.models.length > 0 && <CapabilityBadge capability="CHAT" />}
            {extraCaps.map((c) => (
              <CapabilityBadge key={c} capability={c} />
            ))}
          </div>
          <DL>
            <Row label="类型">{AI_PROVIDER_KIND_LABELS[provider.kind]}</Row>
            <Row label="服务地址">
              <span className="font-mono">{provider.baseUrl}</span>
            </Row>
            <Row label="API Key">
              <span data-api-key-mask>{provider.apiKeyMask ?? "未配置"}</span>
            </Row>
            <Row label="默认对话模型">
              <span className="font-mono">{provider.defaultModel ?? "—"}</span>
            </Row>
            <Row label="对话模型">{provider.models.length ? `${provider.models.length} 个：${provider.models.slice(0, 6).join("、")}${provider.models.length > 6 ? "…" : ""}` : "—"}</Row>
            <Row label="内网地址">{provider.allowPrivateNetwork ? "允许" : "不允许"}</Row>
            <Row label="使用中的 Agent">{provider.agentCount}</Row>
          </DL>
          {capabilityModels.length > 0 && (
            <div className="mt-2 border-t border-dashed border-line pt-2">
              <div className="text-xs text-ink-3">语音识别 / 嵌入 / 重排序模型</div>
              <CapabilityModelList providerId={provider.id} baseUrl={provider.baseUrl} models={capabilityModels} />
            </div>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-line pt-3">
        <EditProviderButton provider={provider} canManageShared={canManageShared} capabilityModels={capabilityModels} />
        <Button
          variant="ghost"
          loading={pending}
          onClick={() =>
            run(() => testAiProviderAction({ id: provider.id, kind: provider.kind, baseUrl: provider.baseUrl }), {
              refresh: false,
              onSuccess: (r) => (r.ok ? toast.success(`${r.message} · ${r.latencyMs}ms`) : toast.error(r.message)),
            })
          }
        >
          <PlugZap className="size-3.5" />
          测试连接
        </Button>
        <ConfirmButton
          variant="ghost"
          danger
          title={`删除「${provider.name}」`}
          description={provider.agentCount ? `仍有 ${provider.agentCount} 个 Agent 在使用该服务，需先删除或改用其他服务。` : "删除后 API Key 一并销毁，此操作不可撤销。"}
          confirmText="删除"
          onConfirm={() => run(() => deleteAiProviderAction(provider.id), { success: "已删除" })}
        >
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      </div>
    </Card>
  );
}

// ── Agent ──

type AgentForm = {
  name: string;
  title: string;
  avatarColor: string;
  providerId: string;
  /** Hermes Agent：绑定的 profile（人设 / 记忆 / 模型由它决定） */
  hermesProfileId: string;
  modelOverride: string;
  systemPrompt: string;
  /** Hermes 助手的人设提示词 */
  personaPrompt: string;
  temperature: string;
  enabledTools: AiToolName[];
  visibility: AiAgentVisibility;
  visibleRoleIds: string[];
  enabled: boolean;
};

function AgentFields({
  form,
  setForm,
  data,
  editing,
}: {
  form: AgentForm;
  setForm: (f: AgentForm) => void;
  data: AiSettingsData | Pick<AiSettingsData, "providerOptions" | "canManageShared" | "roles">;
  /** 正在编辑的 Agent：共享记忆提示只数「其他」助手，不把自己算进去 */
  editing?: Pick<AiAgentView, "id" | "hermesProfileId">;
}) {
  const shared = form.visibility !== "PRIVATE";
  const options: AiProviderOption[] = data.providerOptions.filter((p) => !shared || p.scope === "SYSTEM");
  const provider = data.providerOptions.find((p) => p.id === form.providerId);
  const hermes = provider?.kind === "HERMES";
  const profiles = provider?.hermesProfiles ?? [];
  const profile = profiles.find((p) => p.id === form.hermesProfileId) ?? profiles[0] ?? null;
  const otherAgentsOnProfile = profile ? profile.agentCount - (editing && editing.hermesProfileId === profile.id ? 1 : 0) : 0;
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  return (
    <div className="grid grid-cols-1 gap-3 pb-2 sm:grid-cols-2">
      <Field label="名称" required>
        <Input value={form.name} maxLength={30} placeholder="例如：Hermes 助手" onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </Field>
      <Field label="副标题">
        <Input value={form.title} maxLength={30} placeholder="在通讯录与会话头展示" onChange={(e) => setForm({ ...form, title: e.target.value })} />
      </Field>
      {data.canManageShared && (
        <Field label="可见范围" className="sm:col-span-2" hint={shared ? "共享 Agent 只能使用系统级服务；成员按自己的权限使用工具" : "仅你本人可见与使用（管理员也看不到）"}>
          <Select
            value={form.visibility}
            onChange={(e) => {
              const visibility = e.target.value as AiAgentVisibility;
              const keep = visibility === "PRIVATE" || data.providerOptions.find((p) => p.id === form.providerId)?.scope === "SYSTEM";
              setForm({ ...form, visibility, providerId: keep ? form.providerId : "", modelOverride: "", hermesProfileId: keep ? form.hermesProfileId : "" });
            }}
          >
            {(["PRIVATE", "ALL", "ROLES"] as const).map((v) => (
              <option key={v} value={v}>
                {AI_VISIBILITY_LABELS[v]}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {form.visibility === "ROLES" && (
        <div className="sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-ink-2">可见角色</span>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {data.roles.map((r) => (
              <Checkbox key={r.id} label={r.name} checked={form.visibleRoleIds.includes(r.id)} onChange={() => setForm({ ...form, visibleRoleIds: toggle(form.visibleRoleIds, r.id) })} />
            ))}
          </div>
        </div>
      )}
      <Field
        label={hermes ? "Hermes 连接" : "模型服务"}
        required
        hint={options.length ? undefined : shared ? "还没有可用的系统级服务，请先在「Hermes 连接」或「模型服务」中添加" : "请先在「Hermes 连接」或「模型服务」中添加"}
      >
        <Select
          value={form.providerId}
          onChange={(e) => {
            const next = data.providerOptions.find((p) => p.id === e.target.value);
            const firstProfile = next?.hermesProfiles.find((p) => p.name === "default") ?? next?.hermesProfiles[0];
            setForm({ ...form, providerId: e.target.value, modelOverride: "", hermesProfileId: next?.kind === "HERMES" ? (firstProfile?.id ?? "") : "" });
          }}
        >
          <option value="">请选择</option>
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}（{AI_PROVIDER_KIND_LABELS[p.kind]} · {p.scope === "SYSTEM" ? "系统" : "个人"}）
            </option>
          ))}
        </Select>
      </Field>
      {hermes ? (
        <Field label="profile" required hint="默认人设、记忆与模型由 profile 决定，OA 中不显示模型切换；下方可为这个助手单独加人设">
          {profiles.length ? (
            <Select value={profile?.id ?? ""} onChange={(e) => setForm({ ...form, hermesProfileId: e.target.value, modelOverride: "" })}>
              {profiles.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.enabled}>
                  {p.name}（{p.modelName}
                  {p.enabled ? "" : " · 已停用"}）
                </option>
              ))}
            </Select>
          ) : (
            <Input value="" disabled placeholder="该连接还没有 profile，请先添加" />
          )}
        </Field>
      ) : (
        <Field label="模型" hint="成员可在聊天中按会话切换（共享 Agent 限服务的模型列表）">
          {provider?.models.length ? (
            <Select value={form.modelOverride} onChange={(e) => setForm({ ...form, modelOverride: e.target.value })}>
              <option value="">跟随服务默认（{provider.defaultModel ?? provider.models[0]}）</option>
              {provider.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          ) : (
            <Input value={form.modelOverride} className="font-mono" placeholder="跟随服务默认" onChange={(e) => setForm({ ...form, modelOverride: e.target.value })} />
          )}
        </Field>
      )}
      {hermes && (
        <div className="rounded-md border border-line bg-sidebar px-3 py-2 text-xs leading-relaxed text-ink-2 sm:col-span-2" data-hermes-agent-note>
          <div className="mb-0.5 font-medium text-ink">Hermes 助手由 profile 决定</div>
          <ul className="list-disc space-y-0.5 pl-4">
            <li>记忆、模型都在 Hermes 侧：OA 不发送温度，也不提供模型切换；下方的「人设提示词」只作用于这个助手。</li>
            <li>绑定同一个 profile 的多个助手共享该 profile 的 Hermes 长期记忆、技能与人设；每个助手在每个 OA 会话中的对话上下文仍各自独立。</li>
            <li>需要互不干扰的记忆时，在 Hermes 中新建 profile（<code>hermes profile create &lt;name&gt;</code>），在 OA 添加同名 profile 再建助手。</li>
          </ul>
        </div>
      )}
      {hermes && profile && otherAgentsOnProfile > 0 && (
        <p className="rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-xs leading-relaxed text-ink-2 sm:col-span-2" data-hermes-shared-warning>
          profile「{profile.name}」下已有 {otherAgentsOnProfile} 个助手（其他）。它们共享这个 profile 的 Hermes 长期记忆、技能与人设；每个助手在每个 OA
          会话中的对话上下文仍各自独立。
        </p>
      )}
      {hermes && (
        <div className="sm:col-span-2">
          <PersonaEditor value={form.personaPrompt} onChange={(personaPrompt) => setForm({ ...form, personaPrompt })} />
        </div>
      )}
      {!hermes && (
        <>
          <SystemPromptField value={form.systemPrompt} onChange={(systemPrompt) => setForm({ ...form, systemPrompt })} />
          <Field label="温度" hint="0–2，留空使用服务默认">
            <Input type="number" min={0} max={2} step={0.1} value={form.temperature} onChange={(e) => setForm({ ...form, temperature: e.target.value })} />
          </Field>
        </>
      )}
      <div className="flex items-end pb-1">
        <Checkbox label="启用" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
      </div>
      <div className="rounded-md border border-line p-3 sm:col-span-2">
        <div className="mb-1 text-xs font-medium text-ink-2">内置工具</div>
        <p className="mb-2 text-xs text-ink-3">
          工具按「提问的人」自己的权限与数据范围执行，Agent 不会获得额外权限；每次回复最多调用 5 轮。写操作只生成待确认卡片，提问人本人确认后才会执行。
        </p>
        {hermes ? (
          <p className="mb-2 text-xs text-ink-3" data-hermes-mcp-hint>
            Hermes 通过 MCP 回调这些工具：需要在「Hermes 接入」中为该 profile 生成连接密钥并写入它自己的目录（<code>~/.hermes/</code> 或 <code>~/.hermes/profiles/&lt;name&gt;/</code>）。
          </p>
        ) : (
          <p className="mb-2 text-xs text-ink-3" data-builtin-proactive-hint>
            内置助手默认自带「主动发消息」与「定时任务（创建 / 查看 / 修改 / 删除）」能力，无需在此勾选；白名单与个人提醒可在助手卡片的「主动推送」中配置。
          </p>
        )}
        {(["read", "write"] as const).map((access) => (
          <div key={access} className="mt-2 first:mt-0">
            <div className="mb-1 text-[11px] text-ink-3">{access === "read" ? "只读查询" : "写操作（需本人确认）"}</div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {AI_TOOL_DEFS.filter((t) => t.access === access && !isBuiltinOnlyTool(t.name)).map((t) => (
                <Checkbox
                  key={t.name}
                  label={
                    <span>
                      {t.label}
                      <span className="ml-1 text-xs text-ink-3">{t.description}</span>
                    </span>
                  }
                  checked={form.enabledTools.includes(t.name)}
                  onChange={() => setForm({ ...form, enabledTools: toggle(form.enabledTools, t.name) })}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="sm:col-span-2">
        <span className="mb-1 block text-xs font-medium text-ink-2">头像颜色</span>
        <div className="flex items-center gap-3">
          <Avatar name={form.name || "?"} color={form.avatarColor} size={36} />
          <ColorPicker value={form.avatarColor} onChange={(c) => setForm({ ...form, avatarColor: c })} />
        </div>
      </div>
    </div>
  );
}

function SystemPromptField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  const voice = useTextareaVoice(id, value, onChange);
  return (
    <div className="sm:col-span-2">
      <div className="relative mb-1 flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-ink-2">
          系统提示词
        </label>
        <VoiceInputButton onText={voice.onText} className="p-1" barClassName="bottom-auto top-full mb-0 mt-1" />
      </div>
      <Textarea
        id={id}
        onFocus={voice.onFocus}
        rows={3}
        value={value}
        maxLength={4000}
        placeholder="例如：你是公司内部助手，回答简洁，使用中文。"
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function agentPayload(form: AgentForm) {
  const t = form.temperature.trim();
  return {
    name: form.name,
    title: form.title,
    avatarColor: form.avatarColor,
    providerId: form.providerId,
    hermesProfileId: form.hermesProfileId || null,
    modelOverride: form.modelOverride || null,
    systemPrompt: form.systemPrompt || null,
    personaPrompt: form.personaPrompt.trim() || null,
    temperature: t ? Number(t) : null,
    enabledTools: form.enabledTools,
    visibility: form.visibility,
    visibleRoleIds: form.visibility === "ROLES" ? form.visibleRoleIds : [],
    enabled: form.enabled,
  };
}

type AgentFormData = Pick<AiSettingsData, "providerOptions" | "canManageShared" | "roles">;

export function NewAgentButton({ data }: { data: AgentFormData }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const blank = (): AgentForm => {
    const first = data.providerOptions[0];
    const firstProfile = first?.hermesProfiles.find((p) => p.name === "default") ?? first?.hermesProfiles[0];
    return {
      name: "",
      title: "",
      avatarColor: PALETTE[7],
      providerId: first?.id ?? "",
      hermesProfileId: first?.kind === "HERMES" ? (firstProfile?.id ?? "") : "",
      modelOverride: "",
      systemPrompt: "",
      personaPrompt: "",
      temperature: "",
      enabledTools: [...AI_DEFAULT_AGENT_TOOLS],
      visibility: "PRIVATE",
      visibleRoleIds: [],
      enabled: true,
    };
  };
  const [form, setForm] = useState(blank);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(blank());
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary" aria-label="新建 Agent">
          <Plus className="size-3.5" />
          <span>
            新建<span className="max-sm:hidden"> Agent</span>
          </span>
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title="新建 AI Agent"
        description="Agent 会作为联系人出现在通讯录与 IM 中：单聊直接对话，群聊中 @ 它或回复它的消息时回复。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={personaLength(form.personaPrompt) > HERMES_PERSONA_MAX}
              onClick={() => run(() => createAiAgentAction(agentPayload(form)), { success: `已创建「${form.name}」`, onSuccess: () => setOpen(false) })}
            >
              创建
            </Button>
          </>
        }
      >
        <AgentFields form={form} setForm={setForm} data={data} />
      </DialogContent>
    </Dialog>
  );
}

function EditAgentButton({ agent, data }: { agent: AiAgentView; data: AgentFormData }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const initial: AgentForm = {
    name: agent.name,
    title: agent.title ?? "",
    avatarColor: agent.avatarColor,
    providerId: agent.providerId,
    hermesProfileId: agent.hermesProfileId ?? "",
    modelOverride: agent.modelOverride ?? "",
    systemPrompt: agent.systemPrompt ?? "",
    personaPrompt: agent.personaPrompt ?? "",
    temperature: agent.temperature != null ? String(agent.temperature) : "",
    enabledTools: agent.enabledTools.filter((t): t is AiToolName => AI_TOOL_DEFS.some((d) => d.name === t) && !isBuiltinOnlyTool(t)),
    visibility: agent.visibility,
    visibleRoleIds: agent.visibleRoleIds,
    enabled: agent.enabled,
  };
  const [form, setForm] = useState(initial);
  // 编辑时保留当前服务（即使它不在可选列表中，例如已停用的系统服务）
  const withCurrent: AgentFormData = data.providerOptions.some((p) => p.id === agent.providerId)
    ? data
    : {
        ...data,
        providerOptions: [
          ...data.providerOptions,
          {
            id: agent.providerId,
            name: agent.providerName,
            kind: agent.providerKind,
            scope: agent.providerScope,
            models: [],
            defaultModel: null,
            hermesProfiles: agent.hermesProfileId
              ? [{ id: agent.hermesProfileId, name: agent.hermesProfileName ?? agent.hermesProfileId, modelName: agent.effectiveModel ?? "", enabled: true, agentCount: agent.profileAgentCount }]
              : [],
          },
        ],
      };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(initial);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost">
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`编辑「${agent.name}」`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={personaLength(form.personaPrompt) > HERMES_PERSONA_MAX}
              onClick={() => run(() => updateAiAgentAction({ ...agentPayload(form), id: agent.id }), { success: "已保存", onSuccess: () => setOpen(false) })}
            >
              保存
            </Button>
          </>
        }
      >
        <AgentFields form={form} setForm={setForm} data={withCurrent} editing={agent} />
      </DialogContent>
    </Dialog>
  );
}

function AgentCard({ agent, data, proactive }: { agent: AiAgentView; data: AgentFormData; proactive?: ProactiveSummary }) {
  const { run } = useAction();
  const roleNames = agent.visibleRoleIds.map((id) => data.roles.find((r) => r.id === id)?.name ?? "（已删除角色）");
  return (
    <Card className="p-4" data-agent-card={agent.name}>
      <div className="flex items-start gap-3">
        <Avatar name={agent.name} color={agent.avatarColor} size={40} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{agent.name}</span>
            <KindBadge kind={agent.providerKind} />
            <Badge color={agent.visibility === "PRIVATE" ? "gray" : "orange"}>{AI_VISIBILITY_LABELS[agent.visibility]}</Badge>
            {agent.enabled ? <Badge color="green">已启用</Badge> : <Badge color="red">已停用</Badge>}
            <ProactiveBadge summary={proactive} />
          </div>
          <div className="mt-0.5 text-xs text-ink-3">{agent.title || "—"}</div>
          <DL>
            <Row label="模型服务">
              {agent.providerName}（{agent.providerScope === "SYSTEM" ? "系统" : "个人"}）
            </Row>
            {agent.providerKind === "HERMES" && (
              <Row label="Hermes profile">
                <span className="font-mono">{agent.hermesProfileName ?? "—"}</span>
                {agent.profileAgentCount > 1 && <span className="ml-1 text-ink-3">（{agent.profileAgentCount} 个助手共享记忆）</span>}
              </Row>
            )}
            <Row label="模型">
              <span className="font-mono">{agent.effectiveModel ?? "—"}</span>
              {agent.providerKind !== "HERMES" && !agent.modelOverride && <span className="ml-1 text-ink-3">（服务默认）</span>}
              {agent.providerKind === "HERMES" && <span className="ml-1 text-ink-3">（由 profile 决定）</span>}
            </Row>
            {agent.providerKind === "HERMES" && agent.manageable && (
              <Row label="人设">
                {agent.personaPrompt ? (
                  <span className="line-clamp-2" title={agent.personaPrompt} data-agent-persona>
                    {agent.personaPrompt}
                  </span>
                ) : (
                  <span className="text-ink-3">未设置（沿用 profile 人设）</span>
                )}
              </Row>
            )}
            <Row label="内置工具">
              {(() => {
                const biz = agent.enabledTools.filter((t) => !isBuiltinOnlyTool(t));
                const list = biz.length ? biz.map(aiToolLabel).join("、") : "未启用";
                return agent.providerKind !== "HERMES" ? `${list}（自带主动发消息与定时任务）` : list;
              })()}
            </Row>
            {agent.visibility === "ROLES" && agent.manageable && <Row label="可见角色">{roleNames.join("、") || "—"}</Row>}
          </DL>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-line pt-3">
        {agent.manageable && (
          <>
            <EditAgentButton agent={agent} data={data} />
            <ConfirmButton
              variant="ghost"
              danger={agent.enabled}
              title={agent.enabled ? `停用「${agent.name}」` : `启用「${agent.name}」`}
              description={agent.enabled ? "停用后不再回复，并从通讯录与选人中隐藏。" : "启用后恢复回复。"}
              confirmText={agent.enabled ? "停用" : "启用"}
              onConfirm={() => run(() => setAiAgentEnabledAction(agent.id, !agent.enabled), { success: agent.enabled ? "已停用" : "已启用" })}
            >
              <Power className="size-3.5" />
              {agent.enabled ? "停用" : "启用"}
            </ConfirmButton>
            <ConfirmButton
              variant="ghost"
              danger
              title={`删除「${agent.name}」`}
              description="删除 Agent 配置与会话上下文，机器人账号保留为停用状态以显示历史消息。此操作不可撤销。"
              confirmText="删除"
              onConfirm={() => run(() => deleteAiAgentAction(agent.id), { success: "已删除" })}
            >
              <Trash2 className="size-3.5" />
              删除
            </ConfirmButton>
          </>
        )}
        {agent.providerKind !== "HERMES" && <AgentProactiveButton agentId={agent.id} agentName={agent.name} />}
        <span className="flex-1" />
        {agent.enabled && (
          <LinkButton variant="default" href={`/messages?to=${agent.botUserId}`}>
            <MessageSquare className="size-3.5" />
            发消息
          </LinkButton>
        )}
      </div>
    </Card>
  );
}

function CardList({ children, empty }: { children: ReactNode[]; empty: ReactNode }) {
  return children.length ? <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">{children}</div> : <Card className="p-4">{empty}</Card>;
}

export function AiAgentsTab({ data, proactive = {} }: { data: AiSettingsData; proactive?: Record<string, ProactiveSummary> }) {
  const managedIds = new Set([...data.myAgents, ...data.sharedAgents].map((a) => a.id));
  const available = data.availableAgents.filter((a) => !managedIds.has(a.id));
  return (
    <>
      <Section title="我的 Agent">
        <CardList
          empty={
            <EmptyState
              icon={<Sparkles />}
              title="还没有我的 Agent"
              description={data.providerOptions.length ? "点击右上角「新建 Agent」，创建仅你可见的 AI 助手。" : "先在「模型服务」中添加 Hermes Agent、OpenAI 兼容、Anthropic 或 Gemini 服务，再创建 Agent。"}
            />
          }
        >
          {data.myAgents.map((a) => (
            <AgentCard key={a.id} agent={a} data={data} proactive={proactive[a.id]} />
          ))}
        </CardList>
      </Section>
      {data.canManageShared && (
        <Section title="共享 Agent（全员 / 指定角色）">
          <CardList empty={<EmptyState icon={<Bot />} title="暂无共享 Agent" description="新建 Agent 时将可见范围设为「全员可用」或「指定角色」。" />}>
            {data.sharedAgents.map((a) => (
              <AgentCard key={a.id} agent={a} data={data} proactive={proactive[a.id]} />
            ))}
          </CardList>
        </Section>
      )}
      {available.length > 0 && (
        <Section title="对我开放的 Agent">
          <CardList empty={null}>
            {available.map((a) => (
              <AgentCard key={a.id} agent={a} data={data} proactive={proactive[a.id]} />
            ))}
          </CardList>
        </Section>
      )}
    </>
  );
}

export function AiProvidersTab({ data, caps }: { data: AiSettingsData; caps: CapabilitySettingsData }) {
  return (
    <>
      <Section title="语音识别 / 嵌入 / 重排序默认模型">
        <CapabilityDefaultsSection caps={caps} canManageShared={data.canManageShared} canUseAi={data.canUseAi} />
      </Section>
      <Section title="我的模型服务">
        <CardList empty={<EmptyState icon={<Server />} title="还没有个人模型服务" description="添加后仅你本人可见，API Key 加密保存且不会再次显示明文。" />}>
          {data.personalProviders.map((p) => (
            <ProviderCard key={p.id} provider={p} canManageShared={data.canManageShared} capabilityModels={caps.byProvider[p.id] ?? []} />
          ))}
        </CardList>
      </Section>
      {data.canManageShared && (
        <Section title="系统级模型服务">
          <CardList empty={<EmptyState icon={<Server />} title="暂无系统级模型服务" description="系统级服务可供共享 Agent 使用，成员看不到地址与密钥。" />}>
            {data.systemProviders.map((p) => (
              <ProviderCard key={p.id} provider={p} canManageShared capabilityModels={caps.byProvider[p.id] ?? []} />
            ))}
          </CardList>
        </Section>
      )}
    </>
  );
}
