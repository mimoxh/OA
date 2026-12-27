import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import {
  buildConversationMenuItems,
  buildGroupMemberMenuItems,
  buildMessageMenuItems,
  IM_MESSAGE_EDIT_MS,
  IM_MESSAGE_RECALL_MS,
} from "@/components/im/im-menu-items";
import { buildAiReplyDoc } from "@/lib/ai/shared";
import type { ConversationDTO, MessageDTO } from "@/lib/im/types";

const noop = () => {};

function mkConv(overrides: Partial<ConversationDTO> = {}): ConversationDTO {
  return {
    id: "conv-1",
    type: "DIRECT",
    name: "李娜",
    peerRemark: null,
    avatarColor: "#2383e2",
    botKey: null,
    bizType: null,
    bizId: null,
    bizHref: null,
    bizLabel: null,
    peerId: "u-peer",
    peerLastReadSeq: 0,
    peerIsBot: false,
    peerBotKind: null,
    memberCount: 2,
    role: "MEMBER",
    lastSeq: 5,
    lastReadSeq: 5,
    unread: 0,
    pinned: false,
    muted: false,
    lastMessage: null,
    lastMessageAt: "2026-12-05T10:00:00.000Z",
    createdAt: "2026-12-05T09:00:00.000Z",
    ...overrides,
  };
}

function mkMsg(overrides: Partial<MessageDTO> = {}): MessageDTO {
  return {
    id: "msg-1",
    conversationId: "conv-1",
    seq: 5,
    type: "TEXT",
    sender: { id: "u-me", name: "张伟", avatarColor: "#2383e2" },
    content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "你好，这是测试消息" }] }] },
    text: "你好，这是测试消息",
    mentions: [],
    links: [],
    replyTo: null,
    clientMsgId: null,
    recalled: false,
    editedAt: null,
    reactions: [],
    threadRootId: null,
    threadCount: 0,
    threadLastAt: null,
    threadParticipants: [],
    createdAt: "2026-12-05T10:00:00.000Z",
    ...overrides,
  };
}

function keysOf(items: ActionMenuItem[]): string[] {
  return normalizeActionItems(items)
    .filter((i) => i.kind === undefined || i.kind === "item")
    .map((i) => i.key);
}

describe("IM 会话列表菜单（buildConversationMenuItems）", () => {
  it("普通单聊：显示置顶/免打扰/未读/设置备注/移除，不含退出群聊与清空 AI 上下文", () => {
    const conv = mkConv({ type: "DIRECT", unread: 0, lastSeq: 5 });
    const items = buildConversationMenuItems({
      conv,
      canUseAi: true,
      onTogglePin: noop,
      onToggleMute: noop,
      onMarkRead: noop,
      onMarkUnread: noop,
      onEditRemark: noop,
      onClearAiContext: noop,
      onHide: noop,
      onLeaveGroup: noop,
    });
    assert.deepEqual(keysOf(items), ["pin", "mute", "mark-unread", "remark", "hide"]);
  });

  it("内置 AI / Hermes 私聊：有 ai:use 权限时显示「清空 AI 上下文」，无权限时隐藏", () => {
    const aiConv = mkConv({ type: "DIRECT", peerIsBot: true, peerBotKind: "ai", peerId: "bot-1", unread: 2, lastSeq: 5, lastReadSeq: 3 });
    const withPerm = buildConversationMenuItems({
      conv: aiConv,
      canUseAi: true,
      onTogglePin: noop,
      onToggleMute: noop,
      onMarkRead: noop,
      onMarkUnread: noop,
      onEditRemark: noop,
      onClearAiContext: noop,
      onHide: noop,
    });
    assert.deepEqual(keysOf(withPerm), ["pin", "mute", "mark-read", "remark", "clear-ai-context", "hide"]);

    const withoutPerm = buildConversationMenuItems({
      conv: aiConv,
      canUseAi: false,
      onTogglePin: noop,
      onToggleMute: noop,
      onMarkRead: noop,
      onMarkUnread: noop,
      onEditRemark: noop,
      onClearAiContext: noop,
      onHide: noop,
    });
    assert.equal(keysOf(withoutPerm).includes("clear-ai-context"), false);
  });

  it("业务群聊：显示关联业务页与标红「退出群聊」，不显示「设置备注」", () => {
    const group = mkConv({
      type: "GROUP",
      name: "Alpha 项目群",
      peerId: null,
      bizType: "project",
      bizHref: "/pms/projects/p1",
      bizLabel: "项目主页",
      memberCount: 6,
      unread: 0,
      lastSeq: 12,
    });
    const items = normalizeActionItems(
      buildConversationMenuItems({
        conv: group,
        canUseAi: true,
        onTogglePin: noop,
        onToggleMute: noop,
        onMarkRead: noop,
        onMarkUnread: noop,
        onEditRemark: noop,
        onHide: noop,
        onLeaveGroup: noop,
      }),
    );
    assert.deepEqual(keysOf(items), ["pin", "mute", "mark-unread", "open-biz", "hide", "leave-group"]);
    const leave = items.find((i) => i.key === "leave-group");
    assert.equal(leave && (leave.kind === undefined || leave.kind === "item") ? leave.danger : false, true);
  });

  it("已失效的 Orca 群聊：有「删除此群聊」（标红）没有「退出群聊」；同步中的群聊两者都没有", () => {
    const stale = mkConv({ type: "GROUP", name: "开发组", peerId: null, orcaGroup: { groupId: "g1", stale: true } });
    const items = normalizeActionItems(
      buildConversationMenuItems({
        conv: stale,
        onTogglePin: noop,
        onToggleMute: noop,
        onMarkRead: noop,
        onMarkUnread: noop,
        onHide: noop,
        onDeleteGroup: noop,
      }),
    );
    const del = items.find((i) => i.key === "delete-group");
    assert.ok(del && (del.kind === undefined || del.kind === "item"), "有删除此群聊");
    assert.equal(del && (del.kind === undefined || del.kind === "item") ? del.danger : false, true);
    assert.equal(keysOf(items).includes("leave-group"), false, "Orca 群聊没有退出群聊");

    const inSync = mkConv({ type: "GROUP", name: "开发组", peerId: null, orcaGroup: { groupId: "g1", stale: false } });
    const syncKeys = keysOf(
      buildConversationMenuItems({ conv: inSync, onTogglePin: noop, onToggleMute: noop, onMarkRead: noop, onMarkUnread: noop, onHide: noop }),
    );
    assert.equal(syncKeys.includes("delete-group"), false, "没有回调就没有删除项");
    assert.equal(syncKeys.includes("leave-group"), false);
  });

  it("系统通知 BOT 会话：仅保留置顶/免打扰/已读未读/移除，空消息会话不显示标记为未读", () => {
    const bot = mkConv({
      type: "BOT",
      name: "审批助手",
      botKey: "approval",
      peerId: null,
      bizHref: "/oa/approvals",
      unread: 0,
      lastSeq: 3,
    });
    const items = buildConversationMenuItems({
      conv: bot,
      canUseAi: true,
      onTogglePin: noop,
      onToggleMute: noop,
      onMarkRead: noop,
      onMarkUnread: noop,
      onEditRemark: noop,
      onClearAiContext: noop,
      onHide: noop,
      onLeaveGroup: noop,
    });
    assert.deepEqual(keysOf(items), ["pin", "mute", "mark-unread", "hide"]);

    const emptyBot = mkConv({ type: "BOT", botKey: "system", peerId: null, unread: 0, lastSeq: 0 });
    const emptyItems = buildConversationMenuItems({
      conv: emptyBot,
      onTogglePin: noop,
      onToggleMute: noop,
      onMarkRead: noop,
      onMarkUnread: noop,
      onHide: noop,
    });
    assert.deepEqual(keysOf(emptyItems), ["pin", "mute", "hide"]);
  });
});

describe("IM 消息气泡菜单（buildMessageMenuItems）", () => {
  const baseNow = new Date("2026-12-05T10:00:30.000Z").getTime();

  it("系统消息与已撤回消息返回空菜单", () => {
    const conv = mkConv();
    assert.deepEqual(
      buildMessageMenuItems({ msg: mkMsg({ type: "SYSTEM", text: "创建了群聊" }), conv, meId: "u-me", onReact: noop }),
      [],
    );
    assert.deepEqual(
      buildMessageMenuItems({ msg: mkMsg({ recalled: true, text: "" }), conv, meId: "u-me", onReact: noop }),
      [],
    );
  });

  it("框选部分文字后首项置顶「复制选中文字（⌘C）」，次项「复制消息全文」；落点在代码块内额外显示「复制代码块」", () => {
    const conv = mkConv();
    const items = normalizeActionItems(
      buildMessageMenuItems({
        msg: mkMsg({ sender: { id: "u-peer", name: "李娜", avatarColor: "#448361" } }),
        conv,
        meId: "u-me",
        canReply: true,
        canOpenThread: true,
        studioEnabled: true,
        selectionText: "测试消息",
        codeBlockText: "pnpm test",
        now: baseNow,
        onReact: noop,
        onOpenMoreEmojis: noop,
        onReply: noop,
        onOpenThread: noop,
        onCopySelection: noop,
        onCopyFull: noop,
        onCopyCode: noop,
        onCopyLink: noop,
        onSendToStudio: noop,
      }),
    );

    const leafKeys = keysOf(items);
    assert.equal(leafKeys[0], "copy-selection", "有选区时首项应为复制选中文字");
    assert.equal(leafKeys[1], "copy-full", "次项应为复制消息全文");
    assert.equal(leafKeys[2], "copy-code", "代码块内显示复制代码块");
    assert.equal(leafKeys[3], "copy-link");
    assert.ok(leafKeys.includes("ai-studio") && leafKeys.includes("ai-to-task"));
    assert.equal(leafKeys.includes("edit"), false, "他人消息不显示编辑");
    assert.equal(leafKeys.includes("recall"), false, "他人消息不显示撤回");

    // 校验手机 ActionSheet 同源映射：顶部表情栏进 header，桌面专有 copy-selection / copy-code 被过滤
    const sheet = toSheetActions(items);
    assert.ok(sheet.header !== undefined);
    const sheetKeys = sheet.actions.map((a) => a.key);
    assert.equal(sheetKeys.includes("copy-selection"), false);
    assert.equal(sheetKeys.includes("copy-code"), false);
    assert.ok(sheetKeys.includes("copy-full"));
    assert.ok(sheetKeys.includes("reply"));
  });

  it("本人消息编辑/撤回时效：2 分钟内都可用；超 2 分钟撤回置灰；超 24 小时编辑置灰", () => {
    const conv = mkConv({ type: "GROUP", memberCount: 4 });
    const createdAt = "2026-12-05T10:00:00.000Z";
    const t0 = new Date(createdAt).getTime();

    const fresh = normalizeActionItems(
      buildMessageMenuItems({
        msg: mkMsg({ createdAt }),
        conv,
        meId: "u-me",
        showGroupReceipt: true,
        now: t0 + 30_000,
        onReact: noop,
        onCopyFull: noop,
        onOpenGroupReceipt: noop,
        onEdit: noop,
        onRecall: noop,
      }),
    );
    assert.ok(keysOf(fresh).includes("group-receipt"));
    const freshEdit = fresh.find((i) => i.key === "edit");
    const freshRecall = fresh.find((i) => i.key === "recall");
    assert.ok(freshEdit && freshEdit.kind === undefined && !freshEdit.disabled);
    assert.ok(freshRecall && freshRecall.kind === undefined && !freshRecall.disabled);
    assert.ok(freshRecall && freshRecall.kind === undefined && freshRecall.danger === true);

    const after3m = normalizeActionItems(
      buildMessageMenuItems({
        msg: mkMsg({ createdAt }),
        conv,
        meId: "u-me",
        now: t0 + IM_MESSAGE_RECALL_MS + 60_000,
        onReact: noop,
        onEdit: noop,
        onRecall: noop,
      }),
    );
    const edit3m = after3m.find((i) => i.key === "edit");
    const recall3m = after3m.find((i) => i.key === "recall");
    assert.ok(edit3m && edit3m.kind === undefined && !edit3m.disabled);
    assert.ok(recall3m && recall3m.kind === undefined && recall3m.disabled === true);

    const after25h = normalizeActionItems(
      buildMessageMenuItems({
        msg: mkMsg({ createdAt }),
        conv,
        meId: "u-me",
        now: t0 + IM_MESSAGE_EDIT_MS + 3_600_000,
        onReact: noop,
        onEdit: noop,
        onRecall: noop,
      }),
    );
    const edit25h = after25h.find((i) => i.key === "edit");
    assert.ok(edit25h && edit25h.kind === undefined && edit25h.disabled === true);
  });

  it("图片/文件附件与 AI 流式回复菜单项按消息类型精确切换", () => {
    const conv = mkConv();

    const imgItems = buildMessageMenuItems({
      msg: mkMsg({ type: "IMAGE", text: "[图片]", content: { attachmentId: "a1", url: "/api/im/files/a1", filename: "a.png", mimeType: "image/png", size: 100 } }),
      conv,
      meId: "u-me",
      now: baseNow,
      onReact: noop,
      onPreviewAttachment: noop,
      onDownloadAttachment: noop,
      onCopyLink: noop,
      onEdit: noop,
      onRecall: noop,
    });
    assert.deepEqual(keysOf(imgItems), ["copy-link", "preview-image", "download-image", "recall"]);

    const fileNoPreview = buildMessageMenuItems({
      msg: mkMsg({ type: "FILE", text: "[文件] a.bin", content: { attachmentId: "a2", url: "/api/im/files/a2", filename: "a.bin", mimeType: "application/octet-stream", size: 100 } }),
      conv,
      meId: "u-me",
      canPreviewFile: false,
      now: baseNow,
      onReact: noop,
      onPreviewAttachment: noop,
      onDownloadAttachment: noop,
      onRecall: noop,
    });
    assert.deepEqual(keysOf(fileNoPreview), ["download-file", "recall"]);

    const aiStreaming = buildMessageMenuItems({
      msg: mkMsg({
        sender: { id: "bot-ai", name: "AI 助手", avatarColor: "#2383e2" },
        content: buildAiReplyDoc("正在分析中...", { pending: true }),
        text: "正在分析中...",
      }),
      conv,
      meId: "u-me",
      studioEnabled: true,
      now: baseNow,
      onReact: noop,
      onCopyFull: noop,
      onStopAi: noop,
      onSendToStudio: noop,
    });
    const aiKeys = keysOf(aiStreaming);
    assert.ok(aiKeys.includes("stop-ai"));
    assert.equal(aiKeys.includes("ai-studio"), false, "流式生成中不展示交给 AI Studio");
  });
});

describe("IM 群设置成员行菜单（buildGroupMemberMenuItems）", () => {
  it("本人返回空；群主对普通成员显示单聊/备注/转让群主/移出；管理员无转让群主；普通成员仅单聊与备注", () => {
    const member = { id: "u-2", name: "王芳", role: "MEMBER" };
    assert.deepEqual(
      buildGroupMemberMenuItems({
        member: { id: "u-me", name: "我", role: "OWNER" },
        meId: "u-me",
        myRole: "OWNER",
        remark: null,
        onOpenDirect: noop,
        onEditRemark: noop,
        onTransferOwner: noop,
        onRemoveMember: noop,
      }),
      [],
    );

    const asOwner = buildGroupMemberMenuItems({
      member,
      meId: "u-me",
      myRole: "OWNER",
      remark: null,
      onOpenDirect: noop,
      onEditRemark: noop,
      onTransferOwner: noop,
      onRemoveMember: noop,
    });
    assert.deepEqual(keysOf(asOwner), ["open-direct", "remark", "transfer-owner", "remove-member"]);

    const asAdmin = buildGroupMemberMenuItems({
      member,
      meId: "u-me",
      myRole: "ADMIN",
      remark: "小王",
      onOpenDirect: noop,
      onEditRemark: noop,
      onTransferOwner: noop,
      onRemoveMember: noop,
    });
    assert.deepEqual(keysOf(asAdmin), ["open-direct", "remark", "remove-member"]);

    const asMember = buildGroupMemberMenuItems({
      member,
      meId: "u-me",
      myRole: "MEMBER",
      remark: null,
      onOpenDirect: noop,
      onEditRemark: noop,
      onTransferOwner: noop,
      onRemoveMember: noop,
    });
    assert.deepEqual(keysOf(asMember), ["open-direct", "remark"]);
  });
});
