"use client";

import { useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ConfirmButton } from "@/components/ui/common";
import { useAction } from "@/components/ui/use-action";
import type { ActionResult } from "@/lib/action";
import {
  deleteNodeAction,
  issuePairCodeAction,
  reorganizeOrcaHostsAction,
  revokeNodeAction,
  rotateNodeTokenAction,
  setBridgeNodeWakeWebhookAction,
  toggleNodeEnabledAction,
} from "@/app/(app)/orca/actions";
import type { HostsPayload } from "@/lib/orca/v3/dto";
import { PEER_STATE_META, fmtRelative } from "@/lib/orca/v3/ui-shared";
import { ErrorRow, LoadingRow, Mono, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";

// 管理端主机行：loader 对成员降级返回精简行，本视图仅 orca:admin 可达，按完整行处理
type AdminInstanceRow = {
  id: string;
  name: string;
  online: boolean;
  installationIdShort: string;
  platform?: string | null;
  orcaVersion?: string | null;
  runtimeChangedAt?: string | null;
  lastHeartbeatAt?: string | null;
  lastActivitySyncAt?: string | null;
  lastInventoryAt?: string | null;
  agents?: unknown[];
  usage?: unknown[];
  pendingCommands?: number;
  counts?: { pendingCommands?: number };
  node?: { id: string; name: string | null; enabled: boolean; tokenPrefix: string | null; bridgeVersion: string | null; protocolVersion: string | null } | null;
};

function isAdminRow(i: HostsPayload["instances"][number]): boolean {
  return "installationIdShort" in i;
}

function PairDialog() {
  const [open, setOpen] = useState(false);
  const [pair, setPair] = useState<{ code: string; expiresAt?: string } | null>(null);
  const { run, pending } = useAction();
  const issue = () => {
    void run(async () => {
      const r = await issuePairCodeAction({});
      return r;
    }, {
      refresh: false,
      onSuccess: (r) => setPair(r as { code: string; expiresAt?: string }),
    });
  };
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => { setOpen(true); setPair(null); }}>接入新主机</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="sm" title="接入新主机">
          <p className="text-[12.5px] leading-relaxed text-ink-3">
            在目标主机上运行 <Mono className="text-[11.5px]">oa-orca-bridge</Mono> 并输入下方一次性配对码即可接入。
          </p>
          {pair ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2 rounded-[8px] border border-line bg-canvas px-3 py-2.5">
                <Mono className="flex-1 text-[18px] tracking-widest text-ink">{pair.code}</Mono>
                <button
                  type="button"
                  className="text-ink-3 hover:text-ink"
                  onClick={() => {
                    void navigator.clipboard.writeText(pair.code).then(() => toast.success("已复制配对码"));
                  }}
                >
                  <Copy className="size-4" strokeWidth={1.75} />
                </button>
              </div>
              {pair.expiresAt && <div className="text-[12px] text-ink-4">{fmtRelative(pair.expiresAt)}过期</div>}
            </div>
          ) : (
            <Button size="sm" variant="primary" loading={pending} onClick={issue}>生成配对码</Button>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function AgentModelList({ agents }: { agents?: unknown[] }) {
  const [open, setOpen] = useState(false);
  const list = Array.isArray(agents) ? agents : [];
  if (list.length === 0) return null;
  return (
    <div className="mt-1.5 pl-5" data-orca-agents-models>
      <button type="button" className="text-[11.5px] text-ink-3 underline-offset-2 hover:text-ink hover:underline" onClick={() => setOpen((v) => !v)}>
        已装基座与模型（{list.length}）{open ? " ▴" : " ▾"}
      </button>
      {open && (
        <div className="mt-1 space-y-1">
          {list.map((a, idx) => {
            const agent = a as { id?: string; name?: string | null; models?: unknown[] };
            const models = Array.isArray(agent.models) ? agent.models : [];
            return (
              <div key={idx} className="flex flex-wrap items-center gap-x-2 text-[12px] text-ink-2">
                <Mono className="text-[11px] text-ink">{agent.name ?? agent.id ?? "agent"}</Mono>
                <span className="text-ink-4">{models.length} 个模型</span>
                {models.slice(0, 6).map((m, mi) => (
                  <Mono key={mi} className="text-[10.5px] text-ink-3">{modelDisplayName(m)}</Mono>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 模型显示名：Bridge 上报的是 { id, label }，旧数据可能是 name 或裸字符串。 */
function modelDisplayName(m: unknown): string {
  if (typeof m === "string") return m || "model";
  const row = (m ?? {}) as { label?: string | null; name?: string | null; id?: string | null };
  return row.label || row.name || row.id || "model";
}

/** 配额重置时间：兼容 ISO 字符串与毫秒 / 秒时间戳。 */
function resetIso(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function ProviderUsageList({ usage }: { usage?: unknown[] }) {
  const list = Array.isArray(usage) ? usage : [];
  if (list.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-5 text-[11.5px] text-ink-3" data-orca-provider-usage>
      {list.map((u, idx) => {
        const row = u as { provider?: string; sessionPercent?: number | null; weeklyPercent?: number | null; sessionResetsAt?: string | number | null; weeklyResetsAt?: string | number | null; resetsAt?: string | number | null };
        const sessionReset = resetIso(row.sessionResetsAt ?? row.resetsAt);
        const weeklyReset = resetIso(row.weeklyResetsAt ?? (row.sessionResetsAt ? null : row.resetsAt));
        return (
          <span key={idx} className="inline-flex items-center gap-1.5">
            <span className="text-ink-2">{row.provider ?? "provider"}</span>
            {typeof row.sessionPercent === "number" && <Mono>会话 {row.sessionPercent}%</Mono>}
            {typeof row.weeklyPercent === "number" && <Mono>周 {row.weeklyPercent}%</Mono>}
            {sessionReset && <span className="text-ink-4" data-orca-usage-session-reset>会话 {fmtRelative(sessionReset)}重置</span>}
            {weeklyReset && weeklyReset !== sessionReset && <span className="text-ink-4" data-orca-usage-weekly-reset>周 {fmtRelative(weeklyReset)}重置</span>}
          </span>
        );
      })}
    </div>
  );
}

export function HostsView() {
  const res = useOrcaResource<HostsPayload>("/api/orca/hosts", { refreshMs: 30_000 });
  const { run, pending } = useAction();
  const [webhookNode, setWebhookNode] = useState<string | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);

  if (!res.data && res.loading) return <LoadingRow />;
  if (!res.data && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;
  const d = res.data;
  if (!d) return null;

  const refresh = res.refresh;
  const act = <T,>(fn: () => Promise<ActionResult<T>>, success: string) => {
    void run(fn, { success, refresh: false, onSuccess: refresh });
  };

  const simpleRows = d.instances.filter((i) => !isAdminRow(i));
  const adminRows = d.instances.filter(isAdminRow) as unknown as AdminInstanceRow[];

  return (
    <div className="space-y-5" data-orca-hosts-view>
      <div className="flex items-center gap-2">
        <PairDialog />
        <ConfirmButton
          size="sm"
          title="重排主机组织"
          description="确认重新组织主机（收拢无主资产）？"
          onConfirm={() => act(() => reorganizeOrcaHostsAction(), "已重新组织主机")}
        >
          重排主机组织
        </ConfirmButton>
        {res.error && <span className="text-[12px] text-red-700">{res.error}</span>}
      </div>

      {newToken && (
        <div className="flex items-center gap-2 rounded-[8px] border border-line bg-canvas px-3 py-2.5">
          <span className="text-[12px] text-ink-3">新令牌（仅显示一次）：</span>
          <Mono className="flex-1 break-all text-[12px] text-ink">{newToken}</Mono>
          <button type="button" className="text-ink-3 hover:text-ink" onClick={() => void navigator.clipboard.writeText(newToken).then(() => toast.success("已复制"))}>
            <Copy className="size-4" strokeWidth={1.75} />
          </button>
          <Button size="xs" variant="ghost" onClick={() => setNewToken(null)}>关闭</Button>
        </div>
      )}

      <div className="divide-y divide-line rounded-[9px] border border-line">
        {d.instances.length === 0 && <div className="px-3 py-8 text-center text-[12.5px] text-ink-4">还没有接入任何主机</div>}
        {simpleRows.map((i) => (
          <div key={i.id} className="flex items-center gap-2.5 px-3 py-3" data-orca-instance-card>
            <StateDot color={i.online ? "green" : "gray"} />
            <span className="text-[13.5px] font-semibold text-ink">{i.name}</span>
            {i.online ? <span className="text-[12px] text-ink-2">在线</span> : <span className="text-[12px] text-ink-4">离线</span>}
          </div>
        ))}
        {adminRows.map((i) => {
          const node = i.node ?? null;
          const pendingCommands = i.counts?.pendingCommands ?? i.pendingCommands ?? 0;
          return (
            <div key={i.id} className="px-3 py-3" data-orca-instance-card>
              <div className="flex flex-wrap items-center gap-2.5">
                <StateDot color={i.online ? "green" : "gray"} />
                <span className="text-[13.5px] font-semibold text-ink">{i.name}</span>
                {i.online ? <span className="text-[12px] text-ink-2">在线</span> : <span className="text-[12px] text-ink-4">离线</span>}
                {i.platform ? <span className="text-[12px] text-ink-3">{i.platform}</span> : null}
                {i.orcaVersion ? <Mono className="text-[11.5px] text-ink-3">Orca v{i.orcaVersion}</Mono> : null}
                <Mono className="text-[11.5px] text-ink-4">{i.installationIdShort}</Mono>
                {pendingCommands > 0 && (
                  <span className="inline-flex items-center gap-1 text-[12px] text-ink-2">
                    <Dot color="orange" />
                    <Mono>{pendingCommands}</Mono> 条命令待执行
                  </span>
                )}
              </div>
              {node && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-5 text-[12px] text-ink-3">
                  <span>桥节点 {node.name ?? "—"}</span>
                  {node.bridgeVersion && <Mono className="text-[11px]">bridge v{node.bridgeVersion}</Mono>}
                  {node.tokenPrefix && <Mono className="text-[11px] text-ink-4">{node.tokenPrefix}…</Mono>}
                  <span className="inline-flex items-center gap-1">
                    <Dot color={node.enabled ? "green" : "gray"} />
                    {node.enabled ? "已启用" : "已停用"}
                  </span>
                  <div className="flex-1" />
                  <Button size="xs" variant="ghost" loading={pending} onClick={() => act(() => toggleNodeEnabledAction(node.id, !node.enabled), node.enabled ? "已停用节点" : "已启用节点")}>
                    {node.enabled ? "停用" : "启用"}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={pending}
                    onClick={() => {
                      void run(() => rotateNodeTokenAction(node.id), {
                        success: "已轮换令牌",
                        refresh: false,
                        onSuccess: (r) => {
                          const tok = (r as { token?: string } | null)?.token;
                          if (tok) setNewToken(tok);
                          refresh();
                        },
                      });
                    }}
                  >
                    轮换令牌
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => { setWebhookNode(node.id); setWebhookUrl(""); }}>唤醒 Webhook</Button>
                  <ConfirmButton size="xs" variant="ghost" title="撤销接入" description={`确认撤销「${i.name}」的接入？`} onConfirm={() => act(() => revokeNodeAction(node.id), "已撤销接入")}>
                    撤销接入
                  </ConfirmButton>
                  <ConfirmButton size="xs" variant="ghost" danger title="删除节点" description="确认删除桥节点？该主机需重新配对" onConfirm={() => act(() => deleteNodeAction(node.id), "已删除节点")}>
                    删除节点
                  </ConfirmButton>
                </div>
              )}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-5 text-[11.5px] text-ink-4">
                {i.runtimeChangedAt && <span>本次运行 {fmtRelative(i.runtimeChangedAt)}</span>}
                {i.lastHeartbeatAt && <span>心跳 {fmtRelative(i.lastHeartbeatAt)}</span>}
                {i.lastActivitySyncAt && <span>活动 {fmtRelative(i.lastActivitySyncAt)}</span>}
                {i.lastInventoryAt && <span>盘点 {fmtRelative(i.lastInventoryAt)}</span>}
                {node?.protocolVersion && <Mono className="text-[10.5px]">协议 v{node.protocolVersion}</Mono>}
              </div>
              <AgentModelList agents={i.agents} />
              <ProviderUsageList usage={i.usage} />
            </div>
          );
        })}
      </div>

      {d.peerLinks.length > 0 && (
        <div>
          <div className="mb-2 text-[12.5px] font-medium text-ink-2">配对连接关系</div>
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {d.peerLinks.map((l) => {
              const meta = PEER_STATE_META[l.state] ?? { label: l.state, color: "gray" as const };
              return (
                <div key={l.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2 text-[12.5px]" data-orca-peer-link>
                  <StateDot color={meta.color} />
                  <span className="whitespace-nowrap text-ink">{l.fromInstanceName}</span>
                  <span className="text-ink-4">→</span>
                  <span className="whitespace-nowrap text-ink">{l.peerInstanceName ?? l.name}</span>
                  {l.endpointHost && <Mono className="text-[11px] text-ink-4">{l.endpointHost}</Mono>}
                  <span className="whitespace-nowrap text-ink-3">{meta.label}</span>
                  {l.note && <span className="min-w-0 flex-1 basis-full text-[11.5px] text-ink-4 sm:basis-auto">{l.note}</span>}
                  {l.lastReachableAt && <span className="whitespace-nowrap text-[11.5px] text-ink-4">最近可达 {fmtRelative(l.lastReachableAt)}</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <Dialog open={webhookNode != null} onOpenChange={(o) => { if (!o) setWebhookNode(null); }}>
        <DialogContent size="sm" title="唤醒 Webhook">
          <p className="text-[12.5px] text-ink-3">桥有新命令时会调用这个 URL 唤醒主机上的桥（留空并保存表示清除）。</p>
          <Input value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} placeholder="https://…/wake" />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              loading={pending}
              onClick={() => {
                if (!webhookNode) return;
                void run(() => setBridgeNodeWakeWebhookAction(webhookNode, webhookUrl.trim() ? { wakeWebhookUrl: webhookUrl.trim() } : { clear: true }), {
                  success: "已保存唤醒 Webhook",
                  refresh: false,
                  onSuccess: () => { setWebhookNode(null); refresh(); },
                });
              }}
            >
              保存
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
