"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Bot, ChevronDown, ChevronRight, Download, KeyRound, MessageSquare, MessageSquarePlus, Pencil, PlugZap, Plus, Power, Radar, Server, Trash2, UserRound } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { Card, EmptyState, Section } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { HERMES_DEFAULT_MODEL, HERMES_DEFAULT_PORT } from "@/lib/ai/shared";
import { defaultHermesDashboardUrl, hermesProfileConfigDir, HERMES_DEFAULT_PROFILE } from "@/lib/ai/hermes";
import type { AiProviderView, AiSettingsData } from "@/lib/ai/admin";
import type { HermesDiscovery, HermesProfileTestResult } from "@/lib/ai/admin";
import {
  createAiProviderAction,
  createHermesProfileAction,
  deleteAiProviderAction,
  deleteHermesProfileAction,
  discoverHermesProfilesAction,
  openHermesProfileChatAction,
  testHermesProfileAction,
  updateAiProviderAction,
  updateHermesProfileAction,
} from "@/app/(app)/settings/ai/actions";
import { HermesPairSyncButton } from "./ai-hermes-pair";
import { agentDraftUrl, useGuidedOpen } from "./ai-agent-guide";

type ConnectionForm = {
  name: string;
  scope: "PERSONAL" | "SYSTEM";
  baseUrl: string;
  dashboardUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  allowPrivateNetwork: boolean;
  enabled: boolean;
};

type ProfileForm = {
  name: string;
  apiKey: string;
  clearApiKey: boolean;
  baseUrlOverride: string;
  modelName: string;
  enabled: boolean;
};

function blankConnection(): ConnectionForm {
  return {
    name: "Hermes Agent",
    scope: "PERSONAL",
    baseUrl: `http://127.0.0.1:${HERMES_DEFAULT_PORT}`,
    dashboardUrl: "",
    apiKey: "",
    clearApiKey: false,
    allowPrivateNetwork: true,
    enabled: true,
  };
}

const DEFAULT_PROFILE_OF = (c: AiProviderView) => c.hermesProfiles.find((p) => p.isDefault) ?? c.hermesProfiles[0] ?? null;

function ConnectionFields({
  form,
  setForm,
  editing,
  canManageShared,
}: {
  form: ConnectionForm;
  setForm: (f: ConnectionForm) => void;
  editing?: AiProviderView;
  canManageShared: boolean;
}) {
  const defaultProfile = editing ? DEFAULT_PROFILE_OF(editing) : null;
  const dash = form.dashboardUrl || (form.baseUrl ? defaultHermesDashboardUrl(form.baseUrl) : "");
  return (
    <div className="grid grid-cols-1 gap-3 pb-2 sm:grid-cols-2">
      <div className="rounded-md border border-line bg-sidebar px-3 py-2 text-xs leading-relaxed text-ink-2 sm:col-span-2" data-hermes-connection-hint>
        <div className="mb-0.5 font-medium text-ink">一条连接 = 一台 Hermes（API Server 根地址）</div>
        <ul className="list-disc space-y-0.5 pl-4">
          <li>
            连接下的每个 profile 都是独立的 Hermes Agent：自己的记忆、人设、技能和 <code>API_SERVER_KEY</code>。
          </li>
          <li>
            默认 profile 走根路径；其他 profile 走 <code>/p/&lt;name&gt;/</code>（Hermes 多 profile 网关默认开启 multiplex）。
          </li>
          <li>新建时这里填的是默认 profile（{HERMES_DEFAULT_PROFILE}）的 Key，其他 profile 保存后单独添加。</li>
        </ul>
      </div>
      <Field label="名称" required>
        <Input value={form.name} maxLength={40} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </Field>
      <Field label="归属" hint="系统级连接可供共享 Agent 使用；个人连接与密钥仅你本人可见">
        {canManageShared ? (
          <Select value={editing?.scope ?? form.scope} disabled={!!editing} onChange={(e) => setForm({ ...form, scope: e.target.value as ConnectionForm["scope"] })}>
            <option value="PERSONAL">个人（仅自己）</option>
            <option value="SYSTEM">系统级（管理员维护）</option>
          </Select>
        ) : (
          <Input value="个人（仅自己）" disabled />
        )}
      </Field>
      <Field label="API Server 地址" required className="sm:col-span-2" hint={`例如 http://192.168.1.10:${HERMES_DEFAULT_PORT}；末尾的 /v1 可写可不写`}>
        <Input value={form.baseUrl} className="font-mono" onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />
      </Field>
      <Field
        label="Dashboard 地址（可选）"
        className="sm:col-span-2"
        hint={`用于自动发现 profile：Hermes Dashboard 的公开接口 /api/status 会返回全部 profile（默认 9119 端口）。留空自动推导为 ${dash || "—"}`}
      >
        <Input value={form.dashboardUrl} className="font-mono" placeholder={dash || "http://192.168.1.10:9119"} onChange={(e) => setForm({ ...form, dashboardUrl: e.target.value })} />
      </Field>
      <Field
        label="默认 profile 的 API_SERVER_KEY"
        className="sm:col-span-2"
        hint={defaultProfile?.apiKeyMask ? `${defaultProfile.apiKeyMask}，留空则保持不变；明文不会再次显示` : "加密保存；每个 profile 有自己的 Key"}
      >
        <Input
          type="password"
          autoComplete="new-password"
          value={form.apiKey}
          disabled={form.clearApiKey}
          className="font-mono"
          placeholder={defaultProfile?.apiKeyMask ? "已配置，留空则保持不变" : "未配置"}
          onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
        />
      </Field>
      {defaultProfile?.apiKeyMask && (
        <Checkbox className="-mt-1 sm:col-span-2" label="清除默认 profile 的 API Key" checked={form.clearApiKey} onChange={(e) => setForm({ ...form, clearApiKey: e.target.checked })} />
      )}
      <div className="flex flex-col justify-end gap-1.5 pb-1">
        <Checkbox label="允许内网 / 本机地址" checked={form.allowPrivateNetwork} onChange={(e) => setForm({ ...form, allowPrivateNetwork: e.target.checked })} />
        <Checkbox label="启用" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
      </div>
    </div>
  );
}

/** 新建连接：先建连接 + 默认 profile，再在卡片里发现 / 添加其他 profile；从「新建 Agent」引导进入时保存后回到新建助手 */
export function NewHermesConnectionButton({ canManageShared, autoOpen, backToAgent }: { canManageShared: boolean; autoOpen?: boolean; backToAgent?: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const { open, setOpen, guided } = useGuidedOpen(autoOpen, backToAgent);
  const [form, setForm] = useState(blankConnection);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(blankConnection());
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary" aria-label="添加 Hermes 连接">
          <Plus className="size-3.5" />
          <span>添加 Hermes 连接</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title="添加 Hermes 连接"
        description="先连接 Hermes 的 API Server，保存后可自动发现并添加它下面的 profile。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(
                  () =>
                    createAiProviderAction({
                      name: form.name,
                      kind: "HERMES",
                      scope: form.scope,
                      baseUrl: form.baseUrl,
                      apiKey: form.apiKey || undefined,
                      models: [],
                      defaultModel: null,
                      allowPrivateNetwork: form.allowPrivateNetwork,
                      enabled: form.enabled,
                      hermesDashboardUrl: form.dashboardUrl || null,
                    }),
                  {
                    success: guided ? `已添加「${form.name}」，接着创建你的助手` : `已添加「${form.name}」`,
                    refresh: !guided,
                    onSuccess: (r) => {
                      setOpen(false);
                      if (guided) router.push(agentDraftUrl(r.id));
                    },
                  },
                )
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ConnectionFields form={form} setForm={setForm} canManageShared={canManageShared} />
      </DialogContent>
    </Dialog>
  );
}

function EditConnectionButton({ connection }: { connection: AiProviderView }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const initial: ConnectionForm = {
    name: connection.name,
    baseUrl: connection.baseUrl,
    dashboardUrl: connection.hermesDashboardUrl ?? "",
    apiKey: "",
    clearApiKey: false,
    scope: connection.scope,
    allowPrivateNetwork: connection.allowPrivateNetwork,
    enabled: connection.enabled,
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
          编辑连接
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`编辑「${connection.name}」`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(
                  () =>
                    updateAiProviderAction({
                      id: connection.id,
                      name: form.name,
                      kind: "HERMES",
                      baseUrl: form.baseUrl,
                      apiKey: form.clearApiKey ? undefined : form.apiKey || undefined,
                      clearApiKey: form.clearApiKey,
                      models: [],
                      defaultModel: null,
                      allowPrivateNetwork: form.allowPrivateNetwork,
                      enabled: form.enabled,
                      hermesDashboardUrl: form.dashboardUrl || null,
                    }),
                  { success: "已保存", onSuccess: () => setOpen(false) },
                )
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ConnectionFields form={form} setForm={setForm} editing={connection} canManageShared />
      </DialogContent>
    </Dialog>
  );
}

function ProfileFields({ form, setForm, editing, isDefault }: { form: ProfileForm; setForm: (f: ProfileForm) => void; editing?: boolean; isDefault?: boolean }) {
  return (
    <div className="grid grid-cols-1 gap-3 pb-2 sm:grid-cols-2">
      <Field label="profile 名称" required hint={editing ? (isDefault ? "默认 profile 不能改名" : "改名后 Hermes 侧目录也要一致") : `与 Hermes 的 ~/.hermes/profiles/<name>/ 一致；默认 profile 固定为 ${HERMES_DEFAULT_PROFILE}`}>
        <Input value={form.name} maxLength={40} disabled={editing && isDefault} className="font-mono" placeholder="例如 research" onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </Field>
      <Field label="模型 id" hint={`该 profile 的 /v1/models 返回的 id，通常就是 profile 名；默认 profile 是 ${HERMES_DEFAULT_MODEL}`}>
        <Input value={form.modelName} maxLength={200} className="font-mono" placeholder={form.name || HERMES_DEFAULT_MODEL} onChange={(e) => setForm({ ...form, modelName: e.target.value })} />
      </Field>
      <Field label="API_SERVER_KEY" className="sm:col-span-2" hint={editing ? "留空则保持不变；每个 profile 的 Key 只能访问该 profile" : "该 profile 自己的 Key，加密保存"}>
        <Input
          type="password"
          autoComplete="new-password"
          value={form.apiKey}
          disabled={form.clearApiKey}
          className="font-mono"
          placeholder={editing ? "已配置，留空则保持不变" : "未配置"}
          onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
        />
      </Field>
      {editing && (
        <Checkbox className="-mt-1 sm:col-span-2" label="清除已保存的 API_SERVER_KEY" checked={form.clearApiKey} onChange={(e) => setForm({ ...form, clearApiKey: e.target.checked })} />
      )}
      <Field
        label="独立地址（可选）"
        className="sm:col-span-2"
        hint="该 profile 单独监听了一个端口时填写；留空走 /p/<name>/ 前缀（推荐，Hermes multiplex 默认开启）"
      >
        <Input value={form.baseUrlOverride} className="font-mono" placeholder="http://192.168.1.10:8643" onChange={(e) => setForm({ ...form, baseUrlOverride: e.target.value })} />
      </Field>
      <div className="flex items-end pb-1">
        <Checkbox label="启用" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
      </div>
    </div>
  );
}

function NewProfileButton({ connection, defaults }: { connection: AiProviderView; defaults?: { name: string; modelName?: string | null } }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const blank = (): ProfileForm => ({ name: defaults?.name ?? "", apiKey: "", clearApiKey: false, baseUrlOverride: "", modelName: defaults?.modelName ?? "", enabled: true });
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
        <Button variant="default" aria-label={`为 ${connection.name} 添加 profile`}>
          <Plus className="size-3.5" />
          添加 profile
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`为「${connection.name}」添加 profile`}
        description="profile 是 Hermes 侧的真实配置（人设、记忆、技能、Key），OA 只记录名字与 Key。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(
                  () =>
                    createHermesProfileAction({
                      providerId: connection.id,
                      name: form.name,
                      apiKey: form.apiKey || undefined,
                      baseUrlOverride: form.baseUrlOverride || null,
                      modelName: form.modelName || null,
                      enabled: form.enabled,
                    }),
                  { success: `已添加 profile「${form.name}」`, onSuccess: () => setOpen(false) },
                )
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ProfileFields form={form} setForm={setForm} />
        <p className="text-xs text-ink-3">
          目录：<code>{form.name ? hermesProfileConfigDir(form.name) : "~/.hermes/profiles/<name>/"}</code>
        </p>
      </DialogContent>
    </Dialog>
  );
}

function EditProfileButton({ connection, profile }: { connection: AiProviderView; profile: AiProviderView["hermesProfiles"][number] }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const initial: ProfileForm = { name: profile.name, apiKey: "", clearApiKey: false, baseUrlOverride: profile.baseUrlOverride ?? "", modelName: profile.modelName, enabled: profile.enabled };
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
        <Button variant="ghost" aria-label={`编辑 profile ${profile.name}`}>
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`编辑 profile「${profile.name}」`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(
                  () =>
                    updateHermesProfileAction({
                      id: profile.id,
                      providerId: connection.id,
                      name: form.name,
                      apiKey: form.clearApiKey ? undefined : form.apiKey || undefined,
                      clearApiKey: form.clearApiKey,
                      baseUrlOverride: form.baseUrlOverride || null,
                      modelName: form.modelName || null,
                      enabled: form.enabled,
                    }),
                  { success: "已保存", onSuccess: () => setOpen(false) },
                )
              }
            >
              保存
            </Button>
          </>
        }
      >
        <ProfileFields form={form} setForm={setForm} editing isDefault={profile.isDefault} />
        <p className="mt-1 text-xs text-ink-3">
          配置目录：<code>{hermesProfileConfigDir(profile.name)}</code>
        </p>
      </DialogContent>
    </Dialog>
  );
}

/**
 * profile 卡片的快捷开聊：有可见助手时「去聊天」（复用首个启用的助手），没有时「建助手并开聊」（新建仅自己可见的默认助手）；
 * 两者都在服务端确保私聊会话后跳转到该会话。
 */
function ProfileChatButton({ connection, profile, canUseAi }: { connection: AiProviderView; profile: AiProviderView["hermesProfiles"][number]; canUseAi: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const agent = profile.chatAgents[0] ?? null;
  const blocked = !canUseAi
    ? "需要 AI 助手使用权限（ai:use）"
    : !connection.enabled
      ? "连接已停用，启用后才能开聊"
      : !profile.enabled
        ? "profile 已停用，启用后才能开聊"
        : agent && !agent.enabled
          ? `助手「${agent.name}」已停用，可在「我的机器人」中启用`
          : null;
  const label = agent ? "去聊天" : "建助手并开聊";
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" data-hermes-profile-chat={agent ? "chat" : "create"}>
      <Button
        variant={agent ? "default" : "primary"}
        loading={pending}
        disabled={!!blocked}
        title={blocked ?? (agent ? `与「${agent.name}」私聊` : "新建仅自己可见的默认助手，并直接进入私聊")}
        aria-label={`${label}：profile ${profile.name}`}
        onClick={() =>
          run(() => openHermesProfileChatAction(profile.id), {
            refresh: false,
            onSuccess: (r) => {
              toast.success(r.created ? `已创建助手「${r.agentName}」，正在进入聊天` : `正在打开与「${r.agentName}」的聊天`);
              router.push(`/messages/${r.conversationId}`);
            },
          })
        }
      >
        {agent ? <MessageSquare className="size-3.5" /> : <MessageSquarePlus className="size-3.5" />}
        {label}
      </Button>
      {agent && !blocked && (
        <span className="min-w-0 truncate text-xs text-ink-3" data-hermes-profile-chat-agent>
          {agent.name}
          {profile.chatAgents.length > 1 ? `（另有 ${profile.chatAgents.length - 1} 个助手，见「我的机器人」）` : ""}
        </span>
      )}
      {blocked && (
        <span className="min-w-0 text-xs text-ink-3" data-hermes-profile-chat-blocked>
          {blocked}
        </span>
      )}
    </span>
  );
}

function ProfileRow({ connection, profile, canUseAi }: { connection: AiProviderView; profile: AiProviderView["hermesProfiles"][number]; canUseAi: boolean }) {
  const { run, pending } = useAction();
  const [result, setResult] = useState<HermesProfileTestResult | null>(null);
  return (
    <div className="rounded-md border border-line p-3" data-hermes-profile={profile.name}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm text-ink">{profile.name}</span>
        {profile.isDefault && <Badge color="blue">默认</Badge>}
        {profile.enabled ? <Badge color="green">已启用</Badge> : <Badge color="red">已停用</Badge>}
        {profile.agentCount > 1 && <Badge color="orange">{profile.agentCount} 个助手共享记忆</Badge>}
        {profile.lastTestOk === false && <Badge color="red">上次测试失败</Badge>}
      </div>
      <dl className="mt-2 grid grid-cols-[86px_1fr] gap-x-3 gap-y-1 text-xs sm:grid-cols-[96px_1fr]">
        <dt className="text-ink-3">请求地址</dt>
        <dd className="min-w-0 break-all font-mono text-ink-2">{profile.baseUrl}</dd>
        <dt className="text-ink-3">模型</dt>
        <dd className="font-mono text-ink-2">{profile.modelName}</dd>
        <dt className="text-ink-3">API Key</dt>
        <dd className="text-ink-2" data-hermes-profile-key>
          {profile.apiKeyMask ?? "未配置"}
        </dd>
        <dt className="text-ink-3">配置目录</dt>
        <dd className="min-w-0 break-all font-mono text-ink-2">{hermesProfileConfigDir(profile.name)}</dd>
        <dt className="text-ink-3">使用中</dt>
        <dd className="text-ink-2">{profile.agentCount} 个助手</dd>
      </dl>
      <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-line pt-2">
        <ProfileChatButton connection={connection} profile={profile} canUseAi={canUseAi} />
        <Button
          variant="ghost"
          loading={pending}
          onClick={() =>
            run(() => testHermesProfileAction({ id: profile.id, name: profile.name }), {
              refresh: false,
              onSuccess: (r) => {
                setResult(r);
                if (r.ok) toast.success(r.message);
                else if (r.unknownProfile) toast.error(r.message);
                else if (r.needsKey) toast.error(r.message);
                else toast.error(r.message);
              },
            })
          }
        >
          <PlugZap className="size-3.5" />
          测试
        </Button>
        <EditProfileButton connection={connection} profile={profile} />
        {!profile.isDefault && (
          <ConfirmButton
            variant="ghost"
            danger
            title={`删除 profile「${profile.name}」`}
            description={profile.agentCount ? `仍有 ${profile.agentCount} 个助手使用该 profile。` : "只删除 OA 里的记录，Hermes 侧的 profile 目录不受影响。"}
            confirmText="删除"
            onConfirm={() => run(() => deleteHermesProfileAction(profile.id), { success: "已删除" })}
          >
            <Trash2 className="size-3.5" />
            删除
          </ConfirmButton>
        )}
        {result && (
          <span className={cn("text-xs", result.ok ? "text-tag-green-ink" : "text-danger")} data-hermes-profile-test={result.ok ? "ok" : result.needsKey ? "key" : "fail"}>
            {result.ok ? "✓ " : "✗ "}
            {result.message}
            {result.latencyMs ? ` · ${result.latencyMs}ms` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

function ConnectionCard({ connection, canUseAi }: { connection: AiProviderView; canUseAi: boolean }) {
  const { run, pending } = useAction();
  const [discovery, setDiscovery] = useState<HermesDiscovery | null>(null);
  const [showProfiles, setShowProfiles] = useState(true);
  return (
    <Card className="p-4" data-hermes-connection={connection.name}>
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-sidebar text-ink-2">
          <Bot className="size-5 text-tag-purple-ink" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{connection.name}</span>
            <Badge color={connection.scope === "SYSTEM" ? "orange" : "gray"}>{connection.scope === "SYSTEM" ? "系统级" : "个人"}</Badge>
            {connection.enabled ? <Badge color="green">已启用</Badge> : <Badge color="red">已停用</Badge>}
          </div>
          <dl className="mt-2 grid grid-cols-[86px_1fr] gap-x-3 gap-y-1 text-xs sm:grid-cols-[96px_1fr]">
            <dt className="text-ink-3">API Server</dt>
            <dd className="min-w-0 break-all font-mono text-ink-2">{connection.baseUrl}</dd>
            <dt className="text-ink-3">Dashboard</dt>
            <dd className="min-w-0 break-all font-mono text-ink-2">{connection.hermesDashboardUrl ?? (defaultHermesDashboardUrl(connection.baseUrl) ?? "—")}</dd>
            <dt className="text-ink-3">内网地址</dt>
            <dd className="text-ink-2">{connection.allowPrivateNetwork ? "允许" : "不允许"}</dd>
          </dl>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-line pt-3">
        <HermesPairSyncButton connection={connection} />
        <Button
          variant="default"
          loading={pending}
          onClick={() =>
            run(() => discoverHermesProfilesAction({ providerId: connection.id }), {
              refresh: false,
              onSuccess: (r) => {
                setDiscovery(r);
                setShowProfiles(true);
                if (r.ok) toast.success(r.message);
                else toast.error(r.message);
              },
            })
          }
        >
          <Radar className="size-3.5" />
          发现 profile
        </Button>
        <NewProfileButton connection={connection} />
        <EditConnectionButton connection={connection} />
        <ConfirmButton
          variant="ghost"
          danger
          title={`删除连接「${connection.name}」`}
          description={connection.agentCount ? `仍有 ${connection.agentCount} 个助手使用该连接，需先删除或改用其他服务。` : "删除后连接下的 profile 与 Key 一并销毁（Hermes 服务器不做改动）。此操作不可撤销。"}
          confirmText="删除"
          onConfirm={() => run(() => deleteAiProviderAction(connection.id), { success: "已删除" })}
        >
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      </div>

      <div className="mt-3">
        <button type="button" className="mb-1.5 flex items-center gap-1 text-xs font-medium text-ink-2" onClick={() => setShowProfiles((v) => !v)}>
          {showProfiles ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          profile（{connection.hermesProfiles.length}）
        </button>
        {showProfiles && (
          <div className="space-y-2" data-hermes-profile-list>
            {connection.hermesProfiles.length ? (
              connection.hermesProfiles.map((p) => <ProfileRow key={p.id} connection={connection} profile={p} canUseAi={canUseAi} />)
            ) : (
              <p className="text-xs text-ink-3">还没有 profile：点击「发现 profile」或手动添加。</p>
            )}
          </div>
        )}
      </div>

      {discovery && (
        <div className="mt-3 rounded-md border border-line bg-sidebar p-3 text-xs" data-hermes-discovery>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">发现结果</span>
            <Badge color={discovery.source === "dashboard" ? "green" : "gray"}>{discovery.source === "dashboard" ? "Dashboard 自动发现" : "手动填写"}</Badge>
            {discovery.gatewayMode && <Badge color="blue">网关：{discovery.gatewayMode}</Badge>}
            {discovery.dashboardUrl && <span className="font-mono text-ink-3">{discovery.dashboardUrl}</span>}
          </div>
          <p className="mb-2 leading-relaxed text-ink-2">{discovery.message}</p>
          <div className="space-y-1.5">
            {discovery.profiles.map((p) => (
              <div key={p.name} className="flex flex-wrap items-center gap-2" data-hermes-discovered={p.name}>
                <span className="font-mono text-ink">{p.name}</span>
                {p.isDefault && <Badge color="blue">默认</Badge>}
                {p.status === "ok" ? <Badge color="green">已连通</Badge> : p.status === "key_required" ? <Badge color="orange">需要 Key</Badge> : <Badge color="red">未服务</Badge>}
                {p.known ? (
                  <span className="text-ink-3">已在 OA 中配置</span>
                ) : (
                  <NewProfileButton connection={connection} defaults={{ name: p.name, modelName: p.modelName }} />
                )}
                {p.message && <span className="text-ink-3">{p.message}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

export function AiHermesTab({ data }: { data: AiSettingsData }) {
  return (
    <>
      <Section title="Hermes 连接">
        {data.hermesConnections.length ? (
          <div className="grid grid-cols-1 gap-3">
            {data.hermesConnections.map((c) => (
              <ConnectionCard key={c.id} connection={c} canUseAi={data.canUseAi} />
            ))}
          </div>
        ) : (
          <Card className="p-4">
            <EmptyState
              icon={<Server />}
              title="还没有 Hermes 连接"
              description="点击右上角「添加 Hermes 连接」填写 Hermes API Server 地址（例如 http://192.168.1.10:8642）与其默认 profile 的 API_SERVER_KEY。"
            />
          </Card>
        )}
      </Section>
      <Section title="profile 与助手的关系">
        <Card className="space-y-2 p-4 text-xs leading-relaxed text-ink-2" data-hermes-guide>
          <p>
            <strong className="text-ink">profile 决定人设、记忆与模型。</strong>同一 profile 下的多个助手共享这份 profile 的 Hermes 长期记忆（MEMORY.md /
            USER.md）、技能与 SOUL 人设，并使用同一个模型；它们只是 OA 里的名字、头像、可见范围、内置工具不同。
          </p>
          <p>
            每个助手在每个 OA 会话中的对话上下文仍各自独立：OA 按 profile × 会话 × 助手 × 会话代次生成 Hermes session key，互不相同；
            要连长期记忆也互不干扰，请在 Hermes 中新建 profile（<code>hermes profile create &lt;name&gt;</code>），在 OA 里添加同名 profile，再为它创建助手。
          </p>
          <p className="flex items-center gap-1">
            <UserRound className="size-3.5" /> 系统级连接仅 AI 管理员可用来创建助手（共享 Agent 只能使用系统级连接）；个人连接与 Key 仅你本人可用，与其他成员完全隔离。
          </p>
          <p className="flex items-center gap-1 break-all">
            <KeyRound className="size-3.5" /> 每个 profile 的 Key 只能在它的 <code>~/.hermes/.env</code> 或 <code>~/.hermes/profiles/&lt;name&gt;/.env</code> 中配置，跨 profile 使用会被 Hermes 拒绝（401）。
          </p>
          <p className="flex items-center gap-1">
            <Download className="size-3.5" /> MCP 接入密钥也是每个 profile 一把，见「Hermes 接入」页。
          </p>
          <p className="flex items-center gap-1">
            <Power className="size-3.5" /> 停用 profile 后，绑定它的助手不再回复；重新启用即可恢复。
          </p>
        </Card>
      </Section>
    </>
  );
}
