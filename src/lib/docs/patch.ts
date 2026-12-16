/**
 * 云文档内容修订（纯函数，协同服务 /apply-content 与无协同状态的直接写库共用，不依赖数据库与 next/*）：
 * append 文末追加 / prepend 文首插入 / replace_section 按标题替换章节 / replace_all 整篇替换。
 */
import "server-only";
import { createHash } from "node:crypto";
import { extractText, type JSONNode } from "./content";
import { checkDoc, markdownToDoc } from "./markdown";

export const DOC_PATCH_MODES = ["append", "prepend", "replace_section", "replace_all"] as const;
export type DocPatchMode = (typeof DOC_PATCH_MODES)[number];

export const DOC_PATCH_MODE_LABELS: Record<DocPatchMode, string> = {
  append: "文末追加",
  prepend: "文首插入",
  replace_section: "替换章节",
  replace_all: "整篇替换",
};

export type DocPatch = { mode: DocPatchMode; markdown: string; heading?: string | null };

export class DocPatchError extends Error {}

/** 乐观锁指纹：按正文纯文本计算（协同文档与库里的 JSON 表示可能有细微差异，纯文本一致即视为同一版本） */
export function docTextHash(doc: JSONNode): string {
  return createHash("sha256").update(extractText(doc)).digest("hex").slice(0, 32);
}

const SENTINEL = "OA_PATCH_SENTINEL";

/** markdownToDoc 会把开头的一级标题提成文档标题：先垫一个占位段落，解析后再去掉，保证标题留在正文里 */
export function markdownToNodes(md: string): JSONNode[] {
  const { json } = markdownToDoc(`${SENTINEL}\n\n${md}`);
  checkDoc(json);
  const nodes = json.content ?? [];
  if (nodes[0] && nodeText(nodes[0]) === SENTINEL) nodes.shift();
  return nodes.filter((n) => !isBlankParagraph(n));
}

function isBlankParagraph(n: JSONNode) {
  return n.type === "paragraph" && !extractText({ type: "doc", content: [n] }).trim() && !n.content?.some((c) => c.type !== "text");
}

const nodeText = (n: JSONNode) => extractText({ type: "doc", content: [n] }).trim();
const normHeading = (s: string) => s.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();

/** 定位章节：标题文本精确匹配优先，其次包含匹配；返回 [起始, 结束) 下标（结束为下一个同级或更高级标题） */
export function findSection(content: JSONNode[], heading: string): { start: number; end: number; level: number } | null {
  const want = normHeading(heading);
  if (!want) return null;
  const headings = content.map((n, i) => ({ n, i })).filter(({ n }) => n.type === "heading");
  const hit = headings.find(({ n }) => normHeading(nodeText(n)) === want) ?? headings.find(({ n }) => normHeading(nodeText(n)).includes(want));
  if (!hit) return null;
  const level = Number(hit.n.attrs?.level ?? 1);
  let end = content.length;
  for (let i = hit.i + 1; i < content.length; i++) {
    const n = content[i];
    if (n.type === "heading" && Number(n.attrs?.level ?? 1) <= level) {
      end = i;
      break;
    }
  }
  return { start: hit.i, end, level };
}

export function listHeadings(doc: JSONNode): { level: number; text: string }[] {
  return (doc.content ?? []).filter((n) => n.type === "heading").map((n) => ({ level: Number(n.attrs?.level ?? 1), text: nodeText(n) }));
}

const textOf = (nodes: JSONNode[]) => extractText({ type: "doc", content: nodes });

/** 计算修订后的文档及修订前后片段（卡片 Diff 展示用） */
export function applyDocPatch(doc: JSONNode, patch: DocPatch): { doc: JSONNode; before: string; after: string } {
  const old = (doc.content ?? []).filter((n, i, arr) => !(arr.length === 1 && isBlankParagraph(n)));
  const md = patch.markdown ?? "";
  const nodes = md.trim() ? markdownToNodes(md) : [];
  if (!nodes.length && patch.mode !== "replace_section") throw new DocPatchError("修订内容不能为空");
  let content: JSONNode[];
  let before = "";
  switch (patch.mode) {
    case "append":
      content = [...old, ...nodes];
      before = textOf(old.slice(-2));
      break;
    case "prepend":
      content = [...nodes, ...old];
      before = textOf(old.slice(0, 2));
      break;
    case "replace_all":
      content = nodes;
      before = textOf(old);
      break;
    case "replace_section": {
      const sec = findSection(old, patch.heading ?? "");
      if (!sec) {
        const all = old.filter((n) => n.type === "heading").map(nodeText);
        throw new DocPatchError(`没有找到标题「${patch.heading ?? ""}」。文档中的标题：${all.length ? all.join("、") : "无"}`);
      }
      // 新内容不以标题开头时保留原章节标题
      const keepHeading = nodes[0]?.type !== "heading";
      const replacement = keepHeading ? [old[sec.start], ...nodes] : nodes;
      content = [...old.slice(0, sec.start), ...replacement, ...old.slice(sec.end)];
      before = textOf(old.slice(sec.start, sec.end));
      break;
    }
  }
  const next: JSONNode = { ...doc, type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
  checkDoc(next);
  return { doc: next, before, after: textOf(nodes) };
}
