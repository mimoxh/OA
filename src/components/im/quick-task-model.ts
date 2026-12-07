/**
 * 「转为任务」的纯逻辑：从消息预填任务标题 / 描述 / 待关联资料（图片、文件、分享的云文档），
 * 判断消息与会话能否转任务。客户端与测试共用。
 */
import { parseDocLinkId, splitDocLinks } from "@/lib/base/core/doc-link";
import type { ConversationDTO, FileContent, ImageContent, MessageDTO } from "@/lib/im/types";
import { isInlineDisplayImageMime } from "@/lib/pms/task-attachment-types";
import type { DraftAttachments } from "@/components/pms/task-draft-attachments";

export const TASK_TITLE_MAX = 60;
const DESCRIPTION_MAX = 50000;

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

/** 从文本消息中提取所有关联的云文档 ID（msg.links 含 document + 正文 /docs/<id> 链接，去重保序） */
export function extractDocIdsFromMessage(msg: Pick<MessageDTO, "type" | "text"> & { links?: MessageDTO["links"] }): string[] {
  if (msg.type !== "TEXT") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const link of msg.links ?? []) {
    if (link.type === "document" && link.id && !seen.has(link.id)) {
      seen.add(link.id);
      out.push(link.id);
    }
  }
  for (const seg of splitDocLinks(msg.text ?? "")) {
    if (seg.type === "doc" && !seen.has(seg.docId)) {
      seen.add(seg.docId);
      out.push(seg.docId);
    }
  }
  return out;
}

/** 是否是默认干巴巴的「分享了文档」或纯云文档链接首行 */
export function isGenericDocShareLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed === "分享了文档" || trimmed === "分享了云文档") return true;
  return parseDocLinkId(trimmed) !== null;
}

/** 从聊天消息自动预填待关联的聊天图片/文件或云文档 */
export function prefillAttachmentsFromMessage(
  msg: Pick<MessageDTO, "id" | "conversationId" | "type" | "text" | "content"> & { links?: MessageDTO["links"] },
): DraftAttachments {
  if (msg.type === "IMAGE" || msg.type === "FILE") {
    const c = (msg.content ?? null) as ImageContent | FileContent | null;
    if (c && typeof c.attachmentId === "string" && c.attachmentId) {
      const fileName = c.filename?.trim() || (msg.type === "IMAGE" ? "图片" : "文件");
      const mimeType = c.mimeType || (msg.type === "IMAGE" ? "image/png" : "application/octet-stream");
      return {
        files: [],
        docs: [],
        imFiles: [
          {
            attachmentId: c.attachmentId,
            conversationId: msg.conversationId,
            messageId: msg.id,
            fileName,
            mimeType,
            size: typeof c.size === "number" ? c.size : 0,
            isImage: msg.type === "IMAGE" || isInlineDisplayImageMime(mimeType),
            previewUrl: c.url || `/api/im/files/${c.attachmentId}`,
          },
        ],
      };
    }
    return { files: [], docs: [], imFiles: [] };
  }

  const docIds = extractDocIdsFromMessage(msg);
  return {
    files: [],
    docs: docIds.map((docId) => ({ docId })),
    imFiles: [],
  };
}

/** 预填：标题取消息首个非空行（净化 Markdown、截断到 60 字），描述为消息全文；图片 / 文件消息用文件名；分享云文档消息优化默认标题 */
export function taskDraftFromMessage(
  msg: Pick<MessageDTO, "type" | "text" | "content"> & { links?: MessageDTO["links"] },
  opts: { docTitle?: string | null } = {},
): { title: string; description: string } {
  if (msg.type === "IMAGE" || msg.type === "FILE") {
    const c = (msg.content ?? null) as ImageContent | FileContent | null;
    const name = c?.filename?.trim() || (msg.type === "IMAGE" ? "图片" : "文件");
    return {
      title: truncate(`处理${msg.type === "IMAGE" ? "图片" : "文件"}：${name}`, TASK_TITLE_MAX),
      description: `来自聊天中的${msg.type === "IMAGE" ? "图片" : "文件"}：${name}`,
    };
  }
  const text = msg.text ?? "";
  const first = text.split("\n").map(plainTitleLine).find((l) => l.length > 0) ?? "";
  const docIds = extractDocIdsFromMessage(msg);
  if (docIds.length > 0 && isGenericDocShareLine(first)) {
    const docTitle = opts.docTitle?.trim();
    const title = truncate(docTitle ? `处理文档：${docTitle}` : "跟进云文档", TASK_TITLE_MAX);
    const trimmed = text.trim();
    const description =
      trimmed === "分享了文档" || trimmed === "分享了云文档"
        ? docTitle
          ? `关联云文档：${docTitle}\n/docs/${docIds[0]}`
          : `/docs/${docIds[0]}`
        : truncate(trimmed, DESCRIPTION_MAX);
    return { title, description };
  }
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
