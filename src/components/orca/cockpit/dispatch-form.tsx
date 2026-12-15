"use client";

/** 尚未发起研发流程时的紧凑派单入口：复用 TaskOrcaConfigBar 的主机/闭环模式/推送远端控件。 */
import { useState } from "react";
import { Bot, Play } from "lucide-react";
import { dispatchTaskToOrcaAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, type ProjectOrcaDispatchOptionsDTO } from "@/lib/orca/types";
import { TaskOrcaConfigBar, defaultOrcaDraftConfig } from "@/components/orca/task-orca-assign-bar";
import { resolveDispatchBotId, resolveDispatchWorkMode } from "@/lib/orca/dispatch-options-live";
import { orcaDraftPushRemoteOverride } from "@/lib/orca/dispatch-draft";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";

export function CockpitDispatchForm({
  taskId,
  dispatchOptions,
  reloadRun,
  embedded = false,
}: {
  taskId: string;
  dispatchOptions: ProjectOrcaDispatchOptionsDTO;
  reloadRun: () => Promise<void>;
  embedded?: boolean;
}) {
  const { run: execAction, pending } = useAction();
  const primaryBot = dispatchOptions.bots.find((b) => b.isPrimary) ?? dispatchOptions.bots[0];
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [pickedBotId, setDBotId] = useState<string>(primaryBot?.id ?? "");
  // 选中的 Bot 被撤权（不在候选里）时同步切到剩余可用 Bot，绝不带着已撤权 Bot 提交，也不让 <select> 与状态失步
  const dBotId = resolveDispatchBotId(dispatchOptions, pickedBotId);
  const [draftConfig, setConfig] = useState(() => defaultOrcaDraftConfig(dispatchOptions));
  // 主责 Bot 被撤权后 BOT_LED 不再成立：闭环模式随候选同步降级为 WORKER_DIRECT，界面与提交参数同源
  const config = { ...draftConfig, workMode: resolveDispatchWorkMode(dispatchOptions, draftConfig.workMode) };
  const selectedBot = dispatchOptions.bots.find((b) => b.id === dBotId) ?? null;
  const canSubmit = !!dBotId && !!config.targetRepoId;

  // 候选被撤权清空时表单保持渲染（空选项 + 禁用提交），是否挂载由上层 shouldRenderDispatchForm 决定
  if (!dispatchOptions.canDispatch) return null;

  const submitDispatch = () => {
    if (!canSubmit) return;
    void execAction(
      () =>
        dispatchTaskToOrcaAction({
          taskId,
          targetRepoId: config.targetRepoId,
          assignedBotId: dBotId,
          baseBranch: config.baseBranch.trim() || undefined,
          executionMode: config.executionMode,
          acceptanceNotes: config.acceptanceNotes.trim() || null,
          startNow: true,
          hostSetupId: config.hostSetupId === "auto" ? undefined : config.hostSetupId,
          workMode: config.workMode,
          pushRemoteName: orcaDraftPushRemoteOverride(config),
        }),
      {
        success: "已派单给 Orca 专职研发团队",
        onSuccess: () => {
          setDispatchOpen(false);
          void reloadRun();
        },
      },
    );
  };

  return (
    <section
      className={embedded ? "" : "mt-6 rounded-[10px] border border-line bg-panel-soft/70 px-4 py-3.5"}
      data-orca-cockpit="empty"
      data-task-orca-cockpit="empty"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12.5px] font-medium text-ink-2">
          {!embedded && <Bot className="size-4 text-ink-2" />}
          <span>{embedded ? "完整研发闭环派单" : "Orca 研发协同"}</span>
          <span className="text-[12px] font-normal text-ink-4">按项目策略自动规划并提 PR</span>
        </div>
        <Button
          size="xs"
          variant={dispatchOpen ? "ghost" : embedded ? "default" : "primary"}
          onClick={() => setDispatchOpen((v) => !v)}
          data-task-orca-start-dispatch
        >
          <Play className="size-3" />
          {dispatchOpen ? "收起配置" : "派单给 Orca 研发"}
        </Button>
      </div>

      {dispatchOpen && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          <Field label="交给哪个 Bot" required>
            <Select value={dBotId} disabled={!dispatchOptions.bots.length} onChange={(e) => setDBotId(e.target.value)} data-orca-cockpit-bot>
              {!dBotId && <option value="">暂无可用 Bot</option>}
              {dispatchOptions.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  Orca · {b.name}（{BOT_ROLE_META[b.roleTag].label}
                  {b.isPrimary ? " · 主责" : ""}）
                </option>
              ))}
            </Select>
          </Field>
          <TaskOrcaConfigBar
            options={dispatchOptions}
            assigneeId={selectedBot?.virtualUserId ?? null}
            value={config}
            onChange={setConfig}
            disabled={pending}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setDispatchOpen(false)}>
              取消
            </Button>
            <Button size="sm" variant="primary" loading={pending} disabled={!canSubmit} onClick={submitDispatch} data-orca-cockpit-confirm-dispatch>
              启动 Orca 研发
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
