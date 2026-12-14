"use client";

/**
 * Bot 基座 / 模型 / 思考强度切换器（bot.set_model）：
 * - 桌面（≥640px）三个紧凑芯片（Menu 下拉）；移动（<640px）单芯片 + Popover 三个原生 Select；
 * - 无权限 / 加载失败静默不渲染；pending 期间 5s 兜底轮询（2 分钟上限）；
 * - realtime `orca.bot.model` / `orca.bot.revoked` 驱动收敛。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Box, ChevronDown, Cpu, Gauge } from "lucide-react";
import { switchOrcaBotModelAction } from "@/app/(app)/orca/actions";
import {
  describeBotModelSwitcher,
  nextBotModelSelection,
  ORCA_BOT_MODEL_EVENT,
  type BotModelSelection,
  type BotModelStateDTO,
} from "@/lib/orca/bot-model-shared";
import { cn } from "@/lib/utils";
import { Dot } from "@/components/ui/badge";
import { Field, Select } from "@/components/ui/input";
import { Menu, MenuCheckboxItem, MenuContent, MenuLabel, MenuTrigger, Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { useAction } from "@/components/ui/use-action";
import { subscribeRealtime } from "@/components/realtime/provider";

const POLL_MS = 5_000;
const POLL_CAP_MS = 120_000;

export function BotModelSwitcher({ botId }: { botId: string }) {
  const { run } = useAction();
  const [state, setState] = useState<BotModelStateDTO | null>(null);
  const [gone, setGone] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [optimistic, setOptimistic] = useState<BotModelSelection | null>(null);
  const [appliedFlash, setAppliedFlash] = useState(false);
  const optimisticRef = useRef(optimistic);
  // 正在关注一次切换（乐观层或服务端 pending）：用于识别 applied/failed 落定瞬间
  const watchingRef = useRef(false);
  useEffect(() => {
    optimisticRef.current = optimistic;
    if (optimistic || state?.pending) watchingRef.current = true;
  }, [optimistic, state?.pending]);

  const refetch = useCallback(async () => {
    try {
      const r = await fetch(`/api/orca/bots/${encodeURIComponent(botId)}/model`, { cache: "no-store" });
      if (r.status === 403 || r.status === 404) {
        setGone(true);
        return;
      }
      if (!r.ok) return;
      const next = (await r.json()) as BotModelStateDTO;
      setState(next);
      setLoaded(true);
      if (next.pending) {
        // 服务端已确认排队：可以丢掉乐观层（展示口径一致）
        if (optimisticRef.current) setOptimistic(null);
      } else if (watchingRef.current) {
        // pending 落定：失败走 failed 状态；无失败则「已生效」短暂提示
        watchingRef.current = false;
        setOptimistic(null);
        if (!next.lastError) setAppliedFlash(true);
      }
    } catch {
      // 网络错误：静默，交给下一轮事件 / 轮询
    }
  }, [botId]);

  // 换 Bot：渲染期同步重置（React 推荐的 prev-props 模式，避免 effect 级联）
  const [prevBotId, setPrevBotId] = useState(botId);
  if (prevBotId !== botId) {
    setPrevBotId(botId);
    setState(null);
    setGone(false);
    setLoaded(false);
    setOptimistic(null);
    setAppliedFlash(false);
  }

  // 初次加载 / 换 Bot 后重拉（微任务回调内发拉取，与 chat-view 的 .then 模式一致；此处同时复位 watching 追踪）
  useEffect(() => {
    watchingRef.current = false;
    void Promise.resolve().then(() => refetch());
  }, [botId, refetch]);

  // 「已生效」提示 2s 后消退
  useEffect(() => {
    if (!appliedFlash) return;
    const t = setTimeout(() => setAppliedFlash(false), 2_000);
    return () => clearTimeout(t);
  }, [appliedFlash]);

  // realtime：模型事件驱动刷新；撤权立即消失
  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.bot.revoked" && ev.botId === botId) {
        setGone(true);
        return;
      }
      if (ev.type === ORCA_BOT_MODEL_EVENT && ev.botId === botId) {
        if (ev.state === "applied" || ev.state === "failed") setOptimistic(null);
        void refetch();
      }
    });
  }, [botId, refetch]);

  const pendingActive = Boolean(optimistic) || Boolean(state?.pending);

  // pending 兜底轮询：5s 一次，2 分钟上限；卸载 / 换 Bot 清理
  useEffect(() => {
    if (!pendingActive || gone) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - startedAt > POLL_CAP_MS) {
        clearInterval(timer);
        return;
      }
      void refetch();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pendingActive, gone, refetch]);

  if (gone || !loaded || !state || !state.canManage) return null;

  const view = describeBotModelSwitcher(state, optimistic);
  const status = appliedFlash && view.status === "idle" ? ("applied" as const) : view.status;

  const pick = (change: { agent: string } | { model: string | null } | { effort: string | null }) => {
    if (view.disabled) return;
    const sel = nextBotModelSelection(state.agents, { ...view.shown }, change);
    if (!sel) return;
    if (sel.agent === view.shown.agent && sel.model === view.shown.model && sel.effort === view.shown.effort) return;
    setOptimistic(sel);
    void run(() => switchOrcaBotModelAction(botId, sel), { refresh: false }).then((r) => {
      if (!r.ok) {
        setOptimistic(null);
        if (r.code === "not_found" || r.code === "forbidden") setGone(true);
        return;
      }
      const data = r.data as { status?: string; state?: BotModelStateDTO } | undefined;
      if (data?.state) setState(data.state);
      if (data?.status === "unchanged") setOptimistic(null);
      // queued：保留乐观层，待服务端 pending 出现 / realtime 事件收敛
    });
  };

  const agentEntry = view.shown.agent ? state.agents.find((a) => a.id === view.shown.agent) : null;
  const modelEntry = agentEntry && view.shown.model ? agentEntry.models.find((m) => m.id === view.shown.model) : null;
  const effortOptions = modelEntry?.efforts ?? [];
  const effortDisabled = view.disabled || !view.shown.model || effortOptions.length === 0;

  const chipCls = cn(
    "oa-row-hover inline-flex max-w-[11rem] items-center gap-1 rounded-[6px] border border-line px-2 py-0.5 text-[11.5px] text-ink-2",
    view.disabled && "pointer-events-none text-ink-4",
  );

  const chipTitle = view.disabled ? (view.statusText ?? undefined) : undefined;

  const chipIconCls = "size-3 shrink-0 text-ink-4";

  const statusNode = (
    <span className="inline-flex min-w-0 items-center gap-1.5" aria-live="polite" data-orca-bot-model-status={status}>
      {status === "pending" && <Dot color="purple" />}
      {status === "failed" && <Dot color="red" />}
      {status === "applied" && <Dot color="green" />}
      {status === "unavailable" && <Dot color="gray" />}
      {status !== "idle" && (
        <span className="truncate text-[11px] text-ink-3" title={status === "failed" ? (view.statusText ?? undefined) : undefined}>
          {status === "applied" ? "已生效" : view.statusText}
        </span>
      )}
    </span>
  );

  const desktopChips = (
    <div className="hidden min-w-0 items-center gap-1.5 sm:inline-flex" data-orca-bot-model-switcher>
      {/* 基座 */}
      <Menu>
        <MenuTrigger
          aria-label="切换基座"
          title={chipTitle}
          className={chipCls}
          data-orca-bot-model-chip="agent"
        >
          <Cpu className={chipIconCls} />
          <span className="truncate">{view.agentLabel}</span>
          <ChevronDown className="size-3 shrink-0 text-ink-4" />
        </MenuTrigger>
        <MenuContent className="max-h-64 overflow-y-auto">
          <MenuLabel>基座</MenuLabel>
          {state.agents.map((a) => (
            <MenuCheckboxItem key={a.id} checked={view.shown.agent === a.id} onSelect={() => pick({ agent: a.id })}>
              <span className="truncate">{a.name ?? a.id}</span>
              {a.name && a.name !== a.id ? <span className="ml-auto pl-3 font-mono text-[11px] text-ink-4">{a.id}</span> : null}
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>

      {/* 模型 */}
      <Menu>
        <MenuTrigger
          aria-label="切换模型"
          title={chipTitle}
          className={chipCls}
          data-orca-bot-model-chip="model"
        >
          <Box className={chipIconCls} />
          <span className="truncate font-mono">{view.modelLabel}</span>
          <ChevronDown className="size-3 shrink-0 text-ink-4" />
        </MenuTrigger>
        <MenuContent className="max-h-64 overflow-y-auto">
          <MenuLabel>模型</MenuLabel>
          <MenuCheckboxItem checked={view.shown.model === null} onSelect={() => pick({ model: null })}>
            <span className="truncate">默认模型</span>
          </MenuCheckboxItem>
          {(agentEntry?.models ?? []).map((m) => (
            <MenuCheckboxItem key={m.id} checked={view.shown.model === m.id} onSelect={() => pick({ model: m.id })}>
              <span className="truncate">{m.label}</span>
              {m.label !== m.id ? <span className="ml-auto pl-3 font-mono text-[11px] text-ink-4">{m.id}</span> : null}
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>

      {/* 思考强度 */}
      <Menu>
        <MenuTrigger
          aria-label="切换思考强度"
          title={effortDisabled && !view.disabled ? "请先选择模型" : chipTitle}
          className={cn(chipCls, effortDisabled && "pointer-events-none text-ink-4")}
          data-orca-bot-model-chip="effort"
        >
          <Gauge className={chipIconCls} />
          <span className="truncate">{view.effortLabel}</span>
          <ChevronDown className="size-3 shrink-0 text-ink-4" />
        </MenuTrigger>
        <MenuContent className="max-h-64 overflow-y-auto">
          <MenuLabel>思考强度</MenuLabel>
          <MenuCheckboxItem checked={view.shown.effort === null} onSelect={() => pick({ effort: null })}>
            <span className="truncate">默认</span>
          </MenuCheckboxItem>
          {effortOptions.map((e) => (
            <MenuCheckboxItem key={e.value} checked={view.shown.effort === e.value} onSelect={() => pick({ effort: e.value })}>
              <span className="truncate">{e.label}</span>
              {e.label !== e.value ? <span className="ml-auto pl-3 font-mono text-[11px] text-ink-4">{e.value}</span> : null}
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>

      {statusNode}
    </div>
  );

  const mobileChip = (
    <div className="min-w-0 sm:hidden" data-orca-bot-model-switcher>
      <Popover>
        <PopoverTrigger
          aria-label="切换基座 / 模型 / 思考强度"
          title={chipTitle}
          className={cn(chipCls, "max-w-full")}
          data-orca-bot-model-chip="unified"
        >
          <Cpu className={chipIconCls} />
          <span className="truncate">
            {view.agentLabel} · <span className="font-mono">{view.modelLabel}</span> · {view.effortLabel}
          </span>
          <ChevronDown className="size-3 shrink-0 text-ink-4" />
        </PopoverTrigger>
        <PopoverContent className="w-[calc(100vw-2rem)] max-w-72">
          <div className="flex flex-col gap-2.5">
            <Field label="基座">
              <Select
                aria-label="切换基座"
                disabled={view.disabled}
                value={view.shown.agent ?? ""}
                onChange={(e) => pick({ agent: e.target.value })}
              >
                {state.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name ?? a.id}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="模型">
              <Select
                aria-label="切换模型"
                disabled={view.disabled}
                value={view.shown.model ?? ""}
                onChange={(e) => pick({ model: e.target.value === "" ? null : e.target.value })}
              >
                <option value="">默认模型</option>
                {(agentEntry?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label === m.id ? m.id : `${m.label}（${m.id}）`}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="思考强度">
              <Select
                aria-label="切换思考强度"
                disabled={effortDisabled}
                title={effortDisabled && !view.disabled ? "请先选择模型" : undefined}
                value={view.shown.effort ?? ""}
                onChange={(e) => pick({ effort: e.target.value === "" ? null : e.target.value })}
              >
                <option value="">默认</option>
                {effortOptions.map((e) => (
                  <option key={e.value} value={e.value}>
                    {e.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </PopoverContent>
      </Popover>
      {statusNode}
    </div>
  );

  return (
    <>
      {desktopChips}
      {mobileChip}
    </>
  );
}
