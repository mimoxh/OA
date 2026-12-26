"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { SlidersHorizontal } from "lucide-react";
import { updateProjectBindingPolicyAction } from "@/app/(app)/orca/actions";
import {
  BOT_ROLE_META,
  type OrcaExecutionMode,
  type OrcaTriggerStatus,
  type ProjectBindingItemDTO,
  type ProjectOrcaLogicalProjectDTO,
  type ProjectOrcaSummaryDTO,
} from "@/lib/orca/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";

/** 项目研发策略对话框（v3 扩展：默认主机检出 / 宿主策略 / 推送远端 / PR 目标分支 / 默认闭环模式 + 协调者主责 Bot / QA / 接力 Bot）。 */
export function BindingPolicyDialog({
  projectId,
  lp,
  binding,
  summary,
}: {
  projectId: string;
  lp: ProjectOrcaLogicalProjectDTO;
  binding: ProjectBindingItemDTO;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const policy = lp.policy;

  const [targetBranch, setTargetBranch] = useState("main");
  const [triggerStatus, setTriggerStatus] = useState<OrcaTriggerStatus>("MANUAL");
  const [defaultExecutionMode, setDefaultExecutionMode] = useState<OrcaExecutionMode>("PLAN_FIRST");
  const [enableQaReview, setEnableQaReview] = useState(true);
  const [qaAgent, setQaAgent] = useState("");
  const [qaModel, setQaModel] = useState("");
  const [autoPostMergeBotId, setAutoPostMergeBotId] = useState("");
  const [syncDualRemotes, setSyncDualRemotes] = useState(false);
  const [defaultHostSetupId, setDefaultHostSetupId] = useState("");
  const [hostPolicy, setHostPolicy] = useState<"AUTO" | "PINNED">("AUTO");
  const [pushRemoteName, setPushRemoteName] = useState("");
  const [defaultWorkMode, setDefaultWorkMode] = useState<"BOT_LED" | "WORKER_DIRECT">("WORKER_DIRECT");
  const [leadBotId, setLeadBotId] = useState("");
  const [wakeWebhookUrl, setWakeWebhookUrl] = useState("");
  const [clearWakeWebhook, setClearWakeWebhook] = useState(false);

  const init = () => {
    setTargetBranch(policy?.targetBranch ?? binding.targetBranch ?? binding.repo.defaultBranch ?? binding.repo.currentBranch ?? "main");
    setTriggerStatus(binding.triggerStatus === "ON_TODO" ? "ON_TODO" : "MANUAL");
    setDefaultExecutionMode(binding.defaultExecutionMode);
    setEnableQaReview(policy?.enableQaReview ?? binding.enableQaReview);
    setQaAgent(policy?.qaAgent ?? "");
    setQaModel(policy?.qaModel ?? "");
    setAutoPostMergeBotId(policy?.autoPostMergeBotId ?? binding.autoPostMergeBotId ?? "");
    setSyncDualRemotes(binding.syncDualRemotes);
    setDefaultHostSetupId(policy?.defaultHostSetupId ?? "");
    setHostPolicy(policy?.hostPolicy === "PINNED" ? "PINNED" : "AUTO");
    setPushRemoteName(policy?.pushRemoteName ?? "");
    setDefaultWorkMode(policy?.defaultWorkMode === "BOT_LED" ? "BOT_LED" : "WORKER_DIRECT");
    setLeadBotId(policy?.leadBotId ?? "");
    setWakeWebhookUrl("");
    setClearWakeWebhook(false);
  };

  const coordinatorBots = summary.bots.filter((pb) => pb.bot.roleTag === "coordinator" || pb.bot.id === leadBotId);
  const chosenCheckout = lp.checkouts.find((c) => c.setupId === defaultHostSetupId) ?? null;
  const remoteNames = chosenCheckout?.remotes?.map((r) => r.name) ?? [];
  const botLedInvalid = defaultWorkMode === "BOT_LED" && !leadBotId;

  const save = () =>
    run(
      () =>
        updateProjectBindingPolicyAction({
          projectId,
          repoId: binding.repo.id,
          targetBranch: targetBranch.trim() || null,
          triggerStatus,
          defaultExecutionMode,
          enableQaReview,
          qaAgent: qaAgent.trim() || null,
          qaModel: qaModel.trim() || null,
          autoPostMergeBotId: autoPostMergeBotId || null,
          syncDualRemotes,
          defaultHostSetupId: defaultHostSetupId || null,
          hostPolicy,
          pushRemoteName: pushRemoteName || null,
          defaultWorkMode,
          leadBotId: leadBotId || null,
          ...(clearWakeWebhook ? { clearWakeWebhook: true } : wakeWebhookUrl.trim() ? { wakeWebhookUrl: wakeWebhookUrl.trim() } : {}),
        }),
      {
        success: "已保存项目 Orca 研发策略",
        onSuccess: () => {
          setOpen(false);
          router.refresh();
        },
      },
    );

  return (
    <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (next) init(); }}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-policy={lp.displayName}>
          <SlidersHorizontal className="size-3" />
          研发策略
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title={`研发闭环策略 · ${lp.displayName}`}
        description="默认主机检出与宿主策略、推送远端、闭环模式、独立 QA 复核、合并后接力 Bot 与自动触发。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} disabled={botLedInvalid} onClick={save} data-project-orca-save-policy>
              保存策略
            </Button>
          </>
        }
      >
        <div className="space-y-3.5 py-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="默认主机检出">
              <Select value={defaultHostSetupId} onChange={(e) => setDefaultHostSetupId(e.target.value)} data-policy-hostsetup>
                <option value="">未指定（自动优选）</option>
                {lp.checkouts.map((c) => (
                  <option key={c.setupId} value={c.setupId} disabled={!c.ready}>
                    {c.instanceName} · {c.currentBranch ?? "main"}{c.ready ? "" : "（不可用）"}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="宿主策略">
              <Select value={hostPolicy} onChange={(e) => setHostPolicy(e.target.value as "AUTO" | "PINNED")} data-policy-hostpolicy>
                <option value="AUTO">自动优选 (AUTO)</option>
                <option value="PINNED">固定主机 (PINNED)</option>
              </Select>
            </Field>
            <Field label="推送远端">
              {remoteNames.length > 0 ? (
                <Select value={pushRemoteName} onChange={(e) => setPushRemoteName(e.target.value)} data-policy-pushremote>
                  <option value="">默认</option>
                  {remoteNames.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </Select>
              ) : (
                <Input value={pushRemoteName} onChange={(e) => setPushRemoteName(e.target.value)} placeholder="origin" className="font-mono" />
              )}
            </Field>
            <Field label="PR 目标分支">
              <Input value={targetBranch} onChange={(e) => setTargetBranch(e.target.value)} className="font-mono" />
            </Field>
          </div>

          <div className="space-y-2 border-t border-line pt-3">
            <Field label="默认闭环模式">
              <div className="inline-flex overflow-hidden rounded-[7px] border border-line" data-policy-workmode>
                {(["BOT_LED", "WORKER_DIRECT"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDefaultWorkMode(m)}
                    className={`px-2.5 py-1.5 text-[12px] transition-colors duration-instant ${defaultWorkMode === m ? "bg-ink text-white" : "bg-canvas text-ink-2 hover:text-ink"}`}
                  >
                    {m === "BOT_LED" ? "Bot 主导编排 (BOT_LED)" : "直驱 Worker (WORKER_DIRECT)"}
                  </button>
                ))}
              </div>
            </Field>
            {defaultWorkMode === "BOT_LED" && (
              <Field label="协调者主责 Bot（BOT_LED 必选）" hint={coordinatorBots.length === 0 ? "当前项目没有协调者角色的挂载 Bot，请先在 Bot 团队中装配" : undefined}>
                <Select value={leadBotId} onChange={(e) => setLeadBotId(e.target.value)} data-policy-leadbot>
                  <option value="">请选择…</option>
                  {coordinatorBots.map((pb) => (
                    <option key={pb.bot.id} value={pb.bot.id}>
                      @{pb.bot.name}（{BOT_ROLE_META[pb.bot.roleTag].label}）
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 sm:grid-cols-2">
            <Field label="自动触发状态">
              <Select value={triggerStatus} onChange={(e) => setTriggerStatus(e.target.value as OrcaTriggerStatus)}>
                <option value="MANUAL">手动点击触发（默认）</option>
                <option value="ON_TODO">任务进入待办且指派给 Orca 时自动触发</option>
              </Select>
            </Field>
            <Field label="默认执行模式">
              <Select value={defaultExecutionMode} onChange={(e) => setDefaultExecutionMode(e.target.value as OrcaExecutionMode)}>
                <option value="PLAN_FIRST">先完善需求与规划待确认（推荐）</option>
                <option value="DIRECT_DEVELOP">免确认直接开发提 PR</option>
              </Select>
            </Field>
            <Field label="PR 合并后自动接力 Bot（可选）">
              <Select value={autoPostMergeBotId} onChange={(e) => setAutoPostMergeBotId(e.target.value)}>
                <option value="">不自动接力</option>
                {summary.bots.map((pb) => (
                  <option key={pb.bot.id} value={pb.bot.id}>
                    @{pb.bot.name}（{BOT_ROLE_META[pb.bot.roleTag].label}）
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="space-y-2 rounded-[8px] border border-line bg-panel-soft p-3">
            <Checkbox checked={enableQaReview} onChange={(e) => setEnableQaReview(e.target.checked)} label="提 PR 前串联独立只读 QA Worker 挑刺复核（推荐开启）" />
            {enableQaReview && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input value={qaAgent} onChange={(e) => setQaAgent(e.target.value)} placeholder="QA 基座（可选，如 claude）" className="font-mono text-[12.5px]" />
                <Input value={qaModel} onChange={(e) => setQaModel(e.target.value)} placeholder="QA 模型（可选）" className="font-mono text-[12.5px]" />
              </div>
            )}
            <Checkbox checked={syncDualRemotes} onChange={(e) => setSyncDualRemotes(e.target.checked)} label="PR 合并后自动同步推送双远端目标分支" />
          </div>

          <div className="space-y-2 border-t border-line pt-3">
            <Field
              label="入站加速唤醒 Webhook URL（可选，AES-256-GCM 加密存储）"
              hint={
                binding.hasWakeWebhook && !clearWakeWebhook
                  ? `当前已配置：${binding.wakeWebhookMasked ?? "（已加密）"}；留空保留原值，或点击下方清空`
                  : "配置后新指令入队将异步轻量唤醒 Bridge，失败绝不阻塞轮询兜底"
              }
            >
              <Input
                value={wakeWebhookUrl}
                disabled={clearWakeWebhook}
                onChange={(e) => setWakeWebhookUrl(e.target.value)}
                placeholder="https://bridge-host.example.com/wake"
                className="font-mono text-[12.5px]"
              />
            </Field>
            {binding.hasWakeWebhook && (
              <Checkbox checked={clearWakeWebhook} onChange={(e) => setClearWakeWebhook(e.target.checked)} label="清空当前已配置的唤醒 Webhook" />
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 非管理成员的只读策略摘要行。 */
export function PolicySummaryLine({ lp }: { lp: ProjectOrcaLogicalProjectDTO }) {
  const p = lp.policy;
  if (!p) return null;
  const parts: string[] = [];
  if (p.hostPolicy === "PINNED") parts.push("固定主机");
  else parts.push("自动优选主机");
  if (p.pushRemoteName) parts.push(`推送 ${p.pushRemoteName}`);
  if (p.targetBranch) parts.push(`目标 ${p.targetBranch}`);
  parts.push(p.defaultWorkMode === "BOT_LED" ? "Bot 主导编排" : "直驱 Worker");
  if (p.enableQaReview) parts.push("独立 QA");
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-3" data-policy-summary>
      <span className="text-ink-4">研发策略</span>
      {parts.map((x, i) => (
        <span key={i} className="inline-flex items-center gap-2">
          {i > 0 && <span className="text-line-strong">·</span>}
          <span className="font-mono text-[11.5px]">{x}</span>
        </span>
      ))}
    </div>
  );
}
