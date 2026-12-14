"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import { parseHttpUrl } from "@/lib/browser/url";
import { actOnApproval } from "@/lib/services/approval";
import {
  addGroupMembers,
  createGroup,
  editMessage,
  getOrCreateDirect,
  leaveGroup,
  markRead,
  markUnread,
  recallMessage,
  removeGroupMember,
  renameGroup,
  requireMember,
  sendAttachmentMessage,
  sendTextMessage,
  setConversationPrefs,
  shareRefMessage,
  toggleReaction,
  transferGroupOwner,
} from "@/lib/im/service";
import { getOrCreateBizGroup } from "@/lib/im/biz";
import { CONTACT_REMARK_MAX, setContactRemark } from "@/lib/im/remarks";
import { conversationUserIds, listMessages } from "@/lib/im/queries";
import { dispatchMessageWebhooks } from "@/lib/im/webhook-outbound";
import { clearBotWorkingStatusAndPublish } from "@/lib/im/webhook-bot-status";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { dispatchProjectGroupOrcaMentions } from "@/lib/orca/session-chat";
import { dispatchNativeGroupMessage } from "@/lib/orca/native-group-messaging";
import { dispatchGroupBranchMessage } from "@/lib/orca/group-branch-dispatch";
import { withDeferredDeniedAudits } from "@/lib/orca/guard";
import { studioMessageContext } from "@/lib/ai/studio/sessions";
import {
  resetConversationRunConfig,
  runConfigPatchSchema,
  saveConversationRunConfig,
} from "@/lib/im/webhook-run-config";

const id = z.string().min(1);

/** 事务提交后在响应结束后投递 Webhook，不阻塞也不影响发送结果 */
function scheduleWebhooks(messageId: string, created: boolean) {
  if (!created) return;
  after(() => dispatchMessageWebhooks(messageId).then(() => undefined));
}

/** 同上：内置 AI Agent 的流式回复在响应结束后异步生成 */
function scheduleAiReplies(messageId: string, created: boolean) {
  if (!created) return;
  after(() => dispatchAiReplies(messageId));
}

/** 同上：若 Orca 插件开启且项目业务群内 @ 了允许群对话的专职 Bot，异步入队独立话题指令 */
function scheduleOrcaMentions(messageId: string, created: boolean) {
  if (!created) return;
  after(() => dispatchProjectGroupOrcaMentions(db, messageId).then(() => undefined));
  // v5 #13：Orca 原生群聊里 @ 成员 Bot 的消息投递进它的 Orca 群会话
  after(() => dispatchNativeGroupMessage(db, messageId).then(() => undefined));
  // v5 #15：普通群里 @ 私有 Bot 的支线消息投递给该 Bot（只有有 use 能力的发送者会走到这里）
  after(() => dispatchGroupBranchMessage(db, messageId).then(() => undefined));
}

export async function openDirect(userId: string) {
  return runAction(null, async (user) => {
    const target = parseInput(id, userId);
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, user.id, target));
    return { conversationId: conv.id };
  });
}

const createGroupSchema = z.object({
  name: z.string().trim().max(40, "群名称不能超过 40 字").optional(),
  memberIds: z.array(id).min(1, "至少选择 1 位成员").max(200, "一次最多选择 200 人"),
});

export async function createGroupChat(input: z.input<typeof createGroupSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(createGroupSchema, input);
    const conv = await db.$transaction((tx) => createGroup(tx, user.id, v.name, v.memberIds));
    return { conversationId: conv.id };
  });
}

const sendSchema = z.object({
  conversationId: id,
  clientMsgId: z.string().min(1).max(64),
  content: z.unknown(),
  replyToId: z.string().optional(),
  threadRootId: z.string().optional(),
  /** AI Studio：当前页面情境指针（只上报类型与 id，标签与内容由服务端按发送人权限重新读取） */
  pageContext: z
    .object({ route: z.string().max(300), entityType: z.string().max(40), entityId: z.string().max(100).nullable() })
    .nullable()
    .optional(),
});

export async function sendMessage(input: z.input<typeof sendSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(sendSchema, input);
    const pageContext = v.pageContext ? await studioMessageContext(db, user.id, v.conversationId, v.pageContext) : null;
    // v5 #15：越权 @ 私有 Bot 的拒绝审计须在发送事务回滚后仍保留
    const { dto, created } = await withDeferredDeniedAudits(db, () => db.$transaction((tx) =>
      sendTextMessage(tx, {
        conversationId: v.conversationId,
        senderId: user.id,
        content: v.content,
        clientMsgId: v.clientMsgId,
        replyToId: v.replyToId ?? null,
        threadRootId: v.threadRootId ?? null,
        pageContext,
      }),
    ));
    scheduleWebhooks(dto.id, created);
    scheduleAiReplies(dto.id, created);
    scheduleOrcaMentions(dto.id, created);
    return dto;
  });
}

const editSchema = z.object({
  messageId: id,
  content: z.unknown(),
});

export async function editMessageAction(input: z.input<typeof editSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(editSchema, input);
    return db.$transaction((tx) => editMessage(tx, { messageId: v.messageId, userId: user.id, content: v.content }));
  });
}

const reactionSchema = z.object({
  messageId: id,
  emoji: z.string().trim().min(1).max(16),
});

export async function toggleMessageReaction(input: z.input<typeof reactionSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(reactionSchema, input);
    return db.$transaction((tx) => toggleReaction(tx, { messageId: v.messageId, userId: user.id, emoji: v.emoji }));
  });
}

export async function recallMessageAction(messageId: string) {
  return runAction(null, async (user) => {
    const mid = parseInput(id, messageId);
    await db.$transaction((tx) => recallMessage(tx, mid, user.id));
  });
}

const readSchema = z.object({ conversationId: id, seq: z.number().int().min(0) });

export async function markConversationRead(input: z.input<typeof readSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(readSchema, input);
    await db.$transaction((tx) => markRead(tx, user.id, v.conversationId, v.seq));
  });
}

const unreadSchema = z.object({ conversationId: id });

export async function markConversationUnread(input: z.input<typeof unreadSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(unreadSchema, input);
    return db.$transaction((tx) => markUnread(tx, user.id, v.conversationId));
  });
}

const prefsSchema = z.object({
  conversationId: id,
  pinned: z.boolean().optional(),
  muted: z.boolean().optional(),
  hidden: z.boolean().optional(),
});

export async function updateConversationPrefs(input: z.input<typeof prefsSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(prefsSchema, input);
    await db.$transaction((tx) => setConversationPrefs(tx, user.id, v.conversationId, v));
  });
}

const remarkSchema = z.object({
  targetId: id,
  // 规范化（去控制字符、压缩空白）后再按 CONTACT_REMARK_MAX 校验，这里只挡住明显超长的输入
  remark: z.string().max(CONTACT_REMARK_MAX * 4, `备注不能超过 ${CONTACT_REMARK_MAX} 个字`).nullable(),
});

/** 设置 / 清除联系人备注（空串或 null 即清除），只对当前用户本人生效 */
export async function setContactRemarkAction(input: z.input<typeof remarkSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(remarkSchema, input);
    const res = await setContactRemark(db, user, v.targetId, v.remark);
    revalidatePath("/contacts");
    return res;
  });
}

const runConfigSchema = runConfigPatchSchema.extend({ conversationId: id });

/** 会话级 Webhook 运行配置（基座 / 模型 / 思考强度）；仅传入的字段会被修改，且仅机器人创建者本人可改 */
export async function updateConversationRunConfig(input: z.input<typeof runConfigSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(runConfigSchema, input);
    return saveConversationRunConfig(db, v.conversationId, user.id, { agent: v.agent, model: v.model, effort: v.effort });
  });
}

export async function resetConversationRunConfigAction(conversationId: string) {
  return runAction(null, async (user) => {
    const cid = parseInput(id, conversationId);
    return resetConversationRunConfig(db, cid, user.id);
  });
}

const renameSchema = z.object({ conversationId: id, name: z.string().trim().min(1, "群名称不能为空").max(40, "群名称不能超过 40 字") });

export async function renameGroupChat(input: z.input<typeof renameSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(renameSchema, input);
    await db.$transaction((tx) => renameGroup(tx, v.conversationId, user.id, v.name));
  });
}

const addMembersSchema = z.object({ conversationId: id, memberIds: z.array(id).min(1).max(200) });

export async function addChatMembers(input: z.input<typeof addMembersSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(addMembersSchema, input);
    // 越权拉入私有 Orca Bot 的拒绝审计在事务回滚后补写（withDeferredDeniedAudits）
    await withDeferredDeniedAudits(db, () => db.$transaction((tx) => addGroupMembers(tx, v.conversationId, user.id, v.memberIds)));
  });
}

export async function removeChatMember(input: { conversationId: string; userId: string }) {
  return runAction(null, async (user) => {
    const conversationId = parseInput(id, input?.conversationId);
    const userId = parseInput(id, input?.userId);
    await db.$transaction((tx) => removeGroupMember(tx, conversationId, user.id, userId));
  });
}

export async function leaveChat(conversationId: string) {
  return runAction(null, async (user) => {
    const cid = parseInput(id, conversationId);
    await db.$transaction((tx) => leaveGroup(tx, cid, user.id));
  });
}

export async function transferChatOwner(input: { conversationId: string; userId: string }) {
  return runAction(null, async (user) => {
    const conversationId = parseInput(id, input?.conversationId);
    const userId = parseInput(id, input?.userId);
    await db.$transaction((tx) => transferGroupOwner(tx, conversationId, user.id, userId));
  });
}

/** 消息列表（客户端拉取更多历史时用） */
export async function fetchMessages(input: { conversationId: string; before?: number; limit?: number }) {
  return runAction(null, async (user) => {
    const conversationId = parseInput(id, input?.conversationId);
    const res = await listMessages(user.id, conversationId, { before: input?.before, limit: input?.limit });
    if (!res) throw new Error("你不在该会话中");
    return res;
  });
}

const cardActionSchema = z.object({
  messageId: id,
  action: z.enum(["approve", "reject"]),
  comment: z.string().max(1000, "意见不能超过 1000 字").optional(),
});

/** 审批卡片上的「同意 / 驳回」 */
export async function cardAction(input: z.input<typeof cardActionSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(cardActionSchema, input);
    if (v.action === "reject" && !v.comment?.trim()) throw new Error("驳回时请填写意见");
    const msg = await db.message.findUnique({ where: { id: v.messageId }, select: { type: true, refType: true, refId: true, conversationId: true } });
    if (!msg || msg.type !== "CARD" || msg.refType !== "approval" || !msg.refId) throw new Error("该卡片不支持操作");
    await requireMember(db, msg.conversationId, user.id);
    const task = await db.approvalTask.findFirst({
      where: { instanceId: msg.refId, approverId: user.id, status: "PENDING" },
    });
    if (!task) throw new Error("你没有待处理的审批任务，可能已被处理");
    const instance = await db.$transaction((tx) =>
      actOnApproval(tx, {
        taskId: task.id,
        userId: user.id,
        action: v.action === "approve" ? "APPROVE" : "REJECT",
        comment: v.comment,
      }),
    );
    revalidatePath(`/oa/approvals/${instance.id}`);
    revalidatePath("/oa/approvals");
    if (instance.bizType === "purchase_order" && instance.bizId) revalidatePath(`/erp/purchase/${instance.bizId}`);
    return { status: instance.status };
  });
}

const sendFileSchema = z.object({
  conversationId: id,
  attachmentId: id,
  clientMsgId: z.string().min(1).max(64),
  replyToId: z.string().optional(),
  threadRootId: z.string().optional(),
});

/** 发送已上传的图片/文件附件消息 */
export async function sendFileMessage(input: z.input<typeof sendFileSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(sendFileSchema, input);
    const { dto, created } = await db.$transaction((tx) =>
      sendAttachmentMessage(tx, {
        conversationId: v.conversationId,
        senderId: user.id,
        attachmentId: v.attachmentId,
        clientMsgId: v.clientMsgId,
        replyToId: v.replyToId ?? null,
        threadRootId: v.threadRootId ?? null,
      }),
    );
    scheduleWebhooks(dto.id, created);
    return dto;
  });
}

const bizGroupSchema = z.object({
  bizType: z.enum(["project", "customer", "opportunity", "event"]),
  bizId: id,
});

/** 打开或创建业务群（项目群 / 客户群 / 商机群 / 日程会议群） */
export async function openBizGroup(input: z.input<typeof bizGroupSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(bizGroupSchema, input);
    const res = await db.$transaction((tx) =>
      getOrCreateBizGroup(tx, user, v.bizType, v.bizId),
    );
    if (v.bizType === "event") revalidatePath("/oa/calendar");
    if (v.bizType === "project") revalidatePath(`/pms/projects/${v.bizId}`);
    if (v.bizType === "customer") revalidatePath(`/crm/customers/${v.bizId}`);
    if (v.bizType === "opportunity") revalidatePath(`/crm/opportunities/${v.bizId}`);
    return res;
  });
}

const shareRefSchema = z.object({
  conversationId: z.string().min(1).optional(),
  targetUserId: z.string().min(1).optional(),
  refType: z.enum(["document", "approval", "customer", "opportunity", "sales", "purchase", "project", "transport", "event"]),
  refId: id,
  note: z.string().max(1000, "附言不能超过 1000 字").optional(),
});

/** 从文档/审批等业务页面直接分享到会话 */
export async function shareRefToChat(input: z.input<typeof shareRefSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(shareRefSchema, input);
    if (!v.conversationId && !v.targetUserId) throw new Error("请选择要分享的会话或成员");
    const res = await db.$transaction((tx) =>
      shareRefMessage(
        tx,
        user,
        {
          conversationId: v.conversationId ?? null,
          targetUserId: v.targetUserId ?? null,
          refType: v.refType,
          refId: v.refId,
          note: v.note ?? null,
        },
      ),
    );
    scheduleWebhooks(res.dto.id, true);
    return res;
  });
}

const shareWebLinkSchema = z.object({
  conversationId: z.string().min(1).optional(),
  targetUserId: z.string().min(1).optional(),
  url: z.string().trim().min(1).max(2048),
  title: z.string().trim().max(160).optional(),
  note: z.string().trim().max(1000, "附言不能超过 1000 字").optional(),
});

/** 从内置浏览器直接分享网页链接与标题到任意 IM 会话 */
export async function shareWebLinkToChat(input: z.input<typeof shareWebLinkSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(shareWebLinkSchema, input);
    if (!v.conversationId && !v.targetUserId) throw new Error("请选择要分享的会话或成员");
    const parsed = parseHttpUrl(v.url);
    if (!parsed) throw new Error("仅支持分享 http 或 https 网页链接");
    const cleanUrl = parsed.toString();
    const safeTitle = (v.title || parsed.host).replace(/[\[\]\r\n]/g, " ").trim() || parsed.host;
    const lines = [`[${safeTitle}](${cleanUrl})`];
    if (v.note) lines.push(v.note);
    const content = {
      type: "doc",
      content: lines.map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] })),
    };

    const res = await db.$transaction(async (tx) => {
      const conversationId = v.conversationId ?? (await getOrCreateDirect(tx, user.id, v.targetUserId!)).id;
      const { dto, created } = await sendTextMessage(tx, {
        conversationId,
        senderId: user.id,
        content,
        clientMsgId: `share-web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      });
      return { conversationId, dto, created };
    });
    scheduleWebhooks(res.dto.id, res.created);
    scheduleAiReplies(res.dto.id, res.created);
    return { conversationId: res.conversationId, dto: res.dto };
  });
}

const dismissBotStatusSchema = z.object({
  conversationId: id,
  botUserId: id,
  threadRootId: z.string().min(1).max(64).nullish(),
});

/** 关闭 Webhook 机器人投递失败提示条（仅清理 failed 状态，避免误关运行中任务） */
export async function dismissWebhookBotStatusAction(input: z.input<typeof dismissBotStatusSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(dismissBotStatusSchema, input);
    await requireMember(db, v.conversationId, user.id);
    const ids = (await conversationUserIds(db, v.conversationId)).filter((uid) => uid !== v.botUserId);
    await clearBotWorkingStatusAndPublish({
      conversationId: v.conversationId,
      threadRootId: v.threadRootId ?? null,
      botUserId: v.botUserId,
      recipientUserIds: ids,
      onlyIfFailed: true,
    });
  });
}
