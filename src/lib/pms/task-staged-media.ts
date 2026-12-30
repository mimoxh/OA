/**
 * 新建任务的暂存媒体（纯应用层，无新增迁移）——消除「任务已入队 Orca 首轮指令、附件还在路上」的首轮上下文竞态：
 * - 提交前，前端把本地附件与描述里的内联图片逐个上传为当前用户私有的暂存令牌：文件本体按正式形态写入
 *   $ATTACHMENT_DIR/task-files/<uuid>，上传人 / 用途 / 时效等元数据写入 $ATTACHMENT_DIR/task-staging/<uuid>.json；
 * - createTask / createTaskFromMessage 在同一个写事务里经唯一入口 attachStagedTaskMedia 逐个判定调用方提交的全部令牌
 *   （仅上传人本人、未被消费、文件完好——普通文件且大小与实时 SHA-256 均与登记一致、未过期），挂接为 TaskAttachment、把描述里的 blob: 占位改写为正式附件地址，
 *   之后同一事务才入队首轮接手指令并在提交后唤醒；任一令牌无效即整体回滚（0 任务、0 run、0 指令）；
 * - 提交成功后删除已消费令牌的元数据；从未被消费的暂存文件过期后由后续暂存上传顺手清理。
 * 不依赖 next/*：API 路由、Server Action 与测试共用。
 */
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { DbClient } from "@/lib/db";
import { acquireOrcaWriteLock, runSqliteImmediateTx } from "@/lib/orca/v3/tx";
import { parseImageDim } from "@/lib/storage";
import { replaceInlineBlobUrls } from "./task-rich";
import {
  addTaskAttachment,
  attachDocsToTask,
  attachImFilesToTask,
  nextTaskAttachmentSortOrder,
  removeTaskUploadFile,
  requireEditableTask,
  resolveTaskUploadPath,
  TaskAttachmentError,
  taskStagingDir,
  vetTaskUpload,
  writeTaskUploadFile,
  type TaskAttachmentActor,
} from "./task-attachments";
import { isImageAttachmentMime, isInlineDisplayImageMime, taskAttachmentFileUrl } from "./task-attachment-types";
import {
  STAGED_INLINE_PLACEHOLDER_RE,
  STAGED_TASK_UPLOAD_TOKEN_RE,
  stagedTaskMediaSchema,
  type StagedTaskUploadDTO,
  type StagedTaskUploadScope,
} from "./task-staged-media-shared";

/** 暂存令牌自上传起的可消费时长（前端在提交时才上传，紧接着就调用 createTask） */
export const TASK_STAGED_UPLOAD_TTL_MS = 60 * 60_000;
/** 未被消费的暂存文件超过该时长后才会被清理（远大于可消费时长：清理绝不与消费并发） */
const STAGED_SWEEP_AGE_MS = 6 * 3600_000;
const STAGED_SWEEP_BATCH = 500;
const STAGED_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAGED_META_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json(\.tmp-[0-9a-f-]+)?$/;
const TOKEN_PREFIX = "tsu_";
/** 令牌格式不合法、不存在、不属于当前用户、已被消费或文件不完好（缺失 / 非普通文件 / 大小或 SHA-256 不符）：一律同形 404，不泄露令牌是否存在 */
const STAGED_GONE = "暂存附件不存在或已失效，请重新上传";
/** 仅本人、未被消费、文件完好但已过可消费时长的令牌 */
const STAGED_EXPIRED = "暂存附件已过期，请重新上传";

type StagedMeta = {
  v: 1;
  uploaderId: string;
  scope: StagedTaskUploadScope;
  fileName: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  createdAt: string;
};

const metaPath = (id: string) => path.join(taskStagingDir(), `${id}.json`);
const storagePathOf = (id: string) => `task-files/${id}`;

async function readStagedMeta(id: string): Promise<StagedMeta | null> {
  if (!STAGED_ID_RE.test(id)) return null;
  try {
    const o = JSON.parse(await readFile(metaPath(id), "utf8")) as Record<string, unknown>;
    if (o?.v !== 1 || typeof o.uploaderId !== "string" || (o.scope !== "ATTACHMENT" && o.scope !== "INLINE")) return null;
    if (typeof o.fileName !== "string" || typeof o.mimeType !== "string" || typeof o.size !== "number" || typeof o.sha256 !== "string" || typeof o.createdAt !== "string") return null;
    return {
      v: 1,
      uploaderId: o.uploaderId,
      scope: o.scope,
      fileName: o.fileName,
      mimeType: o.mimeType,
      size: o.size,
      width: typeof o.width === "number" ? o.width : null,
      height: typeof o.height === "number" ? o.height : null,
      sha256: o.sha256,
      createdAt: o.createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * 清理过期暂存：元数据超过 STAGED_SWEEP_AGE_MS 时，若文件从未被附件行引用则连同文件删除，已被引用（提交后删元数据失败）则只删元数据。
 * 半写入的元数据临时文件同样按时长清理。返回处理的条目数。
 */
export async function sweepStagedTaskUploads(client: DbClient, now = new Date()): Promise<number> {
  let names: string[];
  try {
    names = await readdir(taskStagingDir());
  } catch {
    return 0;
  }
  let handled = 0;
  for (const name of names) {
    if (handled >= STAGED_SWEEP_BATCH) break;
    const m = STAGED_META_FILE_RE.exec(name);
    if (!m) continue;
    const full = path.join(taskStagingDir(), name);
    const mtime = await stat(full).then((st) => st.mtimeMs, () => null);
    if (mtime === null || now.getTime() - mtime < STAGED_SWEEP_AGE_MS) continue;
    if (!m[2]) {
      const storagePath = storagePathOf(m[1]);
      const referenced = await client.taskAttachment.findFirst({ where: { storagePath }, select: { id: true } });
      if (!referenced) await removeTaskUploadFile(storagePath);
    }
    await unlink(full).catch(() => {});
    handled += 1;
  }
  return handled;
}

/** 上传一个暂存文件（与正式任务附件同一套魔数 + 扩展名校验，INLINE 仅限安全图片），返回只对上传人本人有效的令牌。文件名原样保留，挂到任务上时才由 addTaskAttachment 处理重名 */
export async function stageTaskUpload(
  client: DbClient,
  actor: { id: string },
  file: { name: string; bytes: Uint8Array; width?: number | null; height?: number | null },
  opts: { scope?: StagedTaskUploadScope; now?: Date; signal?: AbortSignal } = {},
): Promise<StagedTaskUploadDTO> {
  const scope: StagedTaskUploadScope = opts.scope === "INLINE" ? "INLINE" : "ATTACHMENT";
  const check = await vetTaskUpload(actor.id, file, scope);
  const now = opts.now ?? new Date();
  await sweepStagedTaskUploads(client, now).catch(() => 0);

  const { storagePath, sha256 } = await writeTaskUploadFile(file.bytes, opts.signal);
  const id = storagePath.slice("task-files/".length);
  const image = isImageAttachmentMime(check.mediaType);
  const meta: StagedMeta = {
    v: 1,
    uploaderId: actor.id,
    scope,
    fileName: check.fileName,
    mimeType: check.mediaType,
    size: file.bytes.byteLength,
    width: image ? parseImageDim(file.width) : null,
    height: image ? parseImageDim(file.height) : null,
    sha256,
    createdAt: now.toISOString(),
  };
  try {
    await mkdir(taskStagingDir(), { recursive: true });
    const tmp = path.join(taskStagingDir(), `${id}.json.tmp-${randomUUID()}`);
    try {
      await writeFile(tmp, JSON.stringify(meta), { signal: opts.signal });
      await rename(tmp, metaPath(id));
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  } catch (e) {
    await removeTaskUploadFile(storagePath);
    throw e;
  }
  return toStagedDTO(`${TOKEN_PREFIX}${id}`, meta);
}

type StagedTokenVerdict =
  | { kind: "ok"; id: string; meta: StagedMeta }
  | { kind: "gone" }
  | { kind: "expired" }
  | { kind: "scope_mismatch" };

/**
 * 磁盘上的暂存文件仍是暂存时登记的那一份：路径本身是普通文件（lstat 不跟随符号链接，链接 / 目录 / 设备一律不算）、大小一致，
 * 且实时计算的内容 SHA-256 与登记值严格一致。以 O_NOFOLLOW 打开并按句柄复核类型与大小，摘要从同一句柄读出，lstat 之后才换上的链接打不开。
 */
async function stagedFileIntact(id: string, meta: StagedMeta): Promise<boolean> {
  let handle: FileHandle | null = null;
  try {
    const full = resolveTaskUploadPath(storagePathOf(id));
    const st = await lstat(full);
    if (!st.isFile() || st.size !== meta.size) return false;
    handle = await open(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== meta.size) return false;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(1 << 20, Math.max(meta.size, 1)));
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    return total === meta.size && hash.digest("hex") === meta.sha256;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 单个暂存令牌的判定（调用方已持写锁）。判定顺序即语义：格式、存在、归属、是否已被消费、文件完好（普通文件、大小与实时 SHA-256 一致）——
 * 任一不满足一律同形 404（他人令牌、已消费令牌无论元数据是否残留、是否已过期都绝不落到 410；文件缺失 / 被替换 / 被改写的令牌即便已过期也是 404）；
 * 只有本人、未被消费、文件完好但已过可消费时长的令牌是 410；用途不符只可能出现在本人有效令牌上（400）。
 */
async function judgeStagedToken(client: DbClient, actorId: string, token: unknown, scope: StagedTaskUploadScope, now: number): Promise<StagedTokenVerdict> {
  if (typeof token !== "string" || !STAGED_TASK_UPLOAD_TOKEN_RE.test(token)) return { kind: "gone" };
  const id = token.slice(TOKEN_PREFIX.length);
  const meta = await readStagedMeta(id);
  if (!meta || meta.uploaderId !== actorId) return { kind: "gone" };
  if (await client.taskAttachment.findFirst({ where: { storagePath: storagePathOf(id) }, select: { id: true } })) return { kind: "gone" };
  const createdAt = Date.parse(meta.createdAt);
  if (!Number.isFinite(createdAt) || !(await stagedFileIntact(id, meta))) return { kind: "gone" };
  if (now - createdAt > TASK_STAGED_UPLOAD_TTL_MS) return { kind: "expired" };
  if (meta.scope !== scope) return { kind: "scope_mismatch" };
  return { kind: "ok", id, meta };
}

type StagedRef = { token: unknown; scope: StagedTaskUploadScope };

/**
 * 逐个完整判定全部令牌，有一个不能用就整批拒绝。404 优先于 410：同一次提交里只要有一个无效 / 他人 / 已消费 / 文件不完好的令牌，
 * 就与单独提交它时的回应完全同形（结论已定，其余文件不必再读盘算摘要）
 */
async function judgeStagedTokens(client: DbClient, actorId: string, submitted: readonly StagedRef[], now: number): Promise<{ id: string; meta: StagedMeta }[]> {
  const verdicts: StagedTokenVerdict[] = [];
  for (const s of submitted) {
    const verdict = await judgeStagedToken(client, actorId, s.token, s.scope, now);
    if (verdict.kind === "gone") throw new TaskAttachmentError(404, STAGED_GONE);
    verdicts.push(verdict);
  }
  if (verdicts.some((v) => v.kind === "expired")) throw new TaskAttachmentError(410, STAGED_EXPIRED);
  const files = verdicts.flatMap((v) => (v.kind === "ok" ? [v] : []));
  if (files.length < submitted.length) throw new TaskAttachmentError(400, "暂存附件用途不匹配，请重新上传");
  if (new Set(submitted.map((s) => s.token)).size < submitted.length) throw new TaskAttachmentError(400, "同一暂存附件不能重复使用");
  return files;
}

const toStagedDTO = (token: string, meta: StagedMeta): StagedTaskUploadDTO => ({
  token,
  scope: meta.scope,
  fileName: meta.fileName,
  mimeType: meta.mimeType,
  size: meta.size,
  isImage: isInlineDisplayImageMime(meta.mimeType),
});

/** 核对附件令牌属于本人、没用过、没过期，返回文件信息，不消费。真正挂接时会在写事务里再判定一次 */
export async function checkStagedTaskUploads(client: DbClient, actorId: string, tokens: readonly string[], now = new Date()): Promise<StagedTaskUploadDTO[]> {
  const files = await judgeStagedTokens(client, actorId, tokens.map((token) => ({ token, scope: "ATTACHMENT" })), now.getTime());
  return files.map((f, i) => toStagedDTO(tokens[i], f.meta));
}

function structureError(issues: readonly { message?: string }[]): TaskAttachmentError {
  const message = issues[0]?.message;
  return new TaskAttachmentError(400, message && !/^Invalid|^Expected|^Too/.test(message) ? message : "暂存附件参数不正确");
}

/**
 * 新建任务暂存媒体的唯一入口（pms createTask 与消息转任务 createTaskFromMessage 共用），在调用方的写事务内把暂存媒体原子挂接到刚创建的任务：
 * 调用方提交的全部令牌（全部附件令牌与全部内联图片令牌，不论其 blob: 占位是否还在描述里）先逐个完整判定，绝不在判定前丢弃任何一个——
 * 任一令牌格式不合法 / 伪造 / 不存在 / 属于他人 / 已被消费 / 文件不完好即同形 404，否则任一为本人未消费的过期令牌即 410，整体回滚（0 任务、0 挂接、0 派单）。
 * 全部有效后逐个落 TaskAttachment（附件在前、内联图片在后；描述里已删掉的内联图片只校验不落库），一并挂接云文档 / 聊天文件，
 * 并把描述里的 blob: 占位改写为正式附件地址。返回已消费的暂存 id（事务提交后交给 finalizeStagedTaskMedia）与本次新增的附件 id。
 * AI 往已有任务上挂附件（pms_add_task_attachments）也走这里。
 */
export async function attachStagedTaskMedia(
  client: DbClient,
  actor: TaskAttachmentActor,
  taskId: string,
  raw: unknown,
  opts: { now?: Date } = {},
): Promise<{ consumed: string[]; attachmentIds: string[] }> {
  if (raw === null || raw === undefined) return { consumed: [], attachmentIds: [] };
  const parsed = stagedTaskMediaSchema.safeParse(raw);
  if (!parsed.success) throw structureError(parsed.error.issues);
  const media = parsed.data;
  const submitted = [
    ...(media.attachmentTokens ?? []).map((token) => ({ token, scope: "ATTACHMENT" as const, placeholder: null as unknown })),
    ...(media.inlineImages ?? []).map((it) => ({ token: it.token, scope: "INLINE" as const, placeholder: it.placeholder })),
  ];
  if (!submitted.length && !media.docIds?.length && !media.imItems?.length) return { consumed: [], attachmentIds: [] };

  await requireEditableTask(client, actor, taskId);
  const now = (opts.now ?? new Date()).getTime();
  // 写锁先占：「判定未被引用 → 落附件行」对并发消费同一令牌的事务原子（同进程由适配器串行，跨进程由 SQLite 写锁串行）
  if (submitted.length) await acquireOrcaWriteLock(client);
  const files = await judgeStagedTokens(client, actor.id, submitted, now);
  for (const s of submitted) {
    if (s.scope === "INLINE" && !(typeof s.placeholder === "string" && STAGED_INLINE_PLACEHOLDER_RE.test(s.placeholder))) {
      throw new TaskAttachmentError(400, "内联图片占位地址不合法");
    }
  }

  const description = (await client.task.findUnique({ where: { id: taskId }, select: { description: true } }))?.description ?? "";
  // 全部令牌已判定有效：只挂接描述里仍引用着的内联图片（编辑中删掉的图片不落库，令牌留待过期清理）
  const staged = submitted.flatMap((s, i) => {
    const placeholder = s.scope === "INLINE" ? (s.placeholder as string) : null;
    return placeholder !== null && !description.includes(placeholder) ? [] : [{ ...files[i], scope: s.scope, placeholder }];
  });

  const attachmentIds: string[] = [];
  const replacements = new Map<string, string>();
  let order = staged.length ? await nextTaskAttachmentSortOrder(client, taskId) : 0;
  for (const s of staged) {
    const row = await addTaskAttachment(client, actor.id, {
      taskId,
      kind: "UPLOAD",
      scope: s.scope,
      storagePath: storagePathOf(s.id),
      fileName: s.meta.fileName,
      mimeType: s.meta.mimeType,
      size: s.meta.size,
      width: s.meta.width,
      height: s.meta.height,
      sha256: s.meta.sha256,
      sortOrder: order++,
    });
    attachmentIds.push(row.id);
    if (s.placeholder) replacements.set(s.placeholder, taskAttachmentFileUrl(taskId, row.id));
  }
  if (media.docIds?.length) attachmentIds.push(...(await attachDocsToTask(client, actor, taskId, media.docIds)).map((a) => a.id));
  if (media.imItems?.length) attachmentIds.push(...(await attachImFilesToTask(client, actor, taskId, media.imItems)).map((a) => a.id));
  if (replacements.size) {
    const next = replaceInlineBlobUrls(description, replacements);
    if (next !== description) await client.task.update({ where: { id: taskId }, data: { description: next } });
  }
  return { consumed: staged.map((s) => s.id), attachmentIds };
}

/**
 * 撤回暂存令牌（逐件暂存中途失败、或同一请求里后续文件失败时）：只处理本人的令牌，他人 / 不存在 / 格式不合法的静默忽略；
 * 未被任何附件行引用的连同文件删除。在写锁事务内判定「未被引用 → 删文件」：与并发消费同一令牌的创建事务互斥，绝不删掉刚被挂接的文件。
 */
export async function discardStagedTaskUploads(client: DbClient, actor: { id: string }, tokens: readonly unknown[]): Promise<void> {
  const ids = [...new Set(tokens.filter((t): t is string => typeof t === "string" && STAGED_TASK_UPLOAD_TOKEN_RE.test(t)).map((t) => t.slice(TOKEN_PREFIX.length)))];
  if (!ids.length) return;
  await runSqliteImmediateTx(client, async (tx) => {
    for (const id of ids) {
      const meta = await readStagedMeta(id);
      if (!meta || meta.uploaderId !== actor.id) continue;
      // 已被附件行引用（已消费）直接跳过、不做任何删除：文件属于该附件，残留元数据交给 finalize / sweep 收尾，重复撤回幂等
      if (await tx.taskAttachment.findFirst({ where: { storagePath: storagePathOf(id) }, select: { id: true } })) continue;
      await removeTaskUploadFile(storagePathOf(id));
      await unlink(metaPath(id)).catch(() => {});
    }
  });
}

/** 事务提交后删除已消费令牌的元数据（失败无妨：清理时发现文件已被引用只删元数据） */
export async function finalizeStagedTaskMedia(consumed: readonly string[]): Promise<void> {
  for (const id of consumed) {
    if (STAGED_ID_RE.test(id)) await unlink(metaPath(id)).catch(() => {});
  }
}
