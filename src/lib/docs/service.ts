/**
 * 云文档业务服务（不依赖 next/*）：页面操作（人工 UI 的 Server Action）与 AI 动作网关共用同一份权限校验与写库逻辑。
 * 协同文档的正文修改一律经协同服务（Yjs）写入；协同服务未运行时，只允许直接写入「从未打开过协同编辑」（ydoc 为空）的文档。
 */
import type { Comment, Document } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { getDocAccess, getSpaceAccess, isDocsAdmin, type DocUser } from "@/lib/docs/access";
import { CollabUnavailableError } from "@/lib/docs/collab-errors";
import { extractText, parseContent, type JSONNode } from "@/lib/docs/content";
import { syncDocumentLinks } from "@/lib/docs/links";
import { applyDocPatch, docTextHash, type DocPatch } from "@/lib/docs/patch";
import { collectDescendantIds, isDescendant } from "@/lib/docs/tree";
import { EMPTY_WHITEBOARD, WHITEBOARD_ICON } from "@/lib/docs/whiteboard/content";
import { notify } from "@/lib/services/notify";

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
    select: { spaceId: true, deletedAt: true, kind: true, isTemplate: true },
  });
  if (!parent || parent.spaceId !== spaceId || parent.deletedAt || parent.isTemplate) throw new DocServiceError("父页面不存在");
  if (parent.kind === "database") throw new DocServiceError("请直接在多维表格中新建记录");
  if (parent.kind === "whiteboard") throw new DocServiceError("白板下不能创建子页面");
  if (parent.kind === "file") throw new DocServiceError("文件下不能创建子页面");
  if (parent.kind !== "page") throw new DocServiceError("只能在普通页面下创建子页面");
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

export type CreateWhiteboardInput = { spaceId: string; parentId?: string | null; title?: string };

/** 新建白板：校验空间编辑权限与父页面容器（仅允许空间根或普通页面下） */
export async function createWhiteboard(
  client: DbClient,
  user: DocUser,
  input: CreateWhiteboardInput,
): Promise<{ id: string; title: string; parentId: string | null; kind: string }> {
  await requireSpaceEdit(client, user, input.spaceId);
  const parentId = input.parentId ?? null;
  await requirePageContainer(client, input.spaceId, parentId);
  return client.document.create({
    data: {
      kind: "whiteboard",
      spaceId: input.spaceId,
      parentId,
      title: input.title?.trim().slice(0, 200) || "未命名白板",
      icon: WHITEBOARD_ICON,
      content: EMPTY_WHITEBOARD,
      sortOrder: await nextSortOrder(client, input.spaceId, parentId),
      createdById: user.id,
      updatedById: user.id,
    },
    select: { id: true, title: true, parentId: true, kind: true },
  });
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

// ── 目录整理：移动页面 ──

export type MovePosition = "before" | "after" | "inside" | "end";
export type MoveDocumentInput = { id: string; targetId?: string | null; spaceId: string; position: MovePosition };
/** 移动前后的位置；nextSiblingId 为移动前紧随其后的同级页面（撤销时据此放回原位） */
export type MoveDocumentResult = {
  moved: boolean;
  from: { spaceId: string; parentId: string | null; nextSiblingId: string | null };
  to: { spaceId: string; parentId: string | null };
};

const treeSiblings = (client: DbClient, spaceId: string, parentId: string | null, exceptId: string) =>
  client.document.findMany({
    where: { spaceId, parentId, deletedAt: null, isTemplate: false, kind: { not: "row" }, id: { not: exceptId } },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    select: { id: true },
  });

/**
 * 移动页面（目录树拖拽与 AI 整理目录共用）：校验编辑权、目标容器（不能移入多维表格 / 白板 / 文件 / 回收站中的页面）与环路，
 * 重排同级顺序；跨空间时连同子页面与附件一起迁移并校验目标空间的编辑权。写操作较多，调用方应放在事务中。
 */
export async function moveDocument(client: DbClient, user: DocUser, input: MoveDocumentInput): Promise<MoveDocumentResult> {
  const { doc } = await requireDocWrite(client, user, input.id);
  if (doc.kind === "row") throw new DocServiceError("多维表格的记录行不支持在目录树中移动");
  const original = await client.document.findMany({
    where: { spaceId: doc.spaceId, parentId: doc.parentId, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    select: { id: true },
  });
  const at = original.findIndex((d) => d.id === doc.id);
  const from = { spaceId: doc.spaceId, parentId: doc.parentId, nextSiblingId: at >= 0 ? (original[at + 1]?.id ?? null) : null };
  let spaceId = input.spaceId;
  let parentId: string | null = null;
  let target: { id: string; parentId: string | null; spaceId: string; kind: string } | null = null;
  if (input.position !== "end") {
    if (!input.targetId) throw new DocServiceError("缺少目标页面");
    if (input.targetId === input.id) return { moved: false, from, to: { spaceId: doc.spaceId, parentId: doc.parentId } };
    target = await client.document.findUnique({ where: { id: input.targetId }, select: { id: true, parentId: true, spaceId: true, kind: true } });
    if (!target) throw new DocServiceError("目标页面不存在");
    if (input.position === "inside" && target.kind === "database") throw new DocServiceError("不能将页面移入多维表格中");
    if (input.position === "inside" && target.kind === "whiteboard") throw new DocServiceError("不能将页面移入白板");
    if (input.position === "inside" && target.kind === "file") throw new DocServiceError("不能将页面移入文件");
    spaceId = target.spaceId;
    parentId = input.position === "inside" ? target.id : target.parentId;
    await requirePageContainer(client, spaceId, parentId);
  }
  if (parentId && (await isDescendant(client, input.id, parentId))) throw new DocServiceError("不能移动到自己的子页面下");
  if (spaceId !== doc.spaceId) await requireSpaceEdit(client, user, spaceId);

  const ids = (await treeSiblings(client, spaceId, parentId, input.id)).map((s) => s.id);
  let index = ids.length;
  if (target && (input.position === "before" || input.position === "after")) {
    const i = ids.indexOf(target.id);
    index = i < 0 ? ids.length : input.position === "before" ? i : i + 1;
  }
  ids.splice(index, 0, input.id);
  await client.document.update({ where: { id: input.id }, data: { parentId, spaceId } });
  for (const [i, id] of ids.entries()) await client.document.update({ where: { id }, data: { sortOrder: i } });
  if (spaceId !== doc.spaceId) {
    const desc = await collectDescendantIds(client, input.id);
    if (desc.length) await client.document.updateMany({ where: { id: { in: desc } }, data: { spaceId } });
    await client.documentAttachment.updateMany({ where: { documentId: { in: [input.id, ...desc] } }, data: { spaceId } });
  }
  return { moved: true, from, to: { spaceId, parentId } };
}

// ── 评论 ──

export type DocCommentInput = { documentId: string; content: string; quote?: string | null; parentId?: string | null; mentionIds?: string[] };

/** 发表文档评论 / 回复（页面评论区与 AI 共用）：只需查看权；通知文档创建者与同一讨论串的参与者，@ 提及单独通知 */
export async function addDocComment(client: DbClient, user: DocUser & { name: string }, input: DocCommentInput): Promise<{ comment: Comment; doc: Document; threadId: string }> {
  const content = input.content.trim();
  if (!content) throw new DocServiceError("评论内容不能为空");
  if (content.length > 4000) throw new DocServiceError("评论内容不能超过 4000 个字");
  const { doc } = await requireDocRead(client, user, input.documentId);
  let root: { id: string; authorId: string } | null = null;
  if (input.parentId) {
    const parent = await client.comment.findUnique({ where: { id: input.parentId } });
    if (!parent || parent.targetType !== "document" || parent.targetId !== doc.id) throw new DocServiceError("评论不存在");
    root = parent.parentId ? await client.comment.findUnique({ where: { id: parent.parentId }, select: { id: true, authorId: true } }) : parent;
  }
  const title = doc.title || "无标题";
  const comment = await client.comment.create({
    data: { targetType: "document", targetId: doc.id, authorId: user.id, content, quote: root ? null : input.quote || null, parentId: root?.id ?? null },
  });
  const threadId = root?.id ?? comment.id;
  const link = `/docs/${doc.id}?comment=${threadId}`;
  const participants = root ? [root.authorId, ...(await client.comment.findMany({ where: { parentId: root.id }, select: { authorId: true } })).map((r) => r.authorId)] : [];
  const mentioned = [...new Set(input.mentionIds ?? [])];
  await notify(client, {
    userIds: [doc.createdById, ...participants].filter((id) => !mentioned.includes(id)),
    actorId: user.id,
    type: "comment",
    title: root ? `${user.name} 回复了「${title}」中的评论` : `${user.name} 评论了「${title}」`,
    body: content.slice(0, 200),
    link,
  });
  if (mentioned.length) {
    await notify(client, { userIds: mentioned, actorId: user.id, type: "mention", title: `${user.name} 在「${title}」的评论中提到了你`, body: content.slice(0, 200), link });
  }
  return { comment, doc, threadId };
}

export async function loadDocComment(client: DbClient, user: DocUser, id: string) {
  const c = await client.comment.findUnique({ where: { id } });
  if (!c || c.targetType !== "document") throw new DocServiceError("评论不存在");
  const r = await requireDocRead(client, user, c.targetId);
  return { comment: c, ...r };
}

/** 删除文档评论：本人或文档管理员 */
export async function deleteDocComment(client: DbClient, user: DocUser, id: string): Promise<{ documentId: string }> {
  const { comment } = await loadDocComment(client, user, id);
  if (comment.authorId !== user.id && !isDocsAdmin(user)) throw new DocServiceError("只能删除自己的评论");
  await client.comment.delete({ where: { id } });
  return { documentId: comment.targetId };
}
