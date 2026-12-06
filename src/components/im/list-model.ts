/**
 * 会话列表与消息列表的纯函数（不依赖 React，客户端与测试共用）：卡片消息的会话列表预览、「以下为新消息」分隔线的位置。
 */
import type { MessageDTO } from "@/lib/im/types";

/** 卡片消息在会话列表里的预览：文本本身已是「[任务]」这类方括号标签时不再叠加「[卡片]」前缀 */
export function cardPreview(text: string): string {
  const t = text.trim();
  return /^\[[^[\]\n]+\]$/.test(t) ? t : `[卡片] ${text}`;
}

/** 未读分隔线：打开会话时的已读位置之后、第一条别人发来的消息；自己发出的消息（含会话里生成的任务卡片）不算新消息 */
export function unreadDividerSeq(items: readonly Pick<MessageDTO, "seq" | "sender">[] | null | undefined, readAtOpen: number, meId: string): number | null {
  return items?.find((m) => m.seq > readAtOpen && m.sender?.id !== meId)?.seq ?? null;
}
