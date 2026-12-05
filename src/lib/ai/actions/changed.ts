/**
 * AI 写操作生效 / 撤销后的「画布刷新」通知：只发给执行人本人（实时事件 ai.changed），
 * 客户端 AI Studio 收到后刷新当前页面（router.refresh），左侧打开的文档、任务、客户、日程无需手动 F5。
 */
import { publish } from "@/lib/realtime/publish";

export type AiChangedEvent = {
  action: string;
  status: "executed" | "undone";
  href?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  planId?: string | null;
};

export async function publishAiChanged(userId: string, e: AiChangedEvent): Promise<void> {
  await publish([{ userIds: [userId], event: { type: "ai.changed", ...e, at: new Date().toISOString() } }]);
}
