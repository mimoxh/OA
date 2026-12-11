"use client";

/**
 * 设置 → 应用管理 → Orca 研发协同「节点接入配置」弹窗（仅 orca:admin 且插件已启用时可见）：
 * 1. 签发 15 分钟一次性配对码（macOS / Linux 与 Windows PowerShell 双命令复制）；
 * 2. 已接入节点只读列表（名称、平台、在线状态、最近心跳、Bridge 版本，零 Token 前缀 / 零宿主机路径）；
 * 3. 单行撤销接入（带二次确认，调用 revokeNodeAction）；
 * 4. 已撤销节点移除记录（带二次确认，调用 removeRevokedNodeAction）；
 * 5. 低版本 Bridge（< 3.3.0 或低于推荐版本 3.5.4）一键复制升级命令。
 */
import { useCallback, useState } from "react";
import { ArrowUpCircle, Check, Copy, Eraser, KeyRound, Loader2, RefreshCw, Server, Terminal, Trash2 } from "lucide-react";
import { issuePairCodeAction, removeRevokedNodeAction, revokeNodeAction } from "@/app/(app)/orca/actions";
import type { IssuedBridgePairToken } from "@/lib/orca/bridge";
import type { BridgeNodeDTO } from "@/lib/orca/types";
import { isBridgeVersionAtLeast, MIN_DECISION_REPLY_BRIDGE_VERSION } from "@/lib/orca/v3/decision";
import { fmtRelative } from "@/lib/orca/v3/ui-shared";
import { copyWithToast } from "@/lib/clipboard";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";

const RECOMMENDED_BRIDGE_VERSION = "3.5.4";

function CommandBox({
  label,
  value,
  copiedKey,
  copiedId,
  onCopy,
}: {
  label: string;
  value: string;
  copiedKey: string;
  copiedId: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const isCopied = copiedId === copiedKey;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-ink-3">{label}</span>
        <Button size="xs" variant="ghost" onClick={() => onCopy(copiedKey, value)}>
          {isCopied ? <Check className="size-3 text-[var(--dot-teal)]" /> : <Copy className="size-3" />}
          {isCopied ? "已复制" : "复制命令"}
        </Button>
      </div>
      <pre className="max-w-full overflow-x-auto rounded-[8px] border border-line bg-sunken px-3 py-2.5 font-mono text-[12px] leading-relaxed text-ink">
        <code>{value}</code>
      </pre>
    </div>
  );
}

function platformLabel(platform: string | null | undefined): string {
  const p = (platform ?? "").toLowerCase();
  if (p === "darwin" || p.includes("mac")) return "macOS";
  if (p === "win32" || p.includes("win")) return "Windows";
  if (p === "linux") return "Linux";
  return platform || "未知平台";
}

function buildUpgradeCommand(platform: string | null | undefined): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const scriptUrl = `${origin}/api/orca/bridge/script`;
  const isWin = (platform ?? "").toLowerCase().includes("win");
  if (isWin) {
    return `Invoke-WebRequest -UseBasicParsing '${scriptUrl}' -OutFile "$HOME\\.orca\\oa-orca-bridge.mjs"; node "$HOME\\.orca\\oa-orca-bridge.mjs" --watch --interval 60`;
  }
  return `curl -fsSL '${scriptUrl}' -o "$HOME/.orca/oa-orca-bridge.mjs" && node "$HOME/.orca/oa-orca-bridge.mjs" --watch --interval 60`;
}

export function OrcaNodeAccessDialog() {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [nodes, setNodes] = useState<BridgeNodeDTO[]>([]);
  const [loadingNodes, setLoadingNodes] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [nodeName, setNodeName] = useState("");
  const [osTab, setOsTab] = useState<"unix" | "windows">("unix");
  const [issued, setIssued] = useState<IssuedBridgePairToken | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadNodes = useCallback(async () => {
    setLoadingNodes(true);
    setLoadError(null);
    try {
      const r = await fetch("/api/orca/nodes", { cache: "no-store" });
      const d = (await r.json().catch(() => null)) as { nodes?: BridgeNodeDTO[]; error?: string } | null;
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setNodes(Array.isArray(d?.nodes) ? d.nodes : []);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "加载节点列表失败");
    } finally {
      setLoadingNodes(false);
    }
  }, []);

  const handleCopy = (key: string, text: string, toastMsg = "已复制到剪贴板") => {
    void copyWithToast(text, toastMsg);
    setCopiedId(key);
    setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1500);
  };

  const handleIssue = () =>
    run(() => issuePairCodeAction({ nodeName: nodeName.trim() || null }), {
      refresh: false,
      success: "已生成一次性配对码（15 分钟内有效）",
      onSuccess: (data) => {
        setIssued(data);
        void loadNodes();
      },
    });

  const handleRevoke = (nodeId: string, name: string) =>
    run(() => revokeNodeAction(nodeId), {
      refresh: false,
      success: `已撤销节点「${name}」的接入`,
      onSuccess: () => void loadNodes(),
    });

  const handleRemove = (nodeId: string, name: string) =>
    run(() => removeRevokedNodeAction(nodeId), {
      refresh: false,
      success: `已移除节点「${name}」的记录`,
      onSuccess: () => void loadNodes(),
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          void loadNodes();
        } else {
          setIssued(null);
          setNodeName("");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="default" data-orca-node-access-trigger>
          <Server className="size-3.5" />
          节点接入配置
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title="Orca 节点接入配置"
        description="在此接入新的开发机 Bridge 节点、查看已接入节点状态、升级旧版 Bridge、撤销接入或移除已撤销节点记录。"
        footer={
          <Button variant="default" onClick={() => setOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="space-y-6 py-1" data-orca-node-access-dialog>
          {/* 1. 接入新节点 */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[13.5px] font-semibold text-ink">接入新节点</h3>
              {issued && (
                <Button size="xs" variant="ghost" onClick={() => setIssued(null)}>
                  重新生成配对码
                </Button>
              )}
            </div>

            {!issued ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[200px] flex-1">
                    <Field label="节点名称（可选）" hint="用于区分多台开发机，例如 MacBook Pro、Desktop；留空自动取主机名">
                      <Input
                        value={nodeName}
                        maxLength={60}
                        onChange={(e) => setNodeName(e.target.value)}
                        placeholder="例如：MacBook Pro"
                        data-orca-pair-node-name
                      />
                    </Field>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={pending}
                    onClick={handleIssue}
                    data-orca-generate-pair
                  >
                    <KeyRound className="size-3.5" />
                    生成配对码
                  </Button>
                </div>
                <div className="flex items-start gap-2 border-t border-line pt-2.5 text-[12px] leading-relaxed text-ink-3">
                  <Terminal className="mt-0.5 size-3.5 shrink-0 text-ink-4" />
                  <span>
                    配对码 15 分钟内有效、单次消费后立即失效；Bridge 仅依赖 Node.js 20+ 内置模块，会话正文上传前在本机自动执行密钥脱敏。
                  </span>
                </div>
              </div>
            ) : (
              <div className="space-y-3.5 rounded-[8px] border border-line bg-panel-soft p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11.5px] text-ink-3">一次性配对码（仅此展示一次）</div>
                    <div
                      className="mt-0.5 break-all font-mono text-[13px] font-medium tabular-nums text-ink"
                      data-orca-pair-code
                    >
                      {issued.code}
                    </div>
                  </div>
                  <Button size="xs" onClick={() => handleCopy("code", issued.code, "已复制配对码")}>
                    {copiedId === "code" ? <Check className="size-3" /> : <Copy className="size-3" />}
                    {copiedId === "code" ? "已复制" : "复制配对码"}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl
                    ariaLabel="开发机操作系统"
                    value={osTab}
                    onChange={setOsTab}
                    options={[
                      { value: "unix", label: "macOS / Linux" },
                      { value: "windows", label: "Windows PowerShell" },
                    ]}
                  />
                  <span className="font-mono text-[11.5px] tabular-nums text-ink-3">
                    过期：{issued.expiresAt.replace("T", " ").slice(0, 19)} UTC
                  </span>
                </div>

                <CommandBox
                  label="步骤 1：一键下载脚本、完成配对并执行首次同步"
                  value={osTab === "unix" ? issued.commands.unix : issued.commands.windows}
                  copiedKey="pair-cmd"
                  copiedId={copiedId}
                  onCopy={handleCopy}
                />
                <CommandBox
                  label="步骤 2（可选）：以后台守护模式每 60 秒增量同步"
                  value={osTab === "unix" ? issued.commands.watchUnix : issued.commands.watchWindows}
                  copiedKey="watch-cmd"
                  copiedId={copiedId}
                  onCopy={handleCopy}
                />
              </div>
            )}
          </section>

          {/* 2. 已接入节点只读列表 */}
          <section className="space-y-2.5 border-t border-line pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[13.5px] font-semibold text-ink">
                已接入节点{" "}
                <span className="font-mono text-[12px] font-normal tabular-nums text-ink-3">
                  {nodes.length}
                </span>
              </h3>
              <Button size="xs" variant="ghost" onClick={() => void loadNodes()} disabled={loadingNodes}>
                <RefreshCw className={`size-3 ${loadingNodes ? "animate-spin" : ""}`} />
                刷新
              </Button>
            </div>

            {loadError && (
              <div className="rounded-[7px] border border-line bg-panel-soft px-3 py-2 text-[12.5px] text-danger">
                {loadError}
              </div>
            )}

            {loadingNodes && nodes.length === 0 ? (
              <div className="flex items-center gap-2 py-5 text-[12.5px] text-ink-3">
                <Loader2 className="size-3.5 animate-spin" />
                正在加载节点列表…
              </div>
            ) : nodes.length === 0 ? (
              <div className="rounded-[8px] border border-dashed border-line py-6 text-center text-[12.5px] text-ink-4">
                尚未接入任何 Orca Bridge 节点，请在上方生成配对码完成接入。
              </div>
            ) : (
              <div className="divide-y divide-line rounded-[8px] border border-line" data-orca-nodes-list>
                {nodes.map((node) => {
                  const online = node.enabled && node.onlineHostCount > 0;
                  const mustUpgrade = !isBridgeVersionAtLeast(node.bridgeVersion, MIN_DECISION_REPLY_BRIDGE_VERSION);
                  const canUpgradeLatest = !mustUpgrade && !isBridgeVersionAtLeast(node.bridgeVersion, RECOMMENDED_BRIDGE_VERSION);
                  const copyKey = `upgrade-${node.id}`;
                  return (
                    <div
                      key={node.id}
                      className="oa-row-hover flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                      data-orca-node-row={node.id}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                          <Dot color={!node.enabled ? "red" : online ? "green" : "gray"} />
                          <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{node.name}</span>
                          <span className="text-[12px] text-ink-3">{platformLabel(node.platform)}</span>
                          <span className="text-[12px] text-ink-3">
                            {!node.enabled ? "已撤销" : online ? "在线" : "离线"}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-4 text-[11.5px] text-ink-4">
                          <span>
                            最近心跳{" "}
                            <span className="font-mono tabular-nums text-ink-3">
                              {fmtRelative(node.lastSyncedAt)}
                            </span>
                          </span>
                          <span>
                            Bridge{" "}
                            <span className="font-mono tabular-nums text-ink-3">
                              {node.bridgeVersion ? `v${node.bridgeVersion}` : "未知"}
                            </span>
                          </span>
                          {mustUpgrade && node.enabled && (
                            <span className="inline-flex items-center gap-1 text-[var(--dot-amber)]">
                              <Dot color="orange" />
                              低于 v{MIN_DECISION_REPLY_BRIDGE_VERSION}，暂不支持从 OA 拍板
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {(mustUpgrade || canUpgradeLatest) && node.enabled && (
                          <Button
                            size="xs"
                            variant="default"
                            onClick={() =>
                              handleCopy(
                                copyKey,
                                buildUpgradeCommand(node.platform),
                                `已复制「${node.name}」的 Bridge 升级命令`,
                              )
                            }
                            data-orca-node-upgrade={node.id}
                          >
                            {copiedId === copyKey ? (
                              <Check className="size-3 text-[var(--dot-teal)]" />
                            ) : (
                              <ArrowUpCircle className="size-3" />
                            )}
                            {copiedId === copyKey ? "已复制升级命令" : "复制升级命令"}
                          </Button>
                        )}
                        {node.enabled && (
                          <ConfirmButton
                            size="xs"
                            variant="ghost"
                            danger
                            title={`撤销节点「${node.name}」接入？`}
                            description="撤销后该节点的同步凭据立即失效，不会删除已同步的历史数据。如需重新接入请重新生成配对码。"
                            confirmText="确认撤销"
                            onConfirm={() => handleRevoke(node.id, node.name)}
                            data-orca-node-revoke={node.id}
                          >
                            <Trash2 className="size-3" />
                            撤销接入
                          </ConfirmButton>
                        )}
                        {!node.enabled && (
                          <ConfirmButton
                            size="xs"
                            variant="ghost"
                            danger
                            title={`移除已撤销节点「${node.name}」的记录？`}
                            description="将永久删除这条已撤销节点的记录，并一并清理它名下残留的旧主机、仓库、Bot、会话快照（含会话正文）与已结束的指令记录，无法恢复。其他节点（包括同一台机器重新配对后的新节点）及其数据不受影响。出现以下任一情况时系统会拒绝移除且不改动任何数据：该节点的仓库或 Bot 仍被 OA 项目绑定；存在任务研发记录；会话已共享到项目、被任务关联或绑定了项目群话题；仍有排队中或执行中的指令。"
                            confirmText="确认移除"
                            onConfirm={() => handleRemove(node.id, node.name)}
                            data-orca-node-remove={node.id}
                          >
                            <Eraser className="size-3" />
                            移除记录
                          </ConfirmButton>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
