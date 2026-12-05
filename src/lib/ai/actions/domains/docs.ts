/**
 * 云文档域动作：列出空间 / 目录树、混合检索、分段读取、新建页面、修订正文。
 * 个人空间（只有本人可见）的写操作为 L1：直接执行 + 回执卡（新建可撤销进回收站，修订可一键回滚到修订前版本）；
 * 团队共享空间为 L2：展示修订前后片段的 Diff 卡片，发起人确认后执行。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { extractText, parseContent, type JSONNode } from "@/lib/docs/content";
import { checkDoc, markdownToDoc } from "@/lib/docs/markdown";
import { DOC_PATCH_MODE_LABELS, DOC_PATCH_MODES, listHeadings, markdownToNodes, type DocPatchMode } from "@/lib/docs/patch";
import { createPersonalSpace, PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import * as docs from "@/lib/docs/service";
import { buildPlainTiptapDoc } from "@/lib/im/service";
import { searchDocsHybrid } from "../../doc-semantic-search";
import { TOOL_TIMEOUT_MS } from "../../tools/limits";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { allowed, asDenied, clip, inChat, iso, limitField, limitOf, names, requireAccess, snippet, ToolDenied } from "./common";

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
    const r = await searchDocsHybrid(ctx.client, ctx.user, q, { where: visibleDocWhere(ctx), limit: limitOf(input.limit, 10, 20), budgetMs: TOOL_TIMEOUT_MS - 2_000 });
    return {
      count: r.hits.length,
      mode: r.mode === "hybrid" ? (r.reranked ? "语义检索 + 重排序" : "语义检索") : "关键词",
      items: r.hits.map((d) => ({
        id: d.id,
        title: d.title || "无标题",
        space: d.spaceName,
        snippet: d.matchedBy === "semantic" && d.passage ? snippet(d.passage.slice(d.passage.indexOf("\n") + 1), "") : snippet(d.text, q),
        updatedAt: iso(d.updatedAt),
        href: docHref(d.id),
        ...(d.rerankScore !== null ? { relevance: Number(d.rerankScore.toFixed(4)) } : d.similarity !== null ? { similarity: Number(d.similarity.toFixed(4)) } : {}),
      })),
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
  available: (ctx) => inChat(ctx) && canEdit(ctx),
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
  available: (ctx) => inChat(ctx) && canEdit(ctx),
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

export const docsActions = [listSpaces, listTree, searchDocs, readDoc, createPage, patchContent];
