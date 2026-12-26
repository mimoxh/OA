/**
 * 任务附件与关联资料的客户端 / 服务端共用类型与纯函数（不含 Node / Prisma 依赖）。
 */
import type { DocPeekSummaryResult } from "@/lib/docs/peek";

export const TASK_ATTACHMENT_KINDS = ["UPLOAD", "DOC", "IM_FILE"] as const;
export type TaskAttachmentKind = (typeof TASK_ATTACHMENT_KINDS)[number];

/** ATTACHMENT 任务的正式附件；INLINE 描述 / 评论里的内联图片；COMMENT 随评论上传的文档，只跟着评论，不进附件列表 */
export const TASK_ATTACHMENT_SCOPES = ["ATTACHMENT", "INLINE", "COMMENT"] as const;
export type TaskAttachmentScope = (typeof TASK_ATTACHMENT_SCOPES)[number];
export const isTaskAttachmentScope = (v: unknown): v is TaskAttachmentScope => (TASK_ATTACHMENT_SCOPES as readonly unknown[]).includes(v);

export type TaskAttachmentDocMeta = DocPeekSummaryResult;

export interface TaskAttachmentDTO {
  id: string;
  taskId: string;
  kind: TaskAttachmentKind;
  scope: TaskAttachmentScope;
  fileName: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  /** 可直接用 <img> 渲染缩略图的安全图片（不含 SVG） */
  isImage: boolean;
  /** UPLOAD / IM_FILE 的受控流式读取地址；DOC 为 null */
  url: string | null;
  downloadUrl: string | null;
  /** kind = DOC 时的云文档 ID 与按当前查看者实时水合的摘要 */
  docId: string | null;
  doc: TaskAttachmentDocMeta | null;
  /**
   * 隐私铁律：仅当当前查看者本身也是原聊天会话成员时才返回定位原消息链接；
   * 非原会话成员恒为 null，且绝不返回原会话名称、发言人或聊天正文。
   */
  sourceMessageHref: string | null;
  /** 文件已读不到（IM_FILE 的原聊天附件丢失或原消息已撤回、上传文件缺失）时为 true */
  unavailable: boolean;
  /** IM_FILE 的原消息已撤回：不给链接，文件名、类型、大小都是占位，不是原文件的信息 */
  recalled: boolean;
  createdById: string;
  createdByName: string;
  createdAt: string;
}

export interface TaskAttachmentSummary {
  images: number;
  files: number;
  docs: number;
  total: number;
}

export interface ImFileAttachInput {
  attachmentId: string;
  conversationId: string;
  messageId?: string | null;
}

export interface ImFileSearchItem {
  attachmentId: string;
  messageId: string;
  conversationId: string;
  conversationName: string;
  conversationType: "DIRECT" | "GROUP";
  kind: "image" | "file";
  fileName: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  url: string;
  senderName: string;
  sentAt: string;
}

export interface ImFileConversationOption {
  id: string;
  name: string;
  type: "DIRECT" | "GROUP";
}

export function isInlineDisplayImageMime(mimeType: string | null | undefined): boolean {
  const base = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  return base === "image/png" || base === "image/jpeg" || base === "image/gif" || base === "image/webp" || base === "image/bmp";
}

export function isImageAttachmentMime(mimeType: string | null | undefined): boolean {
  const base = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  return base.startsWith("image/");
}

export function taskAttachmentFileUrl(taskId: string, attachmentId: string): string {
  return `/api/pms/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}/file`;
}

const FILE_URL = "/api/pms/tasks/([\\w-]+)/attachments/([\\w-]+)/file";
const FILE_URL_RE = new RegExp(`^${FILE_URL}$`);

/** 是不是 taskAttachmentFileUrl 给出的地址 */
export const isTaskAttachmentFileUrl = (href: string): boolean => FILE_URL_RE.test(href);

/** 一段正文里引用的全部任务附件 */
export const taskAttachmentsIn = (text: string): { taskId: string; attachmentId: string }[] =>
  [...text.matchAll(new RegExp(FILE_URL, "g"))].map(([, taskId, attachmentId]) => ({ taskId, attachmentId }));

export function formatTaskAttachmentSummaryText(summary: TaskAttachmentSummary | null | undefined): string {
  if (!summary || summary.total <= 0) return "";
  const parts: string[] = [];
  if (summary.images > 0) parts.push(`🖼️ ${summary.images}`);
  if (summary.files > 0) parts.push(`📄 ${summary.files}`);
  if (summary.docs > 0) parts.push(`📝 ${summary.docs}`);
  return parts.join(" · ");
}
