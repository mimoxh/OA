"use client";

import { useState } from "react";
import { Copy, KeyRound, Power, RefreshCw, ShieldOff, Unplug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Card, EmptyState, Section } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime } from "@/lib/format";
import type { McpProviderView, McpSettingsData } from "@/lib/ai/mcp";
import { issueMcpKeyAction, revokeMcpGrantsAction, revokeMcpKeyAction, setMcpEnabledAction, type McpKeyReveal } from "@/app/(app)/settings/ai/actions";

function CodeBlock({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-ink-2">
        <span className="min-w-0 truncate">{label}</span>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => void copyWithToast(value, `已复制${label}`)}>
          <Copy className="size-3" />
          复制
        </button>
      </div>
      <pre
        className={
          "overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-line bg-sidebar px-2.5 py-1.5 font-mono text-xs leading-relaxed text-ink " + (secret ? "select-all" : "")
        }
      >
        {value}
      </pre>
    </div>
  );
}

function KeyRevealDialog({ reveal, onClose }: { reveal: McpKeyReveal; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={`「${reveal.providerName}」的 MCP 连接密钥`}
        description="连接密钥仅显示这一次，关闭后无法再次查看；遗失请轮换密钥。"
        footer={
          <Button variant="primary" onClick={onClose}>
            我已保存
          </Button>
        }
      >
        <div className="space-y-3 pb-2" data-mcp-reveal>
          <CodeBlock label="写入 Hermes 的 ~/.hermes/.env" value={reveal.envLine} secret />
          <CodeBlock label="追加到 ~/.hermes/config.yaml" value={reveal.snippet} />
          <p className="text-xs leading-relaxed text-ink-3">
            {reveal.rotated ? "旧密钥已立即失效。" : ""}保存后在 Hermes 中执行 <code>/reload mcp</code> 或重启 Hermes。连接密钥只标识这台 Hermes，单独使用无法读取任何数据。
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const fmt = (iso: string | null) => (iso ? formatDateTime(iso) : "从未");

function McpProviderCard({ p, onReveal }: { p: McpProviderView; onReveal: (r: McpKeyReveal) => void }) {
  const { run, pending } = useAction();
  const issue = () => run(() => issueMcpKeyAction(p.providerId), { success: p.configured ? "已轮换连接密钥" : "已生成连接密钥", onSuccess: onReveal });
  const status = !p.configured ? <Badge color="gray">未接入</Badge> : p.enabled ? <Badge color="green">MCP 已启用</Badge> : <Badge color="red">MCP 已停用</Badge>;
  return (
    <Card className="p-4" data-mcp-provider={p.providerName}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-ink">{p.providerName}</span>
        <Badge color={p.scope === "SYSTEM" ? "orange" : "gray"}>{p.scope === "SYSTEM" ? "系统级" : "个人"}</Badge>
        {status}
        {!p.providerEnabled && <Badge color="red">模型服务已停用</Badge>}
      </div>
      <dl className="mt-3 grid grid-cols-[96px_1fr] gap-x-3 gap-y-1 text-xs sm:grid-cols-[110px_1fr]">
        <dt className="text-ink-3">连接密钥</dt>
        <dd className="min-w-0 break-words font-mono text-ink-2" data-mcp-key-mask>
          {p.keyMask ?? "未生成"}
        </dd>
        <dt className="text-ink-3">最近调用</dt>
        <dd className="text-ink-2">{fmt(p.lastUsedAt)}</dd>
        <dt className="text-ink-3">进行中的授权</dt>
        <dd className="text-ink-2">{p.activeGrants} 个会话</dd>
        <dt className="text-ink-3">开放的工具</dt>
        <dd className="min-w-0 break-words text-ink-2">{p.tools.length ? p.tools.join("、") : p.agentCount ? "该服务下的 Agent 尚未启用内置工具" : "该服务还没有 Agent"}</dd>
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-line pt-3">
        {p.configured ? (
          <ConfirmButton
            variant="ghost"
            title="轮换连接密钥"
            description="旧密钥立即失效，需要把新密钥写入 Hermes 的 .env 并重新加载 MCP。"
            confirmText="轮换"
            onConfirm={issue}
          >
            <RefreshCw className="size-3.5" />
            轮换密钥
          </ConfirmButton>
        ) : (
          <Button variant="primary" loading={pending} onClick={issue}>
            <KeyRound className="size-3.5" />
            生成连接密钥
          </Button>
        )}
        {p.configured && (
          <ConfirmButton
            variant="ghost"
            danger={p.enabled}
            title={p.enabled ? "停用 MCP" : "启用 MCP"}
            description={p.enabled ? "停用后 Hermes 无法再调用 OA 工具，进行中的会话授权立即失效；密钥保留，可随时重新启用。" : "启用后沿用当前连接密钥，无需修改 Hermes 配置。"}
            confirmText={p.enabled ? "停用" : "启用"}
            onConfirm={() => run(() => setMcpEnabledAction(p.providerId, !p.enabled), { success: p.enabled ? "已停用 MCP" : "已启用 MCP" })}
          >
            <Power className="size-3.5" />
            {p.enabled ? "停用" : "启用"}
          </ConfirmButton>
        )}
        {p.activeGrants > 0 && (
          <ConfirmButton
            variant="ghost"
            title="撤销会话授权"
            description="正在进行的 Hermes 回复将无法继续调用 OA 工具；下一条消息会重新签发。"
            confirmText="撤销"
            onConfirm={() => run(() => revokeMcpGrantsAction(p.providerId), { success: "已撤销会话授权" })}
          >
            <ShieldOff className="size-3.5" />
            撤销会话授权
          </ConfirmButton>
        )}
        {p.configured && (
          <ConfirmButton
            variant="ghost"
            danger
            title="吊销连接密钥"
            description="删除连接密钥并撤销所有会话授权。之后需重新生成密钥并更新 Hermes 配置。"
            confirmText="吊销"
            onConfirm={() => run(() => revokeMcpKeyAction(p.providerId), { success: "已吊销" })}
          >
            <Unplug className="size-3.5" />
            吊销
          </ConfirmButton>
        )}
      </div>
    </Card>
  );
}

export function AiMcpTab({ data }: { data: McpSettingsData }) {
  const [reveal, setReveal] = useState<McpKeyReveal | null>(null);
  const envLine = `${data.keyEnv}=<生成的连接密钥>`;
  return (
    <>
      <Section title="让 Hermes 调用 OA 工具（MCP）">
        <Card className="space-y-3 p-4 text-xs leading-relaxed text-ink-2" data-mcp-guide>
          <p>
            OA 提供 MCP 服务（Streamable HTTP）。Hermes 接入后，在 OA 里和 Hermes 对话时，它可以查询提问人有权查看的 OA 数据，或在当前会话中发出待确认卡片。
          </p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>在下方选择 Hermes 模型服务，点击「生成连接密钥」，把密钥写入 Hermes 服务器的 <code>~/.hermes/.env</code>。</li>
            <li>
              把配置片段追加到 <code>~/.hermes/config.yaml</code>，然后在 Hermes 中执行 <code>/reload mcp</code> 或重启。工具会以 <code>mcp_{data.serverName}_*</code> 的名称出现。
            </li>
            <li>在「Agent」中为使用该服务的 Agent 勾选要开放的内置工具。</li>
          </ol>
          <CodeBlock label="MCP 地址" value={data.endpoint} />
          <CodeBlock label="~/.hermes/.env" value={envLine} />
          <CodeBlock label="~/.hermes/config.yaml" value={data.snippet} />
          <ul className="list-disc space-y-1 pl-4 text-ink-3">
            <li>
              连接密钥只标识这台 Hermes。每次你在 OA 中给 Hermes 发消息，OA 会为你签发一个只在本轮回复内有效的会话凭据（参数 <code>{data.sessionArg}</code>），回复结束即撤销。
            </li>
            <li>工具按提问人自己的权限与数据范围执行；写操作只在当前会话生成待确认卡片，需要你本人确认。</li>
            <li>MCP 地址由环境变量 OA_PUBLIC_BASE_URL 决定，必须能从 Hermes 所在服务器访问。</li>
          </ul>
        </Card>
      </Section>
      <Section title="Hermes 模型服务">
        {data.providers.length ? (
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {data.providers.map((p) => (
              <McpProviderCard key={p.providerId} p={p} onReveal={setReveal} />
            ))}
          </div>
        ) : (
          <Card className="p-4">
            <EmptyState icon={<Unplug />} title="还没有可管理的 Hermes 模型服务" description="先在「模型服务」中添加 Hermes Agent，再回到这里生成连接密钥。" />
          </Card>
        )}
      </Section>
      {reveal && <KeyRevealDialog reveal={reveal} onClose={() => setReveal(null)} />}
    </>
  );
}
