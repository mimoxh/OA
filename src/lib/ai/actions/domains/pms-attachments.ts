/**
 * 动作「添加任务附件」：IM 对话里的助手、AI Studio 侧栏与 Hermes MCP 共用。
 * 来源都只是指针（消息、云文档、上传令牌），校验与挂接走 @/lib/pms 的附件服务，权限按提问人判断。
 * 直接给出的文件内容先存成提问人的暂存文件，之后与侧栏上传一样只传令牌：确认卡和计划里没有文件内容。
 */
import { z } from "zod";
import { docHref } from "@/lib/base/core/doc-link";
import type { CardField } from "@/lib/im/types";
import { queueTaskChanged } from "@/lib/im/task-cards";
import { getTaskHref } from "@/lib/pms/links";
import type { ImFileAttachInput, TaskAttachmentKind } from "@/lib/pms/task-attachment-types";
import { checkDocsForTask, checkImFilesForTask, imFilesFromMessages, listTaskAttachments } from "@/lib/pms/task-attachments";
import { taskCode } from "@/lib/pms/task-project";
import { attachStagedTaskMedia, checkStagedTaskUploads, discardStagedTaskUploads, finalizeStagedTaskMedia, stageTaskUpload, TASK_STAGED_UPLOAD_TTL_MS } from "@/lib/pms/task-staged-media";
import { MAX_STAGED_TASK_ATTACHMENTS, type StagedTaskUploadDTO } from "@/lib/pms/task-staged-media-shared";
import { queueAfterCommit } from "@/lib/realtime/buffer";
import { findStepRefs } from "../plan-shared";
import { defineWriteAction, type ActionContext } from "../types";
import { actorOf, asDenied, hasReceiptChannel, ToolDenied } from "./common";
import { canView, findTask, need, projectLabel, requireEdit } from "./pms";

const MAX_POINTERS = 10;
const MAX_FILES = 5;
const MB = 1024 * 1024;
/** 直接给出的文件：单个与合计上限。请求体上限 60MB，base64 会让文件变大三分之一 */
const MAX_FILE_BYTES = 10 * MB;
const MAX_TOTAL_BYTES = 40 * MB;

const KIND_LABELS: Record<TaskAttachmentKind, string> = { IM_FILE: "聊天文件", DOC: "云文档", UPLOAD: "上传的文件" };
const ALREADY_ATTACHED = "这些文件已经在该任务的附件里了";

const directFile = z
  .object({
    name: z.string().trim().min(1).max(200).describe("文件名，带扩展名，如「调研结论.md」"),
    text: z.string().optional().describe("文本类文件的内容"),
    contentBase64: z.string().optional().describe("图片、PDF 等二进制文件内容的 base64"),
  })
  .strict();

const pointers = (max: number, what: string) => z.array(z.string().min(1).max(64)).max(max, `一次最多 ${max} 个${what}`).optional();

/** 解码一个直接给出的文件。Buffer 会默默跳过非法的 base64 字符，所以先自己查一遍 */
function decodeFile({ name, text, contentBase64 }: z.output<typeof directFile>): { name: string; bytes: Buffer } {
  if ((text === undefined) === (contentBase64 === undefined)) throw new ToolDenied(`「${name}」需要在 text 和 contentBase64 中给出且只给出一个`);
  const encoded = contentBase64?.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (encoded && !/^[\w+/-]*={0,2}$/.test(encoded)) throw new ToolDenied(`「${name}」的 contentBase64 不是有效的 base64`);
  const bytes = encoded === undefined ? Buffer.from(text ?? "", "utf8") : Buffer.from(encoded, "base64");
  if (bytes.byteLength > MAX_FILE_BYTES) throw new ToolDenied(`「${name}」超过 10MB，请让用户在任务页上传`);
  return { name, bytes };
}

/** 存成提问人的暂存文件（经过与网页上传相同的格式校验与扫描）；有一个不合格就全部撤回 */
async function stageFiles(ctx: ActionContext, files: z.output<typeof directFile>[]): Promise<StagedTaskUploadDTO[]> {
  const decoded = files.map(decodeFile);
  if (decoded.reduce((sum, f) => sum + f.bytes.byteLength, 0) > MAX_TOTAL_BYTES) throw new ToolDenied("直接给出的文件合计超过 40MB，请分几次添加");
  const staged: StagedTaskUploadDTO[] = [];
  try {
    for (const f of decoded) staged.push(await stageTaskUpload(ctx.client, ctx.user, f));
  } catch (e) {
    await discardStagedTaskUploads(ctx.client, ctx.user, staged.map((s) => s.token));
    throw e;
  }
  return staged;
}

/** 任务的创建人、负责人或协作人。能编辑独立任务的只有这些人（含父任务的） */
async function isInvolved(ctx: ActionContext, t: { id: string; projectId: string | null; reporterId: string; assigneeId: string | null }): Promise<boolean> {
  if (!t.projectId || t.reporterId === ctx.user.id || t.assigneeId === ctx.user.id) return true;
  return !!(await ctx.client.taskCollaborator.count({ where: { taskId: t.id, userId: ctx.user.id } }));
}

type AttachPayload = { taskId: string; projectId: string | null; title: string; imItems: ImFileAttachInput[]; docIds: string[]; uploadTokens: string[] };

const addAttachments = defineWriteAction({
  name: "pms_add_task_attachments",
  access: "write",
  schema: z
    .object({
      taskId: z.string().min(1).max(100).describe("任务 id、「项目编号-序号」或独立任务的「TSK-序号」（先用 pms_list_tasks 获取）"),
      messageIds: pointers(MAX_POINTERS, "聊天文件").describe("会话里图片 / 文件消息的 id（历史消息里「消息 id：」后面的内容），原样填写"),
      docIds: pointers(MAX_POINTERS, "云文档").describe("云文档 id（用 docs_search 获取）"),
      uploadTokens: pointers(MAX_STAGED_TASK_ATTACHMENTS, "上传的文件").describe("用户随消息上传的文件的令牌（tsu_ 开头），原样填写"),
      files: z.array(directFile).max(MAX_FILES, `一次最多直接给出 ${MAX_FILES} 个文件`).optional().describe("由你直接给出内容的新文件，单个不超过 10MB"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canView(ctx),
  guard: need,
  async stash(ctx, { files, uploadTokens = [], ...rest }) {
    if (findStepRefs(files).length) throw new ToolDenied("文件内容里不能引用前面步骤的产出");
    const tokens = [...uploadTokens, ...(await asDenied(() => stageFiles(ctx, files ?? []))).map((s) => s.token)];
    return { ...rest, ...(tokens.length ? { uploadTokens: tokens } : {}) };
  },
  async prepare(ctx, { taskId, messageIds = [], docIds = [], uploadTokens = [], files = [] }) {
    need(ctx);
    const t = await findTask(ctx, taskId);
    await requireEdit(ctx, t);
    if (!messageIds.length && !docIds.length && !uploadTokens.length && !files.length) throw new ToolDenied("请至少给出一个来源：messageIds、docIds、uploadTokens 或 files");
    const actor = actorOf(ctx);
    return asDenied(async () => {
      const chatFiles = await checkImFilesForTask(ctx.client, actor.id, t.id, await imFilesFromMessages(ctx.client, actor.id, messageIds));
      const docs = await checkDocsForTask(ctx.client, actor, t.id, docIds);
      // 直接给出的内容最后才落盘：前面有任何一项不合格都不会留下文件
      const uploads = [...(await checkStagedTaskUploads(ctx.client, actor.id, uploadTokens)), ...(await stageFiles(ctx, files))];
      const fields: CardField[] = [
        ...uploads.map((u) => ({ label: KIND_LABELS.UPLOAD, value: u.fileName })),
        ...docs.map((d) => ({ label: KIND_LABELS.DOC, value: d.title })),
        ...chatFiles.map((f) => ({ label: KIND_LABELS.IM_FILE, value: f.filename })),
      ];
      if (!fields.length) throw new ToolDenied(ALREADY_ATTACHED);
      const payload: AttachPayload = {
        taskId: t.id,
        projectId: t.projectId,
        title: t.title,
        imItems: chatFiles.map(({ attachmentId, conversationId, messageId }) => ({ attachmentId, conversationId, messageId })),
        docIds: docs.map((d) => d.docId),
        uploadTokens: uploads.map((u) => u.token),
      };
      return {
        risk: (await isInvolved(ctx, t)) ? ("L1" as const) : ("L2" as const),
        payload,
        preview: {
          title: `给任务「${t.title}」添加附件`,
          summary: `${taskCode(t)} · ${projectLabel(t.project)}`,
          fields,
          warning: uploads.length ? `上传的文件只保留 ${TASK_STAGED_UPLOAD_TTL_MS / 3600_000} 小时，过期后需要重新上传` : null,
          href: getTaskHref(t),
          confirmLabel: "确认添加",
        },
        context: { entityType: "task", entityId: t.id },
      };
    });
  },
  async execute(ctx, p: AttachPayload) {
    const actor = actorOf(ctx);
    const media = { attachmentTokens: p.uploadTokens, docIds: p.docIds, imItems: p.imItems };
    const { consumed, attachmentIds } = await attachStagedTaskMedia(ctx.client, actor, p.taskId, media);
    if (!attachmentIds.length) throw new ToolDenied(ALREADY_ATTACHED);
    await queueAfterCommit(() => finalizeStagedTaskMedia(consumed));
    await queueTaskChanged(ctx.client, [p.taskId]);
    const added = (await listTaskAttachments(ctx.client, actor, p.taskId)).filter((a) => attachmentIds.includes(a.id));
    return {
      result: {
        title: `给任务「${p.title}」添加附件`,
        href: getTaskHref({ id: p.taskId, projectId: p.projectId }),
        summary: `已添加 ${added.length} 个附件`,
        fields: added.map((a) => ({ label: KIND_LABELS[a.kind], value: a.fileName, href: a.docId ? docHref(a.docId) : a.url })),
        data: { id: p.taskId, taskId: p.taskId, projectId: p.projectId },
      },
      undo: { type: "task_attachments_remove", taskId: p.taskId, attachmentIds },
    };
  },
});

export const taskAttachmentActions = [addAttachments];
