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

export type StagedTaskUploadScope = "ATTACHMENT" | "INLINE";
/** 按 scope 的单次限额：上传端（POST /api/pms/tasks/staged-uploads、前端逐件暂存）与创建端（createTask 携带的令牌）共用 */
export const STAGED_TASK_UPLOAD_LIMITS: Readonly<Record<StagedTaskUploadScope, number>> = {
  ATTACHMENT: MAX_STAGED_TASK_ATTACHMENTS,
  INLINE: MAX_STAGED_TASK_INLINE_IMAGES,
};
export function stagedTaskUploadLimitText(scope: StagedTaskUploadScope): string {
  return scope === "INLINE" ? `单次最多携带 ${MAX_STAGED_TASK_INLINE_IMAGES} 张内联图片` : `单次最多携带 ${MAX_STAGED_TASK_ATTACHMENTS} 个附件`;
}

const id = z.string().min(1).max(64);
/**
 * 令牌值（及内联占位）在结构层一律放行：格式不合法、伪造、他人、已消费的令牌都由 attachStagedTaskMedia 逐个判定为同形 404，
 * 绝不在结构层提前报出与之不同的错误；占位地址格式在令牌全部判定之后才检查。
 */
const tokenValue = z.unknown();

/** 两条新建任务入口共用的暂存令牌结构（消息转任务只携带这两项，云文档 / 聊天文件另走 docIds / imItems） */
export const stagedTaskUploadsSchema = z.object({
  attachmentTokens: z.array(tokenValue).max(MAX_STAGED_TASK_ATTACHMENTS, stagedTaskUploadLimitText("ATTACHMENT")).optional(),
  inlineImages: z
    .array(z.object({ token: tokenValue, placeholder: z.unknown() }))
    .max(MAX_STAGED_TASK_INLINE_IMAGES, stagedTaskUploadLimitText("INLINE"))
    .optional(),
});

export const stagedTaskMediaSchema = stagedTaskUploadsSchema.extend({
  docIds: z.array(id).max(50, "单次最多关联 50 篇云文档").optional(),
  imItems: z.array(z.object({ attachmentId: id, conversationId: id, messageId: id.nullish() })).max(50, "单次最多关联 50 个聊天文件").optional(),
});

/** 客户端提交形态（服务端一律按 unknown 接收：先按 stagedTaskMediaSchema 解析结构，再逐个判定令牌） */
export type StagedTaskMediaInput = {
  attachmentTokens?: string[];
  inlineImages?: { token: string; placeholder: string }[];
  docIds?: string[];
  imItems?: { attachmentId: string; conversationId: string; messageId?: string | null }[];
};

export type StagedTaskUploadDTO = {
  token: string;
  scope: "ATTACHMENT" | "INLINE";
  fileName: string;
  mimeType: string;
  size: number;
  isImage: boolean;
};
