/**
 * 任务描述与任务评论富文本编辑器的纯逻辑工具（客户端、服务端与单测共用）：
 * - 从 Markdown 中提取合法内联图片清单（用于灯箱左右切换）；
 * - 按成员姓名切分 @提及 片段（避免误伤邮箱等场景）；
 * - 工具栏格式插入（粗体 / 斜体 / 无序列表 / 有序列表 / 待办勾选框 / 引用 / 代码块 / 链接 / 图片）；
 * - 新建任务提交后将描述中的临时 blob: URL 替换为正式附件 URL。
 */
import { parseMarkdown, type MdBlock, type MdInline } from "@/lib/simple-markdown";

export interface RichImageItem {
  src: string;
  alt: string;
}

function collectInlineImages(nodes: readonly MdInline[], out: RichImageItem[]) {
  for (const n of nodes) {
    if (n.type === "image") {
      out.push({ src: n.src, alt: n.alt || "图片" });
    } else if (n.type === "strong" || n.type === "em" || n.type === "del" || n.type === "link") {
      collectInlineImages(n.children, out);
    }
  }
}

function collectBlockImages(blocks: readonly MdBlock[], out: RichImageItem[]) {
  for (const b of blocks) {
    switch (b.type) {
      case "paragraph":
        for (const line of b.lines) collectInlineImages(line, out);
        break;
      case "heading":
        collectInlineImages(b.content, out);
        break;
      case "quote":
        collectBlockImages(b.children, out);
        break;
      case "list":
        for (const it of b.items) {
          collectInlineImages(it.content, out);
          collectBlockImages(it.children, out);
        }
        break;
      case "table":
        for (const c of b.head) collectInlineImages(c, out);
        for (const row of b.rows) for (const c of row) collectInlineImages(c, out);
        break;
    }
  }
}

/** 提取正文里所有合法的 Markdown 内联图片（跳过代码块与不安全 URL），按出现顺序去重 src */
export function extractMarkdownImages(source: string): RichImageItem[] {
  if (!source || !source.includes("![")) return [];
  const raw: RichImageItem[] = [];
  collectBlockImages(parseMarkdown(source, { images: true }), raw);
  const seen = new Set<string>();
  return raw.filter((it) => {
    if (seen.has(it.src)) return false;
    seen.add(it.src);
    return true;
  });
}

export type MentionSegment = { type: "text"; text: string } | { type: "mention"; name: string; raw: string };

const MENTION_BOUNDARY = /[\s(（[【「『"':：,，。；！？、]/;

/** 在一段纯文本里拆分 @成员 胶囊（前缀必须是行首或空白/标点，避免命中邮箱） */
export function splitMentionSegments(text: string, memberNames: readonly string[]): MentionSegment[] {
  if (!text) return [];
  const names = [...new Set(memberNames.map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!names.length) return [{ type: "text", text }];

  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`@(${escaped.join("|")})`, "g");
  const out: MentionSegment[] = [];
  let last = 0;

  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const prev = start > 0 ? text[start - 1] : "";
    if (prev && !MENTION_BOUNDARY.test(prev)) continue;
    if (start > last) out.push({ type: "text", text: text.slice(last, start) });
    out.push({ type: "mention", name: m[1], raw: m[0] });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out.length ? out : [{ type: "text", text }];
}

export type ToolbarAction = "bold" | "italic" | "ul" | "ol" | "todo" | "quote" | "code" | "link";

/** 对 textarea 选区应用 Markdown 格式并返回新文本与新光标范围 */
export function applyToolbarCommand(
  text: string,
  start: number,
  end: number,
  action: ToolbarAction,
): { value: string; selStart: number; selEnd: number } {
  const s = Math.max(0, Math.min(start, text.length));
  const e = Math.max(s, Math.min(end, text.length));
  const selected = text.slice(s, e);
  const before = text.slice(0, s);
  const after = text.slice(e);

  const wrap = (prefix: string, suffix: string, fallback: string) => {
    const inner = selected || fallback;
    const value = `${before}${prefix}${inner}${suffix}${after}`;
    return { value, selStart: s + prefix.length, selEnd: s + prefix.length + inner.length };
  };

  const prefixLines = (prefix: string, fallback: string) => {
    const needsLeadingNl = before.length > 0 && !before.endsWith("\n");
    const lead = needsLeadingNl ? "\n" : "";
    const content = selected || fallback;
    const lines = content.split("\n").map((l, idx) => {
      if (action === "ol") return `${idx + 1}. ${l}`;
      return `${prefix}${l}`;
    });
    const inserted = lines.join("\n");
    const value = `${before}${lead}${inserted}${after}`;
    const base = s + lead.length;
    return {
      value,
      selStart: selected ? base : base + (action === "ol" ? 3 : prefix.length),
      selEnd: base + inserted.length,
    };
  };

  switch (action) {
    case "bold":
      return wrap("**", "**", "加粗文字");
    case "italic":
      return wrap("*", "*", "斜体文字");
    case "ul":
      return prefixLines("- ", "列表项");
    case "ol":
      return prefixLines("1. ", "步骤说明");
    case "todo":
      return prefixLines("- [ ] ", "待办事项");
    case "quote":
      return prefixLines("> ", "引用内容");
    case "code": {
      const needsLeadingNl = before.length > 0 && !before.endsWith("\n");
      const lead = needsLeadingNl ? "\n" : "";
      const inner = selected || "代码内容";
      const block = `\`\`\`\n${inner}\n\`\`\``;
      const tail = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
      const value = `${before}${lead}${block}${tail}${after}`;
      const selStart = s + lead.length + 4;
      return { value, selStart, selEnd: selStart + inner.length };
    }
    case "link": {
      const label = selected || "链接说明";
      const url = "https://";
      const inserted = `[${label}](${url})`;
      const value = `${before}${inserted}${after}`;
      const urlStart = s + label.length + 3;
      return { value, selStart: urlStart, selEnd: urlStart + url.length };
    }
  }
}

type InsertResult = { value: string; cursor: number };

function insertOnOwnLine(text: string, pos: number, md: string): InsertResult {
  const safePos = Math.max(0, Math.min(pos, text.length));
  const before = text.slice(0, safePos);
  const after = text.slice(safePos);
  const lead = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
  const tail = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
  return { value: `${before}${lead}${md}${tail}${after}`, cursor: safePos + lead.length + md.length };
}

/** 方括号与换行会破坏图片 / 链接语法，去掉 */
const cleanLabel = (label: string, fallback: string) => label.replace(/[\[\]\r\n]/g, "").trim() || fallback;

/** 在指定位置插入 Markdown 内联图片，另起一行 */
export const insertMarkdownImage = (text: string, pos: number, alt: string, url: string): InsertResult => insertOnOwnLine(text, pos, `![${cleanLabel(alt, "图片")}](${url})`);

/** 在指定位置插入文件链接，另起一行 */
export const insertMarkdownFile = (text: string, pos: number, fileName: string, url: string): InsertResult => insertOnOwnLine(text, pos, `[${cleanLabel(fileName, "文件")}](${url})`);

/** 批量把草稿描述中的临时 blob: URL 替换为服务端正式附件 URL */
export function replaceInlineBlobUrls(markdown: string, replacements: ReadonlyMap<string, string>): string {
  let out = markdown;
  for (const [blobUrl, realUrl] of replacements) {
    if (!blobUrl || !out.includes(blobUrl)) continue;
    out = out.split(blobUrl).join(realUrl);
  }
  return out;
}
