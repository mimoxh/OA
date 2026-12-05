/**
 * 云文档业务服务（不依赖 next/*）：页面操作（人工 UI 的 Server Action）与 AI 动作网关共用同一份权限校验与写库逻辑。
 * 协同文档的正文修改一律经协同服务（Yjs）写入；协同服务未运行时，只允许直接写入「从未打开过协同编辑」（ydoc 为空）的文档。
 */
import type { Document } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { getDocAccess, getSpaceAccess, type DocUser } from "@/lib/docs/access";
import { CollabUnavailableError } from "@/lib/docs/collab-errors";
import { extractText, parseContent, type JSONNode } from "@/lib/docs/content";
import { syncDocumentLinks } from "@/lib/docs/links";
import { applyDocPatch, docTextHash, type DocPatch } from "@/lib/docs/patch";
import { collectDescendantIds } from "@/lib/docs/tree";

/** 协同服务客户端（server-only，签发协同令牌）按需加载 */
const callCollab: typeof import("@/lib/docs/collab-client").callCollab = async (...args) => (await import("@/lib/docs/collab-client")).callCollab(...args);

export const NEW_DOC_CONTENT = JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] });

/** 业务错误（无权限、参数不合法）：原因直接展示给用户 */
export class DocServiceError extends Error {}

export async function requireDocRead(client: DbClient, user: DocUser, id: string) {
  const r = await getDocAccess(user, id, client);
  if (!r || !r.canRead) throw new DocServiceError("文档不存在或没有访问权限");
  return r;
}

export async function requireDocWrite(client: DbClient, user: DocUser, id: string) {
  const r = await requireDocRead(client, user, id);
  if (!r.canWrite) throw new DocServiceError(r.doc.deletedAt ? "文档已在回收站中，请先恢复" : "没有编辑该文档的权限");
  return r;
}

export async function requireSpaceEdit(client: DbClient, user: DocUser, spaceId: string) {
  const r = await getSpaceAccess(user, spaceId, client);
  if (!r || !r.access.canView) throw new DocServiceError("空间不存在或没有访问权限");
  if (!r.access.canEdit) throw new DocServiceError("没有在该空间中编辑的权限");
  return r;
}

export async function nextSortOrder(client: DbClient, spaceId: string, parentId: string | null) {
  const last = await client.document.findFirst({
    where: { spaceId, parentId, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  return (last?.sortOrder ?? -1) + 1;
}

export async function requirePageContainer(client: DbClient, spaceId: string, parentId: string | null) {
  if (!parentId) return;
  const parent = await client.document.findUnique({
    where: { id: parentId },
    select: { spaceId: true, deletedAt: true, kind: true },
  });
  if (!parent || parent.spaceId !== spaceId || parent.deletedAt) throw new DocServiceError("父页面不存在");
  if (parent.kind === "database") throw new DocServiceError("请直接在多维表格中新建记录");
  if (parent.kind === "whiteboard") throw new DocServiceError("白板下不能创建子页面");
  if (parent.kind === "file") throw new DocServiceError("文件下不能创建子页面");
}

/** 个人空间：只有主人本人可见，AI 在这里的写操作按低风险（L1）处理 */
export function isPersonalSpaceOf(space: { ownerId: string | null }, userId: string) {
  return space.ownerId === userId;
}

export type CreatePageInput = { spaceId: string; parentId?: string | null; title: string; icon?: string | null; content: string };

/** 新建页面：校验空间编辑权限与父页面，写入正文纯文本与双链 */
export async function createPage(client: DbClient, user: DocUser, input: CreatePageInput): Promise<Document> {
  await requireSpaceEdit(client, user, input.spaceId);
  const parentId = input.parentId ?? null;
  await requirePageContainer(client, input.spaceId, parentId);
  const json = parseContent(input.content);
  const doc = await client.document.create({
    data: {
      spaceId: input.spaceId,
      parentId,
      title: input.title.trim().slice(0, 200),
      icon: input.icon ?? null,
      content: input.content,
      text: extractText(json),
      sortOrder: await nextSortOrder(client, input.spaceId, parentId),
      createdById: user.id,
      updatedById: user.id,
    },
  });
  await syncDocumentLinks(client, doc.id, json, { isTemplate: false });
  return doc;
}

/** 移入回收站（含子页面）；在线客户端的通知由调用方在事务提交后发送 */
export async function trashDocument(client: DbClient, user: DocUser, id: string): Promise<{ ids: string[]; deletedAt: Date }> {
  await requireDocWrite(client, user, id);
  const desc = await collectDescendantIds(client, id, { deletedAt: null });
  const deletedAt = new Date();
  await client.document.updateMany({ where: { id: { in: [id, ...desc] }, deletedAt: null }, data: { deletedAt } });
  return { ids: [id, ...desc], deletedAt };
}

/** 从回收站恢复（连同同一批删除的子页面）；父页面仍在回收站时移到空间根目录。已恢复返回 false */
export async function restoreDocument(client: DbClient, user: DocUser, id: string): Promise<boolean> {
  const r = await requireDocRead(client, user, id);
  if (!r.access.canEdit) throw new DocServiceError("没有在该空间中编辑的权限");
  const doc = r.doc;
  if (!doc.deletedAt) return false;
  const desc = await collectDescendantIds(client, id, { deletedAt: { not: null } });
  const sameBatch = desc.length ? await client.document.findMany({ where: { id: { in: desc }, deletedAt: doc.deletedAt }, select: { id: true } }) : [];
  let parentId = doc.parentId;
  if (parentId) {
    const parent = await client.document.findUnique({ where: { id: parentId }, select: { deletedAt: true, kind: true } });
    if (doc.kind === "row") {
      if (!parent || parent.deletedAt) throw new DocServiceError("所属多维表格仍在回收站中，请先恢复多维表格");
    } else if (!parent || parent.deletedAt) {
      parentId = null;
    }
  }
  await client.document.update({
    where: { id },
    data: { deletedAt: null, parentId, ...(parentId !== doc.parentId ? { sortOrder: await nextSortOrder(client, doc.spaceId, null) } : {}) },
  });
  if (sameBatch.length) await client.document.updateMany({ where: { id: { in: sameBatch.map((d) => d.id) } }, data: { deletedAt: null } });
  return true;
}

function requirePatchable(doc: Pick<Document, "kind">) {
  if (doc.kind === "file") throw new DocServiceError("上传的文件不支持修订正文，可先另存为在线文档后再修订");
  if (doc.kind === "whiteboard" || doc.kind === "database") throw new DocServiceError("该类型的文档不支持修订正文");
}

export type DocPatchPreview = { before: string; after: string; baseHash: string };

/** 预览修订（不落库）：返回修订前后片段与当前正文指纹（执行时作为乐观锁） */
export async function previewDocPatch(client: DbClient, user: DocUser, documentId: string, patch: DocPatch): Promise<DocPatchPreview & { doc: Document }> {
  const { doc } = await requireDocWrite(client, user, documentId);
  requirePatchable(doc);
  const current = parseContent(doc.content);
  const { before, after } = applyDocPatch(current, patch);
  return { doc, before, after, baseHash: docTextHash(current) };
}

export type DocPatchResult = { versionId: string; via: "collab" | "db"; before: string; after: string };

/** 直接写库：只用于没有协同状态（ydoc 为空）的文档；与协同服务一样先写历史版本、同步双链、清理旧向量 */
async function patchWithoutCollab(client: DbClient, user: DocUser, documentId: string, patch: DocPatch, expectedHash: string | null): Promise<DocPatchResult> {
  const { doc } = await requireDocWrite(client, user, documentId);
  if (doc.ydoc && doc.ydoc.length > 0) {
    throw new DocServiceError("协同服务未运行，该文档已有协同编辑状态，为避免覆盖在线编辑内容暂不能修订，请稍后重试");
  }
  const current = parseContent(doc.content);
  if (expectedHash && docTextHash(current) !== expectedHash) throw new DocServiceError("文档在生成修订后已被修改，请重新生成修订");
  const { doc: next, before, after } = applyDocPatch(current, patch);
  const version = await client.documentVersion.create({ data: { documentId: doc.id, title: doc.title, content: doc.content, createdById: user.id } });
  await writeContent(client, doc, next, user.id);
  return { versionId: version.id, via: "db", before, after };
}

async function writeContent(client: DbClient, doc: Pick<Document, "id" | "isTemplate">, json: JSONNode, userId: string) {
  await client.document.update({ where: { id: doc.id }, data: { content: JSON.stringify(json), text: extractText(json), updatedById: userId } });
  await syncDocumentLinks(client, doc.id, json, { isTemplate: doc.isTemplate });
  await client.aiDocEmbedding.deleteMany({ where: { documentId: doc.id } });
}

/**
 * 修订正文：优先经协同服务在 Y.Doc 事务内写入（在线协作者实时同步）；
 * 协同服务未运行时仅允许写入没有协同状态的文档，否则返回明确错误，绝不覆盖已有的 Yjs 状态。
 * 不能在数据库事务中调用（协同服务会在另一个连接里写库）。
 */
export async function patchDocContent(client: DbClient, user: DocUser, documentId: string, patch: DocPatch, expectedHash: string | null = null): Promise<DocPatchResult> {
  requirePatchable((await requireDocWrite(client, user, documentId)).doc);
  try {
    const r = await callCollab<{ ok: boolean; versionId: string; before: string; after: string }>("/apply-content", user.id, {
      documentId,
      mode: patch.mode,
      markdown: patch.markdown,
      heading: patch.heading ?? null,
      expectedHash,
    });
    return { versionId: r.versionId, via: "collab", before: r.before, after: r.after };
  } catch (e) {
    if (!(e instanceof CollabUnavailableError)) throw e;
  }
  return patchWithoutCollab(client, user, documentId, patch, expectedHash);
}

/** 恢复历史版本（撤销修订）：协同服务在线时经 Yjs 写入；离线时同样只允许没有协同状态的文档直接写库 */
export async function restoreDocVersion(client: DbClient, user: DocUser, versionId: string): Promise<{ via: "collab" | "db" }> {
  const v = await client.documentVersion.findUnique({ where: { id: versionId } });
  if (!v) throw new DocServiceError("版本不存在");
  const { doc } = await requireDocWrite(client, user, v.documentId);
  if (doc.kind === "whiteboard") throw new DocServiceError("请通过白板历史版本恢复");
  if (doc.kind === "file") throw new DocServiceError("上传的文件请通过文件历史版本恢复");
  try {
    await callCollab("/restore", user.id, { documentId: v.documentId, versionId });
    await client.aiDocEmbedding.deleteMany({ where: { documentId: doc.id } });
    return { via: "collab" };
  } catch (e) {
    if (!(e instanceof CollabUnavailableError)) throw e;
  }
  if (doc.ydoc && doc.ydoc.length > 0) throw new DocServiceError("协同服务未运行，该文档已有协同编辑状态，暂不能恢复版本，请稍后重试");
  if (doc.content !== v.content) {
    await client.documentVersion.create({ data: { documentId: doc.id, title: doc.title, content: doc.content, createdById: user.id } });
  }
  await writeContent(client, doc, parseContent(v.content), user.id);
  if (doc.title !== v.title) await client.document.update({ where: { id: doc.id }, data: { title: v.title } });
  return { via: "db" };
}
