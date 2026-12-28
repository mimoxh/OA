"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dialog as D } from "radix-ui";
import {
  ArrowUp,
  ArrowUpRight,
  Bot,
  Check,
  ChevronLeft,
  Code2,
  Copy,
  Ellipsis,
  FileText,
  Globe,
  History,
  LayoutGrid,
  Loader2,
  MessageSquarePlus,
  MessageSquareReply,
  MessageSquareText,
  PanelRightClose,
  Paperclip,
  Pencil,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { Card, ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import type { AiChatBot } from "@/lib/ai/runtime";
import type { StudioAgent, StudioSession } from "@/lib/ai/studio/sessions";
import { messageUploads, samePointer, studioSuggestions, type PageContextChip, type PagePointer } from "@/lib/ai/studio/shared";
import { aiReplyAttrs, markdownPreview } from "@/lib/ai/shared";
import { copyWithToast } from "@/lib/clipboard";
import { UPLOAD_ACCEPT } from "@/lib/docs/upload-formats";
import { stageTaskUploads } from "@/lib/pms/task-staged-upload-client";
import { cn } from "@/lib/utils";
import { ActionDropdownMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { LINK_CHIP } from "@/components/ui/link-chip";
import { useAnimatedPresence } from "@/components/ui/use-animated-presence";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { subscribeRealtime } from "@/components/realtime/provider";
import { useBackHandler } from "@/components/mobile/back-stack";
import { keepSoftKeyboardClosed, useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { loadMessages, markRead, seedConversation, sendText, useConversation, useConvMessages, discardPending, retryPending } from "@/components/im/store";
import { MessageContent } from "@/components/im/content-render";
import { CardView } from "@/components/im/card-view";
import { PendingItem } from "@/components/im/message-item";
import { useTextareaVoice, VoiceInputButton } from "@/components/im/voice-input-button";
import {
  hideStudioSessionAction,
  listStudioSessionsAction,
  openStudioSessionAction,
  renameStudioSessionAction,
  resolveStudioContextAction,
  studioAgentsAction,
} from "@/app/(app)/messages/studio-actions";
import { stopAiGenerationAction } from "@/app/(app)/messages/ai-actions";
import { useAiStudio } from "./studio-provider";
import { useCurrentPagePointer } from "./page-context";
import { PlaybookGrid } from "./playbooks";
import { useBrowser } from "@/components/browser/browser-store";
import { buildWebSummaryPrompt } from "@/lib/browser/url";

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
  const desktopPresence = useAnimatedPresence(!!studio?.enabled && !mobile && open);
  useBackHandler(open && mobile, () => studio?.setOpen(false));
  if (!studio?.enabled) return null;
  if (mobile) {
    return (
      <D.Root open={open} onOpenChange={studio.setOpen}>
        <D.Portal>
          <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28 md:hidden" />
          <D.Content
            onOpenAutoFocus={keepSoftKeyboardClosed}
            className="oa-sheet-bottom fixed inset-x-0 bottom-0 top-[calc(var(--sat)+10px)] z-50 flex min-w-0 flex-col overflow-hidden pb-[var(--sab)] shadow-pop outline-none md:hidden"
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
  if (!desktopPresence.mounted) return null;
  return (
    <div
      className={cn(
        "flex w-[410px] shrink-0 flex-col py-(--frame-gap) pr-(--frame-gap)",
        desktopApp ? "mt-[var(--titlebar-h)] h-[calc(100vh-var(--titlebar-h,0px))]" : "h-screen",
        !open && "pointer-events-none",
      )}
    >
      <aside
        data-state={desktopPresence.state}
        onAnimationEnd={desktopPresence.onAnimationEnd}
        className={cn(
          "oa-drawer-right oa-studio-panel flex min-h-0 flex-1 flex-col overflow-hidden border border-line",
          !open && "pointer-events-none",
        )}
        data-ai-studio="panel"
        aria-label="AI Studio"
      >
        <StudioBody me={me} onClose={() => studio.setOpen(false)} />
      </aside>
    </div>
  );
}

function StudioBody({ me, onClose }: { me: UserLite; onClose: () => void }) {
  const studio = useAiStudio()!;
  const browser = useBrowser();
  const activeWebTab = browser?.activeTab ?? null;
  const rawPointer = useCurrentPagePointer();
  // 内置浏览器激活时不携带底层被遮挡的 OA 页面情境，改由网页上下文承接
  const pointer = activeWebTab ? null : rawPointer;
  const [agents, setAgents] = useState<StudioAgent[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<"chat" | "history" | "templates">("chat");
  const [playbooks, setPlaybooks] = useState<string[]>([]);
  const [carry, setCarry] = useState(true);
  useEffect(() => {
    if (store.get(CARRY_KEY) === "0") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCarry(false);
    }
  }, []);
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

  const open = useCallback(async (id: string, opts: { conversationId?: string | null; fresh?: boolean; keepView?: boolean } = {}) => {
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
      if (!opts.keepView) setView("chat");
    } finally {
      setOpening(false);
    }
  }, []);

  const handleRenameSession = useCallback(async (id: string, title: string) => {
    const r = await renameStudioSessionAction({ conversationId: id, title });
    if (!r.ok) {
      toast.error(r.error);
      return false;
    }
    setSession((cur) => {
      if (!cur) return cur;
      const nextSessions = cur.sessions.map((s) => (s.id === id ? { ...s, title: r.data.title } : s));
      const nextConv = cur.conversation.id === id ? { ...cur.conversation, name: r.data.title } : cur.conversation;
      return { ...cur, conversation: nextConv, sessions: nextSessions };
    });
    toast.success("已重命名对话");
    return true;
  }, []);

  const handleHideSession = useCallback(
    async (id: string) => {
      const r = await hideStudioSessionAction({ conversationId: id });
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      toast.success("已删除对话");
      const deletedCurrent = session?.conversation.id === id;
      const remaining = (session?.sessions ?? []).filter((s) => s.id !== id);
      const remainingNext = remaining[0]?.id ?? null;
      setSession((cur) => (cur ? { ...cur, sessions: cur.sessions.filter((s) => s.id !== id) } : cur));
      if (deletedCurrent && agentId) {
        store.set(sessionKey(agentId), remainingNext ?? "");
        void open(agentId, { conversationId: remainingNext, fresh: !remainingNext, keepView: true });
      }
    },
    [agentId, open, session],
  );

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
    async (text: string, uploadTokens?: string[]) => {
      const t = text.trim();
      if (!t || !convId) return false;
      const withCtx = carry && liveChip && pointer ? { route: pointer.route, entityType: pointer.entityType, entityId: pointer.entityId } : null;
      return sendText(convId, plainDoc(t), null, { pageContext: withCtx, uploadTokens });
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
      <div className="flex h-[54px] shrink-0 items-center gap-1.5 border-b border-line-chrome px-3 max-md:h-12">
        {view !== "chat" ? (
          <button type="button" onClick={() => setView("chat")} className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-2" aria-label="返回对话">
            <ChevronLeft className="size-4" />
          </button>
        ) : (
          <Sparkles className="ml-0.5 size-4 shrink-0 text-ink" />
        )}
        <span className="shrink-0 text-[15px] font-semibold tracking-[-0.015em] text-ink">
          {view === "history" ? "历史对话" : view === "templates" ? "场景模板" : "AI Studio"}
        </span>
        {agents && agents.length > 0 && view === "chat" && (
          <select
            aria-label="选择 AI 助手"
            value={agentId ?? ""}
            onChange={(e) => setAgentId(e.target.value)}
            className="ml-1 h-7 min-w-0 max-w-[148px] flex-1 truncate rounded-[7px] border border-line oa-input px-2 text-xs text-ink-2 outline-none transition-colors focus:border-ink"
            data-studio-agent-select
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <span className="min-w-0 flex-1" />
        {agentId && view === "chat" && (
          <>
            {playbooks.length > 0 && (
              <button type="button" onClick={() => setView("templates")} className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-3" title="高频协作场景模板" aria-label="场景模板" data-studio-templates>
                <LayoutGrid className="size-4" />
              </button>
            )}
            <button
              type="button"
              disabled={opening}
              onClick={() => void open(agentId, { fresh: true })}
              className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-3 disabled:opacity-50"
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
              className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-3"
              title="历史对话"
              aria-label="历史对话"
              data-studio-history
            >
              <History className="size-4" />
            </button>
          </>
        )}
        <button type="button" onClick={onClose} className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-3" title="收起 AI Studio（⌘/Ctrl + J）" aria-label="关闭 AI Studio" data-studio-close>
          <PanelRightClose className="size-4 max-md:hidden" />
          <X className="size-5 md:hidden" />
        </button>
      </div>

      {activeWebTab && (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-line bg-hover px-3 py-2 text-xs text-ink"
          data-studio-web-context
        >
          <Globe className="size-3.5 shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1 truncate" title={`${activeWebTab.title} (${activeWebTab.url})`}>
            当前网页：<span className="font-medium">{activeWebTab.title}</span>
          </span>
          {session && (
            <button
              type="button"
              onClick={() =>
                void send(
                  buildWebSummaryPrompt({
                    title: activeWebTab.title,
                    url: activeWebTab.url,
                    description: activeWebTab.probeData?.description,
                    textSnippet: activeWebTab.probeData?.textSnippet,
                  }),
                )
              }
              className="oa-btn-keycap shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium text-ink"
            >
              总结此页
            </button>
          )}
        </div>
      )}

      {!allowed || (agents && !agents.length) || loadError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-ink-2">
          <Bot className="size-8 text-ink-3" />
          {loadError ?? (!allowed ? "你还没有使用 AI 助手的权限，请联系管理员开通" : "还没有可用的 AI 助手，请先在「设置 → 我的机器人」中添加")}
        </div>
      ) : view === "history" && session ? (
        <SessionList
          sessions={session.sessions}
          current={session.conversation.id}
          onPick={(id) => agentId && void open(agentId, { conversationId: id })}
          onRename={handleRenameSession}
          onHide={handleHideSession}
        />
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

function SessionList({
  sessions,
  current,
  onPick,
  onRename,
  onHide,
}: {
  sessions: StudioSession[];
  current: string;
  onPick: (id: string) => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onHide: (id: string) => Promise<void>;
}) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [saving, setSaving] = useState(false);

  const startRename = (s: StudioSession) => {
    setRenamingId(s.id);
    setDraftTitle(s.empty ? "" : s.title);
  };

  const submitRename = async (id: string) => {
    const trimmed = draftTitle.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const ok = await onRename(id, trimmed);
      if (ok) setRenamingId(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2" data-studio-sessions>
      {sessions.length === 0 && <div className="py-10 text-center text-xs text-ink-3">还没有历史对话</div>}
      {sessions.map((s) => (
        <SessionRow
          key={s.id}
          session={s}
          active={s.id === current}
          renaming={renamingId === s.id}
          draftTitle={draftTitle}
          saving={saving}
          onDraftChange={setDraftTitle}
          onSubmitRename={() => void submitRename(s.id)}
          onCancelRename={() => setRenamingId(null)}
          onPick={() => onPick(s.id)}
          onStartRename={() => startRename(s)}
          onHide={() => void onHide(s.id)}
        />
      ))}
    </div>
  );
}

function SessionRow({
  session: s,
  active,
  renaming,
  draftTitle,
  saving,
  onDraftChange,
  onSubmitRename,
  onCancelRename,
  onPick,
  onStartRename,
  onHide,
}: {
  session: StudioSession;
  active: boolean;
  renaming: boolean;
  draftTitle: string;
  saving: boolean;
  onDraftChange: (v: string) => void;
  onSubmitRename: () => void;
  onCancelRename: () => void;
  onPick: () => void;
  onStartRename: () => void;
  onHide: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  const menuItems: ActionMenuItem[] = [
    { key: "open", label: "打开此对话", icon: <MessageSquareText />, onSelect: onPick },
    { key: "rename", label: "重命名对话", icon: <Pencil />, onSelect: onStartRename },
    { kind: "separator", key: "sep" },
    { key: "hide", label: "删除对话", icon: <Trash2 />, danger: true, onSelect: onHide },
  ];

  if (renaming) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmitRename();
        }}
        className="flex items-center gap-1 rounded-md bg-hover px-2 py-1.5"
        data-studio-session={s.id}
      >
        <input
          autoFocus
          value={draftTitle}
          maxLength={60}
          disabled={saving}
          placeholder="输入对话标题"
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancelRename();
            }
          }}
          className="h-7 min-w-0 flex-1 rounded border border-ink oa-input px-2 text-[13px] text-ink outline-none"
          data-studio-rename-input
        />
        <button
          type="submit"
          disabled={!draftTitle.trim() || saving}
          className="rounded p-1 text-ink hover:bg-hover disabled:opacity-40"
          title="保存标题"
          aria-label="保存标题"
        >
          <Check className="size-4" />
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={onCancelRename}
          className="rounded p-1 text-ink-3 hover:bg-hover hover:text-ink"
          title="取消"
          aria-label="取消"
        >
          <X className="size-4" />
        </button>
      </form>
    );
  }

  return (
    <ContextMenuArea asChild getItems={() => menuItems}>
      <div
        className={cn("group/session relative flex items-center gap-1 rounded-md hover:bg-hover", active && "bg-active")}
        data-studio-session={s.id}
      >
        <button type="button" onClick={onPick} className="flex min-w-0 flex-1 flex-col px-2.5 py-2 text-left">
          <span className="truncate text-[13px] text-ink">{s.empty ? "新对话（暂无消息）" : s.title}</span>
          <span className="text-[11px] text-ink-3">
            {new Date(s.lastMessageAt ?? s.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
          </span>
        </button>
        <ActionDropdownMenu
          items={menuItems}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          align="end"
          trigger={
            <button
              type="button"
              aria-label={`会话操作：${s.title}`}
              data-studio-session-more={s.id}
              className={cn(
                "mr-1 flex size-7 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 transition-opacity hover:bg-active hover:text-ink group-hover/session:opacity-100 focus-visible:opacity-100 max-md:opacity-100 pointer-coarse:size-8 pointer-coarse:opacity-100",
                menuOpen && "bg-active text-ink opacity-100",
              )}
            >
              <Ellipsis className="size-4" />
            </button>
          }
        />
      </div>
    </ContextMenuArea>
  );
}

/** 上传的文件：输入区里待发送的（可移除）与已发出的消息共用 */
function UploadChip({ name, disabled, onRemove }: { name: string; disabled?: boolean; onRemove?: () => void }) {
  return (
    <span className={cn(LINK_CHIP, "border-line bg-canvas/40 text-ink-2")} title={name}>
      <FileKindIcon fileName={name} className="size-3.5 shrink-0 text-ink-3" />
      <span className="truncate">{name}</span>
      {onRemove && (
        <button type="button" disabled={disabled} onClick={onRemove} className="-mr-0.5 rounded p-0.5 text-ink-3 hover:bg-hover hover:text-ink disabled:opacity-40 pointer-coarse:p-1.5" title="移除" aria-label={`移除 ${name}`}>
          <X className="size-3" />
        </button>
      )}
    </span>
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
  onSend: (text: string, uploadTokens?: string[]) => Promise<boolean>;
  playbooks: readonly string[];
}) {
  const convId = session.conversation.id;
  const conv = useConversation(convId) ?? session.conversation;
  const ms = useConvMessages(convId);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [generating, setGenerating] = useState(!!session.bot?.generating);
  const voice = useTextareaVoice(`studio-input-${convId}`, text, setText);

  const fillInputAndFocus = useCallback((nextText: string) => {
    setText(nextText);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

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
  // 欢迎模板也会改变滚动高度，只有消息列表需要自动贴底。
  const hasMessages = !!(items?.length || pending?.length);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box) box.scrollTop = hasMessages ? box.scrollHeight : 0;
  }, [hasMessages, items?.length, pending?.length]);
  useEffect(() => {
    const box = boxRef.current;
    if (!hasMessages || !box || typeof MutationObserver === "undefined") return;
    let last = box.scrollHeight;
    const mo = new MutationObserver(() => {
      const sh = box.scrollHeight;
      if (sh > last && last - box.scrollTop - box.clientHeight < 80) box.scrollTop = sh;
      last = sh;
    });
    mo.observe(box, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, [hasMessages]);
  useEffect(() => {
    if (conv.lastSeq > conv.lastReadSeq && !document.hidden) void markRead(convId, conv.lastSeq);
  }, [conv.lastSeq, conv.lastReadSeq, convId]);

  const submit = async (value = text) => {
    if (!value.trim() || uploading) return;
    let uploadTokens: string[] | undefined;
    // 选好的文件到发送时才上传：令牌从上传起只保留 1 小时
    if (files.length) {
      setUploading(true);
      const staged = await stageTaskUploads("ATTACHMENT", files.map((file) => ({ file, name: file.name })));
      setUploading(false);
      if (!staged.ok) {
        toast.error(staged.error);
        return;
      }
      uploadTokens = staged.uploads.map((u) => u.token);
    }
    if (value === text) setText("");
    setFiles([]);
    const ok = await onSend(value, uploadTokens);
    if (ok) return;
    if (value === text) setText(value);
    setFiles(files);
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
            <span className="mx-auto flex size-10 items-center justify-center rounded-full border border-line bg-hover">
              <Sparkles className="size-5 text-ink" />
            </span>
            <div className="mt-3 text-[15.5px] font-semibold tracking-[-0.015em] text-ink">有什么可以帮你？</div>
            <div className="mt-1.5 text-[12.5px] leading-relaxed text-ink-3">
              {agent?.name ?? "AI 助手"}会结合{chip ? `「${chip.title}」` : "当前页面"}理解你的指令；低风险操作直接执行并可撤销，重要变更会先请你确认。
            </div>
            {playbooks.length > 0 && (
              <div className="mt-5 text-left">
                <div className="mb-2 text-[11.5px] font-semibold text-ink-3">高频协作场景</div>
                <PlaybookGrid compact keys={playbooks} disabled={disabled} onPick={(p) => void submit(p.prompt)} />
              </div>
            )}
          </div>
        )}
        {items?.map((m) => (
          <StudioMessage key={m.id} msg={m} me={me} onFollowUp={fillInputAndFocus} onReEdit={fillInputAndFocus} onStop={stop} />
        ))}
        {pending?.map((p) => (
          <PendingItem key={p.clientMsgId} text={p.text} failed={p.failed} onRetry={() => retryPending(convId, p.clientMsgId)} onDiscard={() => discardPending(convId, p.clientMsgId)} />
        ))}
      </div>

      <div className="shrink-0 border-t border-line oa-context px-3 pb-3 pt-2.5" data-studio-composer>
        {chip && (
          <div className="mb-2 flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleCarry}
              className={cn(
                "flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] transition-colors duration-instant",
                carry
                  ? "border-line-strong bg-hover text-ink"
                  : "border-line bg-canvas/40 text-ink-4 line-through decoration-ink-4/70",
              )}
              title={carry ? "点击后发送时不携带当前页面情境" : "点击后发送时携带当前页面情境"}
              data-studio-context-chip
              data-carry={carry ? "1" : "0"}
            >
              <span className={cn("size-[7px] shrink-0 rounded-full", carry ? "bg-[var(--dot-teal)]" : "bg-[var(--dot-gray)]")} aria-hidden />
              <span className="min-w-0 truncate">{chip.label}</span>
              <span className={cn("shrink-0 rounded-full px-1.5 text-[10px] font-medium no-underline", carry ? "bg-active text-ink-2" : "bg-hover text-ink-4")}>
                {carry ? "已关联" : "已忽略"}
              </span>
            </button>
          </div>
        )}
        {!text && (
          <div className="mb-2 flex flex-wrap gap-1" data-studio-suggestions>
            {suggestions.map((s) => (
              <button
                key={s.label}
                type="button"
                disabled={disabled}
                onClick={() => void submit(s.prompt)}
                className="oa-row-hover max-w-full truncate rounded-full border border-line bg-hover px-2.5 py-0.5 text-[12px] text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50"
                title={s.prompt}
                data-studio-suggestion
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
        {files.length > 0 && (
          <div className="mb-2 flex max-h-24 flex-wrap gap-1 overflow-y-auto" data-studio-files>
            {files.map((file, i) => (
              <UploadChip key={`${i}-${file.name}`} name={file.name} disabled={uploading} onRemove={() => setFiles((cur) => cur.filter((f) => f !== file))} />
            ))}
          </div>
        )}
        <div className="oa-conic-glow flex min-w-0 items-end gap-1.5 rounded-[11px] border border-line-strong oa-input px-2.5 py-1.5">
          <textarea
            ref={inputRef}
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
            readOnly={uploading}
            placeholder={disabled ? "该 AI 助手已停用" : files.length ? (chip?.entityType === "task" && carry ? "例如：挂到这个任务" : "要把文件挂到哪个任务？") : chip && carry ? `就「${chip.title}」提问或下达指令…` : "输入指令，Enter 发送，Shift + Enter 换行"}
            className="max-h-36 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[14px] leading-snug text-ink outline-none [field-sizing:content] placeholder:text-ink-4"
            data-studio-input
          />
          <button
            type="button"
            disabled={disabled || uploading || !agent?.canAttach}
            onClick={() => fileInputRef.current?.click()}
            className="oa-btn-ghost flex size-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3 disabled:opacity-40"
            title={agent?.canAttach === false ? "该助手没有启用「添加任务附件」，可在机器人设置里同步新增业务工具" : "上传文件，让助手挂到任务上"}
            aria-label="上传文件"
            data-studio-attach
          >
            <Paperclip className="size-4" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept={UPLOAD_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              e.target.value = "";
              setFiles((cur) => [...cur, ...picked]);
              inputRef.current?.focus();
            }}
          />
          <VoiceInputButton onText={voice.onText} disabled={disabled} className="p-1" />
          {generating ? (
            <button type="button" onClick={stop} className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-active text-danger" title="停止生成" aria-label="停止生成" data-studio-stop>
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              disabled={!text.trim() || disabled || uploading}
              onClick={() => void submit()}
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-[7px]",
                !text.trim() || disabled || uploading ? "bg-active text-ink-4" : "oa-btn-frosted",
              )}
              title={uploading ? "正在上传文件" : "发送"}
              aria-label={uploading ? "正在上传文件" : "发送"}
              data-studio-send
            >
              {uploading ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function StudioMessage({
  msg,
  me,
  onFollowUp,
  onReEdit,
  onStop,
}: {
  msg: MessageDTO;
  me: UserLite;
  onFollowUp: (text: string) => void;
  onReEdit: (text: string) => void;
  onStop: () => void;
}) {
  if (msg.type === "SYSTEM" || msg.recalled) {
    return <div className="px-4 py-1 text-center text-[11px] text-ink-3">{msg.recalled ? "消息已撤回" : msg.text}</div>;
  }
  const mine = msg.sender?.id === me.id;
  if (msg.type === "CARD") {
    const card = msg.content as Card | null;
    return <div className="px-3 pt-2.5">{card ? <CardView messageId={msg.id} card={card} meId={me.id} fluid /> : null}</div>;
  }
  if (mine) {
    const uploads = messageUploads(msg.content);
    return (
      <ContextMenuArea
        asChild
        options={{ selectionPolicy: "include-copy" }}
        getItems={(ctx) => [
          {
            key: "copy-sel",
            label: "复制选中文字",
            shortcut: "⌘C",
            icon: <Copy />,
            hidden: !ctx.selectionText,
            onSelect: () => void copyWithToast(ctx.selectionText, "已复制选中文字", { label: "选中文字" }),
          },
          {
            key: "copy-full",
            label: "复制消息全文",
            icon: ctx.selectionText ? <FileText /> : <Copy />,
            hidden: !msg.text.trim(),
            onSelect: () => void copyWithToast(msg.text, "已复制消息全文", { label: "消息" }),
          },
          { kind: "separator", key: "sep" },
          {
            key: "re-edit",
            label: "重新编辑",
            icon: <Pencil />,
            hidden: !msg.text.trim(),
            onSelect: () => onReEdit(msg.text),
          },
          {
            key: "open-context",
            label: msg.pageContext?.label ? `打开${msg.pageContext.label}` : "打开携带的业务页",
            icon: <ArrowUpRight />,
            hidden: !msg.pageContext?.route,
            href: msg.pageContext?.route,
          },
        ]}
      >
        <div className="flex flex-col items-end px-3 pt-2.5" data-studio-msg="me">
          <div className="max-w-[88%] rounded-[12px] rounded-tr-[4px] bg-active px-3 py-2 text-[14px] leading-relaxed text-ink">
            <MessageContent content={msg.content} meId={me.id} />
          </div>
          {uploads.length > 0 && (
            <div className="mt-1 flex max-w-[88%] flex-wrap justify-end gap-1" data-studio-msg-files>
              {uploads.map((u) => (
                <UploadChip key={u.token} name={u.fileName} />
              ))}
            </div>
          )}
          {msg.pageContext && (
            <span className="mt-0.5 max-w-[88%] truncate text-[11px] text-ink-3" data-studio-msg-context>
              已携带 {msg.pageContext.label}
            </span>
          )}
        </div>
      </ContextMenuArea>
    );
  }

  const isStreaming = Boolean(aiReplyAttrs(msg.content)?.pending);
  return (
    <ContextMenuArea
      asChild
      options={{ selectionPolicy: "include-copy" }}
      getItems={(ctx) => [
        {
          key: "copy-sel",
          label: "复制选中文字",
          shortcut: "⌘C",
          icon: <Copy />,
          hidden: !ctx.selectionText,
          onSelect: () => void copyWithToast(ctx.selectionText, "已复制选中文字", { label: "选中文字" }),
        },
        {
          key: "copy-full",
          label: "复制回复全文",
          icon: ctx.selectionText ? <FileText /> : <Copy />,
          hidden: !msg.text.trim(),
          onSelect: () => void copyWithToast(msg.text, "已复制回复全文", { label: "AI 回复" }),
        },
        {
          key: "copy-code",
          label: "复制代码块",
          icon: <Code2 />,
          hidden: !ctx.codeBlockText,
          onSelect: () => {
            if (ctx.codeBlockText) void copyWithToast(ctx.codeBlockText, "已复制代码块", { label: "代码块" });
          },
        },
        { kind: "separator", key: "sep" },
        {
          key: "follow-up",
          label: "继续追问",
          icon: <MessageSquareReply />,
          hidden: isStreaming || !msg.text.trim(),
          onSelect: () => {
            const excerpt = (ctx.selectionText || markdownPreview(msg.text)).replace(/\s+/g, " ").trim().slice(0, 80);
            onFollowUp(excerpt ? `关于「${excerpt}」，` : "");
          },
        },
        {
          key: "stop",
          label: "停止生成",
          icon: <Square />,
          danger: true,
          hidden: !isStreaming,
          onSelect: onStop,
        },
      ]}
    >
      <div className="px-3 pt-2.5" data-studio-msg="ai">
        <div className="mb-0.5 flex items-center gap-1 text-[11px] text-ink-3">
          <Sparkles className="size-3 text-ink" />
          {msg.sender?.name ?? "AI 助手"}
        </div>
        <div className="min-w-0 text-[14px] leading-relaxed text-ink [overflow-wrap:anywhere]">
          <MessageContent content={msg.content} meId={me.id} />
        </div>
      </div>
    </ContextMenuArea>
  );
}
