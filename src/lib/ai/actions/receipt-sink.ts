/**
 * 写动作的回执与待确认卡送到哪里。网关只认这个接口，不关心是在聊天里还是在工作流里：
 *
 * - 聊天（IM、AI Studio、定时巡检、Hermes MCP）：在会话里发动作卡片，草稿记下会话与消息。
 * - 工作流：不需要会话、AI 助手或 ai:use。草稿本身就是待办与回执，在收件箱里按本人名下的草稿实时渲染；这里只发站内通知。
 * - REST API：同样没有会话。草稿本身就是待办与回执，列在 AI 协作中心（/studio）；调用方从响应里得到结果，不另发通知。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { appendMessage, requireMember } from "@/lib/im/service";
import { WORKFLOW_RECEIPTS_HREF, WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { notify } from "@/lib/services/notify";
import type { AiToolChat, AiToolContext } from "../tools/context";
import { actionCardText, buildActionCard } from "./card";
import { aiActionMeta } from "./catalog";

export interface ReceiptSink {
  /** 草稿所在的会话；没有会话时为 null */
  readonly place: { conversationId: string | null; botUserId: string | null };
  /** 执行或落草稿之前调用：送不到时抛错，什么都不写 */
  assertReady(client: DbClient): Promise<void>;
  /** 送出一条草稿的待确认卡或执行回执。须与草稿同一事务 */
  deliver(tx: DbClient, draft: AiActionDraft, ownerName: string): Promise<AiActionDraft>;
}

export class ChatReceiptSink implements ReceiptSink {
  readonly place: { conversationId: string; botUserId: string };
  constructor(private readonly chat: AiToolChat) {
    this.place = { conversationId: chat.conversationId, botUserId: chat.botUserId };
  }

  async assertReady(client: DbClient) {
    await requireMember(client, this.chat.conversationId, this.chat.botUserId);
  }

  /** 在会话中发出动作卡片，并回写 messageId */
  async deliver(tx: DbClient, draft: AiActionDraft, ownerName: string) {
    const card = buildActionCard(draft, ownerName);
    const { message } = await appendMessage(tx, {
      conversationId: this.chat.conversationId,
      senderId: this.chat.botUserId,
      type: "CARD",
      content: card,
      text: actionCardText(card),
      replyToId: this.chat.replyToId,
      threadRootId: this.chat.threadRootId,
      // 回复生成完成后统一提醒一次
      silentPush: true,
    });
    return tx.aiActionDraft.update({ where: { id: draft.id }, data: { messageId: message.id } });
  }
}

/** 通知只写流程与动作的名称，不带标题、参数等业务内容；内容由收件箱按本人的草稿读取 */
export class WorkflowReceiptSink implements ReceiptSink {
  readonly place = { conversationId: null, botUserId: null };
  constructor(private readonly run: AiToolContext["workflowRun"]) {}

  async assertReady() {}

  async deliver(tx: DbClient, draft: AiActionDraft) {
    const name = draft.actionName ?? draft.kind;
    const action = `「${aiActionMeta(name)?.label ?? name}」`;
    const flow = `工作流${this.run?.name ? `「${this.run.name}」` : ""}`;
    const to = { userIds: [draft.userId], type: "workflow" as const };
    if (draft.status === "PENDING") {
      await notify(tx, { ...to, title: `${flow}有操作待你拍板`, body: `${action}需要你确认后才会执行。7 天内没有处理会按取消继续。`, link: WORKFLOW_TODO_HREF });
    } else if (!(await this.notifiedInRun(tx, draft.id))) {
      await notify(tx, { ...to, title: `${flow}执行了写操作`, body: `${action}已执行。本次运行的操作都列在收件箱里，可撤销的 10 分钟内有效。`, link: WORKFLOW_RECEIPTS_HREF });
    }
    return draft;
  }

  /** 循环里一次运行可能执行很多次，只为第一次执行发通知 */
  private async notifiedInRun(tx: DbClient, draftId: string): Promise<boolean> {
    if (!this.run?.runId) return false;
    const nodeRuns = await tx.workflowNodeRun.findMany({ where: { runId: this.run.runId }, select: { id: true } });
    // 没有结果的是协同写入的占位，还没发过通知
    const earlier = await tx.aiActionDraft.findFirst({
      where: { workflowNodeRunId: { in: nodeRuns.map((n) => n.id) }, id: { not: draftId }, executionMode: "direct", result: { not: null } },
      select: { id: true },
    });
    return !!earlier;
  }
}

export class ApiReceiptSink implements ReceiptSink {
  readonly place = { conversationId: null, botUserId: null };

  async assertReady() {}

  async deliver(_tx: DbClient, draft: AiActionDraft) {
    return draft;
  }
}

/** 本次调用的回执通道；都不适用时为 null，不能执行写动作。与 hasReceiptChannel 的条件一致 */
export function receiptSinkOf(ctx: Pick<AiToolContext, "chat" | "source" | "proactiveRun" | "workflowRun">): ReceiptSink | null {
  if (ctx.chat) return new ChatReceiptSink(ctx.chat);
  if (ctx.proactiveRun) return null;
  if (ctx.source === "api") return new ApiReceiptSink();
  return ctx.source === "workflow" ? new WorkflowReceiptSink(ctx.workflowRun) : null;
}
