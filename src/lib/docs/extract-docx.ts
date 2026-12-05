/**
 * Word（.docx）→ 云文档 Tiptap JSON：fflate 解压 + 极简 XML 解析，纯 JS，服务端运行。
 * 保留标题（样式 / 大纲级别）、段落、粗斜体下划线删除线、超链接（仅 http / https / mailto）、
 * 项目符号与编号列表（含多级）、表格（含合并列）与内嵌图片（交给回调转存为文档附件）。
 */
import { strFromU8, unzipSync } from "fflate";
import type { JSONNode } from "./content";
import { BULLET_PREFIX, dominantSize, NUMBER_PREFIX, sizeHeading } from "./extract-shared";
import { attr, find, findAll, kid, kids, parseXml, pathOf, textOf, type XmlEl } from "./extract-xml";

export class DocxError extends Error {
  constructor(message: string, public code: "invalid" | "encrypted" = "invalid") {
    super(message);
    this.name = "DocxError";
  }
}

export type DocxImage = { bytes: Uint8Array; fileName: string };
export type DocxOptions = {
  /** 内嵌图片：返回图片地址（例如转存后的附件地址），返回 null 表示丢弃 */
  onImage?: (img: DocxImage) => Promise<string | null>;
};

const UNZIP_MAX = 300 * 1024 * 1024;
const MAX_IMAGES = 200;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

type Mark = { type: string; attrs?: Record<string, unknown> };
type ListInfo = { numId: string; ilvl: number };

function onOff(el: XmlEl | null): boolean {
  if (!el) return false;
  const v = attr(el, "val");
  return v === null || !/^(0|false|off|none)$/i.test(v);
}

export function readDocxParts(bytes: Uint8Array) {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!/^(word\/[^/]+\.xml|word\/_rels\/document\.xml\.rels|word\/media\/[^/]+|\[Content_Types\]\.xml)$/.test(f.name)) return false;
        total += f.originalSize;
        if (total > UNZIP_MAX) throw new DocxError("Word 文档解压后过大");
        return true;
      },
    });
  } catch (e) {
    if (e instanceof DocxError) throw e;
    throw new DocxError("Word 文档已损坏或不是有效的 .docx 文件");
  }
  const xml = (name: string) => (files[name] ? parseXml(strFromU8(files[name])) : null);
  const document = xml("word/document.xml");
  if (!document) throw new DocxError("不是有效的 .docx 文件（缺少 word/document.xml）");
  return { files, document, styles: xml("word/styles.xml"), numbering: xml("word/numbering.xml"), rels: xml("word/_rels/document.xml.rels") };
}

type StyleInfo = { name: string; basedOn: string | null; outline: number | null };

function readStyles(root: XmlEl | null) {
  const map = new Map<string, StyleInfo>();
  for (const s of findAll(root, "style")) {
    const id = attr(s, "styleId");
    if (!id) continue;
    const outline = attr(pathOf(s, "pPr", "outlineLvl"), "val");
    map.set(id, { name: attr(kid(s, "name"), "val") ?? id, basedOn: attr(kid(s, "basedOn"), "val"), outline: outline !== null ? Number(outline) : null });
  }
  return (styleId: string | null): number | null => {
    for (let id = styleId, depth = 0; id && depth < 10; depth++) {
      const st = map.get(id);
      const name = (st?.name ?? id).trim();
      const m = /^(?:heading|标题)\s*([1-9])$/i.exec(name) ?? /^Heading([1-9])$/.exec(id);
      if (m) return Number(m[1]);
      if (/^(title|标题)$/i.test(name)) return 1;
      if (/^(subtitle|副标题)$/i.test(name)) return 2;
      if (st?.outline !== null && st?.outline !== undefined && st.outline < 9) return st.outline + 1;
      id = st?.basedOn ?? null;
    }
    return null;
  };
}

function readNumbering(root: XmlEl | null) {
  const abstract = new Map<string, Map<number, string>>();
  for (const a of findAll(root, "abstractNum")) {
    const levels = new Map<number, string>();
    for (const l of kids(a, "lvl")) levels.set(Number(attr(l, "ilvl") ?? 0), attr(kid(l, "numFmt"), "val") ?? "decimal");
    abstract.set(attr(a, "abstractNumId") ?? "", levels);
  }
  const nums = new Map<string, string>();
  for (const n of findAll(root, "num")) nums.set(attr(n, "numId") ?? "", attr(kid(n, "abstractNumId"), "val") ?? "");
  return (numId: string, ilvl: number) => {
    const fmt = abstract.get(nums.get(numId) ?? "")?.get(ilvl);
    return fmt !== undefined && fmt !== "bullet" && fmt !== "none";
  };
}

const inlineText = (nodes: JSONNode[]) => nodes.map((n) => n.text ?? "").join("");

function pushText(out: JSONNode[], text: string, marks: Mark[]) {
  if (!text) return;
  const parts = text.split("\n");
  parts.forEach((part, i) => {
    if (i > 0) out.push({ type: "hardBreak" });
    if (!part) return;
    const prev = out[out.length - 1];
    if (prev?.type === "text" && JSON.stringify(prev.marks ?? []) === JSON.stringify(marks)) prev.text += part;
    else out.push(marks.length ? { type: "text", text: part, marks } : { type: "text", text: part });
  });
}

/** 扁平的列表项（带层级）→ 嵌套的 bulletList / orderedList */
export function buildLists(items: { ordered: boolean; level: number; content: JSONNode[] }[]): JSONNode[] {
  const root: JSONNode[] = [];
  const stack: { list: JSONNode; level: number }[] = [];
  for (const it of items) {
    const level = Math.min(Math.max(0, it.level), stack.length ? stack[stack.length - 1].level + 1 : 0);
    while (stack.length && stack[stack.length - 1].level > level) stack.pop();
    let top = stack[stack.length - 1];
    if (top && top.level === level && (top.list.type === "orderedList") !== it.ordered) {
      stack.pop();
      top = stack[stack.length - 1];
    }
    if (!top || top.level < level) {
      const list: JSONNode = it.ordered ? { type: "orderedList", attrs: { start: 1 }, content: [] } : { type: "bulletList", content: [] };
      const parentItem = top?.list.content?.[top.list.content.length - 1];
      if (parentItem) parentItem.content!.push(list);
      else root.push(list);
      stack.push({ list, level });
      top = stack[stack.length - 1];
    }
    top.list.content!.push({ type: "listItem", content: [{ type: "paragraph", ...(it.content.length ? { content: it.content } : {}) }] });
  }
  return root;
}

type Ctx = {
  headingOf: (styleId: string | null) => number | null;
  isOrdered: (numId: string, ilvl: number) => boolean;
  rels: Map<string, { target: string; external: boolean }>;
  files: Record<string, Uint8Array>;
  onImage?: DocxOptions["onImage"];
  images: number;
  warnings: Set<string>;
  /** 正文字号（半磅），用来识别「放大字号」式的标题 */
  bodySize: number | null;
};

type Para =
  | { kind: "heading"; level: number; content: JSONNode[] }
  | { kind: "para"; content: JSONNode[] }
  | { kind: "list"; list: ListInfo; content: JSONNode[] }
  | { kind: "prefixList"; ordered: boolean; content: JSONNode[] };

const runSize = (r: XmlEl) => Number(attr(pathOf(r, "rPr", "sz"), "val")) || null;
const runText = (r: XmlEl) => kids(r, "t").map(textOf).join("");

/** 去掉段落开头手打的列表前缀（「•<Tab>」「1<Tab>」） */
function stripInlinePrefix(nodes: JSONNode[], re: RegExp): JSONNode[] {
  const m = re.exec(inlineText(nodes));
  if (!m) return nodes;
  let cut = m[0].length;
  const out: JSONNode[] = [];
  for (const n of nodes) {
    if (cut > 0 && n.type === "text") {
      const take = Math.min(cut, n.text!.length);
      cut -= take;
      if (take < n.text!.length) out.push({ ...n, text: n.text!.slice(take) });
      continue;
    }
    out.push(n);
  }
  return out;
}

async function imageNode(ctx: Ctx, rid: string | null, alt: string): Promise<JSONNode | null> {
  if (!rid) return null;
  const rel = ctx.rels.get(rid);
  if (!rel || rel.external) return null;
  const target = rel.target.replace(/^\//, "");
  const path = target.startsWith("word/") ? target : `word/${target}`.replace(/\/\.\//g, "/");
  const bytes = ctx.files[path.replace(/word\/\.\.\//, "")];
  if (!bytes) return null;
  if (!IMAGE_EXT.test(path)) {
    ctx.warnings.add("部分图片格式（如 EMF / WMF 矢量图）无法在线显示，已跳过");
    return null;
  }
  if (!ctx.onImage) return null;
  if (ctx.images >= MAX_IMAGES) {
    ctx.warnings.add(`图片超过 ${MAX_IMAGES} 张，其余已跳过`);
    return null;
  }
  ctx.images += 1;
  const src = await ctx.onImage({ bytes, fileName: path.split("/").pop()! });
  return src ? { type: "image", attrs: { src, alt: alt || null, title: null } } : null;
}

async function readRuns(ctx: Ctx, parent: XmlEl, marks: Mark[], out: JSONNode[], images: JSONNode[]) {
  for (const c of parent.children) {
    if (typeof c === "string") continue;
    switch (c.local) {
      case "r": {
        const rPr = kid(c, "rPr");
        const m: Mark[] = [...marks];
        if (onOff(kid(rPr, "b"))) m.push({ type: "bold" });
        if (onOff(kid(rPr, "i"))) m.push({ type: "italic" });
        const u = attr(kid(rPr, "u"), "val");
        if (kid(rPr, "u") && u !== "none") m.push({ type: "underline" });
        if (onOff(kid(rPr, "strike")) || onOff(kid(rPr, "dstrike"))) m.push({ type: "strike" });
        if (onOff(kid(rPr, "vanish"))) break;
        for (const x of c.children) {
          if (typeof x === "string") continue;
          if (x.local === "t") pushText(out, textOf(x), m);
          else if (x.local === "tab") pushText(out, "\t", m);
          else if (x.local === "br" || x.local === "cr") {
            if (attr(x, "type") !== "page") out.push({ type: "hardBreak" });
          } else if (x.local === "noBreakHyphen") pushText(out, "-", m);
          else if (x.local === "sym") {
            const ch = attr(x, "char");
            if (ch && /^[0-9a-f]{4}$/i.test(ch)) pushText(out, String.fromCharCode(parseInt(ch, 16) & 0xf0ff), m);
          } else if (x.local === "drawing" || x.local === "pict" || x.local === "object") {
            for (const blip of [...findAll(x, "blip"), ...findAll(x, "imagedata")]) {
              const rid = attr(blip, "embed") ?? attr(blip, "id");
              const docPr = find(x, "docPr");
              const img = await imageNode(ctx, rid, attr(docPr, "descr") ?? attr(docPr, "title") ?? "");
              if (img) images.push(img);
            }
          }
        }
        break;
      }
      case "hyperlink": {
        const rid = attr(c, "id");
        const rel = rid ? ctx.rels.get(rid) : null;
        const href = rel?.external && /^(https?:|mailto:)/i.test(rel.target) ? rel.target : null;
        await readRuns(ctx, c, href ? [...marks, { type: "link", attrs: { href } }] : marks, out, images);
        break;
      }
      case "ins":
      case "smartTag":
      case "customXml":
      case "fldSimple":
      case "bdo":
      case "dir":
        await readRuns(ctx, c, marks, out, images);
        break;
      case "sdt":
        await readRuns(ctx, kid(c, "sdtContent") ?? c, marks, out, images);
        break;
      default:
        break;
    }
  }
}

function trimInline(nodes: JSONNode[]): JSONNode[] {
  const out = [...nodes];
  while (out.length && out[0].type === "hardBreak") out.shift();
  while (out.length && out[out.length - 1].type === "hardBreak") out.pop();
  if (out[0]?.type === "text") out[0] = { ...out[0], text: out[0].text!.replace(/^[\t ]+/, "") };
  const last = out.length - 1;
  if (out[last]?.type === "text") out[last] = { ...out[last], text: out[last].text!.replace(/[\t ]+$/, "") };
  return out.filter((n) => n.type !== "text" || n.text);
}

async function readParagraph(ctx: Ctx, p: XmlEl): Promise<{ para: Para | null; images: JSONNode[] }> {
  const pPr = kid(p, "pPr");
  const styleId = attr(kid(pPr, "pStyle"), "val");
  const content: JSONNode[] = [];
  const images: JSONNode[] = [];
  await readRuns(ctx, p, [], content, images);
  const inline = trimInline(content);
  const numPr = kid(pPr, "numPr");
  const numId = attr(kid(numPr, "numId"), "val");
  const outline = attr(kid(pPr, "outlineLvl"), "val");
  let level = ctx.headingOf(styleId);
  if (level === null && outline !== null && Number(outline) < 9) level = Number(outline) + 1;
  const text = inlineText(inline);
  if (!inline.length || !text.trim()) return { para: null, images };
  if (level === null && ctx.bodySize && !numId) {
    const runs = findAll(p, "r").filter((r) => runText(r).trim());
    const size = Math.max(0, ...runs.map((r) => runSize(r) ?? 0));
    level = sizeHeading(size / ctx.bodySize, runs.length > 0 && runs.every((r) => onOff(pathOf(r, "rPr", "b"))), text.trim().length);
  }
  if (level !== null) return { para: { kind: "heading", level: Math.min(3, Math.max(1, level)), content: inline }, images };
  if (numId && numId !== "0") return { para: { kind: "list", list: { numId, ilvl: Number(attr(kid(numPr, "ilvl"), "val") ?? 0) }, content: inline }, images };
  if (BULLET_PREFIX.test(text)) return { para: { kind: "prefixList", ordered: false, content: trimInline(stripInlinePrefix(inline, BULLET_PREFIX)) }, images };
  if (NUMBER_PREFIX.test(text)) return { para: { kind: "prefixList", ordered: true, content: trimInline(stripInlinePrefix(inline, NUMBER_PREFIX)) }, images };
  return { para: { kind: "para", content: inline }, images };
}

async function readTable(ctx: Ctx, tbl: XmlEl): Promise<JSONNode | null> {
  const rows: JSONNode[][] = [];
  for (const tr of kids(tbl, "tr")) {
    const header = onOff(pathOf(tr, "trPr", "tblHeader"));
    const cells: JSONNode[] = [];
    for (const tc of kids(tr, "tc")) {
      const tcPr = kid(tc, "tcPr");
      const span = Math.max(1, Math.min(50, Number(attr(kid(tcPr, "gridSpan"), "val") ?? 1) || 1));
      const vMerge = kid(tcPr, "vMerge");
      // 纵向合并的后续单元格留空（编辑器的行合并需要完整的网格信息，这里不还原）
      const blocks = vMerge && attr(vMerge, "val") !== "restart" ? [] : (await readBlocks(ctx, tc)).flatMap((b) => (b.type === "table" ? tableToParagraphs(b) : [b]));
      cells.push({
        type: header ? "tableHeader" : "tableCell",
        attrs: { colspan: span, rowspan: 1, colwidth: null },
        content: blocks.length ? blocks : [{ type: "paragraph" }],
      });
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return null;
  // ProseMirror 表格要求每行列数一致：按最宽一行补齐空单元格
  const width = (r: JSONNode[]) => r.reduce((s, c) => s + Number(c.attrs?.colspan ?? 1), 0);
  const max = Math.max(...rows.map(width));
  for (const r of rows) {
    for (let w = width(r); w < max; w++) r.push({ type: "tableCell", attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [{ type: "paragraph" }] });
  }
  return { type: "table", content: rows.map((r) => ({ type: "tableRow", content: r })) };
}

/** 嵌套表格在单元格里拍平成段落（编辑器不支持表格嵌套） */
function tableToParagraphs(table: JSONNode): JSONNode[] {
  return (table.content ?? []).map((row) => {
    const text = (row.content ?? []).map((cell) => (cell.content ?? []).map((b) => inlineText(b.content ?? [])).join(" ")).join(" | ");
    return text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
  });
}

async function readBlocks(ctx: Ctx, parent: XmlEl): Promise<JSONNode[]> {
  const out: JSONNode[] = [];
  let pending: { ordered: boolean; level: number; content: JSONNode[] }[] = [];
  const flush = () => {
    if (pending.length) out.push(...buildLists(pending));
    pending = [];
  };
  const visit = async (el: XmlEl) => {
    for (const c of el.children) {
      if (typeof c === "string") continue;
      if (c.local === "p") {
        const { para, images } = await readParagraph(ctx, c);
        if (para?.kind === "list") {
          pending.push({ ordered: ctx.isOrdered(para.list.numId, para.list.ilvl), level: para.list.ilvl, content: para.content });
        } else if (para?.kind === "prefixList") {
          pending.push({ ordered: para.ordered, level: 0, content: para.content });
        } else if (para) {
          flush();
          out.push(para.kind === "heading" ? { type: "heading", attrs: { level: para.level }, content: para.content } : { type: "paragraph", content: para.content });
        }
        if (images.length) {
          flush();
          out.push(...images);
        }
      } else if (c.local === "tbl") {
        flush();
        const t = await readTable(ctx, c);
        if (t) out.push(t);
      } else if (c.local === "sdt") {
        await visit(kid(c, "sdtContent") ?? c);
      } else if (c.local === "customXml" || c.local === "ins") {
        await visit(c);
      }
    }
  };
  await visit(parent);
  flush();
  return out;
}

export async function docxToDoc(bytes: Uint8Array, opts: DocxOptions = {}): Promise<{ json: JSONNode; warnings: string[] }> {
  const parts = readDocxParts(bytes);
  const rels = new Map<string, { target: string; external: boolean }>();
  for (const r of findAll(parts.rels, "Relationship")) {
    const id = attr(r, "Id");
    if (id) rels.set(id, { target: attr(r, "Target") ?? "", external: attr(r, "TargetMode") === "External" });
  }
  const ctx: Ctx = {
    headingOf: readStyles(parts.styles),
    isOrdered: readNumbering(parts.numbering),
    rels,
    files: parts.files,
    onImage: opts.onImage,
    images: 0,
    warnings: new Set(),
    bodySize: null,
  };
  const body = find(parts.document, "body");
  const sizes = new Map<number, number>();
  for (const r of findAll(body, "r")) {
    const size = runSize(r);
    if (size) sizes.set(size, (sizes.get(size) ?? 0) + runText(r).length);
  }
  ctx.bodySize = dominantSize(sizes);
  const content = body ? await readBlocks(ctx, body) : [];
  return { json: { type: "doc", content: content.length ? content : [{ type: "paragraph" }] }, warnings: [...ctx.warnings] };
}
