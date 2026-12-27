"use client";

import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Bell,
  BellOff,
  BellRing,
  ClipboardCheck,
  Ellipsis,
  FileText,
  FolderKanban,
  MessageCirclePlus,
  Plus,
  Search,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Avatar, resolveMorandiColor } from "@/components/ui/avatar";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { ActionDropdownMenu, toSheetActions } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { MemberMultiSelect, MemberSelect } from "@/components/oa/member-picker";
import type { MemberOption } from "@/lib/oa/types";
import type { BotKey } from "@/lib/im/bots";
import { BIZ_META } from "@/lib/im/biz-meta";
import { getDesktopNotifyState, subscribeDesktopNotify, toggleDesktopNotify } from "@/lib/im/desktop-notify";
import type { ConversationDTO } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { markdownPreview } from "@/lib/ai/shared";
import { useAction } from "@/components/ui/use-action";
import { createGroupChat, leaveChat, openDirect, updateConversationPrefs } from "@/app/(app)/messages/actions";
import { clearAiContextAction } from "@/app/(app)/messages/ai-actions";
import {
  applyConvPrefsLocal,
  convTitle,
  displayName,
  markRead,
  markUnread,
  useConversationActiveBotStatuses,
  useConversations,
  useOnline,
  useRemarks,
} from "./store";
import { convTime } from "./time";
import { cardPreview } from "./list-model";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useLongPress } from "@/components/mobile/use-long-press";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { RemarkDialog } from "./remark-dialog";
import { buildConversationMenuItems } from "./im-menu-items";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/common";
import { useDeleteStaleGroup } from "./use-delete-stale-group";

const BOT_ICONS: Record<BotKey, ReactNode> = {
  approval: <ClipboardCheck className="size-4 text-white" />,
  project: <FolderKanban className="size-4 text-white" />,
  docs: <FileText className="size-4 text-white" />,
  system: <Bell className="size-4 text-white" />,
};

/** 会话头像：单聊圆形头像 + 在线点；群聊/机器人为彩色圆角块 */
export function ConvAvatar({ conv, size = 36, showPresence }: { conv: ConversationDTO; size?: number; showPresence?: boolean }) {
  const online = useOnline(conv.peerId);
  if (conv.type === "DIRECT") {
    return (
      <span className="relative shrink-0">
        <Avatar name={convTitle(conv)} color={conv.avatarColor} size={size} />
        {showPresence && online && (
          <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-panel-soft bg-[var(--dot-teal)]" />
        )}
      </span>
    );
  }
  const radius = "rounded-[8px]";
  const bg = resolveMorandiColor(conv.avatarColor, conv.name);
  if (conv.type === "BOT") {
    const key = (conv.botKey ?? "system") as BotKey;
    return (
      <span
        className={cn("flex shrink-0 items-center justify-center text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]", radius)}
        style={{ width: size, height: size, backgroundColor: bg }}
      >
        {BOT_ICONS[key] ?? BOT_ICONS.system}
      </span>
    );
  }
  return (
    <span
      className={cn("flex shrink-0 select-none items-center justify-center font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]", radius)}
      style={{ width: size, height: size, backgroundColor: bg, fontSize: size * 0.4 }}
    >
      {(conv.name ?? "群").trim().charAt(0)}
    </span>
  );
}

function previewText(conv: ConversationDTO, remarks: Readonly<Record<string, string>>): string {
  // Orca Bot 单聊：预览取自最近会话动态
  if (conv.orca) return conv.orca.preview ?? "暂无动态";
  const lm = conv.lastMessage;
  if (!lm) return "暂无消息";
  const senderName = lm.senderName ? displayName(remarks, lm.senderId, lm.senderName) : null;
  if (lm.recalled) return `${senderName ?? ""} 撤回了一条消息`;
  let body: string;
  if (lm.type === "CARD") body = cardPreview(lm.text);
  else if (lm.type === "IMAGE") body = "[图片]";
  // 文本消息都按 Markdown 渲染，预览同样去掉标记
  else if (lm.type === "TEXT") body = markdownPreview(lm.text);
  else body = lm.text.replace(/\n/g, " ");
  if (conv.type === "GROUP" && senderName && lm.type !== "SYSTEM") return `${senderName}：${body}`;
  return body;
}

function useConvPrefs(conv: ConversationDTO) {
  const { run } = useAction();
  return (patch: { pinned?: boolean; muted?: boolean; hidden?: boolean }) =>
    run(() => updateConversationPrefs({ conversationId: conv.id, ...patch }), {
      refresh: false,
      onSuccess: () => applyConvPrefsLocal(conv.id, patch),
    });
}

export function ConversationList() {
  const { list, loaded } = useConversations();
  const pathname = usePathname();
  const [q, setQ] = useState("");
  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return list;
    // 单聊同时按备注与原名匹配
    return list.filter((c) => c.name.toLowerCase().includes(k) || convTitle(c).toLowerCase().includes(k));
  }, [list, q]);

  return (
    <div className="flex flex-col gap-1 pt-1">
      <div className="relative px-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索会话"
          className="h-[34px] w-full rounded-[8px] border border-line-strong bg-canvas pl-8 pr-2.5 text-[13.5px] text-ink placeholder:text-ink-4 transition-[border-color,box-shadow] duration-fast focus:border-ink focus:outline-none focus:ring-[3px] focus:ring-ink/8 max-md:h-9 max-md:border-transparent max-md:bg-sidebar max-md:text-[15px]"
        />
      </div>
      {loaded && !list.length && <div className="px-2 py-10 text-center text-[13px] text-ink-3">暂无会话</div>}
      {filtered.map((conv) => (
        <ConvRow key={conv.id} conv={conv} active={pathname === `/messages/${conv.id}`} />
      ))}
      {loaded && q && !filtered.length && <div className="px-2 py-6 text-center text-[13px] text-ink-3">没有匹配的会话</div>}
    </div>
  );
}

function ConvRow({ conv, active }: { conv: ConversationDTO; active: boolean }) {
  const router = useRouter();
  const studio = useAiStudio();
  const { run, pending } = useAction();
  const setPrefs = useConvPrefs(conv);
  const remarks = useRemarks();
  const activeBotStatuses = useConversationActiveBotStatuses(conv.id);
  const workingBot = activeBotStatuses.find((s) => s.state === "dispatching" || s.state === "working");
  const failedBot = !workingBot ? activeBotStatuses.find((s) => s.state === "failed") : undefined;
  const [menuOpen, setMenuOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [remarkOpen, setRemarkOpen] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState(false);
  const deleteStaleGroup = useDeleteStaleGroup(conv);
  const longPress = useLongPress(() => setSheetOpen(true));

  const buildMenu = () =>
    buildConversationMenuItems({
      conv,
      canUseAi: Boolean(studio?.enabled),
      onTogglePin: () => void setPrefs({ pinned: !conv.pinned }),
      onToggleMute: () => void setPrefs({ muted: !conv.muted }),
      onMarkRead: () => void markRead(conv.id, conv.lastSeq),
      onMarkUnread: () => void markUnread(conv.id),
      onEditRemark: conv.type === "DIRECT" && conv.peerId ? () => setRemarkOpen(true) : undefined,
      onClearAiContext:
        conv.type === "DIRECT" && conv.peerIsBot && conv.peerId && (conv.peerBotKind === "ai" || conv.peerBotKind === "hermes")
          ? () =>
              void run(() => clearAiContextAction({ conversationId: conv.id, botUserId: conv.peerId! }), {
                refresh: false,
                success: "已开启新会话，AI 上下文已清空",
              })
          : undefined,
      onHide: () => {
        void setPrefs({ hidden: true });
        if (active) router.push("/messages");
      },
      // Orca 原生群聊的成员由 Orca 同步，不能在 OA 里退出（可以隐藏）
      onLeaveGroup: conv.type === "GROUP" && !conv.orcaGroup ? () => setConfirmLeave(true) : undefined,
      // 只有已失效的 Orca 原生群聊能手动删除；删除走二次确认对话框
      onDeleteGroup: conv.orcaGroup?.stale ? () => setConfirmDeleteGroup(true) : undefined,
    });

  const sheetData = sheetOpen ? toSheetActions(buildMenu(), () => setSheetOpen(false)) : null;

  return (
    <ContextMenuArea asChild getItems={buildMenu}>
      <div className="group/row relative" data-conv-row={conv.id}>
        <Link
          href={`/messages/${conv.id}`}
          {...longPress}
          className={cn(
            "oa-row-hover flex items-start gap-2.5 rounded-[9px] border px-2.5 py-2.5 max-md:py-2.5 pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
            active
              ? "border-line bg-canvas shadow-[var(--keycap-rim),var(--keycap-shadow)]"
              : "border-transparent",
            conv.pinned && !active && "bg-hover/70",
          )}
        >
          <ConvAvatar conv={conv} showPresence />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[14px] font-medium text-ink max-md:text-[15px]" title={conv.peerRemark ? `${conv.peerRemark}（${conv.name}）` : undefined}>
                  {convTitle(conv)}
                </span>
                {conv.bizType && (
                  <span className="shrink-0 rounded-[4px] border border-line bg-panel-soft px-1 py-px text-[10px] font-medium text-ink-3">
                    {BIZ_META[conv.bizType].tag}
                  </span>
                )}
                {(conv.orca || conv.orcaGroup) && (
                  <span className="shrink-0 rounded-[4px] border border-line bg-panel-soft px-1 py-px text-[10px] font-medium text-ink-3" data-conv-orca-tag>
                    {conv.orcaGroup ? "Orca 群组" : "Orca"}
                  </span>
                )}
                {conv.orca && conv.orca.pendingDecisionCount > 0 && (
                  <span
                    className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--dot-amber)]"
                    aria-label={`${conv.orca.pendingDecisionCount} 个待拍板`}
                    data-conv-orca-pending
                  />
                )}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">{convTime(conv.lastMessageAt)}</span>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5">
              {conv.orcaGroup?.stale && (
                <span className="shrink-0" data-conv-orca-stale>
                  <Badge>已失效</Badge>
                </span>
              )}
              {workingBot ? (
                <span
                  data-conv-bot-status="working"
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-[12.5px] font-medium max-md:text-[13px]"
                >
                  <span className="size-[7px] shrink-0 animate-pulse rounded-full bg-[var(--glow-1)]" aria-hidden="true" />
                  <span className="oa-shimmer-text truncate">
                    [{conv.type === "GROUP" ? `${displayName(remarks, workingBot.botUserId, workingBot.botName)} ` : ""}{workingBot.statusText}]
                  </span>
                </span>
              ) : failedBot ? (
                <span
                  data-conv-bot-status="failed"
                  className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--dot-amber)] max-md:text-[13px]"
                >
                  [{conv.type === "GROUP" ? `${displayName(remarks, failedBot.botUserId, failedBot.botName)} ` : ""}投递失败]
                </span>
              ) : (
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-3 max-md:text-[13px]">{previewText(conv, remarks)}</span>
              )}
              {conv.muted && <BellOff className="size-3 shrink-0 text-ink-4" />}
              {conv.unread > 0 && (
                <span
                  data-conv-unread={conv.unread}
                  className={cn(
                    "flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 font-mono text-[10.5px] font-semibold leading-none tabular-nums text-white",
                    conv.muted ? "bg-ink-4" : "oa-obsidian-badge",
                  )}
                >
                  {conv.unread > 99 ? "99+" : conv.unread}
                </span>
              )}
            </span>
          </span>
        </Link>

        <ActionDropdownMenu
          items={buildMenu}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          align="end"
          trigger={
            <button
              type="button"
              className={cn(
                "absolute right-1.5 top-1.5 hidden rounded p-0.5 text-ink-3 hover:bg-active hover:text-ink group-hover/row:block",
                menuOpen && "block bg-active text-ink",
              )}
              aria-label="会话操作"
              onClick={(e) => e.preventDefault()}
            >
              <Ellipsis className="size-4" />
            </button>
          }
        />

        <ActionSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title={`会话操作：${convTitle(conv)}`}
          header={<div className="truncate text-center text-[13px] text-ink-3">{convTitle(conv)}</div>}
          actions={sheetData?.actions ?? []}
        />

        {conv.type === "DIRECT" && conv.peerId && (
          <RemarkDialog
            open={remarkOpen}
            onOpenChange={setRemarkOpen}
            targetId={conv.peerId}
            name={conv.name}
            remark={conv.peerRemark}
          />
        )}

        {conv.orcaGroup?.stale && (
          <ConfirmDialog {...deleteStaleGroup} open={confirmDeleteGroup} onOpenChange={setConfirmDeleteGroup} />
        )}

        {conv.type === "GROUP" && (
          <Dialog open={confirmLeave} onOpenChange={setConfirmLeave}>
            <DialogContent
              title="退出群聊"
              description={`确定退出「${conv.name}」吗？`}
              footer={
                <>
                  <button type="button" onClick={() => setConfirmLeave(false)} className="h-8 rounded-md px-3 text-[13px] text-ink-2 hover:bg-hover">
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void run(() => leaveChat(conv.id), {
                        refresh: false,
                        onSuccess: () => {
                          setConfirmLeave(false);
                          applyConvPrefsLocal(conv.id, { hidden: true });
                          if (active) router.push("/messages");
                        },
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
        )}
      </div>
    </ContextMenuArea>
  );
}

function DesktopNotifyButton() {
  const status = useSyncExternalStore(subscribeDesktopNotify, getDesktopNotifyState, () => "unsupported" as const);
  if (status === "unsupported") return null;

  const onClick = async () => {
    const next = await toggleDesktopNotify();
    if (next === "on") toast.success("已开启浏览器桌面通知");
    else if (next === "off") toast.info("已关闭浏览器桌面通知");
    else if (next === "denied") toast.error("浏览器已禁止通知权限，请在地址栏设置中开启");
  };

  const title =
    status === "on"
      ? "桌面通知已开启（点击关闭）"
      : status === "denied"
        ? "浏览器通知权限已被禁用"
        : "开启浏览器桌面通知";

  return (
    <button
      type="button"
      onClick={() => void onClick()}
      className={cn("rounded-md p-1 transition-colors duration-instant", status === "on" ? "text-accent hover:bg-hover" : "text-ink-3 hover:bg-hover hover:text-ink-2")}
      aria-label={title}
      title={title}
    >
      {status === "on" ? (
        <BellRing className="size-4" />
      ) : status === "denied" ? (
        <BellOff className="size-4" />
      ) : (
        <Bell className="size-4" />
      )}
    </button>
  );
}

/** 面板头部操作：桌面通知开关 + 发起会话菜单 */
export function NewChatMenu({ members, meId }: { members: MemberOption[]; meId: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [dialog, setDialog] = useState<"direct" | "group" | null>(null);
  const [directId, setDirectId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const others = useMemo(() => members.filter((m) => m.id !== meId), [members, meId]);

  const close = () => {
    setDialog(null);
    setDirectId(null);
    setGroupName("");
    setGroupIds([]);
  };
  const submitDirect = () =>
    directId &&
    run(() => openDirect(directId), {
      refresh: false,
      onSuccess: (d) => {
        close();
        router.push(`/messages/${d.conversationId}`);
      },
    });
  const submitGroup = () =>
    groupIds.length > 0 &&
    run(() => createGroupChat({ name: groupName || undefined, memberIds: groupIds }), {
      refresh: false,
      onSuccess: (d) => {
        close();
        router.push(`/messages/${d.conversationId}`);
      },
    });

  const btnCls =
    "h-8 rounded-md bg-accent px-3 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50";

  return (
    <>
      <div className="flex items-center gap-0.5">
        <DesktopNotifyButton />
        <Menu>
          <MenuTrigger asChild>
            <button className="rounded-md p-1 text-ink-2 hover:bg-hover" aria-label="发起会话" title="发起会话">
              <Plus className="size-4" />
            </button>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem icon={<MessageCirclePlus />} onSelect={() => setDialog("direct")}>
              发起单聊
            </MenuItem>
            <MenuItem icon={<Users />} onSelect={() => setDialog("group")}>
              发起群聊
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>

      <Dialog open={dialog === "direct"} onOpenChange={(o) => !o && close()}>
        <DialogContent
          title="发起单聊"
          footer={
            <button onClick={submitDirect} disabled={!directId || pending} className={btnCls}>
              开始聊天
            </button>
          }
        >
          <MemberSelect members={others} value={directId} onChange={setDirectId} placeholder="选择成员" />
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "group"} onOpenChange={(o) => !o && close()}>
        <DialogContent
          title="发起群聊"
          footer={
            <button onClick={submitGroup} disabled={!groupIds.length || pending} className={btnCls}>
              创建群聊
            </button>
          }
        >
          <div className="flex flex-col gap-3">
            <div>
              <div className="mb-1 text-[13px] text-ink-2">群名称（可选）</div>
              <input
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                maxLength={40}
                placeholder="未命名时按成员自动生成"
                className="h-8 w-full rounded-md border border-line-strong px-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
              />
            </div>
            <div>
              <div className="mb-1 text-[13px] text-ink-2">选择成员</div>
              <MemberMultiSelect members={others} value={groupIds} onChange={setGroupIds} addLabel="添加成员" />
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
