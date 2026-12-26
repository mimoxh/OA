"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Ban, Bot, CheckCircle2, ChevronDown, ChevronRight, Copy, Loader2, MessageSquare, PlugZap, RefreshCw, RotateCcw, TerminalSquare, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import type { AiProviderView, HermesProfileTestResult } from "@/lib/ai/admin";
import type { HermesPairAgentSummary, HermesPairSyncSummary, HermesPairTokenStatus, IssuedHermesPairToken } from "@/lib/ai/hermes-pair";
import type { HermesAutoAgentVisibility } from "@/lib/ai/hermes-chat";
import { AI_VISIBILITY_LABELS } from "@/lib/ai/shared";
import {
  createHermesPairTokenAction,
  getHermesPairTokenStatusAction,
  revokeHermesPairTokenAction,
  testHermesProfileAction,
} from "@/app/(app)/settings/ai/actions";

type Options = { autoGenerateKeys: boolean; syncMcp: boolean; hermesDir: string; autoCreateAgents: boolean; agentVisibility: HermesAutoAgentVisibility };
// 默认「仅自己」：避免把还没调好的助手直接公开给全员；系统级连接可一键切到「全员可用」
const DEFAULT_OPTIONS: Options = { autoGenerateKeys: true, syncMcp: true, hermesDir: "", autoCreateAgents: true, agentVisibility: "PRIVATE" };
const POLL_MS = 3000;

function formatLeft(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** 命令块：界面只显示脱敏后的命令，复制的是完整命令；复制失败时给出已选中的只读文本框兜底 */
function CommandBlock({ label, display, value, testId }: { label: string; display: string; value: string; testId: string }) {
  const [failed, setFailed] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    const ok = await copyWithToast(value, `已复制${label}`, { fallback: false });
    setFailed(!ok);
    if (!ok) requestAnimationFrame(() => taRef.current?.select());
  };
  return (
    <div className="min-w-0" data-pair-command={testId}>
      <div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-ink-2">
        <span className="min-w-0 truncate">{label}</span>
        <Button size="xs" variant="default" onClick={() => void copy()} data-pair-copy={testId}>
          <Copy className="size-3" />
          复制
        </Button>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-md border border-line bg-sidebar px-2.5 py-1.5 font-mono text-xs leading-relaxed text-ink">{display}</pre>
      {failed && (
        <div className="mt-1.5 rounded-md border border-tag-red bg-tag-red/40 p-2 text-xs text-ink-2" data-copy-fallback>
          <div className="mb-1 text-danger">浏览器没有允许自动写入剪贴板（HTTP 访问时常见）。请按 Ctrl+C / ⌘C 复制下面选中的完整命令。</div>
          <textarea
            ref={taRef}
            readOnly
            value={value}
            rows={3}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full resize-none break-all rounded border border-line bg-sidebar px-2 py-1 font-mono text-xs text-ink outline-none"
          />
        </div>
      )}
    </div>
  );
}

function NameList({ title, names, color, testId }: { title: string; names: string[]; color: "green" | "blue" | "gray" | "orange" | "red" | "purple"; testId: string }) {
  if (!names.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-pair-result={testId}>
      <span className="w-full text-ink-3 sm:w-28 sm:shrink-0">{title}</span>
      {names.map((n) => (
        <Badge key={n} color={color} className="font-mono">
          {n}
        </Badge>
      ))}
    </div>
  );
}

const AGENT_STATUS: Record<HermesPairAgentSummary["status"], { label: string; color: "green" | "blue" | "gray" }> = {
  created: { label: "新建助手", color: "green" },
  reused: { label: "沿用助手", color: "blue" },
  skipped: { label: "未创建", color: "gray" },
};

/** 每个 profile 的助手结果与「去聊天」入口（会话 ID 只用于链接，不显示） */
function AgentResults({ summary }: { summary: HermesPairSyncSummary }) {
  const agents = summary.agents ?? [];
  if (!summary.autoCreateAgents) return <p className="text-ink-3" data-pair-agents-off>本次未开启自动创建助手。需要与 profile 对话时，可在「Hermes 连接」的 profile 卡片上点击「建助手并开聊」。</p>;
  if (!agents.length) return null;
  const created = agents.filter((a) => a.status === "created").length;
  const chats = agents.filter((a) => a.conversationId).length;
  return (
    <div className="space-y-2 rounded-md border border-line p-3" data-pair-agents>
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
        <Bot className="size-4 text-tag-purple-ink" />
        助手与聊天框
        <span className="text-xs font-normal text-ink-3">
          新建 {created} 个 · 可直接对话 {chats} 个 · {AI_VISIBILITY_LABELS[summary.agentVisibility ?? "PRIVATE"]}
        </span>
      </div>
      <ul className="space-y-1.5">
        {agents.map((a) => (
          <li key={a.profileName} className="flex flex-wrap items-center gap-x-2 gap-y-1" data-pair-agent={a.profileName} data-pair-agent-status={a.status}>
            <span className="min-w-0 max-w-full truncate font-mono text-ink">{a.profileName}</span>
            <Badge color={AGENT_STATUS[a.status].color}>{AGENT_STATUS[a.status].label}</Badge>
            {a.agentName && <span className="min-w-0 max-w-full truncate text-ink">{a.agentName}</span>}
            {a.reason && <span className="w-full text-ink-3 sm:w-auto">{a.reason}</span>}
            {a.conversationId && (
              <LinkButton size="xs" variant="default" className="ml-auto" href={`/messages/${a.conversationId}`} data-pair-go-chat={a.profileName}>
                <MessageSquare className="size-3" />
                去聊天
              </LinkButton>
            )}
          </li>
        ))}
      </ul>
      <p className="text-ink-3">打开「消息」即可在左侧会话列表看到这些聊天框；名称、头像、可见范围与开放工具可在「我的机器人」页修改。</p>
    </div>
  );
}

function SyncResult({ summary, connection }: { summary: HermesPairSyncSummary; connection: AiProviderView }) {
  const { run, pending } = useAction();
  const [tests, setTests] = useState<Record<string, HermesProfileTestResult | { ok: false; message: string }>>({});
  const synced = summary.profiles.map((p) => p.name);
  const missingLocal = summary.profiles.filter((p) => p.localMcpKeyMissing).map((p) => p.name);
  const testAll = () =>
    run(
      async () => {
        const out: typeof tests = {};
        for (const name of synced) {
          const profile = connection.hermesProfiles.find((p) => p.name === name);
          if (!profile) {
            out[name] = { ok: false, message: "页面数据尚未刷新，请稍后重试" };
            continue;
          }
          const r = await testHermesProfileAction({ id: profile.id, name: profile.name });
          out[name] = r.ok ? r.data : { ok: false, message: r.error };
        }
        return { ok: true as const, data: out };
      },
      {
        onSuccess: (r) => {
          setTests(r);
          const okCount = Object.values(r).filter((x) => x.ok).length;
          if (okCount === synced.length) toast.success(`全部 ${okCount} 个 profile 连通`);
          else toast.error(`${synced.length - okCount} 个 profile 未连通，Hermes 重启后再试`);
        },
      },
    );
  return (
    <div className="space-y-3 text-xs" data-pair-summary>
      <div className="flex items-start gap-2 rounded-md border border-tag-green bg-tag-green/40 px-3 py-2 text-ink-2">
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-tag-green-ink" />
        <div>
          <div className="text-sm font-medium text-ink">同步完成</div>
          <div>
            共同步 {synced.length} 个 profile{summary.hermesDir ? <>，Hermes 目录 <code className="break-all">{summary.hermesDir}</code></> : null}。
          </div>
        </div>
      </div>
      <div className="space-y-2">
        <NameList title="新增 profile" names={summary.createdProfiles} color="green" testId="created" />
        <NameList title="更新 profile" names={summary.updatedProfiles} color="blue" testId="updated" />
        <NameList title="生成 API Key" names={summary.apiKeysGenerated} color="purple" testId="keys-generated" />
        <NameList title="自动配置 MCP" names={summary.mcpIssued} color="green" testId="mcp-issued" />
        <NameList title="保留已有 MCP" names={summary.mcpKeptExisting} color="gray" testId="mcp-kept" />
        <NameList title="MCP 保持停用" names={summary.mcpKeptDisabled} color="orange" testId="mcp-disabled" />
        <NameList title="未配置 MCP" names={summary.mcpSkipped} color="gray" testId="mcp-skipped" />
        <NameList title="已跳过" names={summary.skippedProfiles.map((s) => s.name)} color="red" testId="skipped" />
      </div>
      <AgentResults summary={summary} />
      {summary.skippedProfiles.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-ink-3">
          {summary.skippedProfiles.map((s) => (
            <li key={s.name} className="break-all">
              {s.name}：{s.reason}
            </li>
          ))}
        </ul>
      )}
      {summary.mcpKeptExisting.length > 0 && <p className="text-ink-3">已在 OA 启用 MCP 的 profile 保持原有连接密钥，未覆写或轮换。</p>}
      {missingLocal.length > 0 && (
        <p className="rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-ink-2" data-pair-missing-local>
          {missingLocal.join("、")} 在 OA 已有 MCP 连接密钥，但 Hermes 本地 .env 中没有 OA_MCP_KEY。如需让它们调用 OA 工具，请到「Hermes 接入」页轮换密钥后按提示配置。
        </p>
      )}
      {summary.restartRequired && (
        <div className="flex items-start gap-2 rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-ink-2" data-pair-restart>
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-tag-orange-ink" />
          <div className="min-w-0">
            本次修改了 Hermes 的 .env，需要<strong className="text-ink">重启 Hermes</strong> 才会生效：在 NAS 上执行脚本末尾提示的 <code>docker restart &lt;容器名&gt;</code>，或在 1Panel「应用」中重启 Hermes。重启后点击下方「测试全部 profile」。
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="default" loading={pending} onClick={() => void testAll()} data-pair-test-all>
          <PlugZap className="size-3.5" />
          测试全部 profile
        </Button>
      </div>
      {Object.keys(tests).length > 0 && (
        <ul className="space-y-1" data-pair-tests>
          {synced.map((name) =>
            tests[name] ? (
              <li key={name} className={cn("break-all", tests[name].ok ? "text-tag-green-ink" : "text-danger")} data-pair-test={name} data-pair-test-ok={tests[name].ok ? "1" : "0"}>
                {tests[name].ok ? "✓ " : "✗ "}
                <span className="font-mono">{name}</span>：{tests[name].message}
              </li>
            ) : null,
          )}
        </ul>
      )}
    </div>
  );
}

/** 「一键同步 Profile」：签发一次性配对令牌 → 用户在 NAS 执行命令 → 轮询结果并刷新页面 */
export function HermesPairSyncButton({ connection }: { connection: AiProviderView }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<Options>(DEFAULT_OPTIONS);
  const [issued, setIssued] = useState<IssuedHermesPairToken | null>(null);
  const [status, setStatus] = useState<HermesPairTokenStatus | null>(null);
  const [showScript, setShowScript] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const announced = useRef<string | null>(null);
  const personal = connection.scope !== "SYSTEM";

  const state = status?.status ?? (issued ? "pending" : null);
  const expiresAt = issued ? new Date(issued.expiresAt).getTime() : 0;
  const leftMs = expiresAt - (now + offset);
  const effective = state === "pending" && issued && leftMs <= 0 ? "expired" : state;

  const fetchStatus = useCallback(
    async (tokenId: string, manual = false) => {
      if (manual) setRefreshing(true);
      try {
        const r = await getHermesPairTokenStatusAction(tokenId);
        if (!r.ok) {
          if (manual) toast.error(r.error);
          return;
        }
        setOffset(new Date(r.data.serverNow).getTime() - Date.now());
        if (r.data.status === "consumed" && announced.current !== tokenId) {
          announced.current = tokenId;
          toast.success("Hermes 同步完成");
          router.refresh();
          // 新建的私聊不会经实时通道推送：主动刷新消息页的会话列表，「去聊天」后侧栏能看到全部新会话
          if (r.data.summary?.agents?.some((a) => a.conversationId)) void import("@/components/im/store").then((m) => m.bootstrap());
        }
        setStatus(r.data);
        if (manual && r.data.status === "pending") toast.message("还在等待 NAS 上执行同步命令");
      } catch {
        if (manual) toast.error("网络错误，请稍后重试");
      } finally {
        if (manual) setRefreshing(false);
      }
    },
    [router],
  );

  useEffect(() => {
    if (!open || !issued || effective !== "pending") return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => void fetchStatus(issued.tokenId), POLL_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [open, issued, effective, fetchStatus]);

  const issue = (revokePrevious: boolean) =>
    run(
      () =>
        createHermesPairTokenAction({
          providerId: connection.id,
          autoGenerateKeys: opts.autoGenerateKeys,
          syncMcp: opts.syncMcp,
          hermesDir: opts.hermesDir.trim() || null,
          autoCreateAgents: opts.autoCreateAgents,
          defaultAgentVisibility: personal ? "PRIVATE" : opts.agentVisibility,
          revokePrevious,
        }),
      {
        refresh: false,
        success: revokePrevious ? "已重新生成配对命令，旧命令已作废" : "已生成配对命令",
        onSuccess: (r) => {
          setIssued(r);
          setStatus(null);
          setShowScript(false);
          setOffset(new Date(r.serverNow).getTime() - Date.now());
          setNow(Date.now());
        },
      },
    );

  const revoke = () =>
    issued &&
    run(() => revokeHermesPairTokenAction(issued.tokenId), {
      refresh: false,
      onSuccess: (r) => {
        if (r.alreadyConsumed) toast.message("令牌已被使用，无法作废");
        else toast.success("已作废配对命令");
        void fetchStatus(issued.tokenId);
      },
    });

  const reset = () => {
    setIssued(null);
    setStatus(null);
    setShowScript(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        // 重新打开时：等待中的令牌继续显示（方便关掉弹窗去 NAS 执行后回来看结果），其余回到选项页
        if (o && effective !== "pending") reset();
        if (o && issued && effective === "pending") void fetchStatus(issued.tokenId);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary" aria-label={`一键同步 ${connection.name} 的 Profile`} data-pair-open={connection.name}>
          <RefreshCw className="size-3.5" />
          一键同步 Profile
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`一键同步 Profile：${connection.name}`}
        description="在 Hermes 所在的服务器上执行一条命令，自动把所有 profile 及其 API_SERVER_KEY 同步到 OA、为每个 profile 配好 OA 的 MCP，并可自动建好默认助手与聊天框。"
        footer={
          effective === "consumed" ? (
            <>
              <Button onClick={reset}>再次同步</Button>
              {status?.summary?.agents?.some((a) => a.conversationId) && (
                <LinkButton href="/messages" data-pair-open-messages>
                  <MessageSquare className="size-3.5" />
                  打开消息
                </LinkButton>
              )}
              <Button variant="primary" onClick={() => setOpen(false)}>
                完成
              </Button>
            </>
          ) : issued ? (
            <>
              <Button variant="ghost" loading={pending} onClick={() => void issue(true)} data-pair-regenerate>
                <RotateCcw className="size-3.5" />
                重新生成
              </Button>
              {effective === "pending" && (
                <Button variant="danger" loading={pending} onClick={() => void revoke()} data-pair-revoke>
                  <Ban className="size-3.5" />
                  作废
                </Button>
              )}
              <Button onClick={() => setOpen(false)}>关闭</Button>
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button variant="primary" loading={pending} onClick={() => void issue(false)} data-pair-issue>
                <TerminalSquare className="size-3.5" />
                生成配对命令
              </Button>
            </>
          )
        }
      >
        <div className="space-y-3 pb-2 text-xs leading-relaxed text-ink-2" data-pair-dialog>
          {!issued && (
            <>
              <div className="grid grid-cols-1 gap-2">
                <Checkbox
                  label="自动补全 API_SERVER_KEY"
                  checked={opts.autoGenerateKeys}
                  onChange={(e) => setOpts({ ...opts, autoGenerateKeys: e.target.checked })}
                  data-pair-opt="keys"
                />
                <p className="-mt-1 pl-5.5 text-ink-3">profile 的 .env 里没有 API_SERVER_KEY 时，脚本生成随机密钥写入；已有的直接读取，不覆写。</p>
                <Checkbox label="双向配置 MCP" checked={opts.syncMcp} onChange={(e) => setOpts({ ...opts, syncMcp: e.target.checked })} data-pair-opt="mcp" />
                <p className="-mt-1 pl-5.5 text-ink-3">
                  OA 为尚未接入 MCP 的 profile 各签发一把 OA_MCP_KEY，脚本写入该 profile 的 .env 与 config.yaml（mcp_servers.oa）；已在 OA 配置过 MCP 的 profile 保持原状，不轮换。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-2 rounded-md border border-line p-3" data-pair-agent-opts>
                <Checkbox
                  label="自动为新 profile 创建默认助手并在消息页建立聊天框"
                  checked={opts.autoCreateAgents}
                  onChange={(e) => setOpts({ ...opts, autoCreateAgents: e.target.checked })}
                  data-pair-opt="agents"
                />
                <p className="-mt-1 pl-5.5 text-ink-3">
                  同步后为每个已启用、还没有你可见助手的 profile 新建一个默认助手（默认开启只读查询类内置工具），并为你建立私聊；已有绑定助手的 profile 不会重复创建。名称、头像、可见范围与开放工具之后都可以在「我的机器人」页修改。
                </p>
                {opts.autoCreateAgents && (
                  <div className="pl-5.5" data-pair-visibility={personal ? "fixed" : "select"}>
                    {personal ? (
                      <p className="text-ink-3">
                        可见范围：<strong className="text-ink">仅自己</strong>。这是个人 Hermes 连接，其 Key 只属于你，助手不能共享给其他成员。
                      </p>
                    ) : (
                      <Field label="默认可见范围" hint="建议先「仅自己」调好再公开；也可以之后在「我的机器人」改为全员可用">
                        <Select value={opts.agentVisibility} onChange={(e) => setOpts({ ...opts, agentVisibility: e.target.value as HermesAutoAgentVisibility })} data-pair-opt="visibility">
                          <option value="PRIVATE">仅自己（PRIVATE）</option>
                          <option value="ALL">全员可用（ALL）</option>
                        </Select>
                      </Field>
                    )}
                  </div>
                )}
              </div>
              <Field label="Hermes 数据目录（可选）" hint="留空自动探测：1Panel Hermes 容器挂载 /opt/data 的宿主机目录 → 容器内 /opt/data → $HERMES_HOME → ~/.hermes">
                <Input
                  value={opts.hermesDir}
                  maxLength={500}
                  className="font-mono"
                  placeholder="例如 /vol1/1000/docker/hermes/data"
                  onChange={(e) => setOpts({ ...opts, hermesDir: e.target.value })}
                  data-pair-opt="dir"
                />
              </Field>
              <ul className="list-disc space-y-0.5 pl-4 text-ink-3">
                <li>配对命令 15 分钟内有效、只能成功同步一次；拉取脚本和 --dry-run 预检不消耗次数。</li>
                <li>脚本只读取 API_SERVER_KEY（及 API_SERVER_MODEL_NAME），不读取、不上传 .env 中的其他任何变量；修改文件前自动备份。</li>
              </ul>
            </>
          )}

          {issued && effective !== "consumed" && (
            <>
              {issued.isLoopback && (
                <div className="flex items-start gap-2 rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2" data-pair-loopback>
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-tag-orange-ink" />
                  <div className="min-w-0">
                    OA 对外地址是 <code className="break-all">{issued.publicBaseUrl}</code>（环境变量 OA_PUBLIC_BASE_URL），在 NAS 上执行时多半无法访问。请把 OA_PUBLIC_BASE_URL
                    设为 NAS 能访问的地址（例如 <code>http://192.168.124.220:3001</code>）并重启 OA 后重新生成。
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2" data-pair-status={effective ?? ""}>
                {effective === "pending" ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin text-accent" />
                    <span className="text-ink">等待在 NAS 上执行…</span>
                    <span data-pair-countdown>
                      <Badge color="blue" className="font-mono">
                        剩余 {formatLeft(leftMs)}
                      </Badge>
                    </span>
                  </>
                ) : effective === "revoked" ? (
                  <Badge color="red">已作废</Badge>
                ) : (
                  <Badge color="red">已过期</Badge>
                )}
                <Badge color="gray" className="font-mono">
                  令牌 ••••{issued.tokenHint}
                </Badge>
                <Badge color="gray">一次性</Badge>
                {effective === "pending" && (
                  <Button size="xs" variant="ghost" loading={refreshing} onClick={() => void fetchStatus(issued.tokenId, true)} data-pair-refresh>
                    <RefreshCw className="size-3" />
                    刷新状态
                  </Button>
                )}
              </div>
              {effective === "pending" ? (
                <>
                  <p>
                    用 SSH 登录 Hermes 所在的服务器（飞牛 NAS 建议 <code>sudo -i</code> 后执行），或进入 Hermes 容器，执行：
                  </p>
                  <CommandBlock label="同步命令" display={issued.commandMasked} value={issued.command} testId="sync" />
                  <CommandBlock label="先预检（不修改文件、不消耗令牌）" display={issued.commandMasked.replace(/\| bash$/, "| bash -s -- --dry-run")} value={issued.dryRunCommand} testId="dry-run" />
                  <p className="text-ink-3">
                    可追加参数：<code>--hermes-dir &lt;路径&gt;</code>、<code>--no-generate-keys</code>、<code>--no-mcp</code>（写法 <code>| bash -s -- --hermes-dir /path</code>）。执行完成后本窗口会自动显示结果。
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge color={issued.autoGenerateKeys ? "green" : "gray"}>{issued.autoGenerateKeys ? "自动补全 Key" : "不补全 Key"}</Badge>
                    <Badge color={issued.syncMcp ? "green" : "gray"}>{issued.syncMcp ? "双向配置 MCP" : "不配置 MCP"}</Badge>
                    <Badge color={issued.autoCreateAgents ? "green" : "gray"}>
                      {issued.autoCreateAgents ? `自动建助手 · ${AI_VISIBILITY_LABELS[issued.defaultAgentVisibility]}` : "不自动建助手"}
                    </Badge>
                    <Badge color="gray" className="max-w-full truncate font-mono">
                      {issued.hermesDir ?? "自动探测目录"}
                    </Badge>
                  </div>
                  <div>
                    <button type="button" className="flex items-center gap-1 font-medium text-ink-2 hover:text-ink" onClick={() => setShowScript((v) => !v)} data-pair-script-toggle>
                      {showScript ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      查看脚本内容
                    </button>
                    {showScript && (
                      <pre className="mt-1.5 max-h-72 max-w-full overflow-auto rounded-md border border-line bg-sidebar p-2.5 font-mono text-[11px] leading-snug text-ink" data-pair-script>
                        {issued.scriptPreview}
                      </pre>
                    )}
                  </div>
                </>
              ) : (
                <p data-pair-dead>{effective === "revoked" ? "该配对命令已作废，" : "该配对命令已过期，"}点击「重新生成」获取新的命令。</p>
              )}
            </>
          )}

          {effective === "consumed" && status?.summary && <SyncResult summary={status.summary} connection={connection} />}
          {effective === "consumed" && !status?.summary && <p>令牌已被使用，但没有找到同步结果。请刷新页面查看 profile 列表。</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
