/**
 * 任务附件上传的浏览器端公共层（无 React 依赖）：附件面板、评论框、新建任务草稿条与「添加资料」弹窗共用同一套预检和上传。
 * 一个请求只带一个文件：各自有进度、可单独取消和重试，请求体也不会合批超过 Next proxy 的上限。
 */
import { UPLOAD_MAX_BYTES, uploadFormatOf } from "@/lib/docs/upload-formats";
import { isInlineDisplayImageMime, type TaskAttachmentDTO, type TaskAttachmentScope } from "./task-attachment-types";
import type { StagedTaskUploadDTO, StagedTaskUploadScope } from "./task-staged-media-shared";
import { STAGED_TASK_UPLOADS_URL } from "./task-staged-upload-client";

export const MAX_FILES_PER_BATCH = 20;
/** 描述 / 评论的内联图片，不含 SVG */
export const INLINE_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/bmp,.png,.jpg,.jpeg,.webp,.gif,.bmp";

export const isInlineImageFile = (f: File): boolean => (f.type ? isInlineDisplayImageMime(f.type) : /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name));

export type RejectedUpload = { file: File; reason: string };

/** 上传前预检，规则与服务端 checkUpload 一致（文件头只有服务端能查）。件数只算通过的文件 */
export function validateTaskUploadFiles(files: readonly File[], opts: { scope: TaskAttachmentScope; maxFiles?: number }): { accepted: File[]; rejected: RejectedUpload[] } {
  const maxFiles = opts.maxFiles ?? MAX_FILES_PER_BATCH;
  const accepted: File[] = [];
  const rejected: RejectedUpload[] = [];
  for (const file of files) {
    const reason =
      file.size === 0
        ? `「${file.name}」是空文件`
        : file.size > UPLOAD_MAX_BYTES
          ? `「${file.name}」超过 50MB 大小限制`
          : opts.scope === "INLINE" && !isInlineImageFile(file)
            ? "内联插图仅支持 PNG / JPG / WebP / GIF / BMP 格式图片"
            : !uploadFormatOf(file.name)
              ? `不支持上传「${file.name}」这种格式`
              : accepted.length >= maxFiles
                ? `一次最多添加 ${MAX_FILES_PER_BATCH} 个文件，多出的没有添加`
                : null;
    if (reason) rejected.push({ file, reason });
    else accepted.push(file);
  }
  return { accepted, rejected };
}

/** 把被拒的原因合成一句提示；没有被拒的返回 null */
export function rejectedUploadsText(rejected: readonly RejectedUpload[]): string | null {
  const reasons = [...new Set(rejected.map((r) => r.reason))];
  if (!reasons.length) return null;
  return reasons.length > 1 ? `${reasons[0]}，另有 ${reasons.length - 1} 个问题：${reasons.slice(1, 3).join("；")}` : reasons[0];
}

export class TaskUploadError extends Error {
  constructor(
    readonly code: "http" | "network" | "canceled",
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = "TaskUploadError";
  }
}

const STATUS_TEXT: Record<number, string> = {
  400: "上传请求不正确，请重新选择文件",
  401: "登录已失效，请重新登录后再上传",
  403: "没有上传到该任务的权限",
  404: "任务不存在或无权访问",
  410: "暂存附件已过期，请重新上传",
  413: "文件超过 50MB 大小限制",
  415: "不支持这种格式，或文件内容与扩展名不符",
  422: "文件未通过安全检查",
};

export type TaskUploadHandle<T> = { promise: Promise<T>; abort: () => void };

type UploadParams = {
  file: File;
  width?: number | null;
  height?: number | null;
  /** 已发送的百分比 0–100；100 之后服务端还要校验和落库 */
  onProgress?: (percent: number) => void;
  createXhr?: () => XMLHttpRequest;
};
type DirectParams = UploadParams & { mode: "direct"; taskId: string; scope: TaskAttachmentScope };
type StagedParams = UploadParams & { mode: "staged"; scope: StagedTaskUploadScope };

/** 上传一个文件：direct 直接挂到任务上，staged 暂存成令牌供新建任务携带。失败一律以 TaskUploadError 拒绝，message 可直接给用户看 */
export function uploadTaskFileWithProgress(params: DirectParams): TaskUploadHandle<TaskAttachmentDTO>;
export function uploadTaskFileWithProgress(params: StagedParams): TaskUploadHandle<StagedTaskUploadDTO>;
export function uploadTaskFileWithProgress(params: DirectParams | StagedParams): TaskUploadHandle<TaskAttachmentDTO | StagedTaskUploadDTO> {
  const xhr = params.createXhr?.() ?? new XMLHttpRequest();
  const promise = new Promise<TaskAttachmentDTO | StagedTaskUploadDTO>((resolve, reject) => {
    xhr.open("POST", params.mode === "direct" ? `/api/pms/tasks/${encodeURIComponent(params.taskId)}/attachments` : STAGED_TASK_UPLOADS_URL);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) params.onProgress?.(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let body: { attachment?: TaskAttachmentDTO | null; uploads?: StagedTaskUploadDTO[]; error?: unknown } | null = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // 网关返回的错误页不是 JSON，按状态码说明
      }
      const created = params.mode === "direct" ? body?.attachment : body?.uploads?.[0];
      if (xhr.status >= 200 && xhr.status < 300 && created) return resolve(created);
      const message = typeof body?.error === "string" && body.error ? body.error : (STATUS_TEXT[xhr.status] ?? "上传失败，请稍后重试");
      reject(new TaskUploadError("http", message, xhr.status));
    };
    xhr.onerror = () => reject(new TaskUploadError("network", "网络错误，上传失败"));
    xhr.onabort = () => reject(new TaskUploadError("canceled", "已取消上传"));
    const form = new FormData();
    form.set("scope", params.scope);
    if (params.width && params.height) {
      // 两个接口的尺寸字段名不同
      const plural = params.mode === "staged" ? "s" : "";
      form.set(`width${plural}`, String(params.width));
      form.set(`height${plural}`, String(params.height));
    }
    form.append("files", params.file, params.file.name);
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}
