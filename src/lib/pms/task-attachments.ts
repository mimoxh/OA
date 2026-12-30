/**
 * 任务附件与关联资料核心服务（不依赖 next/*，页面加载器、API 路由、IM 转任务与测试共用）：
 * - UPLOAD：复用 checkUpload 魔数+扩展名双校验（≤50MB），原子写入 $ATTACHMENT_DIR/task-files/<uuid>；
 * - DOC：添加时校验 getDocAccess（排除回收站与 kind="row"），读取时按查看者实时水合（无权返回 forbidden，绝不泄露标题）；
 * - IM_FILE：添加时校验 assertEditTask + requireMember + 未撤回 IMAGE/FILE 消息 + Attachment 归属会话；
 *   读取文件仅校验 canViewTask（1A 跨成员共享文件本身），且对非原会话成员 0 泄露原会话名称、发言人或聊天正文；
 *   原消息撤回后任何人都读不到文件，列表里也不再有原文件名（recalledAttachmentIds，桥接节点同样适用）；
 * - INLINE：描述/评论富文本内联插图，与显式 ATTACHMENT 共用 canViewTask 鉴权与级联清盘，但互不污染；
 * - COMMENT：随评论上传的文档，同样只由正文里的链接引用；删评论后不再被引用的 INLINE / COMMENT 一起清掉；
 * - 同一任务同一用途（scope）里上传的文件不重名：addTaskAttachment 在写事务里自动加序号，返回值与审计都是最终名；
 * - 增删附件一律在写事务里留审计（addTaskAttachment / deleteTaskAttachment），任务动态里也看得到；
 * - 删除任务 / 项目时同步清理 UPLOAD 磁盘物理文件。
 */
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { Prisma, TaskAttachment } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { getDocAccess, type DocUser } from "@/lib/docs/access";
import { peekDocument } from "@/lib/docs/peek";
import { canInlineFile, checkUpload, responseMediaType, uploadFormatOf } from "@/lib/docs/upload-formats";
import { fileExtension, MEDIA_MIME_BY_EXT } from "@/lib/file-preview/kinds";
import { rangeResponseInit } from "@/lib/file-preview/range";
import { branchVisibleWhere, canViewBranchMessage, viewerVisibleOrcaBotIds } from "@/lib/orca/group-branch";
import { runSqliteImmediateTx } from "@/lib/orca/v3/tx";
import { queueAfterCommit } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { getStorage, parseImageDim, SAFE_INLINE_IMAGES } from "@/lib/storage";
import { scanAttachment } from "./attachment-scan";
import { sourceMessageHref } from "./links";
import { assertEditTask, canViewTask, type TaskActor } from "./task-access";
import {
  isImageAttachmentMime,
  isInlineDisplayImageMime,
  taskAttachmentFileUrl,
  taskAttachmentsIn,
  type ImFileAttachInput,
  type TaskAttachmentDTO,
  type TaskAttachmentKind,
  type TaskAttachmentScope,
  type TaskAttachmentSummary,
} from "./task-attachment-types";

export class TaskAttachmentError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "TaskAttachmentError";
  }
}

export type TaskAttachmentActor = TaskActor & DocUser & { name: string };
export type TaskAttachmentViewer = ScopeSubject & DocUser;

const STORAGE_PATH_RE = /^task-files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_INLINE_MEDIA = new Set(Object.values(MEDIA_MIME_BY_EXT));
const MAX_BATCH_DOCS = 50;
const MAX_BATCH_IM_FILES = 50;
/** 评论里选了文件却一直没把评论发出去：超过这个时长仍没人引用就清掉 */
const UNSENT_COMMENT_FILE_MS = 24 * 3600_000;

// ───────────── 本地磁盘存储（$ATTACHMENT_DIR/task-files/<uuid>） ─────────────

function attachmentRootDir(): string {
  const dir = process.env.ATTACHMENT_DIR ?? "storage/attachments";
  return path.isAbsolute(dir) ? dir : path.join(/*turbopackIgnore: true*/ process.cwd(), dir);
}

export function taskFilesDir(): string {
  return path.join(attachmentRootDir(), "task-files");
}

/** 新建任务暂存媒体的元数据目录（$ATTACHMENT_DIR/task-staging/<uuid>.json；文件本体按正式形态写在 task-files/<uuid>） */
export function taskStagingDir(): string {
  return path.join(attachmentRootDir(), "task-staging");
}

export function resolveTaskUploadPath(storagePath: string): string {
  if (!STORAGE_PATH_RE.test(storagePath)) throw new TaskAttachmentError(400, "非法的文件存储路径");
  const base = path.resolve(attachmentRootDir());
  const full = path.resolve(base, storagePath);
  if (!full.startsWith(base + path.sep)) throw new TaskAttachmentError(400, "非法的文件存储路径");
  return full;
}

/** 先写临时文件再改名。写盘失败或请求中断（signal）时删掉临时文件再抛出 */
export async function writeTaskUploadFile(bytes: Uint8Array, signal?: AbortSignal): Promise<{ storagePath: string; sha256: string }> {
  const id = randomUUID();
  const storagePath = `task-files/${id}`;
  const dir = taskFilesDir();
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${id}.tmp-${randomUUID()}`);
  try {
    await writeFile(tmp, bytes, { signal });
    await rename(tmp, resolveTaskUploadPath(storagePath));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  return { storagePath, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function removeTaskUploadFile(storagePath: string | null | undefined): Promise<void> {
  if (!storagePath || !STORAGE_PATH_RE.test(storagePath)) return;
  await unlink(resolveTaskUploadPath(storagePath)).catch(() => {});
}

/** 收集任务（及子任务）下全部本地上传附件路径，供删任务 / 删项目提交后物理清盘 */
export async function collectTaskUploadPaths(client: DbClient, taskIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(taskIds)].filter(Boolean);
  if (!ids.length) return [];
  const rows = await client.taskAttachment.findMany({
    where: { taskId: { in: ids }, kind: "UPLOAD", storagePath: { not: null } },
    select: { storagePath: true },
  });
  return rows.map((r) => r.storagePath).filter((p): p is string => !!p && STORAGE_PATH_RE.test(p));
}

export async function purgeTaskUploadFiles(storagePaths: readonly (string | null | undefined)[]): Promise<number> {
  let removed = 0;
  for (const p of storagePaths) {
    if (!p || !STORAGE_PATH_RE.test(p)) continue;
    await removeTaskUploadFile(p);
    removed += 1;
  }
  return removed;
}

// ───────────── 权限与辅助 ─────────────

export async function requireEditableTask(client: DbClient, user: TaskActor, taskId: string) {
  if (!taskId || taskId.length > 64) throw new TaskAttachmentError(404, "任务不存在或无权访问");
  const task = await client.task.findUnique({
    where: { id: taskId },
    select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
  });
  if (!task || !(await canViewTask(client, user, taskId))) throw new TaskAttachmentError(404, "任务不存在或无权访问");
  try {
    await assertEditTask(client, user, task);
  } catch (e) {
    throw new TaskAttachmentError(403, e instanceof Error ? e.message : "没有编辑该任务的权限");
  }
  return task;
}

export async function nextTaskAttachmentSortOrder(client: DbClient, taskId: string): Promise<number> {
  const agg = await client.taskAttachment.aggregate({ where: { taskId }, _max: { sortOrder: true } });
  return (agg._max.sortOrder ?? -1) + 1;
}

/**
 * 附件增删留痕，记在任务上，因此也出现在任务动态里。动态对所有能看任务的人可见，所以不写云文档标题和来源会话名。
 * 内联图片跟随描述 / 评论的修改，不单独留痕。
 */
async function auditTaskAttachment(client: DbClient, action: "attachment_added" | "attachment_removed", row: TaskAttachment, userId: string | null): Promise<void> {
  if (row.scope === "INLINE") return;
  const verb = action === "attachment_removed" ? "移除了" : row.kind === "UPLOAD" ? "添加了" : "关联了";
  const what = row.kind === "DOC" ? "一篇云文档" : `${row.kind === "IM_FILE" ? "聊天文件" : row.scope === "COMMENT" ? "评论附件" : "附件"}「${row.fileName}」`;
  await audit(client, { entityType: "task", entityId: row.taskId, action, detail: verb + what, userId });
}

export const ATTACHMENT_NAME_MAX = 200;
/** 点后面超过这个长度就不当扩展名（多半是带句点的长标题） */
const EXTENSION_MAX = 32;

/** 主体与扩展名（含点）。没有扩展名、仅以点开头（.env）或以点结尾的整个算主体 */
function splitAttachmentName(name: string): [stem: string, ext: string] {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 && name.length - dot <= EXTENSION_MAX ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** 主体 + 后缀，总长不超过上限：只截主体，不切断代理对 */
function joinAttachmentName(stem: string, suffix: string): string {
  let kept = stem.slice(0, ATTACHMENT_NAME_MAX - suffix.length);
  if (kept.length < stem.length && /[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  return kept + suffix;
}

/** 过长的文件名截短主体，保留扩展名 */
export const clampAttachmentFileName = (name: string): string => joinAttachmentName(...splitAttachmentName(name));

/** 与 existingNames 重名（不分大小写）时在扩展名前加 (1)、(2)…，取最小的可用序号 */
export function dedupeAttachmentFileName(rawName: string, existingNames: Iterable<string>): string {
  const key = (name: string) => name.normalize("NFC").toLowerCase();
  const taken = new Set(Array.from(existingNames, key));
  const [stem, ext] = splitAttachmentName(rawName);
  let name = joinAttachmentName(stem, ext);
  for (let n = 1; taken.has(key(name)); n += 1) name = joinAttachmentName(stem, ` (${n})${ext}`);
  return name;
}

/**
 * 落一行附件并留痕：所有入口（上传、云文档、聊天文件、暂存挂接）都经过这里。调用方须在写事务里，附件与审计同时成立或同时回滚。
 * UPLOAD 与同任务同 scope 已上传的文件重名时自动加序号；只和 UPLOAD 比，否则改名会透露查看者无权看到的云文档标题或已撤回的文件名
 */
export async function addTaskAttachment(tx: DbClient, actorId: string, data: Omit<Prisma.TaskAttachmentUncheckedCreateInput, "createdById">): Promise<TaskAttachment> {
  let fileName = data.fileName;
  if (data.kind === "UPLOAD") {
    const siblings = await tx.taskAttachment.findMany({ where: { taskId: data.taskId, scope: data.scope, kind: "UPLOAD" }, select: { fileName: true } });
    fileName = dedupeAttachmentFileName(fileName, siblings.map((s) => s.fileName));
  }
  const row = await tx.taskAttachment.create({ data: { ...data, fileName, createdById: actorId } });
  await auditTaskAttachment(tx, "attachment_added", row, actorId);
  return row;
}

/** 原聊天消息已撤回的附件 id。每条读取附件的路径都要先问它：撤回即收回，内容和文件信息都不再给任何人看 */
export async function recalledAttachmentIds(client: DbClient, rows: readonly Pick<TaskAttachment, "id" | "imMessageId">[]): Promise<Set<string>> {
  const messageIds = [...new Set(rows.flatMap((r) => r.imMessageId ?? []))];
  if (!messageIds.length) return new Set();
  const recalled = new Set((await client.message.findMany({ where: { id: { in: messageIds }, recalledAt: { not: null } }, select: { id: true } })).map((m) => m.id));
  return new Set(rows.filter((r) => r.imMessageId && recalled.has(r.imMessageId)).map((r) => r.id));
}

/** 已撤回的附件在列表里的占位 */
const RECALLED_FILE = { fileName: "已撤回的文件", mimeType: "application/octet-stream", size: 0, width: null, height: null };

// ───────────── 水合列表 DTO（含实时云文档权限与聊天隐私隔离） ─────────────

async function hydrateAttachments(client: DbClient, viewer: TaskAttachmentViewer, rows: TaskAttachment[]): Promise<TaskAttachmentDTO[]> {
  if (!rows.length) return [];

  const creatorIds = [...new Set(rows.map((r) => r.createdById))];
  const imConvIds = [...new Set(rows.filter((r) => r.kind === "IM_FILE" && r.imConversationId).map((r) => r.imConversationId!))];
  const imAttIds = [...new Set(rows.filter((r) => r.kind === "IM_FILE" && r.imAttachmentId).map((r) => r.imAttachmentId!))];

  const [creators, memberships, existingImAtts, recalledIds] = await Promise.all([
    creatorIds.length ? client.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    imConvIds.length
      ? client.conversationMember.findMany({
          where: { userId: viewer.id, conversationId: { in: imConvIds } },
          select: { conversationId: true },
        })
      : Promise.resolve([]),
    imAttIds.length
      ? client.attachment.findMany({ where: { id: { in: imAttIds } }, select: { id: true } })
      : Promise.resolve([]),
    recalledAttachmentIds(client, rows),
  ]);

  const creatorNames = new Map(creators.map((u) => [u.id, u.name]));
  const myConvIds = new Set(memberships.map((m) => m.conversationId));
  const validImAttIds = new Set(existingImAtts.map((a) => a.id));

  // 只为当前查看者本人也在其中的原会话查消息位置，用于「定位原聊天消息」；非成员不查也不暴露任何会话元数据
  const myMsgIds = [
    ...new Set(
      rows
        .filter((r) => r.kind === "IM_FILE" && r.imConversationId && myConvIds.has(r.imConversationId) && r.imMessageId)
        .map((r) => r.imMessageId!),
    ),
  ];
  const msgs = myMsgIds.length
    ? await client.message.findMany({
        where: { id: { in: myMsgIds } },
        select: { id: true, conversationId: true, seq: true, threadRootId: true, recalledAt: true },
      })
    : [];
  const msgById = new Map(msgs.map((m) => [m.id, m]));

  // 云文档按当前查看者实时水合权限（并发去重）
  const docIds = [...new Set(rows.filter((r) => r.kind === "DOC" && r.docId).map((r) => r.docId!))];
  const docResults = new Map<string, Awaited<ReturnType<typeof peekDocument>>>();
  await Promise.all(
    docIds.map(async (docId) => {
      const peek = await peekDocument(viewer, docId, { summary: true }, client);
      docResults.set(docId, peek);
    }),
  );

  return rows.map((r): TaskAttachmentDTO => {
    const kind = r.kind as TaskAttachmentKind;
    const scope = r.scope as TaskAttachmentScope;
    const createdByName = creatorNames.get(r.createdById) ?? "已注销成员";

    if (kind === "DOC") {
      const peek = r.docId ? (docResults.get(r.docId) ?? { status: "not_found" as const }) : { status: "not_found" as const };
      // 隐私保护：无权或已删除的云文档绝不返回落库的旧标题
      const fileName = peek.status === "ok" ? peek.title : peek.status === "forbidden" ? "无权限访问的文档" : "文档已删除";
      return {
        id: r.id,
        taskId: r.taskId,
        kind,
        scope,
        fileName,
        mimeType: "application/x-oa-doc",
        size: peek.status === "ok" && peek.fileMeta ? peek.fileMeta.size : 0,
        width: null,
        height: null,
        isImage: false,
        url: null,
        downloadUrl: null,
        docId: r.docId,
        doc: peek,
        sourceMessageHref: null,
        unavailable: peek.status === "not_found",
        recalled: false,
        createdById: r.createdById,
        createdByName,
        createdAt: r.createdAt.toISOString(),
      };
    }

    const url = taskAttachmentFileUrl(r.taskId, r.id);
    const recalled = recalledIds.has(r.id);
    const file = recalled ? RECALLED_FILE : r;
    const unavailable = recalled || (kind === "IM_FILE" ? !r.imAttachmentId || !validImAttIds.has(r.imAttachmentId) : !r.storagePath);

    let href: string | null = null;
    if (kind === "IM_FILE" && r.imConversationId && myConvIds.has(r.imConversationId)) {
      const msg = r.imMessageId ? msgById.get(r.imMessageId) : undefined;
      if (msg && msg.conversationId === r.imConversationId && !msg.recalledAt) {
        href = sourceMessageHref({ conversationId: r.imConversationId, seq: msg.seq, threadRootId: msg.threadRootId });
      } else {
        href = sourceMessageHref({ conversationId: r.imConversationId });
      }
    }

    return {
      id: r.id,
      taskId: r.taskId,
      kind,
      scope,
      fileName: file.fileName,
      mimeType: file.mimeType,
      size: file.size,
      width: file.width,
      height: file.height,
      isImage: isInlineDisplayImageMime(file.mimeType),
      url: unavailable ? null : url,
      downloadUrl: unavailable ? null : `${url}?download=1`,
      docId: null,
      doc: null,
      sourceMessageHref: href,
      unavailable,
      recalled,
      createdById: r.createdById,
      createdByName,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

// ───────────── 列表 ─────────────

export async function listTaskAttachments(
  client: DbClient,
  viewer: TaskAttachmentViewer,
  taskId: string,
  opts: { scope?: TaskAttachmentScope | "ALL" } = {},
): Promise<TaskAttachmentDTO[]> {
  if (!taskId || taskId.length > 64 || !(await canViewTask(client, viewer, taskId))) {
    throw new TaskAttachmentError(404, "任务不存在或无权访问");
  }
  const scope = opts.scope ?? "ATTACHMENT";
  const rows = await client.taskAttachment.findMany({
    where: { taskId, ...(scope !== "ALL" ? { scope } : {}) },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return hydrateAttachments(client, viewer, rows);
}

// ───────────── 本地上传（UPLOAD，支持 ATTACHMENT 与 INLINE） ─────────────

/** 上传文件落盘前的全部检查（正式上传与暂存上传共用）：魔数 + 扩展名、内联仅限安全图片、扫描钩子。返回规范化的文件名与类型 */
export async function vetTaskUpload(actorId: string, file: { name: string; bytes: Uint8Array }, scope: TaskAttachmentScope): Promise<{ fileName: string; mediaType: string }> {
  // 先截短主体：checkUpload 对超长名从尾部截，会把扩展名截掉
  const check = checkUpload(clampAttachmentFileName(file.name.split(/[\\/]/).pop() ?? ""), file.bytes);
  if (!check.ok) throw new TaskAttachmentError(check.status, check.error);
  if (scope === "INLINE" && !isInlineDisplayImageMime(check.mediaType)) {
    throw new TaskAttachmentError(415, "富文本内联插图仅支持 PNG / JPG / WebP / GIF / BMP 图片");
  }
  const scan = await scanAttachment({ fileName: check.fileName, mimeType: check.mediaType, bytes: file.bytes, actorId });
  if (!scan.ok) throw new TaskAttachmentError(422, `「${check.fileName}」未通过安全检查：${scan.reason}`);
  return check;
}

export async function uploadTaskAttachment(
  client: DbClient,
  actor: TaskAttachmentActor,
  taskId: string,
  file: { name: string; bytes: Uint8Array; width?: number | null; height?: number | null },
  /** signal：客户端取消上传时不再落库，已写的文件删掉 */
  opts: { scope?: TaskAttachmentScope; signal?: AbortSignal } = {},
): Promise<TaskAttachmentDTO> {
  await requireEditableTask(client, actor, taskId);
  const scope = opts.scope ?? "ATTACHMENT";

  const check = await vetTaskUpload(actor.id, file, scope);

  const { storagePath, sha256 } = await writeTaskUploadFile(file.bytes, opts.signal);
  let created: TaskAttachment;
  let unsent: string[] = [];
  try {
    created = await runSqliteImmediateTx(client, async (tx) => {
      opts.signal?.throwIfAborted();
      if (scope === "COMMENT") unsent = await removeUnreferencedUploads(tx, { taskId, scope, createdAt: { lt: new Date(Date.now() - UNSENT_COMMENT_FILE_MS) } }, null);
      return addTaskAttachment(tx, actor.id, {
        taskId,
        kind: "UPLOAD",
        scope,
        storagePath,
        fileName: check.fileName,
        mimeType: check.mediaType,
        size: file.bytes.byteLength,
        width: isImageAttachmentMime(check.mediaType) ? parseImageDim(file.width) : null,
        height: isImageAttachmentMime(check.mediaType) ? parseImageDim(file.height) : null,
        sha256,
        sortOrder: await nextTaskAttachmentSortOrder(tx, taskId),
      });
    });
  } catch (e) {
    await removeTaskUploadFile(storagePath);
    throw e;
  }
  await queueAfterCommit(() => purgeTaskUploadFiles(unsent));
  const [dto] = await hydrateAttachments(client, actor, [created]);
  return dto;
}

// ───────────── 关联 OA 云文档（DOC） ─────────────

/** 校验要关联的云文档，返回还没挂在该任务上的那些。任务的编辑权由调用方校验 */
export async function checkDocsForTask(client: DbClient, actor: DocUser, taskId: string, docIds: readonly string[]): Promise<{ docId: string; title: string }[]> {
  const uniqueIds = [...new Set(docIds.map((id) => id.trim()).filter(Boolean))].slice(0, MAX_BATCH_DOCS);
  if (!uniqueIds.length) return [];

  const existingRows = await client.taskAttachment.findMany({
    where: { taskId, kind: "DOC", docId: { in: uniqueIds } },
    select: { docId: true },
  });
  const existingDocIds = new Set(existingRows.map((r) => r.docId).filter((x): x is string => !!x));

  // 先全量校验调用人对每篇 docId 的访问权限（防止通过重复跳过探测他人私有文档）
  const validated: { docId: string; title: string }[] = [];
  for (const docId of uniqueIds) {
    if (docId.length > 64) throw new TaskAttachmentError(400, "云文档 ID 不合法");
    const access = await getDocAccess(actor, docId, client);
    if (!access || access.doc.deletedAt || !access.access.canView) {
      throw new TaskAttachmentError(403, "无权访问该云文档或文档不存在");
    }
    if (access.doc.kind === "row") {
      throw new TaskAttachmentError(422, "不支持直接关联多维表格行记录，请关联所属多维表格或文档");
    }
    if (!existingDocIds.has(docId)) {
      validated.push({ docId, title: access.doc.title || "无标题" });
    }
  }
  return validated;
}

export async function attachDocsToTask(
  client: DbClient,
  actor: TaskAttachmentActor,
  taskId: string,
  docIds: readonly string[],
): Promise<TaskAttachmentDTO[]> {
  await requireEditableTask(client, actor, taskId);
  const validated = await checkDocsForTask(client, actor, taskId, docIds);
  if (!validated.length) return [];

  const created = await runSqliteImmediateTx(client, async (tx) => {
    let sortOrder = await nextTaskAttachmentSortOrder(tx, taskId);
    const rows: TaskAttachment[] = [];
    for (const item of validated) {
      rows.push(await addTaskAttachment(tx, actor.id, { taskId, kind: "DOC", scope: "ATTACHMENT", docId: item.docId, fileName: item.title, mimeType: "application/x-oa-doc", size: 0, sortOrder: sortOrder++ }));
    }
    return rows;
  });
  return hydrateAttachments(client, actor, created);
}

// ───────────── 关联 OA 聊天文件 / 图片（IM_FILE） ─────────────

function messageAttachmentId(contentJson: string): string | null {
  try {
    const parsed = JSON.parse(contentJson) as { attachmentId?: unknown } | null;
    return typeof parsed?.attachmentId === "string" ? parsed.attachmentId : null;
  } catch {
    return null;
  }
}

/** 图片 / 文件消息的 id → 聊天文件引用。不存在、不在会话里、私密支线的消息回应相同；能否关联到任务由 checkImFilesForTask 判断 */
export async function imFilesFromMessages(client: DbClient, actorId: string, messageIds: readonly string[]): Promise<ImFileAttachInput[]> {
  const ids = [...new Set(messageIds)];
  const rows = await client.message.findMany({
    where: { id: { in: ids }, orcaBranchBotId: null, conversation: { members: { some: { userId: actorId } } } },
    select: { id: true, conversationId: true, type: true, content: true },
  });
  const byId = new Map(rows.map((m) => [m.id, m]));
  return ids.map((id) => {
    const msg = byId.get(id);
    if (!msg) throw new TaskAttachmentError(404, "消息不存在，或你不在它所在的会话里");
    const attachmentId = msg.type === "IMAGE" || msg.type === "FILE" ? messageAttachmentId(msg.content) : null;
    if (!attachmentId) throw new TaskAttachmentError(422, "该消息不是图片或文件消息");
    return { attachmentId, conversationId: msg.conversationId, messageId: msg.id };
  });
}

type CheckedImFile = {
  attachmentId: string;
  conversationId: string;
  messageId: string;
  filename: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
};

/** 校验要关联的聊天文件，返回还没挂在该任务上的那些。任务的编辑权由调用方校验 */
export async function checkImFilesForTask(client: DbClient, actorId: string, taskId: string, items: readonly ImFileAttachInput[]): Promise<CheckedImFile[]> {
  const normalized = items
    .map((it) => ({
      attachmentId: (it.attachmentId ?? "").trim(),
      conversationId: (it.conversationId ?? "").trim(),
      messageId: it.messageId ? it.messageId.trim() : null,
    }))
    .filter((it) => it.attachmentId && it.conversationId)
    .slice(0, MAX_BATCH_IM_FILES);

  if (!normalized.length) return [];

  // 去重输入与任务内已存在的 IM_FILE
  const deduped: typeof normalized = [];
  const seenInReq = new Set<string>();
  for (const it of normalized) {
    if (seenInReq.has(it.attachmentId)) continue;
    seenInReq.add(it.attachmentId);
    deduped.push(it);
  }

  const existing = await client.taskAttachment.findMany({
    where: { taskId, kind: "IM_FILE", imAttachmentId: { in: deduped.map((d) => d.attachmentId) } },
    select: { imAttachmentId: true },
  });
  const existingSet = new Set(existing.map((r) => r.imAttachmentId).filter((x): x is string => !!x));

  // 逐条严格校验：会话为正常单聊/群聊、当前操作者在会话中、Attachment 属于该会话、对应消息未撤回且类型为 IMAGE/FILE
  // （先校验权限再过滤重复，避免非会话成员探测已关联附件）
  const validated: CheckedImFile[] = [];

  for (const item of deduped) {
    const conv = await client.conversation.findUnique({
      where: { id: item.conversationId },
      select: { id: true, type: true, studio: true },
    });
    if (!conv || conv.type === "BOT" || conv.studio) {
      throw new TaskAttachmentError(403, "该会话不支持关联聊天文件");
    }
    const member = await client.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId: item.conversationId, userId: actorId } },
      select: { userId: true },
    });
    if (!member) {
      throw new TaskAttachmentError(403, "你不在原聊天会话中，无法关联该文件");
    }

    const att = await client.attachment.findUnique({
      where: { id: item.attachmentId },
      select: { id: true, filename: true, mimeType: true, size: true, width: true, height: true, conversationId: true },
    });
    if (!att || att.conversationId !== item.conversationId) {
      throw new TaskAttachmentError(403, "聊天附件不存在或不属于该会话");
    }

    let matchedMessageId: string | null = null;
    if (item.messageId) {
      const msg = await client.message.findUnique({
        where: { id: item.messageId },
        select: { id: true, conversationId: true, type: true, content: true, recalledAt: true, orcaBranchBotId: true },
      });
      // 看不到的私密支线消息（存量的写在原群里）与不存在同样处理，下面按附件找消息也一样
      if (!msg || msg.conversationId !== item.conversationId || !(await canViewBranchMessage(client, actorId, msg))) {
        throw new TaskAttachmentError(404, "原聊天消息不存在");
      }
      if (msg.recalledAt) {
        throw new TaskAttachmentError(422, "原聊天消息已撤回，无法关联该文件");
      }
      if (msg.type !== "IMAGE" && msg.type !== "FILE") {
        throw new TaskAttachmentError(422, "该消息不是图片或文件消息");
      }
      if (messageAttachmentId(msg.content) !== att.id) {
        throw new TaskAttachmentError(403, "消息与聊天附件不匹配");
      }
      matchedMessageId = msg.id;
    } else {
      const candidates = await client.message.findMany({
        where: {
          conversationId: item.conversationId,
          type: { in: ["IMAGE", "FILE"] },
          content: { contains: att.id },
          AND: [branchVisibleWhere(await viewerVisibleOrcaBotIds(client, actorId))],
        },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { id: true, content: true, recalledAt: true },
      });
      const exact = candidates.filter((m) => messageAttachmentId(m.content) === att.id);
      const live = exact.find((m) => !m.recalledAt);
      if (!live) {
        throw new TaskAttachmentError(422, exact.length ? "原聊天消息已撤回，无法关联该文件" : "找不到对应的聊天文件消息");
      }
      matchedMessageId = live.id;
    }

    if (!existingSet.has(att.id)) {
      validated.push({
        attachmentId: att.id,
        conversationId: item.conversationId,
        messageId: matchedMessageId,
        filename: att.filename,
        mimeType: att.mimeType,
        size: att.size,
        width: att.width,
        height: att.height,
      });
    }
  }
  return validated;
}

export async function attachImFilesToTask(
  client: DbClient,
  actor: TaskAttachmentActor,
  taskId: string,
  items: readonly ImFileAttachInput[],
): Promise<TaskAttachmentDTO[]> {
  await requireEditableTask(client, actor, taskId);
  const validated = await checkImFilesForTask(client, actor.id, taskId, items);
  if (!validated.length) return [];

  const created = await runSqliteImmediateTx(client, async (tx) => {
    let sortOrder = await nextTaskAttachmentSortOrder(tx, taskId);
    const rows: TaskAttachment[] = [];
    for (const v of validated) {
      rows.push(
        await addTaskAttachment(tx, actor.id, {
          taskId,
          kind: "IM_FILE",
          scope: "ATTACHMENT",
          imAttachmentId: v.attachmentId,
          imConversationId: v.conversationId,
          imMessageId: v.messageId,
          fileName: v.filename,
          mimeType: v.mimeType,
          size: v.size,
          width: v.width,
          height: v.height,
          sortOrder: sortOrder++,
        }),
      );
    }
    return rows;
  });
  return hydrateAttachments(client, actor, created);
}

// ───────────── 删除 ─────────────

export async function deleteTaskAttachment(
  client: DbClient,
  actor: TaskActor,
  taskId: string,
  attachmentId: string,
): Promise<{ kind: TaskAttachmentKind; scope: TaskAttachmentScope }> {
  await requireEditableTask(client, actor, taskId);
  const row = await client.taskAttachment.findFirst({ where: { id: attachmentId, taskId } });
  if (!row) throw new TaskAttachmentError(404, "附件不存在");
  await runSqliteImmediateTx(client, async (tx) => {
    await tx.taskAttachment.delete({ where: { id: row.id } });
    await auditTaskAttachment(tx, "attachment_removed", row, actor.id);
  });
  const { storagePath } = row;
  if (row.kind === "UPLOAD" && storagePath) await queueAfterCommit(() => removeTaskUploadFile(storagePath));
  return { kind: row.kind as TaskAttachmentKind, scope: row.scope as TaskAttachmentScope };
}

// ───────────── 正文引用的文件（INLINE / COMMENT）：不再被引用时清理 ─────────────

/** 文件地址是否还写在任何任务的描述或评论里。不限本任务：图片的 Markdown 可能被复制到别处 */
async function isReferencedInText(client: DbClient, attachmentId: string): Promise<boolean> {
  const mention = { contains: attachmentId };
  return !!((await client.task.findFirst({ where: { description: mention }, select: { id: true } })) ?? (await client.comment.findFirst({ where: { targetType: "task", content: mention }, select: { id: true } })));
}

/** 删除 where 命中的上传文件里已经没人引用的那些，返回要删的磁盘文件（由调用方在提交后删） */
async function removeUnreferencedUploads(tx: DbClient, where: Prisma.TaskAttachmentWhereInput, actorId: string | null): Promise<string[]> {
  const paths: string[] = [];
  for (const row of await tx.taskAttachment.findMany({ where: { ...where, kind: "UPLOAD" } })) {
    if (await isReferencedInText(tx, row.id)) continue;
    await tx.taskAttachment.delete({ where: { id: row.id } });
    await auditTaskAttachment(tx, "attachment_removed", row, actorId);
    if (row.storagePath) paths.push(row.storagePath);
  }
  return paths;
}

/** 删除一条任务评论，连同只有它用到的内联图片和评论附件。任务的正式附件和别的任务的文件，即使被写进评论也不动 */
export async function deleteCommentWithFiles(client: DbClient, actorId: string, comment: { id: string; targetId: string; content: string }): Promise<void> {
  const ids = taskAttachmentsIn(comment.content).filter((a) => a.taskId === comment.targetId).map((a) => a.attachmentId);
  const paths = await runSqliteImmediateTx(client, async (tx) => {
    await tx.comment.delete({ where: { id: comment.id } });
    return ids.length ? removeUnreferencedUploads(tx, { id: { in: ids }, taskId: comment.targetId, scope: { in: ["INLINE", "COMMENT"] } }, actorId) : [];
  });
  await queueAfterCommit(() => purgeTaskUploadFiles(paths));
}

// ───────────── 安全流式文件读取（GET /api/pms/tasks/[taskId]/attachments/[attachmentId]/file） ─────────────

const jsonRes = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function buildFileHeaders(fileName: string, mimeType: string, etag: string, forceDownload: boolean): Record<string, string> {
  const declared = mimeType.split(";")[0].trim().toLowerCase();
  const inferredMedia = SAFE_INLINE_MEDIA.has(declared) ? declared : MEDIA_MIME_BY_EXT[fileExtension(fileName)];
  const effectiveMime =
    declared === "application/octet-stream" || !declared
      ? inferredMedia ?? (uploadFormatOf(fileName)?.family === "pdf" ? "application/pdf" : mimeType)
      : mimeType;
  const inline = !forceDownload && (canInlineFile(effectiveMime) || SAFE_INLINE_IMAGES.has(declared) || !!inferredMedia);
  const contentType = responseMediaType(effectiveMime);
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, no-cache",
    ETag: etag,
  };
  if (contentType !== "application/pdf") {
    headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
  }
  return headers;
}

export async function taskAttachmentFileResponse(
  client: DbClient,
  viewer: ScopeSubject,
  taskId: string,
  attachmentId: string,
  req: { range?: string | null; download?: boolean; ifNoneMatch?: string | null },
): Promise<Response> {
  if (!taskId || !attachmentId || taskId.length > 64 || attachmentId.length > 64) {
    return jsonRes({ error: "文件不存在或没有访问权限" }, 404);
  }
  // 1A：只校验任务可见权，不要求访问者在原聊天会话内；不可见统一返回 404 零信息泄露
  if (!(await canViewTask(client, viewer, taskId))) {
    return jsonRes({ error: "文件不存在或没有访问权限" }, 404);
  }

  const att = await client.taskAttachment.findFirst({ where: { id: attachmentId, taskId } });
  if (!att || (att.kind !== "UPLOAD" && att.kind !== "IM_FILE")) {
    return jsonRes({ error: "文件不存在或没有访问权限" }, 404);
  }

  if (att.kind === "UPLOAD") {
    if (!att.storagePath || !STORAGE_PATH_RE.test(att.storagePath)) {
      return jsonRes({ error: "原文件缺失" }, 503);
    }
    const filePath = resolveTaskUploadPath(att.storagePath);
    let size: number;
    try {
      size = (await stat(filePath)).size;
    } catch {
      return jsonRes({ error: "原文件缺失" }, 503);
    }
    const etag = `"${att.sha256 ?? att.id}"`;
    const headers = buildFileHeaders(att.fileName, att.mimeType, etag, !!req.download);
    if (!req.range && req.ifNoneMatch && req.ifNoneMatch.split(",").some((t) => t.trim() === etag)) {
      return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": headers["Cache-Control"] } });
    }
    const init = rangeResponseInit(req.range ?? null, size, headers);
    if (init.status === 416 || size === 0) return new Response(null, { status: init.status, headers: init.headers });
    const start = init.range?.start ?? 0;
    const end = init.range?.end ?? size - 1;
    const body = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
    return new Response(body, { status: init.status, headers: init.headers });
  }

  // kind === "IM_FILE"：通过 getStorage() 零拷贝读取（兼容本地磁盘与 S3），绝不暴露原会话元数据
  if ((await recalledAttachmentIds(client, [att])).size) return jsonRes({ error: "原消息已撤回，文件不可再查看" }, 410);
  if (!att.imAttachmentId) return jsonRes({ error: "原聊天文件已失效" }, 404);
  const imAtt = await client.attachment.findUnique({
    where: { id: att.imAttachmentId },
    select: { id: true, key: true, mimeType: true, size: true },
  });
  if (!imAtt) return jsonRes({ error: "原聊天文件已失效" }, 404);

  const etag = `"im-${imAtt.id}"`;
  const headers = buildFileHeaders(att.fileName, att.mimeType || imAtt.mimeType, etag, !!req.download);
  if (!req.range && req.ifNoneMatch && req.ifNoneMatch.split(",").some((t) => t.trim() === etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": headers["Cache-Control"] } });
  }

  const storage = getStorage();
  if (storage.readRange) {
    const holder: { init?: ReturnType<typeof rangeResponseInit> } = {};
    const got = await storage.readRange(imAtt.key, (size) => {
      const init = rangeResponseInit(req.range ?? null, size, headers);
      holder.init = init;
      if (init.status === 416 || size === 0) return null;
      return init.range ?? { start: 0, end: size - 1 };
    });
    if (!got || !holder.init) return jsonRes({ error: "文件内容已丢失" }, 404);
    const body = holder.init.status === 416 ? null : (got.data ?? new Uint8Array(0));
    return new Response(body as Uint8Array<ArrayBuffer> | null, { status: holder.init.status, headers: holder.init.headers });
  }

  const obj = await storage.get(imAtt.key);
  if (!obj) return jsonRes({ error: "文件内容已丢失" }, 404);
  const init = rangeResponseInit(req.range ?? null, obj.data.byteLength, headers);
  const body = init.status === 416 ? null : init.range ? obj.data.subarray(init.range.start, init.range.end + 1) : obj.data;
  return new Response(body as Uint8Array<ArrayBuffer> | null, { status: init.status, headers: init.headers });
}

// ───────────── 批量摘要聚合（供 pms.task 多维表格 sys_attachments 列使用） ─────────────

export async function loadTaskAttachmentSummaries(client: DbClient, taskIds: readonly string[]): Promise<Map<string, TaskAttachmentSummary>> {
  const out = new Map<string, TaskAttachmentSummary>();
  const unique = [...new Set(taskIds)].filter(Boolean);
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = await client.taskAttachment.findMany({
      where: { taskId: { in: chunk }, scope: "ATTACHMENT" },
      select: { taskId: true, kind: true, mimeType: true },
    });
    for (const r of rows) {
      let s = out.get(r.taskId);
      if (!s) {
        s = { images: 0, files: 0, docs: 0, total: 0 };
        out.set(r.taskId, s);
      }
      if (r.kind === "DOC") s.docs += 1;
      else if (isImageAttachmentMime(r.mimeType)) s.images += 1;
      else s.files += 1;
      s.total += 1;
    }
  }
  return out;
}
