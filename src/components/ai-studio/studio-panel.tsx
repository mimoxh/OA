"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dialog as D } from "radix-ui";
import { ArrowUp, Bot, ChevronLeft, History, LayoutGrid, Loader2, MessageSquarePlus, PanelRightClose, Sparkles, Square, X } from "lucide-react";
import { toast } from "sonner";
import type { Card, ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import type { AiChatBot } from "@/lib/ai/runtime";
import type { StudioAgent, StudioSession } from "@/lib/ai/studio/sessions";
import { samePointer, studioSuggestions, type PageContextChip, type PagePointer } from "@/lib/ai/studio/shared";
import { cn } from "@/lib/utils";
import { subscribeRealtime } from "@/components/realtime/provider";
import { useBackHandler } from "@/components/mobile/back-stack";
import { keepSoftKeyboardClosed, useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { loadMessages, markRead, seedConversation, sendText, useConversation, useConvMessages, discardPending, retryPending } from "@/components/im/store";
import { MessageContent } from "@/components/im/content-render";
import { CardView } from "@/components/im/card-view";
import { PendingItem } from "@/components/im/message-item";
import { useTextareaVoice, VoiceInputButton } from "@/components/im/voice-input-button";
import { openStudioSessionAction, resolveStudioContextAction, studioAgentsAction, listStudioSessionsAction } from "@/app/(app)/messages/studio-actions";
import { stopAiGenerationAction } from "@/app/(app)/messages/ai-actions";
import { useAiStudio } from "./studio-provider";
import { useCurrentPagePointer } from "./page-context";
import { PlaybookGrid } from "./playbooks";

const AGENT_KEY = "oa.aiStudio.agent";
const CARRY_KEY = "oa.aiStudio.carry";
const sessionKey = (agentId: string) => `oa.aiStudio.session.${agentId}`;
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

/** 纯文本 → 消息 Tiptap 文档（与 IM 输入框发送的结构一致，由服务端校验） */
const plainDoc = (text: string) => ({ type: "doc", content: text.split("\n").map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })) });

type Session = { conversation: ConversationDTO; bot: AiChatBot | null; sessions: StudioSession[] };

/**
 * 全局 AI Studio 协作侧栏：桌面端（≥ md）是主布局右侧约 400px 的常驻栏（挤压式并排，主画布不出现横向滚动），
 * 手机布局是底部全高安全区抽屉。复用 IM 会话管道（流式回复、工具进度、L1/L2/L3 动作卡与复合计划卡、Hermes MCP），
 * 会话为 studio 话题，不进普通 IM 列表；发送时携带当前页面情境指针（可一键不携带），由服务端按权限重验后注入。
 */
export function AiStudioPanel({ me, desktopApp = false }: { me: UserLite; desktopApp?: boolean }) {
  const studio = useAiStudio();
  const mobile = useIsMobileLayout();
  const open = !!studio?.open;
  useBackHandler(open && mobile, () => studio?.setOpen(false));
  if (!studio?.enabled) return null;
  if (mobile) {
    return (
      <D.Root open={open} onOpenChange={studio.setOpen}>
        <D.Portal>
          <D.Overlay className="fixed inset-0 z-50 bg-black/30 animate-fade-in md:hidden" />
          <D.Content
            onOpenAutoFocus={keepSoftKeyboardClosed}
            className="fixed inset-x-0 bottom-0 top-[calc(var(--sat)+10px)] z-50 flex min-w-0 flex-col overflow-hidden rounded-t-2xl bg-white pb-[var(--sab)] shadow-pop outline-none md:hidden"
            data-ai-studio="sheet"
          >
            <D.Title className="sr-only">AI Studio</D.Title>
            <D.Description className="sr-only">与 AI 助手协作处理当前页面</D.Description>
            <div className="mx-auto mt-1.5 h-1 w-10 shrink-0 rounded-full bg-line-strong" aria-hidden />
            <StudioBody me={me} onClose={() => studio.setOpen(false)} />
          </D.Content>
        </D.Portal>
      </D.Root>
    );
  }
  if (!open) return null;
  return (
    <aside
      className={cn("flex w-[400px] shrink-0 flex-col border-l border-line bg-white", desktopApp ? "mt-[var(--titlebar-h)] h-app" : "sticky top-0 h-screen")}
      data-ai-studio="panel"
      aria-label="AI Studio"
    >
      <StudioBody me={me} onClose={() => studio.setOpen(false)} />
    </aside>
  );
}

function StudioBody({ me, onClose }: { me: UserLite; onClose: () => void }) {
  const studio = useAiStudio()!;
  const pointer = useCurrentPagePointer();
  const [agents, setAgents] = useState<StudioAgent[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<"chat" | "history" | "templates">("chat");
  const [playbooks, setPlaybooks] = useState<string[]>([]);
  const [carry, setCarry] = useState(() => store.get(CARRY_KEY) !== "0");
  const [chip, setChip] = useState<{ pointer: PagePointer; chip: PageContextChip | null } | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let alive = true;
    void studioAgentsAction().then((r) => {
      if (!alive) return;
      if (!r.ok) {
        setLoadError(r.error);
        return;
      }
      setAllowed(r.data.allowed);
      setAgents(r.data.agents);
      setPlaybooks(r.data.playbooks);
      const saved = store.get(AGENT_KEY);
      setAgentId(r.data.agents.find((a) => a.id === saved)?.id ?? r.data.agents[0]?.id ?? null);
    });
    return () => {
      alive = false;
    };
  }, []);

  const open = useCallback(async (id: string, opts: { conversationId?: string | null; fresh?: boolean } = {}) => {
    setOpening(true);
    try {
      let r = await openStudioSessionAction({ agentId: id, conversationId: opts.conversationId ?? null, fresh: opts.fresh });
      // 记住的话题已不可用（被删除 / 失去权限）：回到最近的话题
      if (!r.ok && opts.conversationId) r = await openStudioSessionAction({ agentId: id });
      if (!r.ok) {
        setLoadError(r.error);
        return;
      }
      setLoadError(null);
      seedConversation(r.data.conversation);
      store.set(sessionKey(id), r.data.conversation.id);
      setSession(r.data);
      setView("chat");
    } finally {
      setOpening(false);
    }
  }, []);

  useEffect(() => {
    if (!agentId) return;
    store.set(AGENT_KEY, agentId);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void open(agentId, { conversationId: store.get(sessionKey(agentId)) });
  }, [agentId, open]);

  // 「AI 协作中心」唤起指定助手 / 跳回原话题：助手列表就绪后切换（话题不存在或无权访问时回到该助手最近的话题）
  const target = studio.target;
  useEffect(() => {
    if (!target || !agents) return;
    studio.takeTarget(target.id);
    if (!agents.some((a) => a.id === target.agentId)) {
      toast.error("该 AI 助手不可用或无权使用");
      return;
    }
    if (target.agentId === agentId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (target.conversationId) void open(target.agentId, { conversationId: target.conversationId });
      return;
    }
    if (target.conversationId) store.set(sessionKey(target.agentId), target.conversationId);
    setAgentId(target.agentId);
  }, [target, agents, agentId, open, studio]);

  // 情境胶囊：指针变化时由服务端按当前用户权限重验（无权 / 不存在时不显示）
  const pointerKey = pointer ? `${pointer.entityType}:${pointer.entityId ?? ""}:${pointer.route}` : "";
  useEffect(() => {
    if (!pointer) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setChip(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void resolveStudioContextAction(pointer).then((r) => alive && setChip({ pointer, chip: r.ok ? r.data : null }));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pointerKey]);
  const liveChip = chip && samePointer(chip.pointer, pointer) ? chip.chip : null;

  const convId = session?.conversation.id ?? null;
  const send = useCallback(
    async (text: string) => {
      const t = text.trim();
      if (!t || !convId) return false;
      const withCtx = carry && liveChip && pointer ? { route: pointer.route, entityType: pointer.entityType, entityId: pointer.entityId } : null;
      return sendText(convId, plainDoc(t), null, { pageContext: withCtx });
    },
    [convId, carry, liveChip, pointer],
  );

  // Cmd+K 转交的指令：话题就绪（情境已解析）后立即发送
  const pending = studio.pending;
  const chipReady = !pointer || (chip && samePointer(chip.pointer, pointer));
  useEffect(() => {
    if (!pending || !convId || !chipReady) return;
    studio.takePending(pending.id);
    void send(pending.text);
  }, [pending, convId, chipReady, send, studio]);

  const toggleCarry = () => {
    setCarry((v) => {
      store.set(CARRY_KEY, v ? "0" : "1");
      return !v;
    });
  };

  const agent = agents?.find((a) => a.id === agentId) ?? null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-ai-studio-body>
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2">
        {view !== "chat" ? (
          <button type="button" onClick={() => setView("chat")} className="rounded-md p-1.5 text-ink-2 hover:bg-hover" aria-label="返回对话">
            <ChevronLeft className="size-4" />
          </button>
        ) : (
          <Sparkles className="ml-1 size-4 shrink-0 text-accent" />
        )}
        <span className="shrink-0 text-sm font-semibold text-ink">{view === "history" ? "历史对话" : view === "templates" ? "场景模板" : "AI Studio"}</span>
        {agents && agents.length > 0 && view === "chat" && (
          <select
            aria-label="选择 AI 助手"
            value={agentId ?? ""}
            onChange={(e) => setAgentId(e.target.value)}
            className="ml-1 h-7 min-w-0 max-w-[150px] flex-1 truncate rounded-md border border-line bg-white px-1.5 text-xs text-ink-2 outline-none focus:border-accent"
            data-studio-agent-select
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.kind === "hermes" ? "🟣 " : "✨ "}
                {a.name}
              </option>
            ))}
          </select>
        )}
        <span className="min-w-0 flex-1" />
        {agentId && view === "chat" && (
          <>
            {playbooks.length > 0 && (
              <button type="button" onClick={() => setView("templates")} className="rounded-md p-1.5 text-ink-2 hover:bg-hover" title="高频协作场景模板" aria-label="场景模板" data-studio-templates>
                <LayoutGrid className="size-4" />
              </button>
            )}
            <button
              type="button"
              disabled={opening}
              onClick={() => void open(agentId, { fresh: true })}
              className="rounded-md p-1.5 text-ink-2 hover:bg-hover disabled:opacity-50"
              title="新建对话"
              aria-label="新建对话"
              data-studio-new
            >
              <MessageSquarePlus className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setView("history");
                void listStudioSessionsAction(agentId).then((r) => r.ok && setSession((s) => (s ? { ...s, sessions: r.data } : s)));
              }}
              className="rounded-md p-1.5 text-ink-2 hover:bg-hover"
              title="历史对话"
              aria-label="历史对话"
              data-studio-history
            >
              <History className="size-4" />
            </button>
          </>
        )}
        <button type="button" onClick={onClose} className="rounded-md p-1.5 text-ink-2 hover:bg-hover" title="收起 AI Studio（⌘/Ctrl + J）" aria-label="关闭 AI Studio" data-studio-close>
          <PanelRightClose className="size-4 max-md:hidden" />
          <X className="size-5 md:hidden" />
        </button>
      </div>

      {!allowed || (agents && !agents.length) || loadError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-ink-2">
          <Bot className="size-8 text-ink-3" />
          {loadError ?? (!allowed ? "你还没有使用 AI 助手的权限，请联系管理员开通" : "还没有可用的 AI 助手，请先在「设置 → AI 助手」中添加")}
        </div>
      ) : view === "history" && session ? (
        <SessionList sessions={session.sessions} current={session.conversation.id} onPick={(id) => agentId && void open(agentId, { conversationId: id })} />
      ) : view === "templates" && session ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3" data-studio-template-panel>
          <p className="mb-2 text-xs leading-relaxed text-ink-3">选择一个场景，助手会结合{liveChip ? `「${liveChip.title}」` : "当前页面"}读取数据并生成多步复合计划卡，由你勾选批准后才执行。</p>
          <PlaybookGrid
            compact
            keys={playbooks}
            onPick={(p) => {
              setView("chat");
              void send(p.prompt);
            }}
          />
        </div>
      ) : session ? (
        <StudioChat key={session.conversation.id} session={session} me={me} agent={agent} chip={liveChip} carry={carry} onToggleCarry={toggleCarry} onSend={send} playbooks={playbooks} />
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="size-5 animate-spin text-ink-3" />
        </div>
      )}
    </div>
  );
}

function SessionList({ sessions, current, onPick }: { sessions: StudioSession[]; current: string; onPick: (id: string) => void }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2" data-studio-sessions>
      {sessions.length === 0 && <div className="py-10 text-center text-xs text-ink-3">还没有历史对话</div>}
      {sessions.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() => onPick(s.id)}
          className={cn("flex w-full min-w-0 flex-col rounded-md px-2.5 py-2 text-left hover:bg-hover", s.id === current && "bg-active")}
          data-studio-session={s.id}
        >
          <span className="truncate text-[13px] text-ink">{s.empty ? "新对话（暂无消息）" : s.title}</span>
          <span className="text-[11px] text-ink-3">{new Date(s.lastMessageAt ?? s.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
        </button>
      ))}
    </div>
  );
}

type AiEvent = { conversationId?: unknown; botUserId?: unknown; status?: unknown };

function StudioChat({
  session,
  me,
  agent,
  chip,
  carry,
  onToggleCarry,
  onSend,
  playbooks,
}: {
  session: Session;
  me: UserLite;
  agent: StudioAgent | null;
  chip: PageContextChip | null;
  carry: boolean;
  onToggleCarry: () => void;
  onSend: (text: string) => Promise<boolean>;
  playbooks: readonly string[];
}) {
  const convId = session.conversation.id;
  const conv = useConversation(convId) ?? session.conversation;
  const ms = useConvMessages(convId);
  const boxRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [generating, setGenerating] = useState(!!session.bot?.generating);
  const voice = useTextareaVoice(`studio-input-${convId}`, text, setText);

  useEffect(() => {
    void loadMessages(convId);
  }, [convId]);

  useEffect(
    () =>
      subscribeRealtime((e) => {
        if (e.type !== "ai.status") return;
        const ev = e as AiEvent;
        if (ev.conversationId === convId) setGenerating(ev.status === "generating");
      }),
    [convId],
  );

  // 新消息、流式回复增长时贴底；侧栏打开期间消息即已读
  const items = ms?.items;
  const pending = ms?.pending;
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [items?.length, pending?.length]);
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof MutationObserver === "undefined") return;
    let last = box.scrollHeight;
    const mo = new MutationObserver(() => {
      const sh = box.scrollHeight;
      if (sh > last && last - box.scrollTop - box.clientHeight < 80) box.scrollTop = sh;
      last = sh;
    });
    mo.observe(box, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, []);
  useEffect(() => {
    if (conv.lastSeq > conv.lastReadSeq && !document.hidden) void markRead(convId, conv.lastSeq);
  }, [conv.lastSeq, conv.lastReadSeq, convId]);

  const submit = async (value = text) => {
    if (!value.trim()) return;
    if (value === text) setText("");
    const ok = await onSend(value);
    if (!ok && value === text) setText(value);
  };
  const stop = () =>
    void stopAiGenerationAction({ conversationId: convId }).then((r) => {
      if (r.ok) setGenerating(false);
      else toast.error(r.error);
    });

  const suggestions = studioSuggestions(chip);
  const empty = !!items && items.length === 0 && !pending?.length;
  const disabled = session.bot ? !session.bot.enabled : false;

  return (
    <>
      <div ref={boxRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-3" data-studio-messages>
        {!items && (
          <div className="flex h-24 items-center justify-center">
            <Loader2 className="size-5 animate-spin text-ink-3" />
          </div>
        )}
        {empty && (
          <div className="px-4 pt-8 text-center" data-studio-welcome>
            <Sparkles className="mx-auto size-7 text-accent" />
            <div className="mt-2 text-[15px] font-semibold text-ink">有什么可以帮你？</div>
            <div className="mt-1 text-xs leading-relaxed text-ink-3">
              {agent?.name ?? "AI 助手"}会结合{chip ? `「${chip.title}」` : "当前页面"}理解你的指令；低风险操作直接执行并可撤销，重要变更会先请你确认。
            </div>
            {playbooks.length > 0 && (
              <div className="mt-4 text-left">
                <div className="mb-1.5 text-[11px] font-medium text-ink-3">⚡ 高频协作场景</div>
                <PlaybookGrid compact keys={playbooks} disabled={disabled} onPick={(p) => void submit(p.prompt)} />
              </div>
            )}
          </div>
        )}
        {items?.map((m) => <StudioMessage key={m.id} msg={m} me={me} />)}
        {pending?.map((p) => (
          <PendingItem key={p.clientMsgId} text={p.text} failed={p.failed} onRetry={() => retryPending(convId, p.clientMsgId)} onDiscard={() => discardPending(convId, p.clientMsgId)} />
        ))}
      </div>

      <div className="shrink-0 border-t border-line bg-white px-2.5 pb-2.5 pt-2" data-studio-composer>
        {chip && (
          <div className="mb-1.5 flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleCarry}
              className={cn(
                "flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors",
                carry ? "border-accent/40 bg-accent-soft text-accent-hover" : "border-line-strong bg-white text-ink-3 line-through decoration-ink-3/60",
              )}
              title={carry ? "点击后发送时不携带当前页面情境" : "点击后发送时携带当前页面情境"}
              data-studio-context-chip
              data-carry={carry ? "1" : "0"}
            >
              <span className="min-w-0 truncate">{chip.label}</span>
              <span className={cn("shrink-0 rounded-full px-1 text-[10px] no-underline", carry ? "bg-white/70" : "bg-hover")}>{carry ? "携带" : "不携带"}</span>
            </button>
          </div>
        )}
        {!text && (
          <div className="mb-1.5 flex flex-wrap gap-1" data-studio-suggestions>
            {suggestions.map((s) => (
              <button
                key={s.label}
                type="button"
                disabled={disabled}
                onClick={() => void submit(s.prompt)}
                className="max-w-full truncate rounded-full border border-line bg-sidebar px-2 py-0.5 text-xs text-ink-2 hover:border-accent/40 hover:bg-accent-soft hover:text-accent-hover disabled:opacity-50"
                title={s.prompt}
                data-studio-suggestion
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex min-w-0 items-end gap-1 rounded-lg border border-line-strong bg-white px-2 py-1.5 focus-within:border-accent">
          <textarea
            id={`studio-input-${convId}`}
            value={text}
            onFocus={voice.onFocus}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            rows={1}
            maxLength={4000}
            disabled={disabled}
            placeholder={disabled ? "该 AI 助手已停用" : chip && carry ? `就「${chip.title}」提问或下达指令…` : "输入指令，Enter 发送，Shift + Enter 换行"}
            className="max-h-36 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[14px] leading-snug text-ink outline-none [field-sizing:content] placeholder:text-ink-3"
            data-studio-input
          />
          <VoiceInputButton onText={voice.onText} disabled={disabled} className="p-1" />
          {generating ? (
            <button type="button" onClick={stop} className="flex size-7 shrink-0 items-center justify-center rounded-md bg-tag-red text-tag-red-ink" title="停止生成" aria-label="停止生成" data-studio-stop>
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              disabled={!text.trim() || disabled}
              onClick={() => void submit()}
              className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-white disabled:opacity-40"
              title="发送"
              aria-label="发送"
              data-studio-send
            >
              <ArrowUp className="size-4" />
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function StudioMessage({ msg, me }: { msg: MessageDTO; me: UserLite }) {
  if (msg.type === "SYSTEM" || msg.recalled) {
    return <div className="px-4 py-1 text-center text-[11px] text-ink-3">{msg.recalled ? "消息已撤回" : msg.text}</div>;
  }
  const mine = msg.sender?.id === me.id;
  if (msg.type === "CARD") {
    const card = msg.content as Card | null;
    return <div className="px-3 pt-2.5">{card ? <CardView messageId={msg.id} card={card} meId={me.id} fluid /> : null}</div>;
  }
  if (mine) {
    return (
      <div className="flex flex-col items-end px-3 pt-2.5" data-studio-msg="me">
        <div className="max-w-[88%] rounded-xl rounded-tr-sm bg-accent-soft px-3 py-2 text-[14px] leading-relaxed text-ink">
          <MessageContent content={msg.content} meId={me.id} />
        </div>
        {msg.pageContext && (
          <span className="mt-0.5 max-w-[88%] truncate text-[11px] text-ink-3" data-studio-msg-context>
            已携带 {msg.pageContext.label}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="px-3 pt-2.5" data-studio-msg="ai">
      <div className="mb-0.5 flex items-center gap-1 text-[11px] text-ink-3">
        <Sparkles className="size-3 text-accent" />
        {msg.sender?.name ?? "AI 助手"}
      </div>
      <div className="min-w-0 text-[14px] leading-relaxed text-ink [overflow-wrap:anywhere]">
        <MessageContent content={msg.content} meId={me.id} />
      </div>
    </div>
  );
}
