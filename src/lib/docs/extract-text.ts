/**
 * 上传原文件的全文提取（写入 Document.text，供全局搜索、语义检索与 AI 读取）。
 * 全部为纯 JS 方案：PDF 用 pdf.js（主线程 fake worker），Word 用 fflate + XML / OLE 复合文档解析，
 * 表格用 SheetJS，演示文稿解析 slide XML。提取失败、加密或没有文字层时只标记状态，绝不抛错阻塞上传。
 */
import "server-only";
import { existsSync } from "node:fs";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import * as XLSX from "xlsx";
import { decodeText } from "@/lib/file-preview/decode";
import { extractText } from "./content";
import { DocParseError, parseWordDoc } from "./extract-doc";
import { docxToDoc, DocxError } from "./extract-docx";
import { attr, findAll, kids, parseXml, textOf, type XmlEl } from "./extract-xml";
import { UPLOAD_TEXT_MAX_CHARS, type FileTextStatus, type UploadFamily } from "./upload-formats";

export type ExtractResult = { text: string; status: FileTextStatus };

const PDF_MAX_PAGES = 2000;
const SHEET_TEXT_MAX_ROWS = 20_000;
const DEFAULT_TIMEOUT_MS = 45_000;

class Limit {
  parts: string[] = [];
  length = 0;
  full = false;
  add(s: string) {
    if (this.full || !s) return;
    const room = UPLOAD_TEXT_MAX_CHARS - this.length;
    if (s.length >= room) {
      this.parts.push(s.slice(0, room));
      this.length = UPLOAD_TEXT_MAX_CHARS;
      this.full = true;
      return;
    }
    this.parts.push(s);
    this.length += s.length;
  }
  result(): ExtractResult {
    const text = normalize(this.parts.join(""));
    if (!text) return { text: "", status: "empty" };
    return { text, status: this.full ? "truncated" : "ok" };
  }
}

function normalize(s: string) {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textResult(s: string): ExtractResult {
  const l = new Limit();
  l.add(s);
  return l.result();
}

// ───────────── PDF ─────────────

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfJs> | null = null;

/** pdf.js 在 Node 里用「主线程 worker」：预先挂上 WorkerMessageHandler，不需要单独的 worker 文件（兼容 Next 打包） */
function loadPdfjs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    const [pdfjs, worker] = await Promise.all([import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.mjs")]);
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
    return pdfjs;
  })().catch((e) => {
    pdfjsPromise = null;
    throw e;
  });
  return pdfjsPromise;
}

/** 中文等非嵌入字体需要 CMap：开发环境与 standalone 产物里都在 node_modules/pdfjs-dist/cmaps */
function pdfAssetDir(sub: string): string | undefined {
  const dir = path.join(process.cwd(), "node_modules", "pdfjs-dist", sub);
  // pdfjs-dist 要求 factory URL 以 "/" 结尾（Windows 下 path.sep 为 "\" 会抛 Invalid factory url）
  return existsSync(dir) ? `${dir.replace(/\\/g, "/")}/` : undefined;
}

async function extractPdf(bytes: Uint8Array, signal: AbortSignal): Promise<ExtractResult> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
    cMapUrl: pdfAssetDir("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: pdfAssetDir("standard_fonts"),
  });
  const abort = () => void task.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const doc = await task.promise;
    const l = new Limit();
    for (let i = 1; i <= Math.min(doc.numPages, PDF_MAX_PAGES) && !l.full; i++) {
      if (signal.aborted) break;
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let line = "";
      for (const item of tc.items) {
        if (!("str" in item)) continue;
        line += item.str;
        if (item.hasEOL) line += "\n";
      }
      l.add(line.trim() ? `${line.trim()}\n\n` : "");
      page.cleanup();
    }
    return l.result();
  } catch (e) {
    if ((e as { name?: string })?.name === "PasswordException") return { text: "", status: "encrypted" };
    throw e;
  } finally {
    signal.removeEventListener("abort", abort);
    await task.destroy().catch(() => {});
  }
}

// ───────────── 表格 ─────────────

let cptableReady: Promise<void> | null = null;
/** 旧版 .xls（BIFF）里的中文按代码页 936 存储，需要代码页表 */
function ensureCptable() {
  cptableReady ??= import("xlsx/dist/cpexcel").then((cp) => {
    XLSX.set_cptable(cp);
  });
  return cptableReady;
}

export async function readWorkbook(bytes: Uint8Array, ext: string, opts: { sheetRows?: number } = {}) {
  const common = { sheetRows: opts.sheetRows, cellStyles: false, cellHTML: false, cellFormula: false, bookVBA: false, dense: true, cellNF: true } as const;
  if (ext === "csv" || ext === "tsv") {
    const { text } = decodeText(bytes);
    return XLSX.read(text.replace(/^\uFEFF/, ""), { ...common, type: "string", raw: true, FS: ext === "tsv" ? "\t" : undefined });
  }
  if (ext === "xls") await ensureCptable();
  return XLSX.read(bytes, { ...common, type: "array" });
}

async function extractSheet(bytes: Uint8Array, ext: string): Promise<ExtractResult> {
  const wb = await readWorkbook(bytes, ext, { sheetRows: SHEET_TEXT_MAX_ROWS });
  const l = new Limit();
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const csv = XLSX.utils.sheet_to_csv(ws, { FS: "\t", blankrows: false, strip: true });
    if (!csv.trim()) continue;
    l.add(wb.SheetNames.length > 1 || ext !== "csv" ? `工作表：${name}\n${csv}\n\n` : `${csv}\n`);
    if (l.full) break;
  }
  return l.result();
}

// ───────────── 演示文稿 ─────────────

const SKIP_PH = new Set(["sldNum", "hdr", "ftr", "dt", "sldImg"]);

function slideParagraphs(root: XmlEl): string[] {
  const out: string[] = [];
  const visit = (el: XmlEl) => {
    for (const c of kids(el)) {
      if (c.local === "sp") {
        const ph = findAll(c, "ph")[0];
        if (ph && SKIP_PH.has(attr(ph, "type") ?? "")) continue;
      }
      if (c.local === "p" && el.local === "txBody") {
        const line = kids(c)
          .map((x) => (x.local === "r" || x.local === "fld" ? findAll(x, "t").map(textOf).join("") : x.local === "br" ? "\n" : ""))
          .join("");
        if (line.trim()) out.push(line.trim());
        continue;
      }
      visit(c);
    }
  };
  visit(root);
  return out;
}

export function extractPptxText(bytes: Uint8Array): ExtractResult {
  let total = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!/^ppt\/(slides|notesSlides)\/(_rels\/)?[^/]+\.xml(\.rels)?$|^ppt\/presentation\.xml$|^ppt\/_rels\/presentation\.xml\.rels$/.test(f.name)) return false;
      total += f.originalSize;
      if (total > 200 * 1024 * 1024) throw new Error("演示文稿解压后过大");
      return true;
    },
  });
  const xml = (name: string) => (files[name] ? parseXml(strFromU8(files[name])) : null);
  const relsOf = (name: string) => {
    const dir = name.slice(0, name.lastIndexOf("/"));
    const file = name.slice(name.lastIndexOf("/") + 1);
    const map = new Map<string, string>();
    for (const r of findAll(xml(`${dir}/_rels/${file}.rels`), "Relationship")) {
      const target = attr(r, "Target") ?? "";
      map.set(attr(r, "Id") ?? "", path.posix.normalize(path.posix.join(dir, target)));
    }
    return map;
  };
  // 按 presentation.xml 的放映顺序；缺失时按文件编号排序
  const presRels = relsOf("ppt/presentation.xml");
  let slides = findAll(xml("ppt/presentation.xml"), "sldId")
    .map((s) => presRels.get(attr(s, "id") ?? ""))
    .filter((p): p is string => !!p && !!files[p]);
  if (!slides.length) {
    slides = Object.keys(files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  }
  const l = new Limit();
  slides.forEach((name, i) => {
    if (l.full) return;
    const root = xml(name);
    const lines = root ? slideParagraphs(root) : [];
    const notesPath = [...relsOf(name).values()].find((p) => p.startsWith("ppt/notesSlides/"));
    const notesRoot = notesPath ? xml(notesPath) : null;
    const notes = notesRoot ? slideParagraphs(notesRoot) : [];
    if (!lines.length && !notes.length) return;
    l.add(`第 ${i + 1} 页\n${lines.join("\n")}\n${notes.length ? `备注：${notes.join("\n")}\n` : ""}\n`);
  });
  return l.result();
}

// ───────────── 入口 ─────────────

async function extractInner(bytes: Uint8Array, format: { ext: string; family: UploadFamily }, signal: AbortSignal): Promise<ExtractResult> {
  switch (format.family) {
    case "pdf":
      return extractPdf(bytes, signal);
    case "word": {
      const { json } = await docxToDoc(bytes);
      return textResult(extractText(json));
    }
    case "doc":
      return textResult(parseWordDoc(bytes).text);
    case "sheet":
    case "csv":
      return extractSheet(bytes, format.ext);
    case "slides":
      return extractPptxText(bytes);
    case "markdown":
    case "text":
      return textResult(decodeText(bytes).text.replace(/^\uFEFF/, ""));
    default:
      return { text: "", status: "empty" };
  }
}

/** 提取全文；超时、加密、损坏都返回状态而不抛错 */
export async function extractFileText(
  bytes: Uint8Array,
  format: { ext: string; family: UploadFamily },
  opts: { timeoutMs?: number; encrypted?: boolean } = {},
): Promise<ExtractResult> {
  if (opts.encrypted) return { text: "", status: "encrypted" };
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ExtractResult>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve({ text: "", status: "failed" });
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([extractInner(bytes, format, ac.signal), timeout]);
  } catch (e) {
    if ((e instanceof DocParseError || e instanceof DocxError) && e.code === "encrypted") return { text: "", status: "encrypted" };
    if (/password|encrypt/i.test(String((e as Error)?.message ?? ""))) return { text: "", status: "encrypted" };
    console.warn("[docs] 全文提取失败：", format.ext, e instanceof Error ? e.message.slice(0, 200) : e);
    return { text: "", status: "failed" };
  } finally {
    clearTimeout(timer);
  }
}
