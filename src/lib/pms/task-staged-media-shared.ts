/**
 * 新建任务暂存媒体的客户端 / 服务端共用契约（不含 Node / Prisma 依赖）：
 * 前端在 createTask 之前把本地附件与描述内联图片上传为暂存令牌，createTask 携带令牌在同一写事务里原子挂接。
 */
import { z } from "zod";

/** 暂存上传令牌：`tsu_<uuid>`，只对上传人本人有效 */
export const STAGED_TASK_UPLOAD_TOKEN_RE = /^tsu_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 描述里内联图片的临时占位地址（编辑器生成的 blob: URL），服务端挂接后整体替换为正式附件地址 */
export const STAGED_INLINE_PLACEHOLDER_RE = /^blob:[^\s()<>"'`\\]{1,300}$/;
/** 单次新建任务最多携带的暂存附件 / 内联图片数 */
export const MAX_STAGED_TASK_ATTACHMENTS = 20;
export const MAX_STAGED_TASK_INLINE_IMAGES = 50;

const id = z.string().min(1).max(64);
const token = z.string().regex(STAGED_TASK_UPLOAD_TOKEN_RE, "暂存附件令牌不合法，请重新上传");

export const stagedTaskMediaSchema = z.object({
  attachmentTokens: z.array(token).max(MAX_STAGED_TASK_ATTACHMENTS, `单次最多携带 ${MAX_STAGED_TASK_ATTACHMENTS} 个附件`).optional(),
  inlineImages: z
    .array(z.object({ token, placeholder: z.string().regex(STAGED_INLINE_PLACEHOLDER_RE, "内联图片占位地址不合法") }))
    .max(MAX_STAGED_TASK_INLINE_IMAGES, `单次最多携带 ${MAX_STAGED_TASK_INLINE_IMAGES} 张内联图片`)
    .optional(),
  docIds: z.array(id).max(50, "单次最多关联 50 篇云文档").optional(),
  imItems: z.array(z.object({ attachmentId: id, conversationId: id, messageId: id.nullish() })).max(50, "单次最多关联 50 个聊天文件").optional(),
});

export type StagedTaskMediaInput = z.input<typeof stagedTaskMediaSchema>;

export type StagedTaskUploadDTO = {
  token: string;
  scope: "ATTACHMENT" | "INLINE";
  fileName: string;
  mimeType: string;
  size: number;
  isImage: boolean;
};
