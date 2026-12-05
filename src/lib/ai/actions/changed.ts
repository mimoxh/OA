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

/**
 * 本人的待拍板（PENDING / FAILED 单步卡 + 待批准 / 部分失败的复合计划）数量可能变化：只发给本人（实时事件 ai.pending），
 * 客户端「AI 协作」导航角标收到后重新拉取数量（不在事件里携带任何卡片内容）。
 */
export async function publishAiPending(userId: string): Promise<void> {
  await publish([{ userIds: [userId], event: { type: "ai.pending", at: new Date().toISOString() } }]);
}
