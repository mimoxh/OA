"use client";

import { useState } from "react";
import { Check, Copy, KeyRound, Plus, Terminal } from "lucide-react";
import { issuePairCodeAction } from "@/app/(app)/orca/actions";
import type { IssuedBridgePairToken } from "@/lib/orca/bridge";
import { copyWithToast } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";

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

export function PairNodeDialog({ onPairedRefresh }: { onPairedRefresh?: () => void }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [osTab, setOsTab] = useState<"unix" | "windows">("unix");
  const [issued, setIssued] = useState<IssuedBridgePairToken | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopy = (key: string, text: string) => {
    void copyWithToast(text, "已复制到剪贴板");
    setCopiedId(key);
    setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1500);
  };

  const issue = () =>
    run(() => issuePairCodeAction({ nodeName: nodeName.trim() || null }), {
      refresh: false,
      success: "已生成一次性配对码（15 分钟内有效）",
      onSuccess: (data) => {
        setIssued(data);
        onPairedRefresh?.();
      },
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setIssued(null);
          setNodeName("");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary" data-orca-pair-trigger>
          <Plus className="size-3.5" />
          配对新节点
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        title="配对 Orca Bridge 同步节点"
        description="每台开发机（如 Windows 台式机、MacBook）可独立配对为一个节点。配对码 15 分钟内有效、单次消费后立即失效。"
        footer={
          issued ? (
            <>
              <Button onClick={() => setIssued(null)}>重新生成</Button>
              <Button variant="primary" onClick={() => setOpen(false)}>
                完成
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button variant="primary" loading={pending} onClick={issue} data-orca-generate-pair>
                <KeyRound className="size-3.5" />
                生成配对码
              </Button>
            </>
          )
        }
      >
        {!issued ? (
          <div className="space-y-4 py-1">
            <Field label="节点名称（可选）" hint="用于区分多台开发机，例如 MimoDesktop、MacBook Pro；留空则使用本机主机名">
              <Input
                value={nodeName}
                maxLength={60}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="例如：MacBook Pro"
                data-orca-pair-node-name
              />
            </Field>
            <div className="rounded-[8px] border border-line bg-panel-soft px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-2">
              <div className="flex items-center gap-1.5 font-medium text-ink">
                <Terminal className="size-3.5 text-ink-3" />
                安全与脱敏说明
              </div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-ink-3">
                <li>桥接脚本仅依赖 Node.js 20+ 内置模块，凭据以 <span className="font-mono">0600</span> 权限保存在本机 <span className="font-mono">~/.orca/oa-orca-bridge.json</span>。</li>
                <li>所有会话正文上传前在本机自动执行密钥脱敏（Bearer、API Key、GitHub/GitLab PAT、私钥等替换为 <span className="font-mono">[REDACTED]</span>）。</li>
                <li>同步后的原始仓库、Bot Items 与私人会话默认仅对 <span className="font-mono">orca:admin</span> 可见。</li>
              </ul>
            </div>
          </div>
        ) : (
          <div className="space-y-4 py-1">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line bg-panel-soft px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[12px] text-ink-3">一次性配对码（仅此展示一次）</div>
                <div className="mt-0.5 break-all font-mono text-[13px] font-medium tabular-nums text-ink" data-orca-pair-code>
                  {issued.code}
                </div>
              </div>
              <Button size="sm" onClick={() => handleCopy("code", issued.code)}>
                {copiedId === "code" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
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
              <span className="font-mono text-[12px] tabular-nums text-ink-3">
                过期时间：{issued.expiresAt.replace("T", " ").slice(0, 19)} UTC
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
      </DialogContent>
    </Dialog>
  );
}
