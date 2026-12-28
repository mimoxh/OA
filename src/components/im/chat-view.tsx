"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowUpRight,
  AtSign,
  BellOff,
  BellRing,
  Bot,
  Check,
  ChevronLeft,
  DoorOpen,
  Ellipsis,
  Lock,
  Pencil,
  Phone,
  Pin,
  PinOff,
  Plus,
  Search,
  Tag,
  UserCog,
  UserPlus,
  Users,
  Video,
  X,
} from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { ActionDropdownMenu } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { MemberMultiSelect } from "@/components/oa/member-picker";
import type { MemberOption } from "@/lib/oa/types";
import { BIZ_META } from "@/lib/im/biz-meta";
import type { BotWorkingState, ConversationDTO, MessageDTO, MessageSearchHit, UserLite } from "@/lib/im/types";
import type { ChatRunConfigContext } from "@/lib/im/webhook-run-config";
import { cn } from "@/lib/utils";
import { useAction } from "@/components/ui/use-action";
import {
  addChatMembers,
  leaveChat,
  openDirect,
  removeChatMember,
  renameGroupChat,
  transferChatOwner,
  updateConversationPrefs,
} from "@/app/(app)/messages/actions";
import {
  convTitle,
  displayName,
  loadMembers,
  seedBotStatuses,
  seedConversation,
  seedMembers,
  setActiveConversation,
  useConversation,
  useConversationActiveBotStatuses,
  useGroupMembers,
  useOnline,
  useRemarks,
  type GroupMember,
} from "./store";
import { RemarkDialog } from "./remark-dialog";
import { HermesPersonaDialog } from "@/components/ai/persona-editor";
import { BotPushDialog } from "@/components/settings/bots/push-panel";
import {
  setCallMinimized,
  startOrJoinConversationCall,
  useCallStore,
  useConversationActiveCall,
} from "@/components/call/store";
import { navigateBack } from "@/components/mobile/nav-stack";
import { ConvAvatar } from "./conversation-list";
import { MessageList } from "./message-list";
import { Composer } from "./composer";
import { ThreadDrawer } from "./thread-drawer";
import { QuickTaskProvider } from "./quick-task-dialog";
import { SearchDrawer } from "./search-drawer";
import { WebhookRunConfigBar } from "./webhook-run-config-bar";
import { AiChatToolbar } from "./ai-chat-toolbar";
import type { AiChatBot } from "@/lib/ai/runtime";
import { AI_CHAT_COMMANDS, BOT_KIND_BADGE, BOT_KIND_TITLE } from "@/lib/ai/shared";
import { useBackHandler } from "@/components/mobile/back-stack";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { MOBILE_DRAWER } from "./drawer";
import { buildGroupMemberMenuItems, buildOrcaBotMemberMenuItems } from "./im-menu-items";
import { Badge } from "@/components/ui/badge";
import { ConfirmButton } from "@/components/ui/common";
import { useDeleteStaleGroup } from "./use-delete-stale-group";
import type { GroupAddableOrcaBot } from "@/lib/orca/group-branch";
import { orcaBotChatHref } from "@/lib/orca/v3/ui-shared";

type Me = UserLite;
type RightPanel = null | { kind: "settings" } | { kind: "search" } | { kind: "thread"; rootId: string };
type RemarkTarget = { id: string; name: string; remark: string | null };

export function ChatView({
  initialConversation,
  initialMembers,
  initialBotStatuses,
  me,
  peerTitle,
  memberOptions,
  initialFocusSeq = null,
  initialThreadRootId = null,
  runConfig = null,
  aiBots = [],
  orcaEnabled = false,
  extraMentionItems = [],
  orcaAddableBots = [],
}: {
  initialConversation: ConversationDTO;
  initialMembers: GroupMember[] | null;
  initialBotStatuses?: BotWorkingState[];
  me: Me;
  peerTitle: string | null;
  memberOptions: MemberOption[];
  initialFocusSeq?: number | null;
  initialThreadRootId?: string | null;
  /** 会话内有已启用的 Webhook 机器人时由服务端提供，否则为 null（不显示选择器） */
  runConfig?: ChatRunConfigContext | null;
  /** 会话中对当前用户可见的内置 AI Agent（为空时不显示 AI 工具栏） */
  aiBots?: AiChatBot[];
  /** Orca 插件启用状态（关闭时 QuickTaskDialog 零请求） */
  orcaEnabled?: boolean;
  /** 项目关联群内已开启 IM 桥接的 Orca 专职 Bot @ 联想候选项 */
  extraMentionItems?: { id: string; label: string; color: string; title: string | null }[];
  /** 普通群「拉入我的 Orca Bot」候选（当前用户有 use 能力的私有 Bot；插件关闭时为空） */
  orcaAddableBots?: GroupAddableOrcaBot[];
}) {
  const router = useRouter();
  const convId = initialConversation.id;

  useEffect(() => {
    seedConversation(initialConversation);
    if (initialMembers) seedMembers(convId, initialMembers);
    if (initialBotStatuses?.length) seedBotStatuses(initialBotStatuses);
    if (initialConversation.type === "GROUP") void loadMembers(convId);
  }, [convId, initialConversation, initialMembers, initialBotStatuses]);

  useEffect(() => {
    setActiveConversation(convId);
    return () => setActiveConversation(null);
  }, [convId]);

  // 被移出/群解散 → 回列表
  useEffect(() => {
    const h = (e: Event) => {
      if ((e as CustomEvent<string>).detail === convId) router.push("/messages");
    };
    window.addEventListener("im:conversation-removed", h);
    return () => window.removeEventListener("im:conversation-removed", h);
  }, [convId, router]);

  const conv = useConversation(convId) ?? initialConversation;
  // 已失效的 Orca 原生群聊：只保留历史，输入区换成删除入口
  const stale = !!conv.orcaGroup?.stale;
  const liveMembers = useGroupMembers(convId);
  const runBots = useMemo(() => {
    if (!runConfig) return [];
    // 群成员实时变化（机器人被移出）时同步隐藏
    if (conv.type === "GROUP" && liveMembers) return runConfig.bots.filter((b) => liveMembers.some((m) => m.id === b.botUserId));
    return runConfig.bots;
  }, [runConfig, conv.type, liveMembers]);
  // 聊天页修改人设后本地覆盖，再次打开弹窗时显示新值
  const [personaOverrides, setPersonaOverrides] = useState<Record<string, string | null>>({});
  const liveAiBots = useMemo(() => {
    const list = conv.type === "GROUP" && liveMembers ? aiBots.filter((b) => liveMembers.some((m) => m.id === b.botUserId)) : aiBots;
    return list.map((b) => (b.botUserId in personaOverrides ? { ...b, personaPrompt: personaOverrides[b.botUserId] } : b));
  }, [aiBots, conv.type, liveMembers, personaOverrides]);
  const personaBot = conv.type === "DIRECT" ? liveAiBots.find((b) => b.kind === "hermes" && b.canEditPersona) : undefined;
  const [personaOpen, setPersonaOpen] = useState(false);
  // 与内置 AI 助手（非 Hermes）的私聊：顶部「主动推送 / 定时提醒」快捷入口
  const proactiveBot = conv.type === "DIRECT" ? liveAiBots.find((b) => b.kind === "ai") : undefined;
  const [proactiveOpen, setProactiveOpen] = useState(false);
  const [remarkTarget, setRemarkTarget] = useState<RemarkTarget | null>(null);
  const online = useOnline(conv.peerId);
  const activeCallEntry = useConversationActiveCall(convId);
  const { active: myActiveCall } = useCallStore();
  const [panel, setPanel] = useState<RightPanel>(() =>
    initialThreadRootId ? { kind: "thread", rootId: initialThreadRootId } : null,
  );
  const [replyTo, setReplyTo] = useState<MessageDTO | null>(null);
  const [jumpSeq, setJumpSeq] = useState<number | null>(null);
  const [consumedInitial, setConsumedInitial] = useState<number | null>(null);
  const { run } = useAction();

  const focusSeq = jumpSeq ?? (initialFocusSeq != null && initialFocusSeq !== consumedInitial ? initialFocusSeq : null);

  const clearFocusSeq = useCallback(() => {
    setJumpSeq(null);
    if (initialFocusSeq != null) setConsumedInitial(initialFocusSeq);
  }, [initialFocusSeq]);

  const handleOpenThread = useCallback((msg: MessageDTO) => {
    setPanel({ kind: "thread", rootId: msg.id });
  }, []);

  const mobile = useIsMobileLayout();
  const handleSelectSearchHit = useCallback(
    (hit: MessageSearchHit) => {
      if (hit.threadRootId) {
        setPanel({ kind: "thread", rootId: hit.threadRootId });
      } else {
        setJumpSeq(hit.seq);
        // 手机上搜索是全屏层，跳转后关掉它才能看到定位的消息
        if (mobile) setPanel(null);
      }
    },
    [mobile],
  );

  const peerKind = conv.peerIsBot ? (conv.peerBotKind ?? "webhook") : null;
  const subtitle =
    conv.type === "DIRECT"
      ? peerKind
        ? [conv.peerRemark ? conv.name : null, BOT_KIND_TITLE[peerKind], peerTitle && peerTitle !== BOT_KIND_TITLE[peerKind] ? peerTitle : null].filter(Boolean).join(" · ")
        : [conv.peerRemark ? conv.name : null, online ? "在线" : "离线", peerTitle].filter(Boolean).join(" · ")
      : conv.type === "GROUP"
        ? [conv.bizType ? BIZ_META[conv.bizType].groupLabel : null, `${conv.memberCount} 人`].filter(Boolean).join(" · ")
        : "机器人";

  const set = (patch: { pinned?: boolean; muted?: boolean }) =>
    run(() => updateConversationPrefs({ conversationId: convId, ...patch }), { refresh: false });

  const inThisCall = myActiveCall?.call.conversationId === convId;
  useBackHandler(panel !== null, () => setPanel(null));

  const back = () => navigateBack(router);

  return (
    <QuickTaskProvider conv={conv} me={me} memberOptions={memberOptions} orcaEnabled={orcaEnabled}>
    <div className="flex h-app">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 会话头：沿用画布工具栏 + 物理 1px 细底线 */}
        <div className="sticky top-0 z-10 flex h-[54px] shrink-0 items-center gap-3 border-b border-line-chrome oa-toolbar px-5 max-md:h-14 max-md:gap-1.5 max-md:px-1.5">
          <button type="button" onClick={back} className="rounded-md p-1.5 text-ink-2 active:bg-hover md:hidden" aria-label="返回">
            <ChevronLeft className="size-6" />
          </button>
          <span className="max-md:hidden">
            <ConvAvatar conv={conv} size={36} showPresence={!conv.peerIsBot} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <div className="truncate text-[15.5px] font-semibold tracking-[-0.015em] text-ink" data-chat-title title={conv.peerRemark ? `${conv.peerRemark}（${conv.name}）` : undefined}>
                {convTitle(conv)}
              </div>
              {peerKind && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[10.5px] font-medium text-ink-2"
                  data-bot-kind={peerKind}
                >
                  <span
                    className={cn(
                      "size-[7px] rounded-full",
                      peerKind === "hermes" ? "bg-[var(--dot-violet)]" : peerKind === "ai" ? "bg-[var(--dot-blue)]" : "bg-[var(--dot-gray)]",
                    )}
                    aria-hidden
                  />
                  {BOT_KIND_BADGE[peerKind]}
                </span>
              )}
              {conv.bizType && (
                <span className="shrink-0 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[10.5px] font-medium text-ink-2">
                  {BIZ_META[conv.bizType].tag}
                </span>
              )}
              {stale && (
                <Badge className="shrink-0">
                  已失效
                </Badge>
              )}
            </div>
            <ChatHeaderSubtitle conv={conv} fallback={subtitle} />
          </div>
          {conv.bizHref && conv.bizLabel && (
            <Link
              href={conv.bizHref}
              className="oa-btn-keycap inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink-2 hover:text-ink max-md:hidden"
            >
              {conv.bizLabel}
              <ArrowUpRight className="size-3.5" />
            </Link>
          )}
          {conv.type !== "BOT" && !conv.peerIsBot && (
            <>
              <button
                type="button"
                onClick={() => void startOrJoinConversationCall(convId, "audio")}
                className="rounded-md p-2 text-ink-2 hover:bg-hover"
                aria-label="语音通话"
                title={conv.type === "GROUP" ? "发起语音会议" : "语音通话"}
              >
                <Phone className="size-4.5" />
              </button>
              <button
                type="button"
                onClick={() => void startOrJoinConversationCall(convId, "video")}
                className="rounded-md p-2 text-ink-2 hover:bg-hover"
                aria-label="视频通话"
                title={conv.type === "GROUP" ? "发起视频会议" : "视频通话"}
              >
                <Video className="size-4.5" />
              </button>
            </>
          )}
          {personaBot && (
            <button
              type="button"
              onClick={() => setPersonaOpen(true)}
              className={cn("rounded-md p-2", personaBot.personaPrompt ? "text-accent hover:bg-hover" : "text-ink-2 hover:bg-hover")}
              aria-label="设置人设"
              title={personaBot.personaPrompt ? "人设：已设置（点击修改）" : "设置助手人设"}
            >
              <UserCog className="size-4.5" />
            </button>
          )}
          {proactiveBot && (
            <button
              type="button"
              onClick={() => setProactiveOpen(true)}
              className="rounded-md p-2 text-ink-2 hover:bg-hover"
              aria-label="主动推送与定时提醒"
              title="主动推送与定时提醒"
              data-proactive-chat-entry
            >
              <BellRing className="size-4.5" />
            </button>
          )}
          <button
            onClick={() => setPanel((p) => (p?.kind === "search" ? null : { kind: "search" }))}
            className={cn("rounded-md p-2", panel?.kind === "search" ? "bg-active text-accent" : "text-ink-2 hover:bg-hover")}
            aria-label="查找聊天记录"
            title="查找聊天记录"
          >
            <Search className="size-4.5" />
          </button>
          {conv.type === "GROUP" && (
            <button
              onClick={() => setPanel((p) => (p?.kind === "settings" ? null : { kind: "settings" }))}
              className={cn("rounded-md p-2", panel?.kind === "settings" ? "bg-active text-accent" : "text-ink-2 hover:bg-hover")}
              aria-label="群设置"
              title="群设置"
            >
              <Users className="size-4.5" />
            </button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <button className="rounded-md p-2 text-ink-2 hover:bg-hover" aria-label="会话设置">
                <Ellipsis className="size-4.5" />
              </button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem icon={conv.pinned ? <PinOff /> : <Pin />} onSelect={() => set({ pinned: !conv.pinned })}>
                {conv.pinned ? "取消置顶" : "置顶会话"}
              </MenuItem>
              <MenuItem icon={<BellOff />} onSelect={() => set({ muted: !conv.muted })}>
                {conv.muted ? "取消免打扰" : "免打扰"}
              </MenuItem>
              {conv.type === "DIRECT" && conv.peerId && (
                <MenuItem icon={<Tag />} onSelect={() => setRemarkTarget({ id: conv.peerId!, name: conv.name, remark: conv.peerRemark })}>
                  {conv.peerRemark ? "修改备注" : "设置备注"}
                </MenuItem>
              )}
              {personaBot && (
                <MenuItem icon={<UserCog />} onSelect={() => setPersonaOpen(true)}>
                  设置人设
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
        </div>
        {remarkTarget && (
          <RemarkDialog
            open
            onOpenChange={(o) => !o && setRemarkTarget(null)}
            targetId={remarkTarget.id}
            name={remarkTarget.name}
            remark={remarkTarget.remark}
          />
        )}
        {proactiveBot && proactiveOpen && (
          <BotPushDialog name={proactiveBot.name} source={{ runtime: "builtin", agentId: proactiveBot.agentId }} initialTab="tasks" refresh={false} onClose={() => setProactiveOpen(false)} />
        )}
        {personaBot && (
          <HermesPersonaDialog
            open={personaOpen}
            onOpenChange={setPersonaOpen}
            botUserId={personaBot.botUserId}
            name={personaBot.name}
            personaPrompt={personaBot.personaPrompt}
            onSaved={(p) => setPersonaOverrides((prev) => ({ ...prev, [personaBot.botUserId]: p }))}
          />
        )}

        {/* 进行中的通话横幅 */}
        {activeCallEntry && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-tag-green-ink/20 bg-tag-green px-4 py-2 text-xs text-tag-green-ink">
            <div className="flex items-center gap-2">
              <span className="size-[7px] animate-pulse rounded-full bg-dot-teal" />
              <span className="font-medium">
                {activeCallEntry.call.kind === "audio" ? "语音" : "视频"}
                {conv.type === "GROUP" ? "会议" : "通话"}进行中
              </span>
              {activeCallEntry.peerCount != null && activeCallEntry.peerCount > 0 && (
                <span className="text-tag-green-ink">· {activeCallEntry.peerCount} 人在房间</span>
              )}
            </div>
            <button
              type="button"
              onClick={() =>
                inThisCall
                  ? setCallMinimized(false)
                  : void startOrJoinConversationCall(convId, activeCallEntry.call.kind)
              }
              className="rounded-md bg-brand px-3 py-1 text-xs font-medium text-brand-on hover:bg-brand-hover"
            >
              {inThisCall ? "回到通话" : "点击加入"}
            </button>
          </div>
        )}

        <MessageList
          conv={conv}
          me={me}
          onReply={stale ? undefined : setReplyTo}
          onOpenThread={handleOpenThread}
          focusSeq={focusSeq}
          onClearFocusSeq={clearFocusSeq}
        />
        {conv.type === "BOT" ? (
          <div className="shrink-0 border-t border-line oa-context px-4 py-3 text-center text-[13px] text-ink-3">
            机器人会话不支持回复
          </div>
        ) : stale ? (
          <div
            className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t border-line oa-context px-4 py-3 text-[13px] text-ink-3 max-md:pb-[calc(var(--sab)+8px)]"
            data-orca-group-stale
          >
            <span>这个群已从 Orca 移除，只保留历史消息</span>
            <DeleteStaleGroupButton conv={conv} />
          </div>
        ) : (
          <>
          {conv.orcaGroup && (
            <div className="flex shrink-0 items-center gap-1.5 px-4 pb-1.5 pt-1 text-xs text-ink-3" data-orca-group-hint>
              <AtSign className="size-3.5 shrink-0" />
              <span className="truncate">@ 群里的 Bot 发送，消息会进入它在 Orca 群组里的会话；输入 # 任务编号可一并带上任务</span>
            </div>
          )}
          <Composer
            conv={conv}
            me={me}
            replyTo={replyTo}
            onClearReply={() => setReplyTo(null)}
            extraMentionItems={extraMentionItems}
            commands={conv.type === "DIRECT" && liveAiBots.length > 0 ? AI_CHAT_COMMANDS : undefined}
            topBar={
              (runConfig && runBots.length > 0) || liveAiBots.length > 0 ? (
                <>
                  {liveAiBots.length > 0 && <AiChatToolbar key={`ai-${convId}`} conversationId={convId} bots={liveAiBots} />}
                  {liveAiBots.length > 0 && runConfig && runBots.length > 0 && <span className="mx-1 h-4 w-px shrink-0 bg-line" />}
                  {runConfig && runBots.length > 0 && (
                    <WebhookRunConfigBar key={convId} conversationId={convId} bots={runBots} initialOverride={runConfig.override} />
                  )}
                </>
              ) : undefined
            }
          />
          </>
        )}
      </div>

      {panel?.kind === "settings" && conv.type === "GROUP" && (
        <GroupSettings
          conv={conv}
          me={me}
          memberOptions={memberOptions}
          orcaAddableBots={orcaAddableBots}
          onClose={() => setPanel(null)}
          onRemark={setRemarkTarget}
        />
      )}
      {panel?.kind === "search" && (
        <SearchDrawer conv={conv} onSelectHit={handleSelectSearchHit} onClose={() => setPanel(null)} />
      )}
      {panel?.kind === "thread" && (
        <ThreadDrawer conv={conv} me={me} rootId={panel.rootId} onClose={() => setPanel(null)} />
      )}
    </div>
    </QuickTaskProvider>
  );
}

/** 已失效群聊底栏 / 群设置共用的删除按钮：确认文案经 useDeleteStaleGroup 与列表菜单同源 */
function DeleteStaleGroupButton({ conv, className }: { conv: ConversationDTO; className?: string }) {
  const props = useDeleteStaleGroup(conv);
  return <ConfirmButton {...props} size="sm" variant="danger" className={cn("pointer-coarse:min-h-10", className)}>删除此群聊</ConfirmButton>;
}

function ChatHeaderSubtitle({ conv, fallback }: { conv: ConversationDTO; fallback: string }) {
  const remarks = useRemarks();
  const activeBotStatuses = useConversationActiveBotStatuses(conv.id);
  const workingBot = activeBotStatuses.find((s) => s.state === "dispatching" || s.state === "working");
  if (!workingBot) return <div className="truncate text-xs text-ink-3">{fallback}</div>;
  const text =
    conv.type === "GROUP"
      ? `${displayName(remarks, workingBot.botUserId, workingBot.botName)} ${workingBot.statusText}`
      : workingBot.statusText;
  return (
    <div className="flex items-center gap-1.5 truncate text-xs font-medium" data-chat-subtitle-live>
      <span className="size-[7px] shrink-0 animate-pulse rounded-full bg-[var(--glow-1)]" aria-hidden="true" />
      <span className="oa-shimmer-text truncate">{text}</span>
    </div>
  );
}

const ROLE_LABEL: Record<string, string> = { OWNER: "群主", ADMIN: "管理员" };

function GroupSettings({
  conv,
  me,
  memberOptions,
  orcaAddableBots,
  onClose,
  onRemark,
}: {
  conv: ConversationDTO;
  me: Me;
  memberOptions: MemberOption[];
  orcaAddableBots: GroupAddableOrcaBot[];
  onClose: () => void;
  onRemark: (target: RemarkTarget) => void;
}) {
  const router = useRouter();
  const members = useGroupMembers(conv.id);
  const remarks = useRemarks();
  const { run, pending } = useAction();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(conv.name);
  const [adding, setAdding] = useState(false);
  const [addIds, setAddIds] = useState<string[]>([]);
  const [confirmLeave, setConfirmLeave] = useState(false);

  // Orca 原生群聊：名称与成员由 Orca 同步，OA 里只读（不改名、不加减成员、不转让、不退出）
  const readOnly = !!conv.orcaGroup;
  const staleGroup = !!conv.orcaGroup?.stale;
  const myRole = readOnly ? "MEMBER" : (members?.find((m) => m.id === me.id)?.role ?? conv.role);
  const memberIds = useMemo(() => (members ?? []).map((m) => m.id), [members]);
  const [pickingBot, setPickingBot] = useState(false);
  const botCandidates = useMemo(() => {
    const inGroup = new Set(memberIds);
    return orcaAddableBots.filter((b) => !inGroup.has(b.userId));
  }, [orcaAddableBots, memberIds]);
  const addOrcaBot = (bot: GroupAddableOrcaBot) =>
    run(() => addChatMembers({ conversationId: conv.id, memberIds: [bot.userId] }), {
      refresh: false,
      onSuccess: () => setPickingBot(false),
    });

  const submitRename = () => {
    const v = name.trim();
    setRenaming(false);
    if (v && v !== conv.name) run(() => renameGroupChat({ conversationId: conv.id, name: v }), { refresh: false });
  };
  const submitAdd = () => {
    if (!addIds.length) return;
    run(() => addChatMembers({ conversationId: conv.id, memberIds: addIds }), {
      refresh: false,
      onSuccess: () => setAddIds([]),
    });
  };

  return (
    <aside className={cn("oa-drawer-right flex h-full w-[280px] shrink-0 flex-col border-l border-line", MOBILE_DRAWER)}>
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-line oa-context px-4">
        <div className="text-[15px] font-semibold text-ink">群设置</div>
        <button onClick={onClose} className="rounded p-1 text-ink-3 hover:bg-hover hover:text-ink" aria-label="关闭">
          <X className="size-4 max-md:size-5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {/* 群名称 */}
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs font-medium text-ink-3">群名称</span>
          {!renaming && !readOnly && (
            <button onClick={() => { setName(conv.name); setRenaming(true); }} className="rounded p-1 text-ink-3 hover:bg-hover hover:text-ink" aria-label="重命名">
              <Pencil className="size-3.5" />
            </button>
          )}
        </div>
        {renaming ? (
          <div className="mb-4 flex items-center gap-1.5">
            <input
              autoFocus
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submitRename()}
              className="h-8 min-w-0 flex-1 rounded-md border border-line-strong oa-input px-2 text-sm focus:border-ink focus:outline-none"
            />
            <button onClick={submitRename} className="rounded p-1.5 text-ink-2 hover:bg-hover" aria-label="确定">
              <Check className="size-4" />
            </button>
          </div>
        ) : (
          <div className="mb-4 flex items-center gap-2 truncate text-sm text-ink">
            <span className="truncate">{conv.name}</span>
            {staleGroup && <Badge className="shrink-0">已失效</Badge>}
          </div>
        )}

        {/* 成员 */}
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs font-medium text-ink-3">成员（{members?.length ?? 0}）</span>
        </div>
        {adding && (
          <div className="mb-2 rounded-md border border-line oa-context p-2">
            <MemberMultiSelect members={memberOptions} value={addIds} onChange={setAddIds} exclude={memberIds} addLabel="选择成员" />
            <div className="mt-2 flex justify-end gap-1.5">
              <button onClick={() => { setAdding(false); setAddIds([]); }} className="rounded px-2 py-1 text-xs text-ink-2 hover:bg-hover">
                取消
              </button>
              <button onClick={submitAdd} disabled={!addIds.length || pending} className="rounded oa-btn-frosted px-2 py-1 text-xs font-medium disabled:opacity-50">
                添加
              </button>
            </div>
          </div>
        )}
        {readOnly && (
          <p className="mb-2 px-1.5 text-xs leading-5 text-ink-3" data-orca-group-note>
            {staleGroup
              ? "这个群已从 Orca 移除，只保留历史消息。Orca 重新上报这个群时会自动恢复。"
              : "这是从 Orca 同步的原生群组，只有你能看到。名称与成员 Bot 以 Orca 为准。"}
          </p>
        )}
        {!adding && !readOnly && (
          <button
            onClick={() => setAdding(true)}
            className="mb-2 flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-[13px] text-ink-2 hover:bg-hover"
          >
            <UserPlus className="size-4" />
            添加成员
          </button>
        )}
        {!readOnly && orcaAddableBots.length > 0 && (
          <div className="mb-2" data-orca-group-bot-picker>
            <button
              onClick={() => setPickingBot((v) => !v)}
              aria-expanded={pickingBot}
              className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-[13px] text-ink-2 hover:bg-hover"
            >
              <Bot className="size-4" />
              拉入我的 Orca Bot
            </button>
            {pickingBot && (
              <div className="mt-1 rounded-md border border-line oa-context p-1.5">
                <p className="flex items-start gap-1.5 px-1 pb-1.5 text-xs leading-5 text-ink-3">
                  <Lock className="mt-1 size-3 shrink-0" />
                  Bot 进群后只有你和被授权的人能看到它，群里其他人（含群主）看不到。
                </p>
                {botCandidates.length === 0 ? (
                  <div className="px-1 py-1.5 text-xs text-ink-3">你的 Orca Bot 都已在群里</div>
                ) : (
                  botCandidates.map((b) => (
                    <button
                      key={b.botId}
                      onClick={() => addOrcaBot(b)}
                      disabled={pending}
                      data-orca-group-bot-option={b.botId}
                      className="flex w-full items-center gap-2 rounded px-1 py-1.5 text-left text-[13px] text-ink hover:bg-hover disabled:opacity-50"
                    >
                      <Avatar name={b.name} color={b.avatarColor} size={22} />
                      <span className="min-w-0 flex-1 truncate">{b.name}</span>
                      <Plus className="size-3.5 shrink-0 text-ink-3" />
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}
        <div className="flex flex-col">
          {(members ?? []).map((m) => {
            const isMe = m.id === me.id;
            const remark = remarks[m.id] ?? null;
            const memberMenuItems = m.orcaBot
              ? buildOrcaBotMemberMenuItems({
                  canRemove: m.orcaBot.canRemove,
                  onOpenChat: () => router.push(orcaBotChatHref(m.orcaBot!.botId)),
                  onRemoveMember: () => void run(() => removeChatMember({ conversationId: conv.id, userId: m.id }), { refresh: false }),
                })
              : buildGroupMemberMenuItems({
              member: m,
              meId: me.id,
              myRole,
              remark,
              onOpenDirect: () =>
                void run(() => openDirect(m.id), {
                  refresh: false,
                  onSuccess: (d) => router.push(`/messages/${d.conversationId}`),
                }),
              onEditRemark: () => onRemark({ id: m.id, name: m.name, remark }),
              onTransferOwner: () => void run(() => transferChatOwner({ conversationId: conv.id, userId: m.id }), { refresh: false }),
              onRemoveMember: () => void run(() => removeChatMember({ conversationId: conv.id, userId: m.id }), { refresh: false }),
            });
            return (
              <ContextMenuArea
                key={m.id}
                asChild
                options={{ disabled: isMe }}
                getItems={() => memberMenuItems}
              >
                <div className="group/member flex items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-hover" data-group-member={m.id}>
                  <Avatar name={displayName(remarks, m.id, m.name)} color={m.avatarColor} size={28} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink" title={remark ? `${remark}（${m.name}）` : undefined}>
                    {remark ?? m.name}
                    {remark && <span className="text-ink-3">（{m.name}）</span>}
                    {isMe && <span className="text-ink-3">（我）</span>}
                  </span>
                  {m.orcaBot && (
                    <span
                      className="flex shrink-0 items-center gap-1 text-[10px] text-ink-3"
                      title="私有 Orca Bot：只有你和被授权的人能看到"
                      data-orca-group-bot-member={m.orcaBot.botId}
                    >
                      <Lock className="size-3" />
                      仅授权可见
                    </span>
                  )}
                  {ROLE_LABEL[m.role] && (
                    <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] text-ink-2">{ROLE_LABEL[m.role]}</span>
                  )}
                  {!isMe && (
                    <ActionDropdownMenu
                      items={memberMenuItems}
                      align="end"
                      trigger={
                        <button
                          type="button"
                          className="hidden shrink-0 rounded p-1 text-ink-3 hover:bg-active hover:text-ink group-hover/member:block pointer-coarse:block"
                          aria-label="成员操作"
                        >
                          <Ellipsis className="size-3.5" />
                        </button>
                      }
                    />
                  )}
                </div>
              </ContextMenuArea>
            );
          })}
        </div>
      </div>
      {staleGroup ? (
      <div className="shrink-0 border-t border-line p-3 max-md:pb-[calc(var(--sab)+12px)]">
        <DeleteStaleGroupButton conv={conv} className="w-full" />
      </div>
      ) : !readOnly && (
      <div className="shrink-0 border-t border-line p-3">
        <button
          onClick={() => setConfirmLeave(true)}
          className="flex w-full items-center justify-center gap-1.5 rounded-md py-2 text-[13px] text-danger hover:bg-tag-red"
        >
          <DoorOpen className="size-4" />
          退出群聊
        </button>
      </div>
      )}
      <Dialog open={confirmLeave} onOpenChange={setConfirmLeave}>
        <DialogContent
          title="退出群聊"
          description={`确定退出「${conv.name}」吗？`}
          footer={
            <>
              <button onClick={() => setConfirmLeave(false)} className="h-8 rounded-md px-3 text-[13px] text-ink-2 hover:bg-hover">
                取消
              </button>
              <button
                onClick={() =>
                  run(() => leaveChat(conv.id), {
                    refresh: false,
                    onSuccess: () => router.push("/messages"),
                  })
                }
                disabled={pending}
                className="h-8 rounded-md bg-danger px-3 text-[13px] font-medium text-white disabled:opacity-50"
              >
                退出群聊
              </button>
            </>
          }
        />
      </Dialog>
    </aside>
  );
}
