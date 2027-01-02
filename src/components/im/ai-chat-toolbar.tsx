"use client";

import { useEffect, useMemo, useState } from "react";
import { Bot, ChevronDown, Cpu, Loader2, MessageSquarePlus, Sparkles, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { useAction } from "@/components/ui/use-action";
import { subscribeRealtime } from "@/components/realtime/provider";
import { keepSoftKeyboardClosed } from "@/components/mobile/use-mobile-layout";
import { RunDivider, RunOption, onRunListKeyDown } from "@/components/im/run-options";
import { clearAiContextAction, setAiModelAction, stopAiGenerationAction } from "@/app/(app)/messages/ai-actions";
import { BOT_KIND_BADGE } from "@/lib/bots/bots-shared";
import type { AiChatBot } from "@/lib/ai/runtime";

const PILL =
  "inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 text-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-accent/15 disabled:cursor-default";
const POPOVER_FIT = "max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-16px)] overflow-y-auto";

type AiEvent = { conversationId?: unknown; botUserId?: unknown; status?: unknown; currentModel?: unknown; overridden?: unknown };

/**
 * IM 输入框正上方的 AI 工具栏，保持和普通联系人聊天一样简洁：选择 Agent（群里有多个时）、切换模型（可切换时）、
 * 新会话（同 /new）、停止生成。生成状态来自实时事件 ai.status，聊天里 /model 切换来自 ai.model。
 */
export function AiChatToolbar({ conversationId, bots: initialBots }: { conversationId: string; bots: AiChatBot[] }) {
  const { run, pending } = useAction();
  // 服务端给出初始值，本地只叠加实时状态与乐观更新（按 botUserId）
  const [patches, setPatches] = useState<Record<string, Partial<AiChatBot>>>({});
  const bots = useMemo(() => initialBots.map((b) => ({ ...b, ...patches[b.botUserId] })), [initialBots, patches]);
  const [selectedId, setSelectedId] = useState(initialBots[0]?.botUserId ?? "");
  const [open, setOpen] = useState<"agent" | "model" | null>(null);
  const [modelDraft, setModelDraft] = useState("");
  const patch = (botUserId: string, p: Partial<AiChatBot>) => setPatches((prev) => ({ ...prev, [botUserId]: { ...prev[botUserId], ...p } }));

  useEffect(
    () =>
      subscribeRealtime((e) => {
        if (e.type !== "ai.status" && e.type !== "ai.model") return;
        const ev = e as AiEvent;
        if (ev.conversationId !== conversationId || typeof ev.botUserId !== "string") return;
        const botUserId = ev.botUserId;
        const p: Partial<AiChatBot> =
          e.type === "ai.status"
            ? { generating: ev.status === "generating" }
            : { currentModel: typeof ev.currentModel === "string" ? ev.currentModel : null, overridden: ev.overridden === true };
        setPatches((prev) => ({ ...prev, [botUserId]: { ...prev[botUserId], ...p } }));
      }),
    [conversationId],
  );

  const bot = bots.find((b) => b.botUserId === selectedId) ?? bots[0];
  if (!bot) return null;
  const anyGenerating = bots.some((b) => b.generating);

  const chooseModel = (model: string | null) => {
    setOpen(null);
    const value = model?.trim() || null;
    const prev = { currentModel: bot.currentModel, overridden: bot.overridden };
    patch(bot.botUserId, { currentModel: value ?? bot.defaultModel, overridden: !!value });
    void run(() => setAiModelAction({ conversationId, botUserId: bot.botUserId, model: value }), {
      refresh: false,
      success: value ? `已切换到 ${value}` : "已恢复 Agent 默认模型",
      onSuccess: (r) => patch(bot.botUserId, { currentModel: r.effective, overridden: !!r.model }),
    }).then((r) => {
      if (!r.ok) patch(bot.botUserId, prev);
    });
  };

  const stop = () =>
    void run(() => stopAiGenerationAction({ conversationId }), {
      refresh: false,
      onSuccess: () => setPatches((prev) => Object.fromEntries(bots.map((b) => [b.botUserId, { ...prev[b.botUserId], generating: false }]))),
    });

  const models = bot.models;
  const customAllowed = bot.canSwitchModel && models.length <= 1;
  const kindIcon = (k: AiChatBot["kind"]) =>
    k === "hermes" ? <Bot className="size-3.5 shrink-0 text-tag-purple-ink" /> : <Sparkles className="size-3.5 shrink-0 text-tag-blue-ink" />;

  return (
    <div role="group" aria-label="AI 助手工具栏" className="flex min-w-0 items-center gap-0.5" data-ai-toolbar>
      {bots.length > 1 ? (
        <Popover open={open === "agent"} onOpenChange={(v) => setOpen(v ? "agent" : null)}>
          <PopoverTrigger asChild>
            <button type="button" className={cn(PILL, "max-w-40 shrink-0 text-ink-2 hover:bg-hover hover:text-ink data-[state=open]:bg-hover")} title="选择要操作的 AI Agent">
              {kindIcon(bot.kind)}
              <span className="truncate">{bot.name}</span>
              <ChevronDown className="size-3 shrink-0 opacity-50" />
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className={cn("w-64 p-1", POPOVER_FIT)} onKeyDown={onRunListKeyDown}>
            <div className="px-2 pb-1 pt-0.5 text-xs font-medium text-ink-2">AI Agent</div>
            {bots.map((b) => (
              <RunOption
                key={b.botUserId}
                selected={b.botUserId === bot.botUserId}
                icon={kindIcon(b.kind)}
                meta={b.generating ? "生成中…" : BOT_KIND_BADGE[b.kind]}
                onSelect={() => {
                  setSelectedId(b.botUserId);
                  setOpen(null);
                }}
              >
                {b.name}
              </RunOption>
            ))}
          </PopoverContent>
        </Popover>
      ) : null}

      {bot.canSwitchModel && (
      <Popover
        open={open === "model"}
        onOpenChange={(v) => {
          if (v) setModelDraft("");
          setOpen(v ? "model" : null);
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={pending}
            title="切换模型（也可以发送 /model）"
            aria-label="切换模型"
            className={cn(
              PILL,
              "max-w-52 shrink",
              bot.overridden ? "bg-accent-soft text-accent-hover hover:bg-accent-soft/70" : "text-ink-2 hover:bg-hover hover:text-ink data-[state=open]:bg-hover",
            )}
          >
            <Cpu className={cn("size-3.5 shrink-0", bot.overridden ? "text-accent" : "text-ink-3")} />
            <span className="truncate text-xs">{bot.currentModel ?? "默认模型"}</span>
            <ChevronDown className="size-3 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className={cn("w-72 p-1", POPOVER_FIT)} onKeyDown={onRunListKeyDown} onOpenAutoFocus={keepSoftKeyboardClosed}>
          <div className="px-2 pb-1 pt-0.5 text-xs font-medium text-ink-2">模型</div>
          <RunOption selected={!bot.overridden} meta={bot.defaultModel ?? "未指定"} onSelect={() => chooseModel(null)}>
            跟随 Agent 默认
          </RunOption>
          {models.length > 0 && <RunDivider />}
          <div className="max-h-64 overflow-y-auto">
            {models.map((m) => (
              <RunOption key={m} mono selected={bot.overridden && bot.currentModel === m} onSelect={() => chooseModel(m)}>
                {m}
              </RunOption>
            ))}
          </div>
          {customAllowed && (
            <>
              <RunDivider />
              <form
                className="px-1 pb-0.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (modelDraft.trim()) chooseModel(modelDraft.trim());
                }}
              >
                <Input value={modelDraft} maxLength={200} placeholder="自定义模型 ID，回车应用" className="h-7 text-xs" onChange={(e) => setModelDraft(e.target.value)} />
              </form>
            </>
          )}
        </PopoverContent>
      </Popover>
      )}

      <button
        type="button"
        disabled={pending}
        onClick={() => void run(() => clearAiContextAction({ conversationId, botUserId: bot.botUserId }), { refresh: false })}
        className={cn(PILL, "shrink-0 text-ink-2 hover:bg-hover hover:text-ink")}
        title="开启新会话（也可以发送 /new），之前的对话不再作为上下文，聊天记录保留"
        aria-label="新会话"
      >
        <MessageSquarePlus className="size-3.5 text-ink-3" />
        新会话
      </button>

      {anyGenerating && (
        <button
          type="button"
          onClick={stop}
          className={cn(PILL, "shrink-0 bg-tag-red text-tag-red-ink hover:opacity-85")}
          title="停止生成（也可以发送 /stop）"
          aria-label="停止生成"
        >
          {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3 fill-current" />}
          停止
        </button>
      )}
    </div>
  );
}
