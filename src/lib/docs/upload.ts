import "server-only";
import { createReadStream } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { db, type DbClient } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { rangeResponseInit } from "@/lib/file-preview/range";
import { audit } from "@/lib/services/notify";
import { getDocAccess, getSpaceAccess, type DocUser } from "./access";
import { attachmentPath, attachmentUrl, storeAttachment } from "./attachments";
import { extractText, type JSONNode } from "./content";
import { rowSearchText } from "./database/engine";
import { extractFileText } from "./extract-text";
import { syncDocumentLinks } from "./links";
import type { AttachmentInfo } from "./markdown";
import { ConvertError, convertToDatabase, convertToPage, docReadingView, listSheets, type SheetInfo } from "./upload-convert";
import {
  canInlineFile,
  checkUpload,
  FAMILY_INFO,
  parseFileMeta,
  responseMediaType,
  titleFromFileName,
  uploadFormatOf,
  type FileDocMeta,
  type FileTextStatus,
  type UploadFormat,
  type UploadMode,
} from "./upload-formats";
import { docFilePath, removeDocFile, writeDocFile } from "./upload-storage";

export class UploadError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "UploadError";
  }
}

export type UploadResult = {
  id: string;
  kind: "page" | "database" | "file";
  title: string;
  icon: string | null;
  warnings: string[];
  textStatus?: FileTextStatus;
  rows?: number;
};

const NEW_ROW_CONTENT = JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] });
const DOC_LINK_RE = /\/docs\/([A-Za-z0-9_-]{8,40})/g;
const ATT_LINK_RE = /\/api\/docs\/attachments\/([0-9a-f-]{36})/gi;
const IMAGE_PLACEHOLDER = "oa-upload-image:";

async function requireSpaceWrite(user: DocUser, spaceId: string, client: DbClient = db) {
  if ((await getDisabledApps(client)).has("docs")) throw new UploadError(403, "「文档」应用已停用");
  const r = await getSpaceAccess(user, spaceId, client);
  if (!r || !r.access.canView) throw new UploadError(404, "空间不存在或没有访问权限");
  if (!r.access.canEdit) throw new UploadError(403, "没有在该空间中上传文档的权限");
  return r;
}

async function requireParent(spaceId: string, parentId: string | null, client: DbClient = db) {
  if (!parentId) return;
  const parent = await client.document.findUnique({ where: { id: parentId }, select: { spaceId: true, deletedAt: true, kind: true, isTemplate: true } });
  if (!parent || parent.spaceId !== spaceId || parent.deletedAt || parent.isTemplate) throw new UploadError(404, "上级页面不存在");
  if (parent.kind !== "page") throw new UploadError(400, "只能上传到普通页面下或空间根目录");
}

/** 新文档排在同级末尾；after 指定时插到该文档后面 */
async function placeSortOrder(tx: DbClient, spaceId: string, parentId: string | null, after?: { id: string; sortOrder: number }) {
  if (after) {
    const siblings = await tx.document.findMany({
      where: { spaceId, parentId, deletedAt: null, isTemplate: false, kind: { not: "row" }, sortOrder: { gt: after.sortOrder } },
      select: { id: true, sortOrder: true },
    });
    for (const s of siblings) await tx.document.update({ where: { id: s.id }, data: { sortOrder: s.sortOrder + 1 } });
    return after.sortOrder + 1;
  }
  const last = await tx.document.findFirst({
    where: { spaceId, parentId, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  return (last?.sortOrder ?? -1) + 1;
}

type Target = { spaceId: string; parentId: string | null; after?: { id: string; sortOrder: number } };

function replaceImages(json: JSONNode, srcOf: (index: number) => string | null): JSONNode {
  const walk = (n: JSONNode): JSONNode[] => {
    if (n.type === "image" && typeof n.attrs?.src === "string" && n.attrs.src.startsWith(IMAGE_PLACEHOLDER)) {
      const src = srcOf(Number(n.attrs.src.slice(IMAGE_PLACEHOLDER.length)));
      return src ? [{ ...n, attrs: { ...n.attrs, src } }] : [];
    }
    if (!n.content) return [n];
    const content = n.content.flatMap(walk);
    // 文档、表格单元格等块容器不能为空
    if (!content.length && n.type !== "paragraph" && n.type !== "heading") return [{ ...n, content: [{ type: "paragraph" }] }];
    return [{ ...n, content }];
  };
  return walk(json)[0];
}

/** 转换为在线文档（页面）：先转换（失败不留痕迹），再在事务里建页面、转存图片附件、同步双链 */
async function createPageFrom(user: DocUser, target: Target, format: UploadFormat, bytes: Uint8Array, fileName: string): Promise<UploadResult> {
  const images: { bytes: Uint8Array; fileName: string }[] = [];
  const conv = await convertToPage(bytes, format, fileName, {
    onImage: async (img) => {
      images.push(img);
      return `${IMAGE_PLACEHOLDER}${images.length - 1}`;
    },
    resolvers: {},
  }).catch((e) => {
    if (e instanceof ConvertError) throw new UploadError(e.status, e.message);
    throw e;
  });

  // Markdown 里的站内链接：只保留当前用户可读的文档、同空间的附件
  let json = conv.json;
  if (format.family === "markdown") {
    const src = JSON.stringify(json);
    const docIds = [...new Set([...src.matchAll(DOC_LINK_RE)].map((m) => m[1]))].slice(0, 100);
    const readable = new Set<string>();
    for (const id of docIds) if ((await getDocAccess(user, id))?.canRead) readable.add(id);
    const attIds = [...new Set([...src.matchAll(ATT_LINK_RE)].map((m) => m[1].toLowerCase()))].slice(0, 200);
    const atts = new Map<string, AttachmentInfo>();
    if (attIds.length) {
      for (const a of await db.documentAttachment.findMany({ where: { id: { in: attIds }, spaceId: target.spaceId } })) {
        atts.set(a.id, { id: a.id, fileName: a.fileName, mediaType: a.mediaType, size: a.size });
      }
    }
    if (docIds.length || attIds.length) {
      const again = await convertToPage(bytes, format, fileName, {
        resolvers: { checkDocLink: (id) => readable.has(id), checkAttachment: (id) => atts.get(id.toLowerCase()) ?? null },
      });
      json = again.json;
      conv.warnings.splice(0, conv.warnings.length, ...again.warnings);
    }
  }

  const stored: string[] = [];
  try {
    const doc = await db.$transaction(
      async (tx) => {
        const created = await tx.document.create({
          data: {
            spaceId: target.spaceId,
            parentId: target.parentId,
            kind: "page",
            title: conv.title,
            icon: conv.icon,
            content: NEW_ROW_CONTENT,
            text: "",
            sortOrder: await placeSortOrder(tx, target.spaceId, target.parentId, target.after),
            createdById: user.id,
            updatedById: user.id,
          },
        });
        const urls: (string | null)[] = [];
        for (const img of images) {
          try {
            const att = await storeAttachment({ bytes: img.bytes, fileName: img.fileName, spaceId: target.spaceId, documentId: created.id, userId: user.id }, tx);
            stored.push(att.id);
            urls.push(attachmentUrl(att.id));
          } catch (e) {
            urls.push(null);
            conv.warnings.push(`图片「${img.fileName}」未导入：${e instanceof Error ? e.message : "存储失败"}`);
          }
        }
        const finalJson = images.length ? replaceImages(json, (i) => urls[i] ?? null) : json;
        await tx.document.update({ where: { id: created.id }, data: { content: JSON.stringify(finalJson), text: extractText(finalJson) } });
        await syncDocumentLinks(tx, created.id, finalJson, { isTemplate: false });
        await audit(tx, { entityType: "document", entityId: created.id, action: "import", detail: fileName.slice(0, 200), userId: user.id });
        return created;
      },
      { timeout: 120_000 },
    );
    return { id: doc.id, kind: "page", title: doc.title, icon: doc.icon, warnings: [...new Set(conv.warnings)] };
  } catch (e) {
    for (const id of stored) await unlink(attachmentPath(id)).catch(() => {});
    throw e;
  }
}

/** 转换为多维表格：首行为字段，推断列类型，批量写入行记录 */
async function createDatabaseFrom(user: DocUser, target: Target, format: UploadFormat, bytes: Uint8Array, fileName: string, sheet?: string | null): Promise<UploadResult> {
  const conv = await convertToDatabase(bytes, format, fileName, { sheet }).catch((e) => {
    if (e instanceof ConvertError) throw new UploadError(e.status, e.message);
    throw e;
  });
  const propsJson = JSON.stringify(conv.properties);
  const viewsJson = JSON.stringify(conv.views);
  const doc = await db.$transaction(
    async (tx) => {
      const created = await tx.document.create({
        data: {
          spaceId: target.spaceId,
          parentId: target.parentId,
          kind: "database",
          title: conv.title,
          icon: "🗃️",
          fullWidth: true,
          content: NEW_ROW_CONTENT,
          text: "",
          sortOrder: await placeSortOrder(tx, target.spaceId, target.parentId, target.after),
          createdById: user.id,
          updatedById: user.id,
        },
      });
      await tx.databaseSchema.create({ data: { documentId: created.id, properties: propsJson, views: viewsJson, revision: 1 } });
      await tx.databaseSchemaVersion.create({ data: { databaseId: created.id, revision: 1, properties: propsJson, views: viewsJson, kind: "create", actorId: user.id } });
      for (let i = 0; i < conv.rows.length; i += 500) {
        await tx.document.createMany({
          data: conv.rows.slice(i, i + 500).map((r, k) => ({
            spaceId: target.spaceId,
            parentId: created.id,
            kind: "row",
            title: r.title,
            content: NEW_ROW_CONTENT,
            text: rowSearchText(conv.properties, r.properties),
            properties: JSON.stringify(r.properties),
            sortOrder: i + k,
            createdById: user.id,
            updatedById: user.id,
          })),
        });
      }
      await audit(tx, { entityType: "document", entityId: created.id, action: "import", detail: `${fileName.slice(0, 180)} · ${conv.sheet}`, userId: user.id });
      return created;
    },
    { timeout: 120_000 },
  );
  return { id: doc.id, kind: "database", title: doc.title, icon: doc.icon, warnings: conv.warnings, rows: conv.rows.length };
}

function buildMeta(input: { key: string; sha256: string; fileName: string; format: UploadFormat; mediaType: string; size: number; version: number; userId: string; text: { text: string; status: FileTextStatus } }): FileDocMeta {
  return {
    type: "oa-file",
    v: 1,
    key: input.key,
    fileName: input.fileName,
    ext: input.format.ext,
    family: input.format.family,
    mediaType: input.mediaType,
    size: input.size,
    sha256: input.sha256,
    version: input.version,
    uploadedById: input.userId,
    uploadedAt: new Date().toISOString(),
    textStatus: input.text.status,
    textChars: input.text.text.length,
  };
}

/** 上传到云文档：mode = import 转换为在线文档 / 多维表格，mode = file 保留原文件（kind = "file"） */
export async function uploadDocument(
  user: DocUser,
  input: { spaceId: string; parentId?: string | null; fileName: string; bytes: Uint8Array; mode: UploadMode; sheet?: string | null },
): Promise<UploadResult> {
  await requireSpaceWrite(user, input.spaceId);
  const parentId = input.parentId || null;
  await requireParent(input.spaceId, parentId);
  const check = checkUpload(input.fileName, input.bytes);
  if (!check.ok) throw new UploadError(check.status, check.error);
  const { format, fileName } = check;
  const target: Target = { spaceId: input.spaceId, parentId };

  if (input.mode === "import") {
    if (!format.convert) throw new UploadError(400, `${format.label}不能转换为在线文档，请选择「保留原文件」`);
    if (check.encrypted) throw new UploadError(422, "文件已加密，无法转换；可以选择「保留原文件」上传");
    return format.convert === "database"
      ? createDatabaseFrom(user, target, format, input.bytes, fileName, input.sheet)
      : createPageFrom(user, target, format, input.bytes, fileName);
  }

  const text = await extractFileText(input.bytes, format, { encrypted: check.encrypted });
  const { key, sha256 } = await writeDocFile(input.bytes);
  try {
    const meta = buildMeta({ key, sha256, fileName, format, mediaType: check.mediaType, size: input.bytes.byteLength, version: 1, userId: user.id, text });
    const doc = await db.$transaction(async (tx) => {
      const created = await tx.document.create({
        data: {
          spaceId: input.spaceId,
          parentId,
          kind: "file",
          title: titleFromFileName(fileName),
          icon: format.icon,
          fullWidth: true,
          content: JSON.stringify(meta),
          text: text.text,
          sortOrder: await placeSortOrder(tx, input.spaceId, parentId),
          createdById: user.id,
          updatedById: user.id,
        },
      });
      await audit(tx, { entityType: "document", entityId: created.id, action: "upload", detail: fileName.slice(0, 200), userId: user.id });
      return created;
    });
    return { id: doc.id, kind: "file", title: doc.title, icon: doc.icon, warnings: [], textStatus: text.status };
  } catch (e) {
    await removeDocFile(key);
    throw e;
  }
}

async function requireFileDoc(user: DocUser, docId: string, write: boolean) {
  const r = await getDocAccess(user, docId);
  // 不存在与无权查看返回同一结果，避免探测
  if (!r || !r.canRead || r.doc.kind !== "file" || r.doc.isTemplate) throw new UploadError(404, "文件不存在或没有访问权限");
  if (write && !r.canWrite) throw new UploadError(r.doc.deletedAt ? 409 : 403, r.doc.deletedAt ? "文件已在回收站中，请先恢复" : "没有编辑该文件的权限");
  if (!write && r.doc.deletedAt) throw new UploadError(404, "文件不存在或没有访问权限");
  const meta = parseFileMeta(r.doc.content);
  if (!meta) throw new UploadError(500, "文件信息已损坏");
  return { ...r, meta };
}

/** 上传新版本：当前版本归档到 DocumentVersion，文档指向新文件并重新提取全文 */
export async function uploadFileVersion(user: DocUser, docId: string, input: { fileName: string; bytes: Uint8Array }) {
  const r = await requireFileDoc(user, docId, true);
  const check = checkUpload(input.fileName, input.bytes);
  if (!check.ok) throw new UploadError(check.status, check.error);
  const text = await extractFileText(input.bytes, check.format, { encrypted: check.encrypted });
  const { key, sha256 } = await writeDocFile(input.bytes);
  try {
    const meta = buildMeta({ key, sha256, fileName: check.fileName, format: check.format, mediaType: check.mediaType, size: input.bytes.byteLength, version: r.meta.version + 1, userId: user.id, text });
    const icon = r.doc.icon === FAMILY_INFO[r.meta.family]?.icon ? check.format.icon : r.doc.icon;
    await db.$transaction(async (tx) => {
      await tx.documentVersion.create({ data: { documentId: docId, title: r.doc.title, content: r.doc.content, createdById: user.id } });
      // 乐观并发：期间有人先替换了文件，则放弃本次写入，避免覆盖对方的版本
      const res = await tx.document.updateMany({
        where: { id: docId, content: r.doc.content, deletedAt: null },
        data: { content: JSON.stringify(meta), text: text.text, icon, updatedById: user.id, updatedAt: new Date() },
      });
      if (res.count !== 1) throw new UploadError(409, "文件刚被其他人更新，请刷新后重试");
      await audit(tx, { entityType: "document", entityId: docId, action: "file_version", detail: `v${meta.version} ${check.fileName.slice(0, 180)}`, userId: user.id });
    });
    return { meta, textStatus: text.status };
  } catch (e) {
    await removeDocFile(key);
    throw e;
  }
}

/** 文件文档另存为在线文档 / 多维表格（插在原文件后面，原文件保留） */
export async function convertFileDocument(user: DocUser, docId: string, opts: { sheet?: string | null } = {}): Promise<UploadResult> {
  const r = await requireFileDoc(user, docId, true);
  const format = uploadFormatOf(r.meta.fileName);
  if (!format?.convert) throw new UploadError(400, "该格式不能另存为在线文档");
  const bytes = await readStored(r.meta);
  const check = checkUpload(r.meta.fileName, bytes);
  if (!check.ok || check.encrypted) throw new UploadError(422, check.ok ? "文件已加密，无法转换" : check.error);
  const target: Target = { spaceId: r.doc.spaceId, parentId: r.doc.parentId, after: { id: r.doc.id, sortOrder: r.doc.sortOrder } };
  return format.convert === "database"
    ? createDatabaseFrom(user, target, format, bytes, r.meta.fileName, opts.sheet)
    : createPageFrom(user, target, format, bytes, r.meta.fileName);
}

async function readStored(meta: FileDocMeta) {
  try {
    return new Uint8Array(await readFile(docFilePath(meta.key)));
  } catch {
    throw new UploadError(503, "原文件缺失，请联系管理员检查存储目录");
  }
}

export async function fileDocSheets(user: DocUser, docId: string): Promise<SheetInfo[]> {
  const r = await requireFileDoc(user, docId, false);
  const format = uploadFormatOf(r.meta.fileName);
  if (format?.convert !== "database") return [];
  try {
    return await listSheets(await readStored(r.meta), format.ext);
  } catch (e) {
    if (e instanceof UploadError) throw e;
    throw new UploadError(422, "表格文件已损坏或已加密");
  }
}

export type FileVersionItem = {
  id: string | null;
  version: number;
  fileName: string;
  size: number;
  mediaType: string;
  uploadedAt: string;
  uploadedBy: { name: string; avatarColor: string } | null;
  current: boolean;
};

export async function listFileVersions(user: DocUser, docId: string): Promise<FileVersionItem[]> {
  const r = await requireFileDoc(user, docId, false);
  const rows = await db.documentVersion.findMany({ where: { documentId: docId }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, content: true } });
  const items = [{ id: null as string | null, meta: r.meta }, ...rows.map((v) => ({ id: v.id, meta: parseFileMeta(v.content) })).filter((x): x is { id: string; meta: FileDocMeta } => !!x.meta)];
  const ids = [...new Set(items.map((i) => i.meta.uploadedById).filter(Boolean))];
  const users = new Map((await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, avatarColor: true } })).map((u) => [u.id, u]));
  return items.map(({ id, meta }) => ({
    id,
    version: meta.version,
    fileName: meta.fileName,
    size: meta.size,
    mediaType: meta.mediaType,
    uploadedAt: meta.uploadedAt,
    uploadedBy: users.get(meta.uploadedById) ? { name: users.get(meta.uploadedById)!.name, avatarColor: users.get(meta.uploadedById)!.avatarColor } : null,
    current: id === null,
  }));
}

/** 把某个历史版本恢复为当前版本（当前版本先归档，版本号递增） */
export async function restoreFileVersion(user: DocUser, docId: string, versionId: string) {
  const r = await requireFileDoc(user, docId, true);
  const v = await db.documentVersion.findUnique({ where: { id: versionId } });
  const old = v && v.documentId === docId ? parseFileMeta(v.content) : null;
  if (!old) throw new UploadError(404, "版本不存在");
  const bytes = await readStored(old);
  const format = uploadFormatOf(old.fileName) ?? null;
  const text = format ? await extractFileText(bytes, format) : { text: "", status: "empty" as const };
  const meta: FileDocMeta = { ...old, version: r.meta.version + 1, uploadedById: user.id, uploadedAt: new Date().toISOString(), textStatus: text.status, textChars: text.text.length };
  await db.$transaction(async (tx) => {
    await tx.documentVersion.create({ data: { documentId: docId, title: r.doc.title, content: r.doc.content, createdById: user.id } });
    const res = await tx.document.updateMany({
      where: { id: docId, content: r.doc.content, deletedAt: null },
      data: { content: JSON.stringify(meta), text: text.text, updatedById: user.id, updatedAt: new Date() },
    });
    if (res.count !== 1) throw new UploadError(409, "文件刚被其他人更新，请刷新后重试");
    await audit(tx, { entityType: "document", entityId: docId, action: "file_restore", detail: `v${old.version} → v${meta.version}`, userId: user.id });
  });
  return { meta };
}

/** 读取文件（当前版本或指定历史版本）：严格按文档权限，不存在 / 无权 / 已删除一律 404 */
export async function openDocFile(user: DocUser, docId: string, versionId?: string | null) {
  const r = await getDocAccess(user, docId);
  if (!r || !r.canRead || r.doc.deletedAt || r.doc.kind !== "file" || r.doc.isTemplate) return null;
  let meta: FileDocMeta | null;
  if (versionId) {
    const v = await db.documentVersion.findUnique({ where: { id: versionId }, select: { documentId: true, content: true } });
    meta = v && v.documentId === docId ? parseFileMeta(v.content) : null;
  } else {
    meta = parseFileMeta(r.doc.content);
  }
  return meta ? { doc: r.doc, meta, path: docFilePath(meta.key) } : null;
}

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** 文件下载 / 预览响应：支持单段 Range（206 / 416）、ETag；文本按纯文本返回，非 PDF 一律加 CSP sandbox */
export async function docFileResponse(
  user: DocUser,
  docId: string,
  req: { versionId?: string | null; range?: string | null; download?: boolean; ifNoneMatch?: string | null },
): Promise<Response> {
  const f = await openDocFile(user, docId, req.versionId);
  if (!f) return json({ error: "文件不存在或没有访问权限" }, 404);
  let size: number;
  try {
    size = (await stat(f.path)).size;
  } catch {
    return json({ error: "原文件缺失" }, 503);
  }
  const etag = `"${f.meta.sha256 || f.meta.key}"`;
  const inline = canInlineFile(f.meta.mediaType) && !req.download;
  const type = responseMediaType(f.meta.mediaType);
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.meta.fileName)}`,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": req.versionId ? "private, max-age=86400" : "private, no-cache",
    ETag: etag,
  };
  // 浏览器内置 PDF 阅读器在 sandbox 下无法显示；其余类型禁止任何脚本与插件执行
  if (type !== "application/pdf") headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
  if (!req.range && req.ifNoneMatch && req.ifNoneMatch.split(",").some((t) => t.trim() === etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": headers["Cache-Control"] } });
  }
  const init = rangeResponseInit(req.range ?? null, size, headers);
  if (init.status === 416 || size === 0) return new Response(null, { status: init.status, headers: init.headers });
  const start = init.range?.start ?? 0;
  const end = init.range?.end ?? size - 1;
  const body = Readable.toWeb(createReadStream(f.path, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, { status: init.status, headers: init.headers });
}

/** /docs/[id] 页面展示文件文档所需的数据 */
export async function fileDocPageData(doc: { id: string; content: string; updatedById: string | null; createdById: string }) {
  const meta = parseFileMeta(doc.content);
  if (!meta) return null;
  const format = uploadFormatOf(meta.fileName);
  const ids = [...new Set([meta.uploadedById, doc.updatedById, doc.createdById].filter((x): x is string => !!x))];
  const [users, versions] = await Promise.all([
    db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, avatarColor: true } }),
    db.documentVersion.count({ where: { documentId: doc.id } }),
  ]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const person = (id: string | null) => (id && byId.get(id) ? { name: byId.get(id)!.name, avatarColor: byId.get(id)!.avatarColor } : null);
  // 旧版 .doc 浏览器无法直接渲染：服务端解析为阅读视图
  let reading: JSONNode | null = null;
  if (meta.family === "doc" && meta.size <= 20 * 1024 * 1024) {
    try {
      reading = docReadingView(new Uint8Array(await readFile(docFilePath(meta.key))))?.json ?? null;
    } catch {
      reading = null;
    }
  }
  return {
    meta,
    convert: format?.convert ?? null,
    badge: format?.badge ?? meta.ext.toUpperCase(),
    label: format?.label ?? "文件",
    uploadedBy: person(meta.uploadedById) ?? person(doc.createdById),
    versions,
    reading,
  };
}
