/**
 * 云文档域动作：列出空间 / 目录树、混合检索、分段读取、新建页面、修订正文。
 * 个人空间（只有本人可见）的写操作为 L1：直接执行 + 回执卡（新建可撤销进回收站，修订可一键回滚到修订前版本）；
 * 团队共享空间为 L2：展示修订前后片段的 Diff 卡片，发起人确认后执行。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { listSpaceMembers, spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { broadcastToDoc } from "@/lib/docs/collab-client";
import { extractText, parseContent, type JSONNode } from "@/lib/docs/content";
import { checkDoc, markdownToDoc } from "@/lib/docs/markdown";
import { DOC_PATCH_MODE_LABELS, DOC_PATCH_MODES, listHeadings, markdownToNodes, type DocPatchMode } from "@/lib/docs/patch";
import { createPersonalSpace, PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import * as docs from "@/lib/docs/service";
import { collectDescendantIds, isDescendant } from "@/lib/docs/tree";
import { buildPlainTiptapDoc } from "@/lib/im/service";
import { searchDocsHybrid } from "../../doc-semantic-search";
import { readDeliverableText, searchDeliverables } from "@/lib/base/server/deliverable-search";
import { TOOL_TIMEOUT_MS } from "../../tools/limits";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { allowed, asDenied, clip, hasReceiptChannel, iso, limitField, limitOf, names, requireAccess, snippet, ToolDenied } from "./common";

const MAX_DOC_CHARS = 20_000;
const canView = (ctx: ActionContext) => allowed(ctx, "docs:view", "docs");
const canEdit = (ctx: ActionContext) => allowed(ctx, "docs:edit", "docs");
const docHref = (id: string) => `/docs/${id}`;
const editGuard = (ctx: ActionContext) => requireAccess(ctx, "docs:edit", "docs", "云文档", "编辑");

export const visibleDocWhere = (ctx: ActionContext): Prisma.DocumentWhereInput => ({
  deletedAt: null,
  isTemplate: false,
  kind: { not: "row" },
  space: visibleSpaceWhere(ctx.user),
});

const spaceSelect = { id: true, name: true, icon: true, visibility: true, publicReadOnly: true, createdById: true, ownerId: true, members: { select: { userId: true, role: true } } } as const;

async function visibleSpaces(ctx: ActionContext) {
  return ctx.client.space.findMany({ where: visibleSpaceWhere(ctx.user), orderBy: { createdAt: "asc" }, select: spaceSelect });
}

/** Markdown → 文档 JSON；无法解析时退化为纯文本段落 */
export function markdownJson(md: string): JSONNode {
  try {
    const { json } = markdownToDoc(md);
    checkDoc(json);
    return json;
  } catch {
    return buildPlainTiptapDoc(md) as JSONNode;
  }
}

/** 新页面正文：开头的一级标题与页面标题相同时去掉（避免重复），否则保留在正文中 */
export function pageContentJson(md: string, title: string): JSONNode {
  try {
    const nodes = markdownToNodes(md);
    const first = nodes[0];
    if (first?.type === "heading" && Number(first.attrs?.level) === 1 && extractText({ type: "doc", content: [first] }).trim() === title.trim()) nodes.shift();
    const json: JSONNode = { type: "doc", content: nodes.length ? nodes : [{ type: "paragraph" }] };
    checkDoc(json);
    return json;
  } catch {
    return buildPlainTiptapDoc(md) as JSONNode;
  }
}

const listSpaces = defineReadAction({
  name: "docs_list_spaces",
  access: "read",
  schema: z.object({}).strict(),
  available: canView,
  async run(ctx) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const spaces = await visibleSpaces(ctx);
    const counts = await ctx.client.document.groupBy({
      by: ["spaceId"],
      where: { spaceId: { in: spaces.map((s) => s.id) }, deletedAt: null, isTemplate: false, kind: { not: "row" } },
      _count: { _all: true },
    });
    return {
      count: spaces.length,
      items: spaces.map((s) => {
        const a = spaceAccess(s, ctx.user);
        return {
          id: s.id,
          name: s.name,
          type: s.ownerId ? "personal" : s.visibility === "PUBLIC" ? "public" : "private",
          canEdit: a.canEdit,
          role: a.role,
          documents: counts.find((c) => c.spaceId === s.id)?._count._all ?? 0,
        };
      }),
    };
  },
});

type TreeNode = { id: string; title: string; kind: string; children?: TreeNode[] };
const TREE_LIMIT = 300;

const listTree = defineReadAction({
  name: "docs_list_tree",
  access: "read",
  schema: z
    .object({
      spaceId: z.string().max(100).optional().describe("空间 id（来自 docs_list_spaces）；不填为我的个人空间"),
      parentId: z.string().max(100).optional().describe("只返回该页面下的子树"),
      depth: z.number().int().min(1).max(6).optional().describe("展开层数，默认 3"),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const spaces = await visibleSpaces(ctx);
    const space = input.spaceId ? spaces.find((s) => s.id === input.spaceId || s.name === input.spaceId) : spaces.find((s) => s.ownerId === ctx.user.id);
    if (!space) throw new ToolDenied(input.spaceId ? "空间不存在或当前用户无权查看" : `还没有「${PERSONAL_SPACE_NAME}」`);
    const rows = await ctx.client.document.findMany({
      where: { spaceId: space.id, deletedAt: null, isTemplate: false, kind: { not: "row" } },
      orderBy: { sortOrder: "asc" },
      take: 2000,
      select: { id: true, title: true, kind: true, parentId: true },
    });
    const byParent = new Map<string | null, typeof rows>();
    for (const r of rows) (byParent.get(r.parentId) ?? byParent.set(r.parentId, []).get(r.parentId)!).push(r);
    let emitted = 0;
    const build = (parentId: string | null, depth: number): TreeNode[] =>
      (byParent.get(parentId) ?? []).flatMap((r) => {
        if (emitted >= TREE_LIMIT) return [];
        emitted++;
        const kids = depth > 1 ? build(r.id, depth - 1) : [];
        const more = depth <= 1 && byParent.get(r.id)?.length;
        return [{ id: r.id, title: r.title || "无标题", kind: r.kind, ...(kids.length ? { children: kids } : more ? { children: [{ id: "", title: `（还有 ${more} 个子页面）`, kind: "more" }] } : {}) }];
      });
    if (input.parentId && !rows.some((r) => r.id === input.parentId)) throw new ToolDenied("父页面不在该空间中");
    return { space: { id: space.id, name: space.name }, total: rows.length, truncated: rows.length > TREE_LIMIT, tree: build(input.parentId ?? null, input.depth ?? 3) };
  },
});

const searchDocs = defineReadAction({
  name: "docs_search",
  access: "read",
  schema: z
    .object({
      query: z.string().trim().min(1).max(200).describe("关键词或一句自然语言问题（配置了嵌入模型时按语义检索 + 重排序）"),
      limit: limitField(10, 20),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const q = input.query.trim();
    const limit = limitOf(input.limit, 10, 20);
    // 交付物检索失败（非中止）只记录日志，不影响文档搜索结果
    const deliverableSearch = searchDeliverables(ctx.client, ctx.user, q, { limit, budgetMs: TOOL_TIMEOUT_MS - 2_000 }).catch((e) => {
      if (e instanceof Error && e.name === "AbortError") throw e;
      console.warn("[ai] 交付物检索失败，仅返回文档结果：", e instanceof Error ? e.message.slice(0, 200) : e);
      return null;
    });
    const [r, deliv] = await Promise.all([searchDocsHybrid(ctx.client, ctx.user, q, { where: visibleDocWhere(ctx), limit, budgetMs: TOOL_TIMEOUT_MS - 2_000 }), deliverableSearch]);
    const docItems = r.hits.map((d) => ({
      id: d.id,
      title: d.title || "无标题",
      space: d.spaceName,
      snippet: d.matchedBy === "semantic" && d.passage ? snippet(d.passage.slice(d.passage.indexOf("\n") + 1), "") : snippet(d.text, q),
      updatedAt: iso(d.updatedAt),
      href: docHref(d.id),
      ...(d.rerankScore !== null ? { relevance: Number(d.rerankScore.toFixed(4)) } : d.similarity !== null ? { similarity: Number(d.similarity.toFixed(4)) } : {}),
    }));
    const deliverableItems = (deliv?.hits ?? []).map((h) => ({
      kind: "deliverable" as const,
      id: h.versionId,
      versionId: h.versionId,
      title: h.title,
      fileName: h.fileName,
      version: h.version,
      versionLabel: h.versionLabel,
      isHistoricalMatch: h.isHistoricalMatch,
      subtitle: h.subtitle,
      snippet: h.snippet,
      createdAt: iso(h.createdAt),
      href: h.href,
      tableKind: h.tableKind,
      tableRef: h.tableRef,
      rowId: h.rowId,
      fieldId: h.fieldId,
      hint: "用 docs_read_deliverable 读取全文",
      ...(h.rerankScore !== null ? { relevance: Number(h.rerankScore.toFixed(4)) } : h.similarity !== null ? { similarity: Number(h.similarity.toFixed(4)) } : {}),
    }));
    return {
      count: docItems.length + deliverableItems.length,
      mode: r.mode === "hybrid" ? (r.reranked ? "语义检索 + 重排序" : "语义检索") : "关键词",
      items: [...docItems, ...deliverableItems],
    };
  },
});

const readDoc = defineReadAction({
  name: "docs_read",
  access: "read",
  schema: z
    .object({
      documentId: z.string().min(1).max(100).describe("文档 id（来自 docs_search / docs_list_tree）"),
      offset: z.number().int().min(0).optional().describe("从第几个字符开始读，默认 0；长文档按返回的 nextOffset 继续读"),
      maxChars: z.number().int().min(200).max(MAX_DOC_CHARS).optional().describe("本次最多返回的字符数，默认 6000"),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const doc = await ctx.client.document.findFirst({
      where: { AND: [visibleDocWhere(ctx), { id: input.documentId }] },
      select: { id: true, title: true, text: true, content: true, kind: true, updatedAt: true, space: { select: { id: true, name: true } } },
    });
    // 不存在与无权查看返回同一结果，避免探测
    if (!doc) throw new ToolDenied("文档不存在或当前用户无权查看");
    const offset = Math.min(input.offset ?? 0, doc.text.length);
    const max = input.maxChars ?? 6000;
    const text = doc.text.slice(offset, offset + max);
    const end = offset + text.length;
    return {
      id: doc.id,
      title: doc.title || "无标题",
      space: doc.space.name,
      spaceId: doc.space.id,
      kind: doc.kind,
      updatedAt: iso(doc.updatedAt),
      href: docHref(doc.id),
      outline: listHeadings(parseContent(doc.content)).slice(0, 100),
      totalChars: doc.text.length,
      offset,
      text,
      truncated: end < doc.text.length,
      nextOffset: end < doc.text.length ? end : null,
    };
  },
});

const readDeliverable = defineReadAction({
  name: "docs_read_deliverable",
  access: "read",
  schema: z
    .object({
      versionId: z.string().min(1).max(100).describe("交付物版本 id（来自 docs_search 中 kind = deliverable 的条目）"),
      offset: z.number().int().min(0).optional().describe("从第几个字符开始读，默认 0；长文本按返回的 nextOffset 继续读"),
      maxChars: z.number().int().min(200).max(20000).optional().describe("本次最多返回的字符数，默认 6000"),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const page = await readDeliverableText({ client: ctx.client, user: ctx.user }, input.versionId, { offset: input.offset, maxChars: input.maxChars });
    // 不存在与无权查看返回同一结果，避免探测
    if (!page) throw new ToolDenied("交付物不存在或当前用户无权查看");
    return page;
  },
});

// ── 新建页面 ──

type CreatePagePayload = { spaceId: string | null; spaceName: string; parentId: string | null; parentTitle: string | null; title: string; content: string };

const createPage = defineWriteAction({
  name: "docs_create_page",
  access: "write",
  schema: z
    .object({
      title: z.string().trim().min(1).max(200).describe("页面标题"),
      content: z.string().min(1).max(MAX_DOC_CHARS).describe("页面正文，Markdown 格式"),
      spaceId: z.string().max(100).optional().describe("目标空间 id；不填且没有 space 时放在我的个人空间"),
      space: z.string().max(100).optional().describe("目标空间名称（可代替 spaceId）"),
      parentId: z.string().max(100).optional().describe("父页面 id：建为该页面的子页面（须在同一空间）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    requireAccess(ctx, "docs:edit", "docs", "云文档", "编辑");
    const spaces = (await visibleSpaces(ctx)).filter((s) => spaceAccess(s, ctx.user).canEdit);
    let parent: { id: string; title: string; spaceId: string } | null = null;
    if (input.parentId) {
      const p = await ctx.client.document.findFirst({ where: { AND: [visibleDocWhere(ctx), { id: input.parentId }] }, select: { id: true, title: true, spaceId: true } });
      if (!p) throw new ToolDenied("父页面不存在或当前用户无权查看");
      parent = { ...p, title: p.title || "无标题" };
    }
    const want = (input.spaceId ?? input.space ?? "").trim();
    let space = want ? (spaces.find((s) => s.id === want || s.name === want) ?? spaces.find((s) => s.name.includes(want))) : parent ? spaces.find((s) => s.id === parent!.spaceId) : spaces.find((s) => s.ownerId === ctx.user.id);
    if (want && !space && want === PERSONAL_SPACE_NAME) space = spaces.find((s) => s.ownerId === ctx.user.id);
    if (want && !space) throw new ToolDenied(`没有找到你可编辑的空间「${want}」。可选空间：${names(spaces.map((s) => s.name))}`);
    if (!space && parent) throw new ToolDenied("你没有在父页面所在空间中编辑的权限");
    if (parent && space && parent.spaceId !== space.id) throw new ToolDenied("父页面不在目标空间中");
    if (parent) await asDenied(() => docs.requirePageContainer(ctx.client, parent!.spaceId, parent!.id));
    const personal = !space || space.ownerId === ctx.user.id;
    const payload: CreatePagePayload = {
      spaceId: personal ? null : space!.id,
      spaceName: personal ? PERSONAL_SPACE_NAME : space!.name,
      parentId: parent?.id ?? null,
      parentTitle: parent?.title ?? null,
      title: input.title.trim(),
      content: input.content,
    };
    return {
      risk: personal ? "L1" : "L2",
      payload,
      preview: {
        title: payload.title,
        summary: clip(extractText(pageContentJson(input.content, input.title)), 200),
        fields: [{ label: "位置", value: payload.spaceName + (personal ? "（仅自己可见）" : "") }, ...(parent ? [{ label: "父页面", value: parent.title }] : [])],
        confirmLabel: "确认创建",
      },
      context: { entityType: "space", entityId: payload.spaceId },
    };
  },
  async execute(ctx, p: CreatePagePayload) {
    const spaceId = p.spaceId ?? (await createPersonalSpace(ctx.client, ctx.user.id));
    const doc = await asDenied(() =>
      docs.createPage(ctx.client, ctx.user, { spaceId, parentId: p.parentId, title: p.title, content: JSON.stringify(pageContentJson(p.content, p.title)) }),
    );
    return {
      result: { title: doc.title, href: docHref(doc.id), summary: `已创建在「${p.spaceName}」`, data: { id: doc.id, documentId: doc.id, spaceId } },
      undo: { type: "doc_trash", documentId: doc.id },
    };
  },
});

// ── 修订正文 ──

type PatchPayload = { documentId: string; title: string; mode: DocPatchMode; markdown: string; heading: string | null; baseHash: string };

const patchContent = defineWriteAction({
  name: "docs_patch_content",
  access: "write",
  mode: "external",
  schema: z
    .object({
      documentId: z.string().min(1).max(100).describe("要修订的文档 id"),
      mode: z.enum(DOC_PATCH_MODES).describe("append 文末追加 / prepend 文首插入 / replace_section 替换某个标题下的章节 / replace_all 整篇替换"),
      content: z.string().max(MAX_DOC_CHARS).describe("新内容，Markdown 格式（replace_section 不以标题开头时保留原标题）"),
      heading: z.string().max(200).optional().describe("replace_section 时要替换的章节标题文本"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    requireAccess(ctx, "docs:edit", "docs", "云文档", "编辑");
    if (input.mode === "replace_section" && !input.heading?.trim()) throw new ToolDenied("replace_section 需要提供 heading（要替换的章节标题）");
    if (input.mode !== "replace_section" && !input.content.trim()) throw new ToolDenied("请提供修订内容 content");
    const visible = await ctx.client.document.findFirst({ where: { AND: [visibleDocWhere(ctx), { id: input.documentId }] }, select: { id: true } });
    if (!visible) throw new ToolDenied("文档不存在或当前用户无权查看");
    const patch = { mode: input.mode, markdown: input.content, heading: input.heading?.trim() || null };
    const r = await asDenied(() => docs.previewDocPatch(ctx.client, ctx.user, input.documentId, patch));
    const space = await ctx.client.space.findUniqueOrThrow({ where: { id: r.doc.spaceId }, select: { ownerId: true, name: true } });
    const personal = space.ownerId === ctx.user.id;
    const label = DOC_PATCH_MODE_LABELS[input.mode] + (patch.heading ? `「${patch.heading}」` : "");
    return {
      risk: personal ? "L1" : "L2",
      payload: { documentId: r.doc.id, title: r.doc.title || "无标题", mode: input.mode, markdown: input.content, heading: patch.heading, baseHash: r.baseHash } satisfies PatchPayload,
      preview: {
        title: r.doc.title || "无标题",
        summary: `${label} · ${personal ? PERSONAL_SPACE_NAME : space.name}`,
        textDiff: { label, before: clip(r.before, 600), after: clip(r.after, 600) },
        href: docHref(r.doc.id),
        confirmLabel: "确认修订",
      },
      context: { entityType: "document", entityId: r.doc.id },
    };
  },
  async execute(ctx, p: PatchPayload) {
    const r = await asDenied(() => docs.patchDocContent(ctx.client, ctx.user, p.documentId, { mode: p.mode, markdown: p.markdown, heading: p.heading }, p.baseHash));
    return {
      result: {
        title: p.title,
        href: docHref(p.documentId),
        summary: `${DOC_PATCH_MODE_LABELS[p.mode]}${p.heading ? `「${p.heading}」` : ""}，修订前版本已保存`,
        data: { id: p.documentId, documentId: p.documentId, versionId: r.versionId },
      },
      undo: { type: "doc_version", documentId: p.documentId, versionId: r.versionId },
    };
  },
});

// ── 目录整理：移动 / 回收站 / 恢复 ──

/** 协同编辑中的客户端：文档被移入回收站 / 恢复后刷新（尽力而为） */
async function broadcastTrashed(userId: string, documentId: string) {
  await broadcastToDoc(userId, documentId, { type: "trashed" });
}

const docSelect = { id: true, title: true, kind: true, parentId: true, spaceId: true, space: { select: { id: true, name: true, ownerId: true } } } as const;

async function findVisibleDoc(ctx: ActionContext, id: string, what = "文档") {
  const doc = await ctx.client.document.findFirst({ where: { AND: [visibleDocWhere(ctx), { id: id.trim() }] }, select: docSelect });
  if (!doc) throw new ToolDenied(`${what}不存在或当前用户无权查看`);
  return doc;
}

const spaceLabel = (ctx: ActionContext, space: { name: string; ownerId: string | null }) => (space.ownerId === ctx.user.id ? PERSONAL_SPACE_NAME : space.name);

async function locationLabel(ctx: ActionContext, space: { name: string; ownerId: string | null }, parentId: string | null) {
  const parent = parentId ? await ctx.client.document.findUnique({ where: { id: parentId }, select: { title: true } }) : null;
  return `${spaceLabel(ctx, space)} / ${parent ? parent.title || "无标题" : "根目录"}`;
}

type MovePayload = { documentId: string; title: string; move: docs.MoveDocumentInput };

const moveDoc = defineWriteAction({
  name: "docs_move_document",
  access: "write",
  schema: z
    .object({
      documentId: z.string().min(1).max(100).describe("要移动的文档 id（页面 / 多维表格 / 白板 / 上传文件）"),
      parentId: z.string().max(100).optional().describe("新的父页面 id；不填或空字符串表示移到空间根目录"),
      spaceId: z.string().max(100).optional().describe("移到空间根目录时的目标空间 id 或名称（默认文档当前所在的空间）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const doc = await findVisibleDoc(ctx, input.documentId);
    await asDenied(() => docs.requireDocWrite(ctx.client, ctx.user, doc.id));
    const parentId = input.parentId?.trim() || null;
    let target: { id: string; name: string; ownerId: string | null };
    let move: docs.MoveDocumentInput;
    if (parentId) {
      const parent = await findVisibleDoc(ctx, parentId, "目标父页面");
      await asDenied(() => docs.requirePageContainer(ctx.client, parent.spaceId, parent.id));
      if (parent.id === doc.id || (await isDescendant(ctx.client, doc.id, parent.id))) throw new ToolDenied("不能移动到自己或自己的子页面下");
      target = parent.space;
      move = { id: doc.id, targetId: parent.id, spaceId: parent.spaceId, position: "inside" };
    } else {
      const want = input.spaceId?.trim();
      const spaces = (await visibleSpaces(ctx)).filter((sp) => spaceAccess(sp, ctx.user).canEdit);
      const sp = want ? (spaces.find((x) => x.id === want || x.name === want) ?? (want === PERSONAL_SPACE_NAME ? spaces.find((x) => x.ownerId === ctx.user.id) : undefined)) : spaces.find((x) => x.id === doc.spaceId);
      if (!sp) throw new ToolDenied(want ? `没有找到你可编辑的空间「${want}」` : "你没有在该空间中编辑的权限");
      target = sp;
      move = { id: doc.id, spaceId: sp.id, position: "end" };
    }
    if (move.spaceId !== doc.spaceId) await asDenied(() => docs.requireSpaceEdit(ctx.client, ctx.user, move.spaceId));
    if ((doc.parentId ?? null) === parentId && move.spaceId === doc.spaceId) throw new ToolDenied("文档已经在该位置");
    const personal = doc.space.ownerId === ctx.user.id && target.ownerId === ctx.user.id;
    const title = doc.title || "无标题";
    return {
      risk: personal ? "L1" : "L2",
      payload: { documentId: doc.id, title, move } satisfies MovePayload,
      preview: {
        title: `移动「${title}」`,
        diff: [{ label: "位置", before: await locationLabel(ctx, doc.space, doc.parentId), after: await locationLabel(ctx, target, parentId) }],
        warning: move.spaceId !== doc.spaceId ? "跨空间移动：子页面与附件一起迁移，原空间的成员可能无法再访问" : null,
        href: docHref(doc.id),
        confirmLabel: "确认移动",
      },
      context: { entityType: "document", entityId: doc.id },
    };
  },
  async execute(ctx, p: MovePayload) {
    const r = await asDenied(() => docs.moveDocument(ctx.client, ctx.user, p.move));
    return {
      result: { title: `已移动「${p.title}」`, href: docHref(p.documentId), data: { id: p.documentId, documentId: p.documentId, parentId: r.to.parentId, spaceId: r.to.spaceId } },
      undo: { type: "doc_move", documentId: p.documentId, from: r.from, to: r.to },
    };
  },
});

const trashDoc = defineWriteAction({
  name: "docs_trash_document",
  access: "write",
  mode: "external",
  schema: z.object({ documentId: z.string().min(1).max(100).describe("要移入回收站的文档 id（子页面一并移入）") }).strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const doc = await findVisibleDoc(ctx, input.documentId);
    await asDenied(() => docs.requireDocWrite(ctx.client, ctx.user, doc.id));
    const children = (await collectDescendantIds(ctx.client, doc.id, { deletedAt: null })).length;
    const personal = doc.space.ownerId === ctx.user.id;
    const title = doc.title || "无标题";
    return {
      risk: personal ? "L1" : "L2",
      payload: { documentId: doc.id, title },
      preview: {
        title: `「${title}」移入回收站`,
        fields: [
          { label: "位置", value: await locationLabel(ctx, doc.space, doc.parentId) },
          ...(children ? [{ label: "子页面", value: `${children} 个一并移入` }] : []),
        ],
        warning: personal ? null : "移入回收站后空间成员将无法再打开（可从回收站恢复；彻底删除只能由本人在回收站手动操作）",
        href: docHref(doc.id),
        confirmLabel: "确认移入回收站",
      },
      context: { entityType: "document", entityId: doc.id },
    };
  },
  async execute(ctx, p: { documentId: string; title: string }) {
    const r = await asDenied(() => docs.trashDocument(ctx.client, ctx.user, p.documentId));
    await broadcastTrashed(ctx.user.id, p.documentId);
    return {
      result: { title: `「${p.title}」已移入回收站`, href: "/docs/trash", summary: r.ids.length > 1 ? `连同 ${r.ids.length - 1} 个子页面` : null, data: { id: p.documentId, documentId: p.documentId } },
      undo: { type: "doc_untrash", documentId: p.documentId, deletedAt: r.deletedAt.toISOString() },
    };
  },
});

const restoreDoc = defineWriteAction({
  name: "docs_restore_document",
  access: "write",
  mode: "external",
  schema: z
    .object({
      documentId: z.string().max(100).optional().describe("回收站中文档的 id"),
      query: z.string().max(100).optional().describe("不知道 id 时按标题在回收站中查找"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const q = (input.documentId ?? input.query ?? "").trim();
    if (!q) throw new ToolDenied("请提供回收站中文档的 documentId 或标题 query");
    const trashed = { deletedAt: { not: null }, isTemplate: false, kind: { not: "row" }, space: visibleSpaceWhere(ctx.user) } satisfies Prisma.DocumentWhereInput;
    const rows = await ctx.client.document.findMany({ where: { AND: [trashed, { OR: [{ id: q }, { title: { contains: q } }] }] }, orderBy: { deletedAt: "desc" }, take: 8, select: { ...docSelect, deletedAt: true } });
    const exact = rows.filter((r) => r.id === q || r.title === q);
    const doc = exact.length === 1 ? exact[0] : !exact.length && rows.length === 1 ? rows[0] : null;
    if (!doc) throw new ToolDenied(rows.length ? `回收站中匹配到多篇文档：${names(rows.map((r) => r.title || "无标题"))}，请指定 id` : `回收站中没有你可见的文档「${q}」`);
    const r = await asDenied(() => docs.requireDocRead(ctx.client, ctx.user, doc.id));
    if (!r.access.canEdit) throw new ToolDenied("没有在该空间中编辑的权限");
    const parent = doc.parentId ? await ctx.client.document.findUnique({ where: { id: doc.parentId }, select: { title: true, deletedAt: true } }) : null;
    const personal = doc.space.ownerId === ctx.user.id;
    const title = doc.title || "无标题";
    return {
      risk: personal ? "L1" : "L2",
      payload: { documentId: doc.id, title },
      preview: {
        title: `从回收站恢复「${title}」`,
        fields: [{ label: "恢复到", value: `${spaceLabel(ctx, doc.space)} / ${parent && !parent.deletedAt ? parent.title || "无标题" : "根目录"}` }],
        confirmLabel: "确认恢复",
      },
      context: { entityType: "document", entityId: doc.id },
    };
  },
  async execute(ctx, p: { documentId: string; title: string }) {
    const run = (tx: typeof ctx.client) => docs.restoreDocument(tx, ctx.user, p.documentId);
    const client = ctx.client as typeof import("@/lib/db").db;
    const restored = await asDenied(() => ("$transaction" in client ? client.$transaction((tx) => run(tx)) : run(ctx.client)));
    if (!restored) throw new ToolDenied("文档已不在回收站中");
    await broadcastTrashed(ctx.user.id, p.documentId);
    return {
      result: { title: `已恢复「${p.title}」`, href: docHref(p.documentId), data: { id: p.documentId, documentId: p.documentId } },
      undo: { type: "doc_trash", documentId: p.documentId, restored: true },
    };
  },
});

// ── 评论 ──

type CommentPayload = { documentId: string; title: string; content: string; quote: string | null; replyTo: string | null; mentionIds: string[] };

const addComment = defineWriteAction({
  name: "docs_add_comment",
  access: "write",
  schema: z
    .object({
      documentId: z.string().min(1).max(100).describe("文档 id"),
      content: z.string().trim().min(1).max(4000).describe("评论内容，可用 @姓名 提及同事"),
      quote: z.string().max(500).optional().describe("引用的原文片段（可选）"),
      replyTo: z.string().max(100).optional().describe("回复某条评论时填该评论 id"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canView(ctx),
  guard: (ctx) => requireAccess(ctx, "docs:view", "docs", "云文档"),
  async prepare(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const doc = await findVisibleDoc(ctx, input.documentId);
    const r = await asDenied(() => docs.requireDocRead(ctx.client, ctx.user, doc.id));
    if (input.replyTo) {
      const parent = await ctx.client.comment.findUnique({ where: { id: input.replyTo }, select: { targetType: true, targetId: true } });
      if (!parent || parent.targetType !== "document" || parent.targetId !== doc.id) throw new ToolDenied("要回复的评论不存在");
    }
    const members = await listSpaceMembers(r.doc.space, ctx.client);
    const mentioned = members.filter((m) => m.id !== ctx.user.id && input.content.includes(`@${m.name}`));
    const personal = doc.space.ownerId === ctx.user.id;
    const title = doc.title || "无标题";
    return {
      risk: personal ? "L1" : "L2",
      payload: { documentId: doc.id, title, content: input.content.trim(), quote: input.quote?.trim() || null, replyTo: input.replyTo ?? null, mentionIds: mentioned.map((m) => m.id) } satisfies CommentPayload,
      preview: {
        title: `评论「${title}」`,
        summary: clip(input.content, 300),
        fields: [
          { label: "位置", value: spaceLabel(ctx, doc.space) + (personal ? "（仅自己可见）" : "") },
          ...(input.quote?.trim() ? [{ label: "引用", value: clip(input.quote, 120) }] : []),
          ...(mentioned.length ? [{ label: "提及", value: names(mentioned.map((m) => m.name)) }] : []),
          ...(input.replyTo ? [{ label: "回复", value: "讨论串中的评论" }] : []),
        ],
        href: docHref(doc.id),
        confirmLabel: "确认发表",
      },
      context: { entityType: "document", entityId: doc.id },
    };
  },
  async execute(ctx, p: CommentPayload) {
    const r = await asDenied(() => docs.addDocComment(ctx.client, ctx.user, { documentId: p.documentId, content: p.content, quote: p.quote, parentId: p.replyTo, mentionIds: p.mentionIds }));
    return {
      result: { title: `评论「${p.title}」`, href: `/docs/${p.documentId}?comment=${r.threadId}`, data: { id: r.comment.id, commentId: r.comment.id, documentId: p.documentId } },
      undo: { type: "doc_comment_delete", commentId: r.comment.id },
    };
  },
});

export const docsActions = [listSpaces, listTree, searchDocs, readDoc, readDeliverable, createPage, patchContent, moveDoc, trashDoc, restoreDoc, addComment];
