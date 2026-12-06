/**
 * 「转为任务」的纯逻辑：从消息预填任务标题 / 描述，判断消息与会话能否转任务。客户端与测试共用。
 */
import type { ConversationDTO, FileContent, ImageContent, MessageDTO } from "@/lib/im/types";

export const TASK_TITLE_MAX = 60;
const DESCRIPTION_MAX = 5000;

/** 去掉 Markdown 记号与多余空白，作为任务标题的一行文本 */
export function plainTitleLine(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`{1,3}([^`]*)`{1,3}/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** 预填：标题取消息首个非空行（净化 Markdown、截断到 60 字），描述为消息全文；图片 / 文件消息用文件名 */
export function taskDraftFromMessage(msg: Pick<MessageDTO, "type" | "text" | "content">): { title: string; description: string } {
  if (msg.type === "IMAGE" || msg.type === "FILE") {
    const c = (msg.content ?? null) as ImageContent | FileContent | null;
    const name = c?.filename?.trim() || (msg.type === "IMAGE" ? "图片" : "文件");
    return { title: truncate(`处理${msg.type === "IMAGE" ? "图片" : "文件"}：${name}`, TASK_TITLE_MAX), description: `来自聊天中的${msg.type === "IMAGE" ? "图片" : "文件"}：${name}` };
  }
  const text = msg.text ?? "";
  const first = text.split("\n").map(plainTitleLine).find((l) => l.length > 0) ?? "";
  return { title: truncate(first, TASK_TITLE_MAX), description: truncate(text.trim(), DESCRIPTION_MAX) };
}

/** 会话能否转任务 / 新建任务：单聊与群聊（系统通知会话、AI Studio 侧栏会话除外） */
export function canCreateTaskIn(conv: Pick<ConversationDTO, "type" | "studio">): boolean {
  return (conv.type === "DIRECT" || conv.type === "GROUP") && !conv.studio;
}

/** 消息能否转任务：文本 / 图片 / 文件消息，未撤回、不是正在生成中的 AI 回复 */
export function canConvertMessage(msg: Pick<MessageDTO, "type" | "recalled">, streaming = false): boolean {
  return !msg.recalled && !streaming && (msg.type === "TEXT" || msg.type === "IMAGE" || msg.type === "FILE");
}
