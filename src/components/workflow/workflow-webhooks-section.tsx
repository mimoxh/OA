"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Copy, Loader2, Plus } from "lucide-react";
import {
  createWorkflowWebhookAction,
  deleteWorkflowWebhookAction,
  listWorkflowWebhooksAction,
  renameWorkflowWebhookAction,
  rotateWorkflowWebhookSecretAction,
  setWorkflowWebhookEnabledAction,
} from "@/app/(app)/workflows/[id]/webhook-actions";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { ActionResult } from "@/lib/action";
import { formatZoned } from "@/lib/ai/agent-proactive-shared";
import { copyWithToast } from "@/lib/clipboard";
import { TRIGGER_STATUS } from "@/lib/workflow/definitions-shared";
import { HOOK_HEADERS, HOOK_NAME_MAX, hookExample, type HookField, type WorkflowWebhookItem } from "@/lib/workflow/webhooks-shared";

type Loaded = Awaited<ReturnType<typeof listWorkflowWebhooksAction>>;
type Ref = { name: string; path: string };
type Open = { kind: "form"; item: WorkflowWebhookItem | null } | { kind: "usage"; item: Ref } | { kind: "secret"; item: Ref; secret: string };
type Props = { workflowId: string; canPublish: boolean; canToggle: boolean; fields: HookField[] };

/** 触发抽屉里的 Webhook 区块：能看流程的人都能看，能发布的人可以增删改。明文密钥只在创建或轮换后的弹窗里，关闭即丢弃 */
export function WorkflowWebhooksSection({ workflowId, canPublish, canToggle, fields }: Props) {
  const { run, pending } = useAction();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState<Open | null>(null);

  useEffect(() => {
    let live = true;
    listWorkflowWebhooksAction(workflowId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [workflowId, version]);
  const reload = () => setVersion((v) => v + 1);
  const close = () => setOpen(null);
  const change = async <T,>(fn: () => Promise<ActionResult<T>>, success: string, onSuccess?: (data: T) => void) => {
    await run(fn, { success, refresh: false, onSuccess });
    reload();
  };
  const urlOf = (path: string) => `${(loaded?.ok && loaded.data.origin) || window.location.origin}${path}`;
  const save = (item: WorkflowWebhookItem | null, name: string) =>
    item
      ? change(() => renameWorkflowWebhookAction({ workflowId, webhookId: item.id, name }), "Webhook 已更新", close)
      : change(() => createWorkflowWebhookAction({ workflowId, name }), "Webhook 已添加", ({ path, secret }) => setOpen({ kind: "secret", item: { name: name.trim(), path }, secret }));

  return (
    <section className="mt-6 border-t border-line pt-4" aria-label="Webhook" data-workflow-webhooks={loaded?.ok ? loaded.data.items.length : ""}>
      <h3 className="text-[14px] font-medium text-ink">Webhook</h3>
      <p className="mt-1 text-[12.5px] text-ink-3">外部系统带签名调用地址，就会运行这个流程。</p>
      {!loaded && <Loader2 className="mt-3 size-4 animate-spin text-ink-3" aria-label="加载中" />}
      {loaded && !loaded.ok && (
        <div className="mt-3 flex items-center gap-3 text-[13px] text-ink-2" role="alert">
          {loaded.error}
          <Button size="xs" className="max-md:h-11" onClick={reload}>
            重试
          </Button>
        </div>
      )}
      {loaded?.ok && loaded.data.items.length === 0 && <p className="mt-3 text-[13px] text-ink-3">还没有 Webhook。</p>}
      {loaded?.ok && loaded.data.items.length > 0 && (
        <ul className="mt-2 divide-y divide-line">
          {loaded.data.items.map((w) => (
            <li key={w.id} className="py-3" data-webhook={w.id}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-[14px] font-medium text-ink [overflow-wrap:anywhere]">{w.name}</span>
                <Badge color={w.enabled ? "green" : "gray"}>{w.enabled ? "已启用" : "已停用"}</Badge>
              </div>
              <p className="mt-1 font-mono text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{urlOf(w.path)}</p>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
                <span>
                  密钥 <span className="font-mono">{w.secret}</span>
                </span>
                <span>
                  创建于 <span className="font-mono">{formatZoned(w.createdAt)}</span>
                </span>
                {w.lastTriggeredAt ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    上次 <span className="font-mono">{formatZoned(w.lastTriggeredAt)}</span>
                    {w.lastStatus && <StatusBadge map={TRIGGER_STATUS} value={w.lastStatus} />}
                  </span>
                ) : (
                  <span>还没有触发过</span>
                )}
              </div>
              {w.lastError && <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{w.lastError}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button size="xs" className="max-md:h-11" onClick={() => void copyWithToast(urlOf(w.path), "已复制地址")}>
                  复制地址
                </Button>
                <Button size="xs" className="max-md:h-11" onClick={() => setOpen({ kind: "usage", item: w })}>
                  调用说明
                </Button>
                {canToggle && (
                  <Button size="xs" className="max-md:h-11" disabled={pending} onClick={() => void change(() => setWorkflowWebhookEnabledAction({ workflowId, webhookId: w.id, enabled: !w.enabled }), w.enabled ? "Webhook 已停用" : "Webhook 已启用")}>
                    {w.enabled ? "停用" : "启用"}
                  </Button>
                )}
                {canPublish && (
                  <>
                    <Button size="xs" className="max-md:h-11" disabled={pending} onClick={() => setOpen({ kind: "form", item: w })}>
                      编辑
                    </Button>
                    <ConfirmButton
                      size="xs"
                      className="max-md:h-11"
                      disabled={pending}
                      title="轮换签名密钥？"
                      description={`「${w.name}」的旧密钥立即失效，调用方换上新密钥前的请求都会被拒绝。地址不变。`}
                      confirmText="轮换"
                      onConfirm={() => change(() => rotateWorkflowWebhookSecretAction({ workflowId, webhookId: w.id }), "密钥已轮换", ({ secret }) => setOpen({ kind: "secret", item: w, secret }))}
                    >
                      轮换密钥
                    </ConfirmButton>
                    <ConfirmButton
                      size="xs"
                      className="max-md:h-11"
                      danger
                      disabled={pending}
                      title="删除这个 Webhook？"
                      description={`「${w.name}」的地址立即失效且不能恢复，已经开始的运行不受影响。`}
                      confirmText="删除"
                      onConfirm={() => change(() => deleteWorkflowWebhookAction({ workflowId, webhookId: w.id }), "Webhook 已删除")}
                    >
                      删除
                    </ConfirmButton>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {canPublish && loaded?.ok && (
        <Button className="mt-3 max-md:h-11" onClick={() => setOpen({ kind: "form", item: null })}>
          <Plus className="size-3.5" />
          添加 Webhook
        </Button>
      )}
      {open?.kind === "form" && <WebhookForm item={open.item} pending={pending} onClose={close} onSubmit={(name) => void save(open.item, name)} />}
      {open?.kind === "usage" && (
        <Dialog open onOpenChange={(o) => !o && close()}>
          <DialogContent size="lg" title={`「${open.item.name}」的调用说明`} description="用 POST 发送 JSON 对象，返回 202 表示已经受理。">
            <Usage url={urlOf(open.item.path)} fields={fields} />
          </DialogContent>
        </Dialog>
      )}
      {open?.kind === "secret" && <SecretDialog name={open.item.name} secret={open.secret} url={urlOf(open.item.path)} fields={fields} onClose={close} />}
    </section>
  );
}

function SecretDialog({ name, secret, url, fields, onClose }: { name: string; secret: string; url: string; fields: HookField[]; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={`「${name}」的签名密钥`}
        description="密钥只显示这一次，关闭后不再显示；遗失请轮换。"
        unsaved="acknowledge"
        footer={
          <Button variant="primary" onClick={onClose}>
            我已保存
          </Button>
        }
      >
        <CopyBlock label="签名密钥" value={secret} data-webhook-secret />
        <Usage url={url} fields={fields} className="mt-3" />
      </DialogContent>
    </Dialog>
  );
}

function WebhookForm({ item, pending, onClose, onSubmit }: { item: WorkflowWebhookItem | null; pending: boolean; onClose: () => void; onSubmit: (name: string) => void }) {
  const [name, setName] = useState(item?.name ?? "");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="sm"
        title={item ? "编辑 Webhook" : "添加 Webhook"}
        description={item ? "只改名称，地址和密钥不变。" : "保存后生成调用地址和签名密钥。"}
        footer={
          <>
            <Button className="max-md:h-11" onClick={onClose}>
              取消
            </Button>
            <Button className="max-md:h-11" type="submit" form="workflow-webhook-form" variant="primary" loading={pending} disabled={!name.trim()}>
              保存
            </Button>
          </>
        }
      >
        <form
          id="workflow-webhook-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pending) onSubmit(name);
          }}
        >
          <Field label="名称" required hint="写明是哪个系统在调用">
            <Input name="webhookName" required maxLength={HOOK_NAME_MAX} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CopyBlock({ label, value, ...props }: { label: string; value: string; "data-webhook-secret"?: boolean }) {
  return (
    <div {...props}>
      <div className="mb-1 flex items-center justify-between text-[12.5px] font-medium text-ink-2">
        {label}
        <Button size="xs" className="max-md:h-11" aria-label={`复制${label}`} onClick={() => void copyWithToast(value, `已复制${label}`)}>
          <Copy className="size-3" />
          复制
        </Button>
      </div>
      <pre className="select-all whitespace-pre-wrap rounded-md border border-line px-2.5 py-1.5 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{value}</pre>
    </div>
  );
}

const HEADERS: [name: string, meaning: ReactNode][] = [
  [HOOK_HEADERS.timestamp, "Unix 时间戳，单位为秒，与服务器相差不能超过 5 分钟"],
  [HOOK_HEADERS.delivery, "投递编号，选填。重试时用同一个编号并重新签名，只会运行一次；也可以用 Idempotency-Key"],
  [
    HOOK_HEADERS.signature,
    <>
      <span className="font-mono">sha256=</span> 加十六进制的 HMAC-SHA256。签名内容为「时间戳.投递编号.请求体」，没有投递编号时为「时间戳.请求体」
    </>,
  ],
];

/** 地址、请求头与示例，不含密钥 */
function Usage({ url, fields, className }: { url: string; fields: HookField[]; className?: string }) {
  return (
    <div className={className} data-webhook-usage>
      <CopyBlock label="调用地址" value={url} />
      <dl className="my-3 space-y-2 text-[12.5px]">
        {HEADERS.map(([name, meaning]) => (
          <div key={name}>
            <dt className="font-mono text-ink">{name}</dt>
            <dd className="text-ink-3 [overflow-wrap:anywhere]">{meaning}</dd>
          </div>
        ))}
      </dl>
      <CopyBlock label="调用示例" value={hookExample(url, fields)} />
    </div>
  );
}
