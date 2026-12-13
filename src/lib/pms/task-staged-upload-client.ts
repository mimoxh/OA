/**
 * 新建任务暂存上传的浏览器端实现（无 React / Node 依赖，fetch 可注入，测试直接导入）。
 *
 * 逐件上传：每个 POST /api/pms/tasks/staged-uploads 请求只带一个文件。单件上限 50 MiB（UPLOAD_MAX_BYTES），
 * 请求体连同 multipart 封装始终低于 Next proxy 的请求体缓冲上限（next.config.ts proxyClientMaxBodySize = 60mb），
 * 多份单件合法的大附件 / 内联图片绝不会因为合批超限被截断。任一件失败即撤回本次已暂存的令牌并中止——调用方不得创建任务；
 * 全部成功后，所有令牌随 createTask / createTaskFromMessage 一次性进入原子创建事务。
 */
import { UPLOAD_MAX_BYTES } from "@/lib/docs/upload-formats";
import {
  STAGED_TASK_UPLOAD_LIMITS,
  stagedTaskUploadLimitText,
  type StagedTaskMediaInput,
  type StagedTaskUploadDTO,
  type StagedTaskUploadScope,
} from "./task-staged-media-shared";

export const STAGED_TASK_UPLOADS_URL = "/api/pms/tasks/staged-uploads";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type StagedUploadOptions = { fetch?: FetchLike };
export type StagedUploadItem = { file: Blob; name: string };
export type StagedUploadResult = { ok: true; uploads: StagedTaskUploadDTO[] } | { ok: false; error: string };

const fetcherOf = (opts: StagedUploadOptions): FetchLike => opts.fetch ?? ((input, init) => fetch(input, init));

/** 尽力撤回本人尚未被消费的暂存令牌（失败无妨：未消费的暂存文件过期后由服务端清理） */
export async function discardStagedUploadTokens(tokens: readonly string[], opts: StagedUploadOptions = {}): Promise<void> {
  if (!tokens.length) return;
  try {
    await fetcherOf(opts)(STAGED_TASK_UPLOADS_URL, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tokens }),
    });
  } catch {}
}

/** 同一 scope 的一组文件逐件暂存：先按与服务端相同的件数 / 单件大小限额预检，再一次一个请求顺序上传 */
export async function stageTaskUploads(scope: StagedTaskUploadScope, items: readonly StagedUploadItem[], opts: StagedUploadOptions = {}): Promise<StagedUploadResult> {
  if (items.length > STAGED_TASK_UPLOAD_LIMITS[scope]) return { ok: false, error: stagedTaskUploadLimitText(scope) };
  const tooLarge = items.find((it) => it.file.size > UPLOAD_MAX_BYTES);
  if (tooLarge) return { ok: false, error: `「${tooLarge.name}」超过 50MB 大小限制` };
  const doFetch = fetcherOf(opts);
  const uploads: StagedTaskUploadDTO[] = [];
  for (const it of items) {
    const fd = new FormData();
    fd.set("scope", scope);
    fd.append("files", it.file, it.name);
    let error: string | null = null;
    try {
      const res = await doFetch(STAGED_TASK_UPLOADS_URL, { method: "POST", body: fd });
      const body = (await res.json().catch(() => null)) as { uploads?: StagedTaskUploadDTO[]; error?: string } | null;
      const dto = body?.uploads?.length === 1 ? body.uploads[0] : null;
      if (res.ok && dto?.token) uploads.push(dto);
      else error = body?.error ?? "附件上传失败";
    } catch {
      error = "附件上传失败，请检查网络后重试";
    }
    if (error !== null) {
      await discardStagedUploadTokens(uploads.map((u) => u.token), opts);
      return { ok: false, error };
    }
  }
  return { ok: true, uploads };
}

export type StageTaskDraftMediaArgs = {
  description: string;
  draft: {
    files: readonly File[];
    docs: readonly { docId: string }[];
    imFiles: readonly { attachmentId: string; conversationId: string; messageId?: string | null }[];
  };
  inlineImages: readonly { blobUrl: string; file: File }[];
  includeDocAndIm?: boolean;
};

/**
 * 新建任务提交前统一暂存：描述中仍引用着的临时 blob: 内联图片（scope=INLINE）与本地预选附件（scope=ATTACHMENT）
 * 逐件上传为只对本人有效的暂存令牌，任一上传失败即撤回本次已暂存的全部令牌并返回错误——调用方不得创建任务（0 孤儿任务、0 派单）。
 * 全部成功后返回 createTask 的 media：令牌 + 内联占位，以及预选云文档 / 聊天文件 id（includeDocAndIm=false 时由调用方另行传入），
 * 由服务端在创建任务的同一事务里挂接并改写描述中的图片地址，之后才入队 Orca 首轮接手指令。
 */
export async function stageTaskDraftMedia(
  args: StageTaskDraftMediaArgs,
  opts: StagedUploadOptions = {},
): Promise<{ ok: true; media: StagedTaskMediaInput | undefined } | { ok: false; error: string }> {
  const { description, draft, inlineImages, includeDocAndIm = true } = args;
  const referencedInline = inlineImages.filter((it) => description.includes(it.blobUrl));
  const media: StagedTaskMediaInput = {};
  if (referencedInline.length > 0) {
    const r = await stageTaskUploads("INLINE", referencedInline.map((it) => ({ file: it.file, name: it.file.name || "image.png" })), opts);
    if (!r.ok) return { ok: false, error: `内联图片上传失败，任务未创建：${r.error}` };
    media.inlineImages = referencedInline.map((it, i) => ({ token: r.uploads[i].token, placeholder: it.blobUrl }));
  }
  if (draft.files.length > 0) {
    const r = await stageTaskUploads("ATTACHMENT", draft.files.map((f) => ({ file: f, name: f.name })), opts);
    if (!r.ok) {
      await discardStagedUploadTokens((media.inlineImages ?? []).map((it) => it.token), opts);
      return { ok: false, error: `附件上传失败，任务未创建：${r.error}` };
    }
    media.attachmentTokens = r.uploads.map((u) => u.token);
  }
  if (includeDocAndIm && draft.docs.length > 0) media.docIds = draft.docs.map((d) => d.docId);
  if (includeDocAndIm && draft.imFiles.length > 0) {
    media.imItems = draft.imFiles.map((f) => ({ attachmentId: f.attachmentId, conversationId: f.conversationId, messageId: f.messageId ?? null }));
  }
  return { ok: true, media: Object.keys(media).length ? media : undefined };
}
