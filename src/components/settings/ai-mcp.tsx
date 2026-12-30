"use client";

import { useRef, useState } from "react";
import { Copy, KeyRound, Power, RefreshCw, ShieldOff, Unplug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Card, EmptyState, Section } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime } from "@/lib/format";
import type { McpProfileView, McpSettingsData } from "@/lib/ai/mcp";
import { HermesPushButton, PushStatusBadge } from "./ai-hermes-push";
import { issueMcpKeyAction, revokeMcpGrantsAction, revokeMcpKeyAction, setMcpEnabledAction, type McpKeyReveal } from "@/app/(app)/settings/ai/actions";

/**
 * 可复制的代码块：复制成功用 toast；真失败（例如浏览器禁止了 HTTP 下的剪贴板写入）时
 * 直接指出失败原因并给出一段已选中的只读文本框，用户按 Ctrl+C 即可，绝不显示假的成功提示。
 */
function CodeBlock({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [failed, setFailed] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    const ok = await copyWithToast(value, `已复制${label}`, { fallback: false });
    setFailed(!ok);
    if (!ok) requestAnimationFrame(() => taRef.current?.select());
  };
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-ink-2">
        <span className="min-w-0 truncate">{label}</span>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => void copy()} data-copy-target={label}>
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
      {failed && (
        <div className="mt-1.5 rounded-md border border-tag-red bg-tag-red/40 p-2 text-xs text-ink-2" data-copy-fallback>
          <div className="mb-1 text-danger">浏览器没有允许自动写入剪贴板（HTTP 访问时常见）。请按 Ctrl+C / ⌘C 复制下面选中的内容。</div>
          <textarea
            ref={taRef}
            readOnly
            value={value}
            rows={Math.min(6, Math.max(2, Math.ceil(value.length / 60)))}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full resize-none break-all rounded border border-line bg-sidebar px-2 py-1 font-mono text-xs text-ink outline-none"
          />
        </div>
      )}
    </div>
  );
}

function KeyRevealDialog({ reveal, onClose }: { reveal: McpKeyReveal; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="lg"
        title={`profile「${reveal.profileName}」的 MCP 连接密钥`}
        description={`连接密钥仅显示这一次，关闭后无法再次查看；遗失请轮换密钥。它只能由 ${reveal.connectionName} 的这个 profile 使用。`}
        unsaved="acknowledge"
        footer={
          <Button variant="primary" onClick={onClose}>
            我已保存
          </Button>
        }
      >
        <div className="space-y-3 pb-2" data-mcp-reveal data-mcp-reveal-profile={reveal.profileName}>
          <CodeBlock label={`写入 ${reveal.configDir}.env`} value={reveal.envLine} secret />
          <CodeBlock label={`追加到 ${reveal.configDir}config.yaml`} value={reveal.snippet} />
          <p className="text-xs leading-relaxed text-ink-3">
            {reveal.rotated ? "旧密钥已立即失效。" : ""}保存后在 Hermes 中执行 <code>/reload mcp</code> 或重启 Hermes。连接密钥只标识这台 Hermes 的这个 profile，单独使用无法读取任何数据。
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const fmt = (iso: string | null) => (iso ? formatDateTime(iso) : "从未");

function McpProfileCard({ p, onReveal }: { p: McpProfileView; onReveal: (r: McpKeyReveal) => void }) {
  const { run, pending } = useAction();
  const issue = () => run(() => issueMcpKeyAction(p.profileId), { success: p.configured ? "已轮换连接密钥" : "已生成连接密钥", onSuccess: onReveal });
  const status = !p.configured ? <Badge color="gray">未接入</Badge> : p.enabled ? <Badge color="green">MCP 已启用</Badge> : <Badge color="red">MCP 已停用</Badge>;
  return (
    <Card className="p-4" data-mcp-profile={p.profileName} data-mcp-connection={p.connectionName}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-ink">{p.profileName}</span>
        {p.isDefault && <Badge color="blue">默认 profile</Badge>}
        <span className="text-xs text-ink-3">{p.connectionName}</span>
        <Badge color={p.scope === "SYSTEM" ? "orange" : "gray"}>{p.scope === "SYSTEM" ? "系统级" : "个人"}</Badge>
        {status}
        {!p.connectionEnabled && <Badge color="red">连接已停用</Badge>}
        {!p.profileEnabled && <Badge color="red">profile 已停用</Badge>}
      </div>
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2" data-push-summary>
        <PushStatusBadge push={p.push} />
        {p.push?.enabled && p.push.agentName && <span className="min-w-0 truncate text-xs text-ink-3">发言助手：{p.push.agentName}</span>}
      </div>
      <dl className="mt-3 grid grid-cols-[96px_1fr] gap-x-3 gap-y-1 text-xs sm:grid-cols-[110px_1fr]">
        <dt className="text-ink-3">连接密钥</dt>
        <dd className="min-w-0 break-words font-mono text-ink-2" data-mcp-key-mask>
          {p.keyMask ?? "未生成"}
        </dd>
        <dt className="text-ink-3">配置目录</dt>
        <dd className="min-w-0 break-all font-mono text-ink-2">{p.configDir}</dd>
        <dt className="text-ink-3">最近调用</dt>
        <dd className="text-ink-2">{fmt(p.lastUsedAt)}</dd>
        <dt className="text-ink-3">进行中的授权</dt>
        <dd className="text-ink-2">{p.activeGrants} 个会话</dd>
        <dt className="text-ink-3">使用该 profile</dt>
        <dd className="text-ink-2">{p.agentCount} 个助手</dd>
        <dt className="text-ink-3">开放的工具</dt>
        <dd className="min-w-0 break-words text-ink-2">{p.tools.length ? p.tools.join("、") : p.agentCount ? "该 profile 下的 Agent 尚未启用内置工具" : "该 profile 还没有 Agent"}</dd>
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-line pt-3">
        <HermesPushButton profile={p} />
        {p.configured ? (
          <ConfirmButton
            variant="ghost"
            title="轮换连接密钥"
            description="旧密钥立即失效，需要把新密钥写入该 profile 的 .env 并重新加载 MCP。"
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
            description={p.enabled ? "停用后该 profile 无法再调用 OA 工具，进行中的会话授权立即失效；密钥保留，可随时重新启用。" : "启用后沿用当前连接密钥，无需修改 Hermes 配置。"}
            confirmText={p.enabled ? "停用" : "启用"}
            onConfirm={() => run(() => setMcpEnabledAction(p.profileId, !p.enabled), { success: p.enabled ? "已停用 MCP" : "已启用 MCP" })}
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
            onConfirm={() => run(() => revokeMcpGrantsAction(p.profileId), { success: "已撤销会话授权" })}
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
            onConfirm={() => run(() => revokeMcpKeyAction(p.profileId), { success: "已吊销" })}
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
  const envLine = `${data.keyEnv}=<该 profile 的连接密钥>`;
  const grouped = data.profiles.reduce<Record<string, McpProfileView[]>>((acc, p) => {
    (acc[p.connectionName] ??= []).push(p);
    return acc;
  }, {});
  return (
    <>
      <Section title="让 Hermes 调用 OA 工具（MCP）">
        <Card className="space-y-3 p-4 text-xs leading-relaxed text-ink-2" data-mcp-guide>
          <p>
            OA 提供 MCP 服务（Streamable HTTP）。Hermes 接入后，在 OA 里和 Hermes 对话时，它可以查询提问人有权查看的 OA 数据，或在当前会话中发出待确认卡片。
          </p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>
              在下方选择 <strong className="text-ink">profile</strong>，点击「生成连接密钥」：每个 profile 一把密钥，写在它自己的目录（默认 profile 是 <code>~/.hermes/.env</code>，其他 profile 是 <code>~/.hermes/profiles/&lt;name&gt;/.env</code>）。
            </li>
            <li>
              把配置片段追加到同一目录的 <code>config.yaml</code>，然后在 Hermes 中执行 <code>/reload mcp</code> 或重启。工具会以 <code>mcp_{data.serverName}_*</code> 的名称出现。
            </li>
            <li>在「我的机器人」中为使用该 profile 的 Agent 勾选要开放的内置工具。</li>
          </ol>
          <CodeBlock label="MCP 地址（所有 profile 共用）" value={data.endpoint} />
          <CodeBlock label="~/.hermes/.env（默认 profile 示例）" value={envLine} />
          <CodeBlock label="~/.hermes/config.yaml（每个 profile 各一份）" value={data.snippet} />
          <ul className="list-disc space-y-1 pl-4 text-ink-3">
            <li>
              连接密钥只标识这台 Hermes 的这个 profile，跨 profile 使用会被拒绝。每次你在 OA 中给 Hermes 发消息，OA 会为你签发一个只在本轮回复内有效的会话凭据（参数 <code>{data.sessionArg}</code>），回复结束即撤销。
            </li>
            <li>工具按提问人自己的权限与数据范围执行；写操作只在当前会话生成待确认卡片，需要你本人确认。</li>
            <li>MCP 地址由环境变量 OA_PUBLIC_BASE_URL 决定，必须能从 Hermes 所在服务器访问。</li>
            <li>
              Hermes 定时任务需要主动发消息时，在 profile 卡片上打开「主动推送」：选择发言助手与白名单目标后，<code>mcp_{data.serverName}_send_message</code> 仅凭连接密钥即可推送，无需会话凭据。
            </li>
          </ul>
        </Card>
      </Section>
      <Section title="按 profile 配置连接密钥">
        {data.profiles.length ? (
          <div className="space-y-4">
            {Object.entries(grouped).map(([connectionName, profiles]) => (
              <div key={connectionName} data-mcp-connection-group={connectionName}>
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-3">
                  <span className="text-sm font-medium text-ink">{connectionName}</span>
                  <span>{profiles.length} 个 profile</span>
                </div>
                <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                  {profiles.map((p) => (
                    <McpProfileCard key={p.profileId} p={p} onReveal={setReveal} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <Card className="p-4">
            <EmptyState icon={<Unplug />} title="还没有可管理的 Hermes profile" description="先在「Hermes 连接」中添加连接与 profile，再回到这里为每个 profile 生成连接密钥。" />
          </Card>
        )}
      </Section>
      {reveal && <KeyRevealDialog reveal={reveal} onClose={() => setReveal(null)} />}
    </>
  );
}
