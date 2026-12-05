/**
 * 上传文件转换为在线文档：
 * - Markdown / 纯文本 / Word（.docx、.doc）→ 云文档页面（Tiptap JSON）
 * - Excel / CSV（.xlsx、.xlsm、.xls、.ods、.csv、.tsv）→ 多维表格（字段 + 行记录）
 * 只做格式转换，不访问数据库；附件转存通过回调交给调用方。
 */
import * as XLSX from "xlsx";
import { decodeText } from "@/lib/file-preview/decode";
import type { JSONNode } from "./content";
import { makeId, validateDatabaseSchema, validatePropertyValue } from "./database/engine";
import { DATABASE_LIMITS, OPTION_COLORS, type DatabaseView, type PropertyDefinition, type PropertyValue, type SelectOption } from "./database/types";
import { blocksToText, DocParseError, parseWordDoc, type DocBlock, type DocRun } from "./extract-doc";
import { buildLists, docxToDoc, DocxError, type DocxOptions } from "./extract-docx";
import { readWorkbook } from "./extract-text";
import { checkDoc, finalizeImportedDoc, markdownToDoc, type ImportResolvers } from "./markdown";
import { SHEET_IMPORT_MAX_COLS, SHEET_IMPORT_MAX_ROWS, titleFromFileName, type UploadFormat } from "./upload-formats";

export class ConvertError extends Error {
  constructor(message: string, public status = 422) {
    super(message);
    this.name = "ConvertError";
  }
}

/** 转换导入的文本上限：更大的 Markdown / 文本建议保留原文件 */
const PAGE_TEXT_MAX = 2 * 1024 * 1024;

export type PageConversion = { title: string; icon: string | null; json: JSONNode; warnings: string[] };

const runNodes = (runs: DocRun[]): JSONNode[] => {
  const out: JSONNode[] = [];
  for (const r of runs) {
    const marks: JSONNode["marks"] = [];
    if (r.href) marks.push({ type: "link", attrs: { href: r.href } });
    if (r.bold) marks.push({ type: "bold" });
    if (r.italic) marks.push({ type: "italic" });
    if (r.strike) marks.push({ type: "strike" });
    if (r.underline && !r.href) marks.push({ type: "underline" });
    r.text.split("\n").forEach((part, i) => {
      if (i > 0) out.push({ type: "hardBreak" });
      if (part) out.push(marks.length ? { type: "text", text: part, marks } : { type: "text", text: part });
    });
  }
  while (out[out.length - 1]?.type === "hardBreak") out.pop();
  return out;
};

const para = (content: JSONNode[]): JSONNode => (content.length ? { type: "paragraph", content } : { type: "paragraph" });

/** .doc 解析结果 → Tiptap JSON */
export function docBlocksToDoc(blocks: DocBlock[]): JSONNode {
  const content: JSONNode[] = [];
  let list: { ordered: boolean; level: number; content: JSONNode[] }[] = [];
  const flush = () => {
    if (list.length) content.push(...buildLists(list));
    list = [];
  };
  for (const b of blocks) {
    if (b.type === "list") {
      list.push({ ordered: b.ordered, level: b.level, content: runNodes(b.runs) });
      continue;
    }
    flush();
    if (b.type === "heading") content.push({ type: "heading", attrs: { level: b.level }, content: runNodes(b.runs) });
    else if (b.type === "paragraph") content.push(para(runNodes(b.runs)));
    else {
      const width = Math.max(...b.rows.map((r) => r.length));
      content.push({
        type: "table",
        content: b.rows.map((r) => ({
          type: "tableRow",
          content: Array.from({ length: width }, (_, i) => ({
            type: "tableCell",
            attrs: { colspan: 1, rowspan: 1, colwidth: null },
            content: r[i]?.length ? r[i].map((p) => para(runNodes(p))) : [{ type: "paragraph" }],
          })),
        })),
      });
    }
  }
  flush();
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

/** 纯文本：按空行分段，段内换行保留为软换行 */
export function plainTextToDoc(text: string): JSONNode {
  const blocks = text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.replace(/^\n+|\n+$/g, ""))
    .filter((b) => b.trim());
  const content = blocks.map((b) => para(runNodes([{ text: b }])));
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

export async function convertToPage(
  bytes: Uint8Array,
  format: UploadFormat,
  fileName: string,
  opts: { resolvers?: ImportResolvers; onImage?: DocxOptions["onImage"] } = {},
): Promise<PageConversion> {
  const title = titleFromFileName(fileName);
  const warnings: string[] = [];
  let json: JSONNode;
  let icon: string | null = null;
  let docTitle = title;
  if (format.family === "markdown" || format.family === "text") {
    const { text } = decodeText(bytes);
    if (text.length > PAGE_TEXT_MAX) throw new ConvertError("文本超过 2MB，建议「保留原文件」上传后在线预览", 413);
    if (format.family === "markdown") {
      const r = markdownToDoc(text, { fileName });
      docTitle = (r.title ?? title).trim().slice(0, 200) || title;
      icon = r.icon ?? null;
      if (r.ignoredMeta.length) warnings.push(`已忽略元数据：${r.ignoredMeta.join("、")}`);
      warnings.push(...r.warnings);
      json = finalizeImportedDoc(r.json, { checkDocLink: () => false, checkAttachment: () => null, ...opts.resolvers }, warnings);
    } else {
      json = plainTextToDoc(text.replace(/^\uFEFF/, ""));
    }
  } else if (format.family === "word") {
    try {
      const r = await docxToDoc(bytes, { onImage: opts.onImage });
      json = r.json;
      warnings.push(...r.warnings);
    } catch (e) {
      if (e instanceof DocxError) throw new ConvertError(e.code === "encrypted" ? "文件已加密，无法转换为在线文档" : e.message);
      throw e;
    }
  } else if (format.family === "doc") {
    try {
      json = docBlocksToDoc(parseWordDoc(bytes).blocks);
    } catch (e) {
      if (e instanceof DocParseError) throw new ConvertError(e.message);
      throw e;
    }
    warnings.push("旧版 Word（.doc）只导入标题、段落、列表与表格文字，图片与复杂排版未导入");
  } else {
    throw new ConvertError("该格式不能转换为在线文档，请选择「保留原文件」", 400);
  }
  try {
    checkDoc(json);
  } catch {
    throw new ConvertError("文档内容转换后校验失败，请选择「保留原文件」上传");
  }
  return { title: docTitle, icon, json, warnings };
}

/** 读取 .doc 的阅读视图（保留原文件时页面里展示服务端提取的正文） */
export function docReadingView(bytes: Uint8Array): { json: JSONNode; text: string } | null {
  try {
    const { blocks } = parseWordDoc(bytes);
    const json = docBlocksToDoc(blocks);
    checkDoc(json);
    return { json, text: blocksToText(blocks) };
  } catch {
    return null;
  }
}

// ───────────── 表格 → 多维表格 ─────────────

type CellLike = { t?: string; v?: unknown; w?: string; z?: string | number };
type Cell = { kind: "empty" } | { kind: "number"; num: number; text: string } | { kind: "date"; day: string; text: string } | { kind: "bool"; bool: boolean; text: string } | { kind: "text"; text: string };

const pad = (n: number) => String(n).padStart(2, "0");
const DATE_RE = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/;
const NUM_RE = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const TRUE_RE = /^(true|yes|y|是|✓|✔|√)$/i;
const FALSE_RE = /^(false|no|n|否|✗|✘|×)$/i;

function validDay(y: number, m: number, d: number) {
  if (y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 ? `${y}-${pad(m)}-${pad(d)}` : null;
}

function readCell(c: CellLike | undefined): Cell {
  if (!c || c.v === undefined || c.v === null || c.v === "") return { kind: "empty" };
  const text = String(c.w ?? c.v).trim();
  if (c.t === "b") return { kind: "bool", bool: !!c.v, text };
  if (c.t === "n" && typeof c.v === "number") {
    if (c.z !== undefined && XLSX.SSF.is_date(c.z)) {
      const p = XLSX.SSF.parse_date_code(c.v);
      const day = p ? validDay(p.y, p.m, p.d) : null;
      if (day) return { kind: "date", day, text };
    }
    return { kind: "number", num: c.v, text };
  }
  if (c.t === "d" && c.v instanceof Date) {
    const day = validDay(c.v.getFullYear(), c.v.getMonth() + 1, c.v.getDate());
    if (day) return { kind: "date", day, text };
  }
  if (!text) return { kind: "empty" };
  // CSV 单元格都是文本：数字（保留前导零的编号除外）、日期、是 / 否按内容识别
  if (NUM_RE.test(text) && !/^[-+]?0\d/.test(text)) return { kind: "number", num: Number(text.replace(/,/g, "")), text };
  const dm = DATE_RE.exec(text);
  if (dm) {
    const day = validDay(Number(dm[1]), Number(dm[2]), Number(dm[3]));
    if (day) return { kind: "date", day, text };
  }
  if (TRUE_RE.test(text)) return { kind: "bool", bool: true, text };
  if (FALSE_RE.test(text)) return { kind: "bool", bool: false, text };
  return { kind: "text", text };
}

type ColumnPlan = { def: PropertyDefinition; value: (c: Cell) => PropertyValue | null };

function planColumn(name: string, cells: Cell[]): ColumnPlan {
  const id = makeId("prop");
  const vals = cells.filter((c) => c.kind !== "empty");
  const all = (k: Cell["kind"]) => vals.length > 0 && vals.every((c) => c.kind === k);
  const text = (c: Cell) => (c.kind === "empty" ? null : c.text.slice(0, DATABASE_LIMITS.textValue));
  if (all("number")) return { def: { id, name, type: "number" }, value: (c) => (c.kind === "number" ? c.num : null) };
  if (all("date")) return { def: { id, name, type: "date" }, value: (c) => (c.kind === "date" ? c.day : null) };
  if (all("bool")) return { def: { id, name, type: "checkbox" }, value: (c) => (c.kind === "bool" ? c.bool : null) };
  const texts = vals.map((c) => c.text);
  if (vals.length && texts.every((t) => /^https?:\/\/\S+$/i.test(t) && t.length <= DATABASE_LIMITS.urlValue)) {
    return { def: { id, name, type: "url" }, value: (c) => text(c) };
  }
  const distinct = [...new Set(texts)];
  if (vals.length >= 4 && distinct.length <= 12 && distinct.length <= vals.length / 2 && distinct.every((t) => t.length <= 30)) {
    const options: SelectOption[] = distinct.map((t, i) => ({ id: makeId("opt"), name: t.slice(0, DATABASE_LIMITS.name), color: OPTION_COLORS[(i % (OPTION_COLORS.length - 1)) + 1] }));
    const byName = new Map(options.map((o, i) => [distinct[i], o.id]));
    return { def: { id, name, type: "select", options }, value: (c) => (c.kind === "empty" ? null : (byName.get(c.text) ?? null)) };
  }
  return { def: { id, name, type: "text" }, value: (c) => text(c) };
}

export type SheetInfo = { name: string; rows: number; cols: number };

export type DatabaseConversion = {
  title: string;
  sheet: string;
  properties: PropertyDefinition[];
  views: DatabaseView[];
  rows: { title: string; properties: Record<string, PropertyValue> }[];
  warnings: string[];
};

function sheetCells(ws: XLSX.WorkSheet) {
  const dense = (ws as { "!data"?: (CellLike | undefined)[][] })["!data"] ?? [];
  const ref = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : null;
  return { dense, ref };
}

function isEmptyRow(row: (CellLike | undefined)[] | undefined) {
  return !row || row.every((c) => readCell(c).kind === "empty");
}

export async function listSheets(bytes: Uint8Array, ext: string): Promise<SheetInfo[]> {
  const wb = await readWorkbook(bytes, ext, { sheetRows: SHEET_IMPORT_MAX_ROWS + 50 });
  return wb.SheetNames.map((name) => {
    const { dense, ref } = sheetCells(wb.Sheets[name]);
    return { name, rows: dense.filter((r) => !isEmptyRow(r)).length, cols: ref ? ref.e.c - ref.s.c + 1 : 0 };
  });
}

export async function convertToDatabase(bytes: Uint8Array, format: UploadFormat, fileName: string, opts: { sheet?: string | null } = {}): Promise<DatabaseConversion> {
  if (format.convert !== "database") throw new ConvertError("该格式不能转换为多维表格", 400);
  let wb: XLSX.WorkBook;
  try {
    wb = await readWorkbook(bytes, format.ext, { sheetRows: SHEET_IMPORT_MAX_ROWS + 50 });
  } catch (e) {
    throw new ConvertError(/password|encrypt/i.test(String((e as Error)?.message)) ? "表格已加密，无法导入" : "表格文件已损坏或格式无效");
  }
  const warnings: string[] = [];
  let sheet = opts.sheet && wb.SheetNames.includes(opts.sheet) ? opts.sheet : null;
  if (opts.sheet && !sheet) throw new ConvertError(`工作表「${opts.sheet}」不存在`, 400);
  // 默认第一个有内容的工作表
  sheet ??= wb.SheetNames.find((n) => sheetCells(wb.Sheets[n]).dense.some((r) => !isEmptyRow(r))) ?? null;
  if (!sheet) throw new ConvertError("表格里没有任何数据");
  const { dense, ref } = sheetCells(wb.Sheets[sheet]);
  const rows = dense.map((r, i) => ({ r: r ?? [], i })).filter(({ r }) => !isEmptyRow(r));
  if (!rows.length || !ref) throw new ConvertError(`工作表「${sheet}」没有数据`);

  const c0 = ref.s.c;
  let width = 0;
  for (const { r } of rows) for (let c = r.length - 1; c >= c0; c--) if (readCell(r[c]).kind !== "empty") {
    width = Math.max(width, c - c0 + 1);
    break;
  }
  if (width > SHEET_IMPORT_MAX_COLS) {
    warnings.push(`表格共 ${width} 列，只导入前 ${SHEET_IMPORT_MAX_COLS} 列`);
    width = SHEET_IMPORT_MAX_COLS;
  }
  const [header, ...body] = rows;
  // 读取时只解析到上限附近（sheetRows），!fullref 记录了完整范围
  const fullRef = wb.Sheets[sheet]["!fullref"];
  const full = fullRef ? XLSX.utils.decode_range(fullRef) : ref;
  const total = Math.max(body.length, full.e.r - header.i);
  if (total > SHEET_IMPORT_MAX_ROWS) {
    warnings.push(`表格约有 ${total} 行数据，单表最多导入 ${SHEET_IMPORT_MAX_ROWS} 行，已导入前 ${SHEET_IMPORT_MAX_ROWS} 行；完整内容可选择「保留原文件」上传后在线预览`);
  }
  const data = body.slice(0, SHEET_IMPORT_MAX_ROWS);

  // 首行作为字段名：去空白、补空名、去重
  const used = new Set<string>();
  const names = Array.from({ length: width }, (_, i) => {
    const raw = readCell(header.r[c0 + i]);
    let name = (raw.kind === "empty" ? "" : raw.text).replace(/\s+/g, " ").trim().slice(0, DATABASE_LIMITS.name - 4) || `列 ${i + 1}`;
    for (let k = 2; used.has(name.toLowerCase()); k++) name = `${name.replace(/ \(\d+\)$/, "")} (${k})`;
    used.add(name.toLowerCase());
    return name;
  });

  const titleDef: PropertyDefinition = { id: makeId("prop"), name: names[0], type: "title" };
  const plans = names.slice(1).map((name, i) => planColumn(name, data.map(({ r }) => readCell(r[c0 + i + 1]))));
  const properties = [titleDef, ...plans.map((p) => p.def)];
  const viewId = makeId("view");
  const views: DatabaseView[] = [
    {
      id: viewId,
      name: "全部记录",
      type: "table",
      filters: [],
      sorts: [],
      hiddenPropertyIds: [],
      propertyOrder: plans.map((p) => p.def.id),
      widths: { [titleDef.id]: 240 },
      aggregates: { [titleDef.id]: "count" },
    },
  ];
  const schemaError = validateDatabaseSchema(properties, views);
  if (schemaError) throw new ConvertError(`无法生成多维表格字段：${schemaError}`);

  const out = data.map(({ r }) => {
    const t = readCell(r[c0]);
    const props: Record<string, PropertyValue> = {};
    plans.forEach((p, i) => {
      const v = p.value(readCell(r[c0 + i + 1]));
      if (v === null || v === "") return;
      if (validatePropertyValue(p.def, v) === null) props[p.def.id] = v;
    });
    return { title: (t.kind === "empty" ? "" : t.text).slice(0, 200), properties: props };
  });

  const base = titleFromFileName(fileName);
  const title = wb.SheetNames.length > 1 && sheet !== wb.SheetNames[0] ? `${base} - ${sheet}` : base;
  return { title: title.slice(0, 200), sheet, properties, views, rows: out, warnings };
}
