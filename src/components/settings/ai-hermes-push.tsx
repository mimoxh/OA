"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Copy, Megaphone, MessageSquare, Plus, Star, Trash2, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/oa/switch";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import type { McpProfileView } from "@/lib/ai/mcp";
import {
  PUSH_HERMES_EXAMPLE,
  PUSH_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS,
  pushTargetDisplay,
  type PushConfigView,
  type PushTargetKind,
  type PushTargetView,
} from "@/lib/ai/hermes-push-shared";
import { getHermesPushConfigAction, saveHermesPushConfigAction } from "@/app/(app)/settings/ai/actions";

type DraftTarget = { kind: PushTargetKind; refId: string; name: string; isSelf: boolean; view: PushTargetView | null };
type Draft = { enabled: boolean; pushAgentId: string; ratePerMinute: number; ratePerHour: number; targets: DraftTarget[]; defaultKey: string | null };

const keyOf = (t: { kind: PushTargetKind; refId: string }) => `${t.kind}:${t.refId}`;

function draftOf(v: PushConfigView): Draft {
  const targets = v.targets.map((t): DraftTarget => ({ kind: t.kind, refId: t.refId, name: t.name, isSelf: t.isSelf, view: t }));
  const def = v.targets.find((t) => t.isDefault);
  return {
    enabled: v.enabled,
    pushAgentId: v.pushAgentId ?? "",
    ratePerMinute: v.ratePerMinute,
    ratePerHour: v.ratePerHour,
    targets,
    defaultKey: def ? keyOf(def) : targets[0] ? keyOf(targets[0]) : null,
  };
}

/** 「Hermes 接入」profile 卡片上的状态徽标 */
export function PushStatusBadge({ push }: { push: McpProfileView["push"] }) {
  if (!push?.enabled) return <Badge color="gray">主动推送未开启</Badge>;
  return (
    <Badge color="purple" className="max-w-full truncate">
      <span className="truncate" data-push-status>
        主动推送已开启{push.defaultLabel ? ` · 默认：${push.defaultLabel}` : ""}
      </span>
    </Badge>
  );
}

function CopyLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-3">
        <span className="min-w-0 truncate">{label}</span>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => void copyWithToast(value, `已复制${label}`)}>
          <Copy className="size-3" />
          复制
        </button>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-md border border-line bg-sidebar px-2.5 py-1.5 font-mono text-xs leading-relaxed text-ink">{value}</pre>
    </div>
  );
}

function TargetRow({ t, isDefault, onDefault, onRemove }: { t: DraftTarget; isDefault: boolean; onDefault: () => void; onRemove: () => void }) {
  const label = pushTargetDisplay(t);
  return (
    <li className="flex min-w-0 items-start gap-2 rounded-md border border-line px-2.5 py-2" data-push-target={label} data-push-target-kind={t.kind}>
      <span className="mt-0.5 shrink-0 text-ink-3">{t.kind === "dm" ? <MessageSquare className="size-4" /> : <Users className="size-4" />}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 break-words text-sm text-ink">{label}</span>
          <Badge color={t.kind === "dm" ? "blue" : "green"}>{t.kind === "dm" ? "私聊" : "群聊"}</Badge>
          {isDefault && <Badge color="orange">默认目标</Badge>}
        </div>
        {t.view?.problem && <div className="mt-0.5 text-xs text-danger">{t.view.problem}</div>}
        {t.view?.note && <div className="mt-0.5 text-xs text-ink-3">{t.view.note}</div>}
        {!t.view && <div className="mt-0.5 text-xs text-ink-3">保存后生效{t.kind === "group" ? "，会自动把发言助手加入该群" : ""}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {!isDefault && (
          <Button variant="ghost" size="xs" onClick={onDefault} aria-label={`设为默认：${label}`}>
            <Star className="size-3" />
            设为默认
          </Button>
        )}
        <IconButton onClick={onRemove} aria-label={`移除：${label}`} title="移除">
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
    </li>
  );
}

function PushDialog({ profile, onClose }: { profile: McpProfileView; onClose: () => void }) {
  const { run, pending: saving } = useAction();
  const [view, setView] = useState<PushConfigView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pickUser, setPickUser] = useState("");

  useEffect(() => {
    let alive = true;
    getHermesPushConfigAction(profile.profileId)
      .then((r) => {
        if (!alive) return;
        if (!r.ok) return setLoadError(r.error);
        setView(r.data);
        setDraft(draftOf(r.data));
      })
      .catch(() => alive && setLoadError("读取失败，请刷新页面后重试"));
    return () => {
      alive = false;
    };
  }, [profile.profileId]);

  const keys = useMemo(() => new Set(draft?.targets.map(keyOf) ?? []), [draft]);
  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const full = (draft?.targets.length ?? 0) >= PUSH_MAX_TARGETS;

  const addTarget = (t: Omit<DraftTarget, "view">) => {
    if (!draft || keys.has(keyOf(t)) || full) return;
    const targets = [...draft.targets, { ...t, view: null }];
    set({ targets, defaultKey: draft.defaultKey ?? keyOf(t) });
  };
  const removeTarget = (k: string) => {
    if (!draft) return;
    const targets = draft.targets.filter((t) => keyOf(t) !== k);
    set({ targets, defaultKey: draft.defaultKey === k ? (targets[0] ? keyOf(targets[0]) : null) : draft.defaultKey });
  };

  const save = () => {
    if (!draft) return;
    const def = draft.targets.find((t) => keyOf(t) === draft.defaultKey) ?? null;
    void run(
      () =>
        saveHermesPushConfigAction(profile.profileId, {
          enabled: draft.enabled,
          pushAgentId: draft.pushAgentId || null,
          ratePerMinute: draft.ratePerMinute,
          ratePerHour: draft.ratePerHour,
          targets: draft.targets.map((t) => ({ kind: t.kind, refId: t.refId })),
          defaultTarget: def ? { kind: def.kind, refId: def.refId } : null,
        }),
      {
        onSuccess: (data) => {
          setView(data.view);
          setDraft(draftOf(data.view));
          toast.success(data.view.enabled ? "已保存，主动推送已开启" : "已保存，主动推送未开启");
          if (data.joinedGroups.length) toast.success(`已把发言助手加入：${data.joinedGroups.join("、")}`);
          for (const w of data.warnings) toast.warning(w);
        },
      },
    );
  };

  const self = view?.userOptions.find((u) => u.isSelf) ?? null;
  const otherUsers = view?.userOptions.filter((u) => !u.isSelf && !keys.has(`dm:${u.id}`)) ?? [];
  const agent = view?.agentOptions.find((a) => a.id === draft?.pushAgentId) ?? null;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={`主动推送 · ${profile.profileName}`}
        description="允许 Hermes 的定时任务仅凭该 profile 的 MCP 连接密钥，以发言助手的身份向白名单内的私聊或群聊推送消息。"
        footer={
          <>
            <Button onClick={onClose}>关闭</Button>
            <Button variant="primary" loading={saving} disabled={!draft} onClick={save} data-push-save>
              保存
            </Button>
          </>
        }
      >
        {loadError ? (
          <div className="py-6 text-center text-sm text-danger">{loadError}</div>
        ) : !view || !draft ? (
          <div className="py-6 text-center text-sm text-ink-3">加载中…</div>
        ) : (
          <div className="min-w-0 space-y-4 pb-2" data-push-dialog={profile.profileName}>
            {(!view.mcpConfigured || !view.mcpEnabled || !view.connectionEnabled || !view.profileEnabled) && (
              <div className="rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-xs leading-relaxed text-ink-2">
                {!view.mcpConfigured
                  ? "该 profile 还没有生成 MCP 连接密钥：先在卡片上「生成连接密钥」并写入 Hermes，推送才能被调用。"
                  : !view.mcpEnabled
                    ? "该 profile 的 MCP 已停用：启用前所有推送请求都会被拒绝。"
                    : !view.connectionEnabled
                      ? "Hermes 连接已停用：启用前推送会被拒绝。"
                      : "该 profile 已停用：启用前推送会被拒绝。"}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-ink">开启主动推送</div>
                <div className="text-xs text-ink-3">默认关闭。关闭后 send_message 一律拒绝，list_push_targets 仍会返回开启指引。</div>
              </div>
              <Switch checked={draft.enabled} onChange={(v) => set({ enabled: v })} label="开启主动推送" />
            </div>

            <Field
              label="发言助手"
              required
              hint={
                view.agentOptions.length
                  ? "推送消息以该助手的头像和名称显示（收件人设置的备注昵称同样生效）。"
                  : "该 profile 下还没有你可用的助手：先在「Hermes 连接」中点击「建助手并开聊」。"
              }
            >
              <Select value={draft.pushAgentId} onChange={(e) => set({ pushAgentId: e.target.value })} data-push-agent>
                <option value="">请选择</option>
                {view.agentOptions.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.enabled ? "" : "（已停用）"}
                    {a.visibility === "PRIVATE" ? " · 私有" : ""}
                  </option>
                ))}
              </Select>
            </Field>
            {agent?.visibility === "PRIVATE" && <p className="-mt-2 text-xs text-ink-3">私有助手只能推送给其创建者本人，或创建者所在的群聊。</p>}

            <div className="min-w-0">
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink-2">允许推送的目标（{draft.targets.length}/{PUSH_MAX_TARGETS}）</span>
              </div>
              {draft.targets.length ? (
                <ul className="space-y-1.5" data-push-targets>
                  {draft.targets.map((t) => (
                    <TargetRow
                      key={keyOf(t)}
                      t={t}
                      isDefault={draft.defaultKey === keyOf(t)}
                      onDefault={() => set({ defaultKey: keyOf(t) })}
                      onRemove={() => removeTarget(keyOf(t))}
                    />
                  ))}
                </ul>
              ) : (
                <div className="rounded-md border border-dashed border-line px-3 py-3 text-center text-xs text-ink-3">还没有目标。至少添加一个，省略 target 时推送到「默认目标」。</div>
              )}

              <div className="mt-2 space-y-2">
                {self && (
                  <Button
                    disabled={keys.has(`dm:${self.id}`) || full}
                    onClick={() => addTarget({ kind: "dm", refId: self.id, name: self.name, isSelf: true })}
                    data-push-add-self
                  >
                    <Plus className="size-3.5" />
                    {keys.has(`dm:${self.id}`) ? "已添加「与我的私聊」" : "添加「与我的私聊」"}
                  </Button>
                )}
                {!view.selfOnlyDm && (
                  <div className="flex min-w-0 gap-2">
                    <Select className="min-w-0 flex-1" value={pickUser} onChange={(e) => setPickUser(e.target.value)} aria-label="选择同事" data-push-pick-user>
                      <option value="">选择同事的私聊…</option>
                      {otherUsers.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </Select>
                    <Button
                      disabled={!pickUser || full}
                      onClick={() => {
                        const u = view.userOptions.find((x) => x.id === pickUser);
                        if (u) addTarget({ kind: "dm", refId: u.id, name: u.name, isSelf: false });
                        setPickUser("");
                      }}
                    >
                      <Plus className="size-3.5" />
                      添加
                    </Button>
                  </div>
                )}
                <div className="min-w-0">
                  <div className="mb-1 text-xs text-ink-3">勾选你所在的群聊（保存时自动把发言助手拉进群）：</div>
                  {view.groupOptions.length ? (
                    <div className="max-h-44 overflow-y-auto rounded-md border border-line" data-push-groups>
                      {view.groupOptions.map((g) => {
                        const k = `group:${g.id}`;
                        const on = keys.has(k);
                        return (
                          <label key={g.id} className={cn("flex min-w-0 cursor-pointer items-center gap-2 border-b border-line px-2.5 py-1.5 text-sm last:border-b-0 hover:bg-hover", on && "bg-hover")}>
                            <input
                              type="checkbox"
                              className="size-3.5 shrink-0 accent-accent"
                              checked={on}
                              disabled={!on && full}
                              onChange={() => (on ? removeTarget(k) : addTarget({ kind: "group", refId: g.id, name: g.name, isSelf: false }))}
                              data-push-group={g.name}
                            />
                            <span className="min-w-0 flex-1 truncate text-ink">{g.name}</span>
                            <span className="shrink-0 text-xs text-ink-3">{g.memberCount} 人</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-xs text-ink-3">你还没有加入任何群聊。</div>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="每分钟最多" hint={`1~${PUSH_MAX_RATE_PER_MINUTE} 条，默认 20`}>
                <Input
                  type="number"
                  min={1}
                  max={PUSH_MAX_RATE_PER_MINUTE}
                  value={draft.ratePerMinute}
                  onChange={(e) => set({ ratePerMinute: Math.max(1, Math.min(PUSH_MAX_RATE_PER_MINUTE, Number(e.target.value) || 1)) })}
                  data-push-rate-minute
                />
              </Field>
              <Field label="每小时最多" hint={`1~${PUSH_MAX_RATE_PER_HOUR} 条，默认 120`}>
                <Input
                  type="number"
                  min={1}
                  max={PUSH_MAX_RATE_PER_HOUR}
                  value={draft.ratePerHour}
                  onChange={(e) => set({ ratePerHour: Math.max(1, Math.min(PUSH_MAX_RATE_PER_HOUR, Number(e.target.value) || 1)) })}
                  data-push-rate-hour
                />
              </Field>
            </div>
            <p className="-mt-1 text-xs leading-relaxed text-ink-3">
              按 profile 统计，超出上限的推送直接拒绝，防止定时任务异常时刷屏；带 dedupKey 的同一目标 24 小时内只发送一次。推送消息不会触发 AI 自动回复或 Webhook。
            </p>

            <div className="space-y-2 rounded-md border border-line bg-sidebar/60 p-3 text-xs leading-relaxed text-ink-2" data-push-hermes-guide>
              <div className="font-medium text-ink">Hermes 侧</div>
              <p>
                升级 OA 后，在 Hermes 会话中执行一次 <code>/reload mcp</code>，即可发现 <code>mcp_oa_send_message</code> 与 <code>mcp_oa_list_push_targets</code>。之后在这里开关或增改白名单立即生效，无需重启 Hermes。
              </p>
              <CopyLine label="测试指令（发给 Hermes）" value={PUSH_HERMES_EXAMPLE} />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** profile 卡片上的「主动推送」入口 */
export function HermesPushButton({ profile }: { profile: McpProfileView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)} data-push-open={profile.profileName}>
        <Megaphone className="size-3.5" />
        主动推送
      </Button>
      {open && <PushDialog profile={profile} onClose={() => setOpen(false)} />}
    </>
  );
}
