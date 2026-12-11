"use client";

/**
 * 三栏 Bot 会话左栏（Bot 与会话导航）：
 * - 顶部全局会话搜索框（复用 GET /api/orca/sessions?q=）；
 * - 专职 Bot 可折叠分组：主会话 / 话题（已关闭默认折叠并按页懒加载）/ 群组；
 * - 7px 琥珀圆点与待拍板计数；主机离线灰点与「离线」文字；Bot 行更多菜单内修改角色标签；
 * - 底部固定「+ 新建话题」按钮。
 */
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Loader2, MoreHorizontal, Search, X } from "lucide-react";
import { updateBotRoleTagAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, BOT_ROLE_TAGS, type BotRoleTag } from "@/lib/orca/types";
import type { BotChatsGroupDTO, BotRow, SessionListPage, SessionRow } from "@/lib/orca/v3/dto";
import { isFoldedTopicState, isHardClosedChatState, isInactiveChatState } from "@/lib/orca/v3/chat-state";
import { fmtRelative } from "@/lib/orca/v3/ui-shared";
import { Dot } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { useAction } from "@/components/ui/use-action";
import { Mono } from "@/components/orca/workbench/parts";
import { cn } from "@/lib/utils";
import { NewTopicDialog } from "./new-topic-dialog";

type ClosedCache = {
  open: boolean;
  loading: boolean;
  rows: BotChatsGroupDTO["topics"];
  nextCursor: string | null;
  loadedNonce: number;
};

function ChatItemButton({
  title,
  pendingDecision,
  lastActivityAt,
  itemNumbers,
  selected,
  closed = false,
  inactive = false,
  onClick,
}: {
  title: string;
  pendingDecision: boolean;
  lastActivityAt: string;
  itemNumbers: number[];
  selected: boolean;
  closed?: boolean;
  inactive?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "oa-row-hover flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12.5px]",
        selected ? "bg-active font-medium text-ink" : closed || inactive ? "text-ink-3 hover:text-ink-2" : "text-ink-2 hover:text-ink",
      )}
      data-orca-rail-chat
      data-orca-rail-chat-selected={selected ? "1" : "0"}
      data-orca-rail-chat-closed={closed ? "1" : "0"}
      data-orca-rail-chat-inactive={inactive ? "1" : "0"}
    >
      {pendingDecision ? (
        <Dot color="orange" className="shrink-0" />
      ) : closed || inactive ? (
        <Dot color="gray" className="shrink-0" />
      ) : (
        <span className="inline-block size-[7px] shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate" title={title}>{title}</span>
      {closed && (
        <span className="shrink-0 text-[10.5px] text-ink-4" data-orca-rail-closed-badge>
          已关闭
        </span>
      )}
      {!closed && inactive && (
        <span className="shrink-0 text-[10.5px] text-ink-4" data-orca-rail-inactive-badge>
          已收起
        </span>
      )}
      {itemNumbers.length > 0 && (
        <Mono className="shrink-0 text-[10.5px] text-ink-4">#{itemNumbers[0]}</Mono>
      )}
      <Mono className="shrink-0 text-[10.5px] text-ink-4">{fmtRelative(lastActivityAt)}</Mono>
    </button>
  );
}

function BotGroupSection({
  bot,
  expanded,
  onToggle,
  selectedSessionId,
  refreshNonce,
  onSelectSession,
  onRoleUpdated,
}: {
  bot: BotRow;
  expanded: boolean;
  onToggle: () => void;
  selectedSessionId?: string;
  refreshNonce: number;
  onSelectSession: (botId: string, sessionId: string) => void;
  onRoleUpdated: () => void;
}) {
  const { run } = useAction();
  const [chats, setChats] = useState<BotChatsGroupDTO | null>(null);
  const [closed, setClosed] = useState<ClosedCache>({
    open: false,
    loading: false,
    rows: [],
    nextCursor: null,
    loadedNonce: -1,
  });
  const closedOpenRef = useRef(false);
  useEffect(() => {
    closedOpenRef.current = closed.open;
  }, [closed.open]);

  useEffect(() => {
    if (!expanded) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/bots/${encodeURIComponent(bot.id)}/chats?state=open&limit=100`, {
      cache: "no-store",
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? (r.json() as Promise<BotChatsGroupDTO>) : null))
      .then((d) => {
        if (!ctrl.signal.aborted && d) setChats(d);
      })
      .catch(() => {});

    // 若已关闭话题分区当前处于展开状态，同步刷新确保新关闭的话题即时落入列表
    if (closedOpenRef.current) {
      fetch(`/api/orca/bots/${encodeURIComponent(bot.id)}/chats?onlyClosed=1&limit=20`, {
        cache: "no-store",
        signal: ctrl.signal,
      })
        .then((r) => (r.ok ? (r.json() as Promise<BotChatsGroupDTO>) : null))
        .then((d) => {
          if (!ctrl.signal.aborted && d) {
            setClosed((prev) => ({
              ...prev,
              loading: false,
              rows: d.topics.filter((t) => isFoldedTopicState(t.state)),
              nextCursor: d.nextCursor,
              loadedNonce: refreshNonce,
            }));
          }
        })
        .catch(() => {});
    }

    return () => ctrl.abort();
  }, [expanded, refreshNonce, bot.id]);

  const loading = expanded && chats === null;
  const openTopics = chats ? chats.topics.filter((c) => !isFoldedTopicState(c.state)) : [];
  const openGroups = chats ? chats.groups.filter((c) => !isFoldedTopicState(c.state)) : [];

  const loadClosed = async (cursor?: string | null, append = false) => {
    setClosed((prev) => ({ ...prev, open: true, loading: true }));
    try {
      const sp = new URLSearchParams({ onlyClosed: "1", limit: "20" });
      if (cursor) sp.set("cursor", cursor);
      const r = await fetch(`/api/orca/bots/${encodeURIComponent(bot.id)}/chats?${sp.toString()}`, { cache: "no-store" });
      if (!r.ok) {
        setClosed((prev) => ({ ...prev, loading: false }));
        return;
      }
      const d = (await r.json()) as BotChatsGroupDTO;
      const closedRows = d.topics.filter((t) => isFoldedTopicState(t.state));
      setClosed((prev) => ({
        open: true,
        loading: false,
        rows: append ? [...prev.rows, ...closedRows] : closedRows,
        nextCursor: d.nextCursor,
        loadedNonce: refreshNonce,
      }));
    } catch {
      setClosed((prev) => ({ ...prev, loading: false }));
    }
  };

  const toggleClosed = () => {
    if (closed.open) {
      setClosed((prev) => ({ ...prev, open: false }));
    } else if (closed.rows.length > 0 && closed.loadedNonce === refreshNonce) {
      setClosed((prev) => ({ ...prev, open: true }));
    } else {
      void loadClosed(null, false);
    }
  };

  const setRoleTag = (roleTag: BotRoleTag) => {
    void run(() => updateBotRoleTagAction(bot.id, roleTag), {
      success: `已更新「${bot.name}」角色标签`,
      refresh: false,
      onSuccess: onRoleUpdated,
    });
  };

  return (
    <div className="py-1" data-orca-rail-bot={bot.id}>
      <div className="oa-row-hover group flex items-center gap-1 rounded-[6px] px-1.5 py-1.5">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          data-orca-rail-bot-toggle={bot.id}
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-ink-3" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-ink-3" />
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{bot.name}</span>
          {!bot.online && (
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-4">
              <Dot color="gray" />
              离线
            </span>
          )}
          {bot.pendingDecisionCount > 0 && (
            <span
              className="inline-flex shrink-0 items-center gap-1 font-mono text-[11.5px] font-medium tabular-nums text-ink"
              data-orca-rail-bot-pending={bot.pendingDecisionCount}
            >
              <Dot color="orange" />
              {bot.pendingDecisionCount}
            </span>
          )}
        </button>

        {/* Bot 角色标签更多菜单 */}
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={`${bot.name} 更多操作`}
              className="oa-row-hover rounded p-1 text-ink-4 opacity-70 hover:text-ink group-hover:opacity-100"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </MenuTrigger>
          <MenuContent align="end" className="w-40">
            <MenuLabel>角色标签</MenuLabel>
            {BOT_ROLE_TAGS.map((tag) => (
              <MenuItem key={tag} onSelect={() => setRoleTag(tag)}>
                <span className="flex-1">{BOT_ROLE_META[tag].label}</span>
                {bot.roleTag === tag && <span className="text-[11px] text-ink-3">当前</span>}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </div>

      {expanded && (
        <div className="mt-0.5 space-y-2 pl-3 pr-1">
          {loading && !chats && (
            <div className="flex items-center gap-1.5 px-2 py-2 text-[11.5px] text-ink-4">
              <Loader2 className="size-3 animate-spin" />
              加载会话…
            </div>
          )}

          {chats && (
            <>
              {/* 主会话 */}
              {chats.home.length > 0 && (
                <div>
                  <div className="px-2 py-0.5 text-[11px] font-medium text-ink-4">主会话</div>
                  {chats.home.map((c) => (
                    <ChatItemButton
                      key={c.sessionId}
                      title={c.title || "主会话"}
                      pendingDecision={c.pendingDecision}
                      lastActivityAt={c.lastActivityAt}
                      itemNumbers={c.itemNumbers}
                      selected={selectedSessionId === c.sessionId}
                      onClick={() => onSelectSession(bot.id, c.sessionId)}
                    />
                  ))}
                </div>
              )}

              {/* 话题（仅展示未关闭活跃话题；已关闭话题默认折叠在底部按需展开） */}
              <div>
                <div className="px-2 py-0.5 text-[11px] font-medium text-ink-4">话题</div>
                {openTopics.length === 0 ? (
                  <div className="px-2 py-1 text-[11.5px] text-ink-4">暂无活跃话题</div>
                ) : (
                  openTopics.map((c) => (
                    <ChatItemButton
                      key={c.sessionId}
                      title={c.title}
                      pendingDecision={c.pendingDecision}
                      lastActivityAt={c.lastActivityAt}
                      itemNumbers={c.itemNumbers}
                      selected={selectedSessionId === c.sessionId}
                      onClick={() => onSelectSession(bot.id, c.sessionId)}
                    />
                  ))
                )}

                {chats.closedTopicCount > 0 && (
                  <div className="mt-1">
                    <button
                      type="button"
                      onClick={toggleClosed}
                      className="oa-row-hover inline-flex items-center gap-1 rounded px-2 py-1 text-[11.5px] text-ink-4 hover:text-ink-2"
                      data-orca-rail-closed-toggle={bot.id}
                    >
                      {closed.open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                      <span>
                        历史 / 已关闭话题 (<Mono>{chats.closedTopicCount}</Mono>)
                      </span>
                    </button>
                    {closed.open && (
                      <div className="mt-0.5 space-y-0.5 pl-1" data-orca-rail-closed-list={bot.id}>
                        {closed.loading && closed.rows.length === 0 && (
                          <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-ink-4">
                            <Loader2 className="size-3 animate-spin" />
                            加载中…
                          </div>
                        )}
                        {closed.rows.map((c) => (
                          <ChatItemButton
                            key={c.sessionId}
                            title={c.title}
                            pendingDecision={c.pendingDecision}
                            lastActivityAt={c.lastActivityAt}
                            itemNumbers={c.itemNumbers}
                            selected={selectedSessionId === c.sessionId}
                            closed={isHardClosedChatState(c.state)}
                            inactive={isInactiveChatState(c.state)}
                            onClick={() => onSelectSession(bot.id, c.sessionId)}
                          />
                        ))}
                        {closed.nextCursor && (
                          <button
                            type="button"
                            disabled={closed.loading}
                            onClick={() => void loadClosed(closed.nextCursor, true)}
                            className="w-full px-2 py-1 text-center text-[11px] text-ink-3 hover:text-ink"
                          >
                            {closed.loading ? "加载中…" : "加载更多已关闭话题"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 群组 */}
              {openGroups.length > 0 && (
                <div>
                  <div className="px-2 py-0.5 text-[11px] font-medium text-ink-4">群组</div>
                  {openGroups.map((c) => (
                    <ChatItemButton
                      key={c.sessionId}
                      title={c.title}
                      pendingDecision={c.pendingDecision}
                      lastActivityAt={c.lastActivityAt}
                      itemNumbers={c.itemNumbers}
                      selected={selectedSessionId === c.sessionId}
                      onClick={() => onSelectSession(bot.id, c.sessionId)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatRail({
  bots,
  selectedBotId,
  selectedSessionId,
  projects,
  refreshNonce,
  onSelectSession,
  onTopicCreated,
  onMutated,
}: {
  bots: BotRow[];
  selectedBotId?: string;
  selectedSessionId?: string;
  projects: { id: string; code: string; name: string }[];
  refreshNonce: number;
  onSelectSession: (botId: string | undefined, sessionId: string) => void;
  onTopicCreated: (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => void;
  onMutated: () => void;
}) {
  const [q, setQ] = useState("");
  const [searchResults, setSearchResults] = useState<SessionRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);

  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const defaultExpandedBotId = selectedBotId ?? bots[0]?.id ?? null;

  // 顶部全局搜索会话（复用 GET /api/orca/sessions?q=）
  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) return;
    const mySeq = ++searchSeq.current;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const sp = new URLSearchParams({ q: trimmed, limit: "30" });
        const r = await fetch(`/api/orca/sessions?${sp.toString()}`, { cache: "no-store", signal: ctrl.signal });
        if (!r.ok) return;
        const d = (await r.json()) as SessionListPage;
        if (!ctrl.signal.aborted && searchSeq.current === mySeq) setSearchResults(d.items ?? []);
      } catch {
        // ignore
      } finally {
        if (!ctrl.signal.aborted && searchSeq.current === mySeq) setSearching(false);
      }
    }, 220);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [q]);

  const isBotExpanded = (id: string) => expandedBots[id] ?? (id === defaultExpandedBotId);
  const toggleBot = (id: string) => {
    setExpandedBots((prev) => ({ ...prev, [id]: !isBotExpanded(id) }));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel-soft/30" data-orca-chat-rail>
      {/* 搜索框 */}
      <div className="shrink-0 border-b border-line p-2.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-ink-4" />
          <Input
            value={q}
            onChange={(e) => {
              const v = e.target.value;
              setQ(v);
              if (!v.trim()) {
                setSearchResults(null);
                setSearching(false);
              }
            }}
            placeholder="搜索会话…"
            className="h-8 pl-8 pr-7 text-[12.5px]"
            data-orca-chat-search
          />
          {q && (
            <button
              type="button"
              onClick={() => {
                setQ("");
                setSearchResults(null);
                setSearching(false);
              }}
              aria-label="清空搜索"
              className="absolute right-2 rounded p-0.5 text-ink-4 hover:text-ink"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </div>

      {/* 列表体：搜索结果 或 Bot 分组树 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
        {q.trim() ? (
          <div className="space-y-0.5" data-orca-chat-search-results>
            {searching && (
              <div className="flex items-center gap-1.5 px-2 py-3 text-[12px] text-ink-4">
                <Loader2 className="size-3.5 animate-spin" />
                搜索中…
              </div>
            )}
            {!searching && searchResults && searchResults.length === 0 && (
              <div className="px-2 py-6 text-center text-[12px] text-ink-4">没有匹配的会话</div>
            )}
            {(searchResults ?? []).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => onSelectSession(s.botId ?? undefined, s.id)}
                className={cn(
                  "oa-row-hover block w-full rounded-[6px] px-2 py-1.5 text-left",
                  selectedSessionId === s.id ? "bg-active" : "",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-[12.5px]">
                  <span className={cn("min-w-0 flex-1 truncate font-medium", isFoldedTopicState(s.state) ? "text-ink-3" : "text-ink")}>
                    {s.displayTitle}
                  </span>
                  {isHardClosedChatState(s.state) && (
                    <span className="shrink-0 text-[10.5px] text-ink-4">已关闭</span>
                  )}
                  {isInactiveChatState(s.state) && (
                    <span className="shrink-0 text-[10.5px] text-ink-4">已收起</span>
                  )}
                  <Mono className="shrink-0 text-[10.5px] text-ink-4">{fmtRelative(s.lastActivityAt)}</Mono>
                </div>
                {s.snippet && (
                  <div className="mt-0.5 truncate text-[11.5px] text-ink-4">{s.snippet}</div>
                )}
              </button>
            ))}
          </div>
        ) : (
          <div className="divide-y divide-line">
            {bots.map((bot) => (
              <BotGroupSection
                key={bot.id}
                bot={bot}
                expanded={isBotExpanded(bot.id)}
                onToggle={() => toggleBot(bot.id)}
                selectedSessionId={selectedSessionId}
                refreshNonce={refreshNonce}
                onSelectSession={(bid, sid) => onSelectSession(bid, sid)}
                onRoleUpdated={onMutated}
              />
            ))}
          </div>
        )}
      </div>

      {/* 底部「+ 新建话题」 */}
      <div className="shrink-0 border-t border-line p-2.5">
        <NewTopicDialog
          bots={bots}
          defaultBotId={selectedBotId ?? bots[0]?.id}
          projects={projects}
          onCreated={onTopicCreated}
        />
      </div>
    </div>
  );
}
