// IM 数据传输类型：可在客户端组件中 import type（不得引入服务端依赖）

import type { BotBadgeKind } from "@/lib/bots/bots-shared";
import type { VisibleBotId, VisibleBotName } from "@/lib/orca/visible-bot-shared";

export type UserLite = { id: string; name: string; avatarColor: string };

/** 联系人备注昵称上限（按字符计，中英文都算 1 个） */
export const CONTACT_REMARK_MAX = 50;

export type MessageKind = "TEXT" | "CARD" | "SYSTEM" | "IMAGE" | "FILE";

export type BizType = "project" | "customer" | "opportunity" | "event";

export type ImageContent = {
  attachmentId: string;
  url: string;
  filename: string;
  mimeType: string;
  size: number;
  width?: number | null;
  height?: number | null;
};

export type FileContent = {
  attachmentId: string;
  url: string;
  filename: string;
  mimeType: string;
  size: number;
};

export type ReactionGroup = {
  emoji: string;
  users: UserLite[];
};

export type ConversationDTO = {
  id: string;
  type: "DIRECT" | "GROUP" | "BOT";
  /** 群名 | 对方姓名 | 机器人名称 */
  name: string;
  /** 单聊：当前用户给对方设置的私有备注（仅本人可见），显示时优先于 name */
  peerRemark: string | null;
  /** 对方颜色 | 机器人颜色 | 群会话按 id 派生 */
  avatarColor: string;
  botKey: string | null;
  bizType: BizType | null;
  bizId: string | null;
  bizHref: string | null;
  bizLabel: string | null;
  peerId: string | null;
  /** 单聊对端已读位置（用于已读回执） */
  peerLastReadSeq: number | null;
  /** 单聊对端为机器人（Webhook / AI Agent） */
  peerIsBot: boolean;
  /** 单聊对端机器人类型：webhook | hermes | ai；非机器人为 null */
  peerBotKind: BotBadgeKind | null;
  memberCount: number;
  role: "OWNER" | "ADMIN" | "MEMBER";
  lastSeq: number;
  lastReadSeq: number;
  /** unread = lastSeq - lastReadSeq（>=0） */
  unread: number;
  pinned: boolean;
  muted: boolean;
  lastMessage: {
    seq: number;
    type: MessageKind;
    text: string;
    senderId: string | null;
    senderName: string | null;
    recalled: boolean;
    createdAt: string;
  } | null;
  lastMessageAt: string | null;
  createdAt: string;
  /** Orca Bot 单聊：仅所有者/被授权人可见；预览取自最近会话动态而非 IM 消息 */
  orca?: {
    botId: VisibleBotId;
    botName: VisibleBotName;
    online: boolean;
    pendingDecisionCount: number;
    isOwner: boolean;
    preview: string | null;
  } | null;
  /** AI Studio 侧栏的情境会话（不在普通 IM 列表中显示） */
  studio?: boolean;
  /** v5 #12：由 Orca 原生群组同步而来的群聊（仅所有者可见；名称与成员由 Orca 同步） */
  orcaGroup?: {
    groupId: string;
    /** 已失效 = 群聊一个席位（OrcaNativeGroupMember）都没有，即群已离开 Orca：只保留历史，不能再发消息，所有者可手动删除；重新上报自动恢复 */
    stale: boolean;
  } | null;
};

/** AI Studio 消息携带的页面情境（服务端按发送人权限重验后写入的指针与标签，不含正文） */
export type MessagePageContext = { route: string; entityType: string; entityId: string | null; label: string; emoji: string };

/** 随 AI Studio 消息上传的一个文件：令牌只对发送人有效。服务端核对后写进消息正文 doc 的 attrs.uploads，见 messageUploads */
export type MessageUpload = { token: string; fileName: string };

export type MessageDTO = {
  id: string;
  conversationId: string;
  seq: number;
  type: MessageKind;
  sender: UserLite | null;
  /** 撤回后为 null */
  content: unknown | null;
  /** 撤回后为 "" */
  text: string;
  mentions: string[];
  links: { type: RefType; id: string }[];
  replyTo: { id: string; seq: number; senderId: string | null; senderName: string | null; text: string; recalled: boolean } | null;
  clientMsgId: string | null;
  recalled: boolean;
  editedAt: string | null;
  reactions: ReactionGroup[];
  threadRootId: string | null;
  threadCount: number;
  threadLastAt: string | null;
  threadParticipants: UserLite[];
  /** AI Studio 发送时携带的页面情境 */
  pageContext?: MessagePageContext | null;
  /**
   * v5 #15 普通群私密支线：只有能 view 该私有 Orca Bot 的人会收到这条消息（其他人根本拿不到它）。
   * v5 Phase 3：支线消息有独立编号，seq 是锚点（写入时公开群的 lastSeq），orcaBranch.seq 是支线序号（存量支线消息为 0）；
   * 排序键 (seq, 支线标记, orcaBranch.seq)，支线消息不推进会话 lastSeq、不触发缺口检测。
   */
  orcaBranch?: { seq: number };
  createdAt: string;
};

export type MessageSearchHit = {
  id: string;
  conversationId: string;
  seq: number;
  /** v5 Phase 3：支线命中（conversationId 是公开群、seq 是锚点） */
  orcaBranch?: { seq: number };
  type: MessageKind;
  text: string;
  sender: UserLite | null;
  threadRootId: string | null;
  createdAt: string;
};

export type RefType =
  | "document"
  | "approval"
  | "customer"
  | "opportunity"
  | "sales"
  | "purchase"
  | "project"
  | "transport"
  | "event"
  | "task";

export type TaskRefStatus = "TODO" | "IN_PROGRESS" | "REVIEW" | "DONE";
export type TaskRefPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

/** 任务引用的结构化数据：只在查看者可见时返回，交互式任务卡片据此展示与提供快捷操作 */
export type TaskRefData = {
  /** 任务编号：独立任务 TSK-n，项目任务 PRJ001-n */
  code: string;
  status: TaskRefStatus;
  priority: TaskRefPriority;
  /** 所属项目名称；独立任务为 null */
  projectName: string | null;
  assignee: UserLite | null;
  /** 截止日期 yyyy-MM-dd */
  dueDate: string | null;
  /** 交付物列的最新一版摘要 */
  deliverable: { versionLabel: string; fileName: string; ext: string; family: string; totalVersions: number } | null;
  /** 当前查看者能否编辑（卡片上的「开始处理 / 标记完成」） */
  canEdit: boolean;
};

/** 云文档引用里上传文件的格式信息（智能链接的扩展名徽标） */
export type DocRefFile = { fileName: string; ext: string; badge: string; family: string; mimeType: string };

/** 任务的来源对话（按查看者解析）：会话成员才拿到会话名与发送人，非成员只知道「来自你不在其中的对话」 */
export type TaskSourceInfo =
  /** 没有来源会话 */
  | { state: "none" }
  /** 查看者不在来源会话中：不返回会话名与发送人 */
  | { state: "outsider" }
  /** 原消息已撤回（查看者是会话成员） */
  | { state: "recalled"; conversationName: string; href: string }
  | { state: "ok"; conversationName: string; senderName: string | null; href: string };

/**
 * Unified Action Gateway 动作卡片的展示数据：L1 执行回执（可撤销）、L2 Diff 待确认、L3 强确认。
 * 撤销 / 确认是否可用最终以服务端校验为准。
 */
export type CardAction = {
  name: string;
  risk: "L1" | "L2" | "L3";
  mode: "direct" | "confirm" | "strong";
  /** 字段：旧值 → 新值 */
  diff?: { label: string; before: string | null; after: string | null }[];
  /** 文档修订前后片段 */
  textDiff?: { label?: string | null; before: string; after: string } | null;
  warning?: string | null;
  /** 审批决定：AI 建议的决定，卡片上可改选；驳回必须填写理由 */
  decision?: { suggested: "approve" | "reject" } | null;
  confirmLabel?: string | null;
  /** L1 回执：撤销截止时间（ISO）；不可撤销时为 null */
  undoUntil?: string | null;
  undoneAt?: string | null;
  /** 执行结果摘要 */
  resultSummary?: string | null;
  /** 按本人个人信任策略（AiTrustPolicy）免确认自动执行的 L2 回执 */
  trusted?: boolean;
  /** 来源 / 治理提示（定时巡检生成的建议、信任策略限流转为待确认等） */
  notice?: string | null;
  /** 来源：im | studio | schedule | mcp */
  source?: string | null;
};

/** 卡片上的一行「标签：值」；href 为站内地址时值可以点开 */
export type CardField = { label: string; value: string; href?: string | null };

/** AI 写操作的待确认卡片：只有 ownerId 本人可以确认 / 取消（服务端同样校验） */
export type CardDraft = {
  id: string;
  kind: string;
  kindLabel: string;
  ownerId: string;
  ownerName: string;
  status: string;
  error?: string | null;
  action?: CardAction | null;
};

/** 复合计划卡中的一个步骤（状态、风险与结果以服务端为准） */
export type CardPlanStep = {
  index: number;
  action: string;
  label: string;
  emoji: string;
  domain: string;
  domainLabel: string;
  domainEmoji: string;
  /** 已知风险等级；依赖前序产出、执行时才能判定的动态步骤为 null */
  risk: "L1" | "L2" | "L3" | null;
  title: string;
  summary?: string | null;
  fields?: CardField[];
  diff?: { label: string; before: string | null; after: string | null }[];
  textDiff?: { label?: string | null; before: string; after: string } | null;
  /** 依赖前序步骤、尚未预检的步骤：结构化参数摘要（引用显示为「‹第 N 步·字段›」） */
  args?: { label: string; value: string }[];
  dependsOn: number[];
  /** 审批决定类 L3 步骤：AI 建议的决定（驳回必须填写理由） */
  decision?: { suggested: "approve" | "reject" } | null;
  selected: boolean;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped" | "canceled" | "undone";
  error?: string | null;
  result?: { title: string; href: string | null; summary?: string | null } | null;
  /** 已执行步骤的执行记录（撤销用） */
  draftId?: string | null;
  undoUntil?: string | null;
};

/** 多步复合计划卡：只有 ownerId 本人可以批准 / 重试 / 终止（服务端同样校验） */
export type CardPlan = {
  id: string;
  title: string;
  summary?: string | null;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "PARTIAL_FAILED" | "CANCELED";
  ownerId: string;
  ownerName: string;
  steps: CardPlanStep[];
  currentStep?: number | null;
  error?: string | null;
  /** 来源：im | studio | schedule | mcp */
  source?: string | null;
  /** 来源 / 治理提示（如定时巡检生成的计划） */
  notice?: string | null;
};

export type Card = {
  /** task：交互式任务卡片，内容只带 ref，标题 / 状态等按查看者权限实时解析（不在消息里存任务标题） */
  template: "approval" | "generic" | "ai_draft" | "ai_plan" | "task";
  title: string;
  body?: string | null;
  link?: string | null;
  actor?: UserLite | null;
  ref?: { type: RefType; id: string } | null;
  fields?: CardField[];
  status?: { label: string; color: "blue" | "green" | "red" | "gray" | "orange" } | null;
  actions?: { key: "approve" | "reject"; label: string }[];
  draft?: CardDraft | null;
  plan?: CardPlan | null;
};

export type RefPreview = { type: RefType; id: string } & (
  | {
      ok: true;
      title: string;
      subtitle?: string | null;
      icon?: string | null;
      href: string;
      status?: Card["status"];
      fields?: { label: string; value: string }[];
      /** document：page | database | row | whiteboard | file */
      docKind?: string | null;
      /** document 且为上传文件：文件名、扩展名徽标与格式族 */
      file?: DocRefFile | null;
      /** task：交互式任务卡片的结构化数据 */
      task?: TaskRefData | null;
    }
  | { ok: false; reason: "forbidden" | "not_found" }
);

export type CallKind = "audio" | "video";
export type CallStatus = "RINGING" | "ACTIVE" | "ENDED";
export type RtcProviderKind = "webrtc" | "livekit";
export const STALE_CALL_MS = 12 * 60 * 60 * 1000;

export type CallDTO = {
  id: string;
  conversationId: string;
  conversationType: ConversationDTO["type"];
  conversationName: string;
  initiator: UserLite;
  kind: CallKind;
  status: CallStatus;
  provider: RtcProviderKind;
  roomName: string;
  startedAt: string;
  endedAt: string | null;
};

export type CallPeerInfo = {
  connectionId: string;
  userId: string;
  name: string;
  avatarColor: string;
  audio: boolean;
  video: boolean;
  screen: boolean;
};

export type IceServerConfig = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type RtcJoinConfig =
  | {
      provider: "webrtc";
      roomName: string;
      iceServers: IceServerConfig[];
    }
  | {
      provider: "livekit";
      roomName: string;
      url: string;
      token: string;
      iceServers: IceServerConfig[];
    };

/** Webhook 机器人实时运行态（单聊 / 群聊 / 话题通用） */
export type WebhookBotRunState = "dispatching" | "working" | "failed";

export type BotWorkingState = {
  conversationId: string;
  threadRootId: string | null;
  botUserId: string;
  botName: string;
  /** 机器人头像底色（User.avatarColor） */
  botAvatar: string;
  /** 机器人创建者 ID：前端据此决定是否向当前用户显示投递日志链接 */
  botOwnerId: string | null;
  state: WebhookBotRunState;
  statusText: string;
  errorText?: string | null;
  startedAt: string;
  updatedAt: string;
  expiresAt: string;
  /** 触发本次 Webhook 投递的消息 ID（当机器人以该消息作为话题根回复时，可联动清除主消息流状态） */
  triggerMessageId?: string | null;
};
