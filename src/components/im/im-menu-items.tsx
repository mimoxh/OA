"use client";

import {
  ArrowUpRight,
  BellOff,
  CheckCheck,
  ClipboardCheck,
  Code2,
  Copy,
  DoorOpen,
  Download,
  Eye,
  FileText,
  Link2,
  ListTodo,
  Mail,
  MailOpen,
  MessageCircle,
  MessageSquareX,
  MessageSquarePlus,
  MessageSquareReply,
  MessageSquareText,
  Pencil,
  Pin,
  PinOff,
  SmilePlus,
  Sparkles,
  Square,
  Tag,
  Trash2,
  Undo2,
  UserMinus,
  UserRound,
} from "lucide-react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { aiReplyAttrs } from "@/lib/ai/shared";
import type { ConversationDTO, MessageDTO } from "@/lib/im/types";

export const IM_MESSAGE_RECALL_MS = 2 * 60 * 1000;
export const IM_MESSAGE_EDIT_MS = 24 * 60 * 60 * 1000;
export const IM_QUICK_EMOJIS = ["👍", "❤️", "😂", "🎉", "👌", "👀"] as const;

export interface ConversationMenuParams {
  conv: ConversationDTO;
  canUseAi?: boolean;
  onTogglePin: () => void;
  onToggleMute: () => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  onEditRemark?: () => void;
  onClearAiContext?: () => void;
  onHide: () => void;
  onLeaveGroup?: () => void;
  onDeleteGroup?: () => void;
}

/** 构造 IM 会话列表项的统一菜单（桌面右键 + 行尾 ⋯ + 手机长按 ActionSheet 三端同源） */
export function buildConversationMenuItems({
  conv,
  canUseAi = false,
  onTogglePin,
  onToggleMute,
  onMarkRead,
  onMarkUnread,
  onEditRemark,
  onClearAiContext,
  onHide,
  onLeaveGroup,
  onDeleteGroup,
}: ConversationMenuParams): ActionMenuItem[] {
  const isBotSystem = conv.type === "BOT";
  const isDirect = conv.type === "DIRECT";
  const isGroup = conv.type === "GROUP";
  const isAiDirect = isDirect && conv.peerIsBot && (conv.peerBotKind === "ai" || conv.peerBotKind === "hermes") && !!conv.peerId;

  return [
    {
      key: "pin",
      label: conv.pinned ? "取消置顶" : "置顶会话",
      icon: conv.pinned ? <PinOff /> : <Pin />,
      onSelect: onTogglePin,
    },
    {
      key: "mute",
      label: conv.muted ? "取消免打扰" : "免打扰",
      icon: <BellOff />,
      onSelect: onToggleMute,
    },
    {
      key: "mark-read",
      label: "标记为已读",
      icon: <MailOpen />,
      hidden: conv.unread <= 0,
      onSelect: onMarkRead,
    },
    {
      key: "mark-unread",
      label: "标记为未读",
      icon: <Mail />,
      hidden: conv.unread > 0 || conv.lastSeq <= 0,
      onSelect: onMarkUnread,
    },
    { kind: "separator", key: "sep-middle" },
    {
      key: "remark",
      label: conv.peerRemark ? "修改备注" : "设置备注",
      icon: <Tag />,
      hidden: !isDirect || !conv.peerId || !onEditRemark,
      onSelect: onEditRemark,
    },
    {
      key: "open-biz",
      label: conv.bizLabel ? `打开${conv.bizLabel}` : "打开关联业务页",
      icon: <ArrowUpRight />,
      hidden: isBotSystem || !conv.bizHref,
      href: conv.bizHref ?? undefined,
    },
    {
      key: "clear-ai-context",
      label: "清空 AI 上下文",
      icon: <MessageSquarePlus />,
      hidden: !isAiDirect || !canUseAi || !onClearAiContext,
      onSelect: onClearAiContext,
    },
    { kind: "separator", key: "sep-danger" },
    {
      key: "hide",
      label: "从列表移除",
      icon: <Trash2 />,
      onSelect: onHide,
    },
    {
      key: "leave-group",
      label: "退出群聊",
      icon: <DoorOpen />,
      danger: true,
      hidden: !isGroup || !onLeaveGroup,
      onSelect: onLeaveGroup,
    },
    {
      key: "delete-group",
      label: "删除此群聊",
      icon: <MessageSquareX />,
      danger: true,
      hidden: !onDeleteGroup,
      onSelect: onDeleteGroup,
    },
  ];
}

export interface MessageMenuParams {
  msg: MessageDTO;
  conv: ConversationDTO;
  meId: string;
  inThread?: boolean;
  canReply?: boolean;
  canOpenThread?: boolean;
  showGroupReceipt?: boolean;
  studioEnabled?: boolean;
  selectionText?: string;
  codeBlockText?: string | null;
  canPreviewFile?: boolean;
  now?: number;
  onReact: (emoji: string) => void;
  onOpenMoreEmojis?: () => void;
  onReply?: () => void;
  onOpenThread?: () => void;
  onCopySelection?: (text: string) => void;
  onCopyFull?: () => void;
  onCopyCode?: (code: string) => void;
  onCopyLink?: () => void;
  onPreviewAttachment?: () => void;
  onDownloadAttachment?: () => void;
  onOpenGroupReceipt?: () => void;
  onStopAi?: () => void;
  onSendToStudio?: (prompt: string) => void;
  /** 直接把消息转为任务（打开转任务对话框）；不传时不显示该项 */
  onConvertToTask?: () => void;
  onEdit?: () => void;
  onRecall?: () => void;
}

/** 构造 IM 消息气泡的统一菜单（桌面右键 + 悬浮 ⋯ + 手机长按 ActionSheet 三端同源） */
export function buildMessageMenuItems({
  msg,
  conv,
  meId,
  inThread = false,
  canReply = false,
  canOpenThread = false,
  showGroupReceipt = false,
  studioEnabled = false,
  selectionText = "",
  codeBlockText = null,
  canPreviewFile = false,
  now,
  onReact,
  onOpenMoreEmojis,
  onReply,
  onOpenThread,
  onCopySelection,
  onCopyFull,
  onCopyCode,
  onCopyLink,
  onPreviewAttachment,
  onDownloadAttachment,
  onOpenGroupReceipt,
  onStopAi,
  onSendToStudio,
  onConvertToTask,
  onEdit,
  onRecall,
}: MessageMenuParams): ActionMenuItem[] {
  if (msg.type === "SYSTEM" || msg.recalled) return [];

  const mine = msg.sender?.id === meId;
  const isImage = msg.type === "IMAGE";
  const isFile = msg.type === "FILE";
  const aiAttrs = aiReplyAttrs(msg.content);
  const isAiStreaming = Boolean(aiAttrs?.pending);
  const hasText = !isImage && !isFile && msg.text.trim().length > 0;
  const trimmedSelection = selectionText.trim();
  const hasSelection = trimmedSelection.length > 0;
  const trimmedCode = codeBlockText && codeBlockText.trim().length > 0 ? codeBlockText : null;

  const currentMs = now ?? Date.now();
  const createdMs = new Date(msg.createdAt).getTime();
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, currentMs - createdMs) : 0;

  const canEdit = mine && msg.type === "TEXT";
  const canRecall = mine && (msg.type === "TEXT" || isImage || isFile);
  const editExpired = ageMs >= IM_MESSAGE_EDIT_MS;
  const recallExpired = ageMs >= IM_MESSAGE_RECALL_MS;

  const allowReply = !inThread && canReply && !!onReply;
  const allowThread = !inThread && conv.type !== "BOT" && canOpenThread && !!onOpenThread;
  const quoteSource = hasSelection ? trimmedSelection : msg.text.trim();
  const allowStudio = Boolean(studioEnabled && hasText && !isAiStreaming && onSendToStudio);

  const reactionBar: ActionMenuItem = {
    kind: "custom",
    key: "quick-reactions",
    sheetHeader: true,
    render: (close) => (
      <div className="flex items-center justify-between gap-0.5 px-1 py-0.5 max-md:px-0 max-md:py-0" data-quick-reaction-bar>
        {IM_QUICK_EMOJIS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            onClick={() => {
              close();
              onReact(emoji);
            }}
            className="flex size-7 items-center justify-center rounded-md text-base transition-transform hover:scale-110 hover:bg-hover max-md:size-10 max-md:rounded-full max-md:text-2xl max-md:active:bg-hover"
            aria-label={`回应 ${emoji}`}
          >
            {emoji}
          </button>
        ))}
        {onOpenMoreEmojis && (
          <button
            type="button"
            onClick={() => {
              close();
              onOpenMoreEmojis();
            }}
            className="flex size-7 items-center justify-center rounded-md text-ink-2 hover:bg-hover hover:text-ink max-md:size-10 max-md:rounded-full max-md:active:bg-hover"
            title="更多表情"
            aria-label="更多表情"
          >
            <SmilePlus className="size-4 max-md:size-5" />
          </button>
        )}
      </div>
    ),
  };

  const copyItems: ActionMenuItem[] = [
    {
      key: "copy-selection",
      label: "复制选中文字",
      shortcut: "⌘C",
      icon: <Copy />,
      hidden: !hasSelection,
      sheetVisible: false,
      onSelect: () => onCopySelection?.(trimmedSelection),
    },
    {
      key: "copy-full",
      label: "复制消息全文",
      icon: hasSelection ? <FileText /> : <Copy />,
      hidden: !hasText,
      onSelect: onCopyFull,
    },
    {
      key: "copy-code",
      label: "复制代码块",
      icon: <Code2 />,
      hidden: !trimmedCode,
      sheetVisible: false,
      onSelect: () => {
        if (trimmedCode) onCopyCode?.(trimmedCode);
      },
    },
    {
      key: "copy-link",
      label: "复制消息链接",
      icon: <Link2 />,
      hidden: !onCopyLink,
      onSelect: onCopyLink,
    },
  ];

  const replyThreadItems: ActionMenuItem[] = [
    {
      key: "reply",
      label: "引用回复",
      icon: <MessageSquareReply />,
      hidden: !allowReply,
      onSelect: onReply,
    },
    {
      key: "thread",
      label: msg.threadCount > 0 ? "查看话题" : "话题回复",
      icon: <MessageSquareText />,
      hidden: !allowThread,
      onSelect: onOpenThread,
    },
  ];

  const attachmentItems: ActionMenuItem[] = [
    {
      key: "preview-image",
      label: "查看原图",
      icon: <Eye />,
      hidden: !isImage || !onPreviewAttachment,
      onSelect: onPreviewAttachment,
    },
    {
      key: "download-image",
      label: "下载原图",
      icon: <Download />,
      hidden: !isImage || !onDownloadAttachment,
      onSelect: onDownloadAttachment,
    },
    {
      key: "preview-file",
      label: "预览文件",
      icon: <Eye />,
      hidden: !isFile || !canPreviewFile || !onPreviewAttachment,
      onSelect: onPreviewAttachment,
    },
    {
      key: "download-file",
      label: "下载附件",
      icon: <Download />,
      hidden: !isFile || !onDownloadAttachment,
      onSelect: onDownloadAttachment,
    },
  ];

  const extraItems: ActionMenuItem[] = [
    {
      key: "group-receipt",
      label: "查看群已读详情",
      icon: <CheckCheck />,
      hidden: !showGroupReceipt || !onOpenGroupReceipt,
      onSelect: onOpenGroupReceipt,
    },
    {
      key: "stop-ai",
      label: "停止 AI 生成",
      icon: <Square />,
      danger: true,
      hidden: !isAiStreaming || !onStopAi,
      onSelect: onStopAi,
    },
    {
      key: "ai-studio",
      label: "交给 AI Studio 处理",
      icon: <Sparkles />,
      hidden: !allowStudio,
      onSelect: () => onSendToStudio?.(`请帮我处理这条聊天消息：\n\n${quoteSource}`),
    },
    {
      key: "ai-to-task",
      label: "让 AI 整理为任务",
      icon: <ListTodo />,
      hidden: !allowStudio,
      sheetVisible: false,
      onSelect: () => onSendToStudio?.(`请把这条聊天消息整理并创建一个待办任务：\n\n${quoteSource}`),
    },
  ];

  // 直接「转为任务」（不经 AI）：文本 / 图片 / 文件消息，单聊、群聊与话题内都可用，桌面右键 / ⋯ 与手机长按同源
  const allowConvert = Boolean(onConvertToTask) && !isAiStreaming && (msg.type === "TEXT" || isImage || isFile);
  const taskItems: ActionMenuItem[] = [
    {
      key: "convert-to-task",
      label: "转为任务",
      icon: <ClipboardCheck />,
      hidden: !allowConvert,
      onSelect: onConvertToTask,
    },
  ];

  const ownerItems: ActionMenuItem[] = [
    {
      key: "edit",
      label: editExpired ? "编辑消息（已超 24 小时）" : "编辑消息",
      icon: <Pencil />,
      hidden: !canEdit || !onEdit,
      disabled: editExpired,
      onSelect: onEdit,
    },
    {
      key: "recall",
      label: recallExpired ? "撤回消息（已超 2 分钟）" : "撤回消息",
      icon: <Undo2 />,
      danger: true,
      hidden: !canRecall || !onRecall,
      disabled: recallExpired,
      onSelect: onRecall,
    },
  ];

  // 有框选文本时把「复制选中文字」置顶为首项，次项「复制消息全文」
  if (hasSelection) {
    return [
      reactionBar,
      { kind: "separator", key: "sep-top" },
      ...copyItems,
      { kind: "separator", key: "sep-reply" },
      ...replyThreadItems,
      { kind: "separator", key: "sep-att" },
      ...attachmentItems,
      { kind: "separator", key: "sep-extra" },
      ...taskItems,
      ...extraItems,
      { kind: "separator", key: "sep-owner" },
      ...ownerItems,
    ];
  }

  return [
    reactionBar,
    { kind: "separator", key: "sep-top" },
    ...replyThreadItems,
    { kind: "separator", key: "sep-copy" },
    ...copyItems,
    { kind: "separator", key: "sep-att" },
    ...attachmentItems,
    { kind: "separator", key: "sep-extra" },
    ...taskItems,
    ...extraItems,
    { kind: "separator", key: "sep-owner" },
    ...ownerItems,
  ];
}

export interface GroupMemberMenuParams {
  member: { id: string; name: string; role: string };
  meId: string;
  myRole: string;
  remark: string | null;
  onOpenDirect: () => void;
  onEditRemark: () => void;
  onTransferOwner: () => void;
  onRemoveMember: () => void;
}

/**
 * 群里私有 Orca Bot 成员行的菜单：只有能看到它的人（所有者 + 被授权人）才会渲染这一行；
 * 移出只看 Bot 的 use 能力（服务端 removeGroupMember 再校验），群主/管理员身份不带来任何权限。
 */
export function buildOrcaBotMemberMenuItems({
  canRemove,
  onOpenChat,
  onRemoveMember,
}: {
  canRemove: boolean;
  onOpenChat: () => void;
  onRemoveMember: () => void;
}): ActionMenuItem[] {
  return [
    { key: "open-orca-chat", label: "打开 Bot 会话", icon: <MessageCircle />, onSelect: onOpenChat },
    { kind: "separator", key: "sep-manage", hidden: !canRemove },
    { key: "remove-member", label: "移出群聊", icon: <UserMinus />, danger: true, hidden: !canRemove, onSelect: onRemoveMember },
  ];
}

/** 构造群设置成员行的统一菜单（桌面右键 + 行尾 ⋯ 同源） */
export function buildGroupMemberMenuItems({
  member,
  meId,
  myRole,
  remark,
  onOpenDirect,
  onEditRemark,
  onTransferOwner,
  onRemoveMember,
}: GroupMemberMenuParams): ActionMenuItem[] {
  if (member.id === meId) return [];
  const canManage = myRole === "OWNER" || myRole === "ADMIN";
  const removable = canManage && member.role !== "OWNER";

  return [
    {
      key: "open-direct",
      label: "发起单聊",
      icon: <MessageCircle />,
      onSelect: onOpenDirect,
    },
    {
      key: "remark",
      label: remark ? "修改备注" : "设置备注",
      icon: <Tag />,
      onSelect: onEditRemark,
    },
    { kind: "separator", key: "sep-manage" },
    {
      key: "transfer-owner",
      label: "转让群主",
      icon: <UserRound />,
      hidden: !(removable && myRole === "OWNER"),
      onSelect: onTransferOwner,
    },
    {
      key: "remove-member",
      label: "移出群聊",
      icon: <UserMinus />,
      danger: true,
      hidden: !removable,
      onSelect: onRemoveMember,
    },
  ];
}
