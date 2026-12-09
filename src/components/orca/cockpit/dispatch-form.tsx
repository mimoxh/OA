"use client";

/** 尚未发起研发流程时的紧凑派单入口：复用 TaskOrcaConfigBar 的主机/闭环模式/推送远端控件。 */
import { useState } from "react";
import { Bot, Play } from "lucide-react";
import { dispatchTaskToOrcaAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, type ProjectOrcaDispatchOptionsDTO } from "@/lib/orca/types";
import { TaskOrcaConfigBar, defaultOrcaDraftConfig } from "@/components/orca/task-orca-assign-bar";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";

export function CockpitDispatchForm({
  taskId,
  dispatchOptions,
  reloadRun,
}: {
  taskId: string;
  dispatchOptions: ProjectOrcaDispatchOptionsDTO;
  reloadRun: () => Promise<void>;
}) {
  const { run: execAction, pending } = useAction();
  const primaryBot = dispatchOptions.bots.find((b) => b.isPrimary) ?? dispatchOptions.bots[0];
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [dBotId, setDBotId] = useState(primaryBot?.id ?? "");
  const [config, setConfig] = useState(() => defaultOrcaDraftConfig(dispatchOptions));
  const selectedBot = dispatchOptions.bots.find((b) => b.id === dBotId) ?? null;

  if (!dispatchOptions.canDispatch || !dispatchOptions.bots.length) return null;

  const submitDispatch = () => {
    if (!config.targetRepoId || !dBotId) return;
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
          pushRemoteName: config.pushRemoteName ?? undefined,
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
    <section className="mt-6 rounded-[10px] border border-line bg-panel-soft/70 px-4 py-3.5" data-orca-cockpit="empty" data-task-orca-cockpit="empty">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
          <Bot className="size-4 text-ink-2" />
          <span>Orca 研发协同</span>
          <span className="text-[12px] font-normal text-ink-3">点名指派本项目专职 Bot 自动摸底规划并闭环交付 PR</span>
        </div>
        <Button
          size="xs"
          variant={dispatchOpen ? "ghost" : "primary"}
          onClick={() => setDispatchOpen((v) => !v)}
          data-task-orca-start-dispatch
        >
          <Play className="size-3" />
          {dispatchOpen ? "收起配置" : "派单给 Orca 研发"}
        </Button>
      </div>

      {dispatchOpen && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          <Field label="专职研发 Bot" required>
            <Select value={dBotId} onChange={(e) => setDBotId(e.target.value)} data-orca-cockpit-bot>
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
          <Field label="补充验收要求（可选）">
            <Input
              value={config.acceptanceNotes}
              onChange={(e) => setConfig({ ...config, acceptanceNotes: e.target.value })}
              placeholder="自动携带本任务云文档与参考附件，此处可补充特殊验收约束…"
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setDispatchOpen(false)}>
              取消
            </Button>
            <Button size="sm" variant="primary" loading={pending} onClick={submitDispatch} data-orca-cockpit-confirm-dispatch>
              启动 Orca 研发
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
