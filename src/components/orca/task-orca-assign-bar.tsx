"use client";

/**
 * Orca 研发任务指派与紧凑配置条（供 TaskDialog / NewTaskDialog / QuickTaskDialog 共用）。
 * - 插件关闭时返回空（100% 零侵入）；
 * - 独立任务（projectId 为空）提示先归入已绑定 Orca 的开发项目；
 * - 选中项目挂载的 Orca 专职 Bot 后平顺展开目标仓库、基线分支、执行模式与补充验收要求。
 */
import { useEffect, useState } from "react";
import { Bot, ChevronDown, ChevronRight, FileText, GitBranch, Info, Sparkles } from "lucide-react";
import {
  BOT_ROLE_META,
  type OrcaExecutionMode,
  type ProjectOrcaDispatchOptionsDTO,
} from "@/lib/orca/types";
import { removeRevokedBotFromDispatchOptions, resolveDispatchWorkMode } from "@/lib/orca/dispatch-options-live";
import { subscribeRealtime } from "@/components/realtime/provider";
import { Field, Input, Select } from "@/components/ui/input";

export type OrcaDraftDispatchConfig = {
  targetRepoId: string;
  baseBranch: string;
  executionMode: OrcaExecutionMode;
  acceptanceNotes: string;
  /** 执行主机检出："auto" 由服务端自动优选 */
  hostSetupId: string | "auto";
  workMode: "BOT_LED" | "WORKER_DIRECT";
  pushRemoteName: string | null;
};

/**
 * 派单候选随撤权实时收敛：收到本人的 `orca.bot.revoked` 后立即从内存候选摘掉该 Bot，
 * 并静默重拉一次 dispatch-options（无需刷新页面）。上游 options 引用变化时自动回到上游值。
 */
export function useLiveOrcaDispatchOptions(options: ProjectOrcaDispatchOptionsDTO | null): ProjectOrcaDispatchOptionsDTO | null {
  const [live, setLive] = useState<{ source: ProjectOrcaDispatchOptionsDTO; data: ProjectOrcaDispatchOptionsDTO | null } | null>(null);

  useEffect(() => {
    if (!options) return;
    return subscribeRealtime((ev) => {
      if (ev.type !== "orca.bot.revoked" || typeof ev.botId !== "string") return;
      const botId = ev.botId;
      setLive((prev) => ({ source: options, data: removeRevokedBotFromDispatchOptions(prev && prev.source === options ? prev.data : options, botId) }));
      fetch(`/api/orca/projects/${encodeURIComponent(options.projectId)}/dispatch-options`, { cache: "no-store" })
        .then(async (r) => (r.ok ? ((await r.json()) as ProjectOrcaDispatchOptionsDTO) : null))
        .then((d) => {
          if (d) setLive({ source: options, data: removeRevokedBotFromDispatchOptions(d, botId) });
        })
        .catch(() => {
          // 重拉失败时保留已摘除被撤权 Bot 的内存候选
        });
    });
  }, [options]);

  return live && live.source === options ? live.data : options;
}

export function useProjectOrcaDispatchOptions(
  projectId: string | null,
  initialOptions?: ProjectOrcaDispatchOptionsDTO | null,
  enabled = true,
): ProjectOrcaDispatchOptionsDTO | null {
  const [loaded, setLoaded] = useState<{ projectId: string | null; data: ProjectOrcaDispatchOptionsDTO | null }>({
    projectId: initialOptions?.projectId ?? null,
    data: initialOptions ?? null,
  });

  useEffect(() => {
    if (!enabled || !projectId) return;
    if (initialOptions && initialOptions.projectId === projectId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/projects/${encodeURIComponent(projectId)}/dispatch-options`, {
      signal: ctrl.signal,
      cache: "no-store",
    })
      .then(async (r) => {
        if (!r.ok) return null;
        return (await r.json()) as ProjectOrcaDispatchOptionsDTO;
      })
      .then((d) => {
        if (!ctrl.signal.aborted) setLoaded({ projectId, data: d });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setLoaded({ projectId, data: null });
      });
    return () => ctrl.abort();
  }, [enabled, projectId, initialOptions]);

  const base =
    !enabled || !projectId ? null : initialOptions && initialOptions.projectId === projectId ? initialOptions : loaded.projectId === projectId ? loaded.data : null;
  return useLiveOrcaDispatchOptions(base);
}

export function defaultOrcaDraftConfig(options: ProjectOrcaDispatchOptionsDTO | null): OrcaDraftDispatchConfig {
  const primary = options?.repos.find((r) => r.isPrimary) ?? options?.repos[0];
  const autoHost = options?.hostOptions?.find((h) => h.autoSelected);
  return {
    targetRepoId: primary?.id ?? "",
    baseBranch: primary?.targetBranch ?? "main",
    executionMode: primary?.defaultExecutionMode ?? "PLAN_FIRST",
    acceptanceNotes: "",
    hostSetupId: "auto",
    workMode: options?.defaultWorkMode === "BOT_LED" && options.leadBotId ? "BOT_LED" : "WORKER_DIRECT",
    pushRemoteName: autoHost?.pushRemoteName ?? null,
  };
}

export function findOrcaBotByVirtualUserId(options: ProjectOrcaDispatchOptionsDTO | null, assigneeId: string | null) {
  if (!options || !assigneeId) return null;
  return options.bots.find((b) => b.virtualUserId === assigneeId) ?? null;
}

export function TaskOrcaConfigBar({
  options,
  assigneeId,
  value: draftValue,
  onChange,
  disabled,
}: {
  options: ProjectOrcaDispatchOptionsDTO | null;
  assigneeId: string | null;
  value: OrcaDraftDispatchConfig;
  onChange: (next: OrcaDraftDispatchConfig) => void;
  disabled?: boolean;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // 主责 Bot 不在可用候选里（被撤权 / 卸载）时，BOT_LED 一律按 WORKER_DIRECT 展示与回写
  const value = { ...draftValue, workMode: resolveDispatchWorkMode(options, draftValue.workMode) };

  if (!options || !options.enabled || !options.bound || !options.canDispatch) return null;
  const bot = findOrcaBotByVirtualUserId(options, assigneeId);
  if (!bot) return null;

  const setRepo = (repoId: string) => {
    const matched = options.repos.find((r) => r.id === repoId);
    onChange({
      ...value,
      targetRepoId: repoId,
      baseBranch: matched?.targetBranch || value.baseBranch || "main",
      executionMode: matched?.defaultExecutionMode ?? value.executionMode,
    });
  };

  return (
    <div
      className="rounded-[9px] border border-line bg-panel-soft px-3.5 py-2.5 transition-all duration-[175ms]"
      data-orca-dispatch-config-bar
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
          <Bot className="size-3.5 text-ink-2" />
          <span>将交由 Orca · {bot.name}</span>
          <span className="text-[11.5px] font-normal text-ink-3">
            （{BOT_ROLE_META[bot.roleTag].label}）
          </span>
        </div>
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="oa-row-hover inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[12px] text-ink-3 hover:text-ink"
          data-orca-config-advanced-toggle
        >
          {advancedOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span>高级</span>
        </button>
      </div>

      {advancedOpen && (
        <div className="mt-2.5 space-y-2.5 border-t border-line pt-2.5" data-orca-config-advanced-body>
          <div className="flex items-center justify-between text-[11.5px] text-ink-3">
            <span>默认沿用项目绑定策略，仅在需要覆盖时调整以下参数</span>
            <span className="hidden items-center gap-1 sm:inline-flex">
              <FileText className="size-3" />
              自动携带云文档与参考附件
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Field label="执行主机">
              {(() => {
                const hosts = options.hostOptions ?? [];
                if (hosts.length === 0) return <Input value="自动优选" disabled />;
                const auto = hosts.find((h) => h.autoSelected);
                const chosen = value.hostSetupId === "auto" ? auto : hosts.find((h) => h.setupId === value.hostSetupId);
                return (
                  <>
                    <Select
                      value={value.hostSetupId}
                      disabled={disabled}
                      data-orca-config-host
                      onChange={(e) => {
                        const setupId = e.target.value;
                        const host = hosts.find((h) => h.setupId === setupId);
                        onChange({ ...value, hostSetupId: setupId === "auto" ? "auto" : setupId, pushRemoteName: host?.pushRemoteName ?? (setupId === "auto" ? auto?.pushRemoteName ?? null : null) });
                      }}
                    >
                      <option value="auto">
                        自动优选{auto ? ` — ${auto.instanceName}${auto.selectionReasonLabel ? ` · ${auto.selectionReasonLabel}` : ""}` : ""}
                      </option>
                      {hosts.map((h) => (
                        <option key={h.setupId} value={h.setupId} disabled={!h.ready}>
                          {h.instanceName} · {h.currentBranch ?? h.defaultBranch ?? "main"}{h.ready ? "" : `（${h.notReadyReason === "dir_missing" ? "目录缺失" : h.notReadyReason === "host_offline" ? "Bridge 离线" : h.notReadyReason === "unmanaged" ? "未受管" : h.notReadyReason === "removed" ? "已移除" : "不可用"}）`}
                        </option>
                      ))}
                    </Select>
                    <div className="mt-1 text-[11.5px] text-ink-4" data-orca-config-host-reason>
                      {value.hostSetupId === "auto"
                        ? auto?.selectionReasonLabel ?? "服务端自动优选"
                        : chosen?.ready ? "指定主机检出" : chosen?.notReadyReason ? "该检出当前不可用，提交将被服务端拒绝" : ""}
                    </div>
                  </>
                );
              })()}
            </Field>

            <Field label="目标代码仓库" required>
              <Select
                value={value.targetRepoId}
                disabled={disabled}
                onChange={(e) => setRepo(e.target.value)}
                data-orca-config-repo
              >
                {options.repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.displayName}（{r.hostName}）
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="基线分支" required>
              <Input
                value={value.baseBranch}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, baseBranch: e.target.value })}
                placeholder="main"
                className="font-mono text-[13px]"
                data-orca-config-branch
              />
            </Field>

            <Field label="执行模式">
              <Select
                value={value.executionMode}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, executionMode: e.target.value as OrcaExecutionMode })}
                data-orca-config-mode
              >
                <option value="PLAN_FIRST">先完善需求与规划待我确认（推荐）</option>
                <option value="DIRECT_DEVELOP">免确认直接开发提 PR</option>
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Field label="闭环模式">
              {(() => {
                const hasLead = !!options.leadBotId && options.bots.some((b) => b.id === options.leadBotId);
                return (
                  <>
                    <div className="inline-flex overflow-hidden rounded-[7px] border border-line" data-orca-config-workmode>
                      {(["BOT_LED", "WORKER_DIRECT"] as const).map((m) => {
                        const disabledMode = m === "BOT_LED" && !hasLead;
                        const active = value.workMode === m;
                        return (
                          <button
                            key={m}
                            type="button"
                            disabled={disabled || disabledMode}
                            onClick={() => onChange({ ...value, workMode: m })}
                            className={`px-2.5 py-1.5 text-[12px] transition-colors duration-[70ms] ${active ? "bg-ink text-white" : "bg-canvas text-ink-2 hover:text-ink"} ${disabledMode ? "cursor-not-allowed opacity-50" : ""}`}
                          >
                            {m === "BOT_LED" ? "Bot 主导" : "直驱 Worker"}
                          </button>
                        );
                      })}
                    </div>
                    {!hasLead && <div className="mt-1 text-[11.5px] text-ink-4">Bot 主导需先在项目策略中指定协调者主责 Bot</div>}
                  </>
                );
              })()}
            </Field>
            {(() => {
              const hosts = options.hostOptions ?? [];
              const auto = hosts.find((h) => h.autoSelected);
              const chosen = value.hostSetupId === "auto" ? auto : hosts.find((h) => h.setupId === value.hostSetupId);
              const remotes = chosen?.remotes ?? [];
              if (remotes.length <= 1) return null;
              return (
                <Field label="推送远端">
                  <Select
                    value={value.pushRemoteName ?? ""}
                    disabled={disabled}
                    data-orca-config-pushremote
                    onChange={(e) => onChange({ ...value, pushRemoteName: e.target.value || null })}
                  >
                    <option value="">默认（{chosen?.pushRemoteName ?? "origin"}）</option>
                    {remotes.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </Select>
                </Field>
              );
            })()}
          </div>

          <Field label="补充验收要求（可选）">
            <Input
              value={value.acceptanceNotes}
              disabled={disabled}
              maxLength={1000}
              onChange={(e) => onChange({ ...value, acceptanceNotes: e.target.value })}
              placeholder="如：补充单测、保持移动端 390px 零溢出、不改动旧接口契约…"
              data-orca-config-notes
            />
          </Field>

          <div className="flex items-center gap-1.5 text-[11.5px] text-ink-3">
            <Sparkles className="size-3 shrink-0 text-[var(--dot-violet)]" />
            <span>
              {value.workMode === "BOT_LED"
                ? "创建后由协调者主责 Bot 主导编排：拆解工作项、跨机调度 Worker 并在需要时向你提问。"
                : value.executionMode === "PLAN_FIRST"
                  ? "创建后将由所选 Bot 先只读摸底代码与资料并回写方案，待你或项目管理员拍板后再启动开发。"
                  : "创建后将直接派发隔离工作区开发并回写 PR（合并仍需项目管理员或创建人确认）。"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** 快捷 Orca 专职研发团队指派行（供 NewTaskDialog / QuickTaskDialog 在无原生 optgroup 的 MemberSelect 下方展示） */
export function TaskOrcaQuickBotPicker({
  orcaEnabled = false,
  projectId,
  options,
  assigneeId,
  onSelectBotUser,
  disabled,
}: {
  orcaEnabled?: boolean;
  projectId: string | null;
  options: ProjectOrcaDispatchOptionsDTO | null;
  assigneeId: string | null;
  onSelectBotUser: (virtualUserId: string, botId: string) => void;
  disabled?: boolean;
}) {
  if (!projectId) {
    if (!orcaEnabled) return null;
    return (
      <div className="flex items-center gap-1.5 text-[11.5px] text-ink-3" data-orca-standalone-hint>
        <Info className="size-3 shrink-0" />
        <span>如需指派给 Orca 专职研发团队，请先在上方归入已绑定 Orca 的开发项目。</span>
      </div>
    );
  }
  if (!options || !options.enabled || !options.bound || !options.canDispatch || options.bots.length === 0) return null;

  return (
    <div className="space-y-1.5" data-orca-bot-quick-picker>
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
        <GitBranch className="size-3" />
        <span>或指派给本项目 Orca 专职研发团队：</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {options.bots.map((b) => {
          const active = assigneeId === b.virtualUserId;
          return (
            <button
              key={b.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelectBotUser(b.virtualUserId, b.id)}
              data-orca-pick-bot={b.name}
              className={`oa-row-hover inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1 text-[12px] transition-colors duration-[70ms] ${
                active
                  ? "border-brand bg-brand text-white"
                  : "border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink"
              }`}
            >
              <Bot className="size-3 shrink-0" />
              <span>Orca · {b.name}</span>
              {b.isPrimary && <span className={`text-[10.5px] ${active ? "text-white/80" : "text-ink-4"}`}>主责</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
