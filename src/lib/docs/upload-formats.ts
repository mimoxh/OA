/**
 * 云文档上传：支持的格式、文件元数据（kind = "file" 的 Document.content）与上传校验。
 * 纯函数，服务端上传接口、前端上传弹窗与测试共用。
 */
import { decodeText } from "@/lib/file-preview/decode";
import { fileExtension, resolvePreview } from "@/lib/file-preview/kinds";
import { isCfb, isPdf, isZip } from "@/lib/file-preview/sniff";
import { sniffMediaType } from "./attachment-types";

export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** 提取全文写入 Document.text 的字符上限（关键词搜索覆盖全文，语义检索取开头若干片段） */
export const UPLOAD_TEXT_MAX_CHARS = 300_000;
/** 表格导入为多维表格时单表最多导入的行数 / 列数 */
export const SHEET_IMPORT_MAX_ROWS = 2000;
export const SHEET_IMPORT_MAX_COLS = 60;

export type UploadFamily = "pdf" | "word" | "doc" | "sheet" | "csv" | "slides" | "markdown" | "text" | "image" | "media" | "zip";
export type ConvertTarget = "page" | "database";
export type UploadMode = "import" | "file";

type FamilyInfo = { label: string; icon: string; badge: string; tone: string };

export const FAMILY_INFO: Record<UploadFamily, FamilyInfo> = {
  pdf: { label: "PDF 文档", icon: "📕", badge: "PDF", tone: "bg-tag-red text-tag-red-ink" },
  word: { label: "Word 文档", icon: "📘", badge: "DOCX", tone: "bg-tag-blue text-tag-blue-ink" },
  doc: { label: "Word 97-2003 文档", icon: "📘", badge: "DOC", tone: "bg-tag-blue text-tag-blue-ink" },
  sheet: { label: "Excel 表格", icon: "📗", badge: "XLSX", tone: "bg-tag-green text-tag-green-ink" },
  csv: { label: "CSV 表格", icon: "📗", badge: "CSV", tone: "bg-tag-green text-tag-green-ink" },
  slides: { label: "演示文稿", icon: "📙", badge: "PPTX", tone: "bg-tag-orange text-tag-orange-ink" },
  markdown: { label: "Markdown", icon: "📝", badge: "MD", tone: "bg-tag-purple text-tag-purple-ink" },
  text: { label: "文本 / 代码", icon: "📃", badge: "TXT", tone: "bg-tag-gray text-ink-2" },
  image: { label: "图片", icon: "🖼️", badge: "IMG", tone: "bg-tag-yellow text-tag-yellow-ink" },
  media: { label: "音视频", icon: "🎬", badge: "MEDIA", tone: "bg-tag-pink text-tag-pink-ink" },
  zip: { label: "压缩包", icon: "🗜️", badge: "ZIP", tone: "bg-tag-brown text-tag-brown-ink" },
};

const FAMILY_BY_EXT: Record<string, UploadFamily> = {
  pdf: "pdf",
  docx: "word",
  doc: "doc",
  xlsx: "sheet",
  xlsm: "sheet",
  xls: "sheet",
  ods: "sheet",
  csv: "csv",
  tsv: "csv",
  pptx: "slides",
  ppsx: "slides",
  md: "markdown",
  markdown: "markdown",
  zip: "zip",
};

/** 文本类：复用预览器的文本 / 代码 / 配置文件扩展名列表 */
function familyOf(ext: string): UploadFamily | null {
  if (FAMILY_BY_EXT[ext]) return FAMILY_BY_EXT[ext];
  const kind = resolvePreview({ fileName: `x.${ext}` }).kind;
  if (kind === "text" || kind === "json") return "text";
  if (kind === "image" || kind === "svg") return "image";
  if (kind === "video" || kind === "audio") return "media";
  return null;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  zip: "application/zip",
};

const TEXT_MIME: Record<string, string> = { md: "text/markdown", markdown: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values" };

export type UploadFormat = {
  ext: string;
  family: UploadFamily;
  label: string;
  icon: string;
  badge: string;
  /** 可以转换导入成的在线文档类型；null 表示只能保留原文件 */
  convert: ConvertTarget | null;
  /** 上传弹窗里默认推荐的方式 */
  defaultMode: UploadMode;
};

const IMPORT_BY_DEFAULT = new Set(["md", "markdown", "txt", "csv", "tsv", "docx", "doc"]);

export function convertTargetOf(ext: string, family: UploadFamily): ConvertTarget | null {
  if (family === "markdown" || family === "word" || family === "doc" || (family === "text" && ext === "txt")) return "page";
  if (family === "sheet" || family === "csv") return "database";
  return null;
}

/** 按文件名判断上传格式；不支持的返回 null */
export function uploadFormatOf(fileName: string): UploadFormat | null {
  const ext = fileExtension(fileName);
  const family = ext ? familyOf(ext) : null;
  if (!family) return null;
  const info = FAMILY_INFO[family];
  const convert = convertTargetOf(ext, family);
  const badge = family === "text" || family === "sheet" || family === "csv" || family === "slides" || family === "image" ? ext.toUpperCase().slice(0, 5) : info.badge;
  return { ext, family, label: info.label, icon: info.icon, badge, convert, defaultMode: convert && IMPORT_BY_DEFAULT.has(ext) ? "import" : "file" };
}

/** 上传弹窗 <input accept>：常用办公格式 + 预览器支持的文本 / 图片 / 音视频 / ZIP */
export const UPLOAD_ACCEPT = [
  ".pdf,.doc,.docx,.xls,.xlsx,.xlsm,.ods,.csv,.tsv,.pptx,.ppsx,.md,.markdown,.txt,.log,.json,.yaml,.yml,.xml",
  ".js,.ts,.tsx,.jsx,.py,.java,.go,.rs,.c,.cpp,.h,.cs,.sh,.sql,.css,.html,.ini,.toml,.conf",
  ".png,.jpg,.jpeg,.gif,.webp,.bmp,.svg,.mp4,.webm,.mov,.mp3,.wav,.m4a,.ogg,.flac,.zip",
].join(",");

export function sanitizeUploadName(name: string | null | undefined) {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  // 去掉控制字符与路径穿越片段；保留中文与常见符号
  const clean = base.replace(/[\x00-\x1f\x7f]/g, "").replace(/^\.+/, "").trim().slice(0, 200);
  return clean || "未命名文件";
}

/** 文件名去掉扩展名，作为文档标题 */
export function titleFromFileName(fileName: string) {
  const name = sanitizeUploadName(fileName);
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).trim().slice(0, 200) || name;
}

export type UploadCheck =
  | { ok: true; format: UploadFormat; fileName: string; mediaType: string; encrypted: boolean }
  | { ok: false; status: number; error: string };

function textMime(ext: string, bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 2);
  const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
  if (!utf16) {
    const n = Math.min(bytes.length, 64 * 1024);
    for (let i = 0; i < n; i++) if (bytes[i] === 0) return null;
  }
  const { text, encoding } = decodeText(bytes);
  // GB18030 能解码几乎任何字节序列：替换字符过多说明是二进制文件改了扩展名
  const bad = (text.slice(0, 20000).match(/\uFFFD/g) ?? []).length;
  if (bad > 20) return null;
  return `${TEXT_MIME[ext] ?? "text/plain"}; charset=${encoding}`;
}

/** 上传校验：大小、扩展名白名单、文件头（魔数）与扩展名必须一致；返回规范化的 MIME */
export function checkUpload(fileName: string, bytes: Uint8Array): UploadCheck {
  const name = sanitizeUploadName(fileName);
  if (bytes.byteLength === 0) return { ok: false, status: 400, error: `「${name}」是空文件` };
  if (bytes.byteLength > UPLOAD_MAX_BYTES) return { ok: false, status: 413, error: `「${name}」超过 50MB 大小限制` };
  const format = uploadFormatOf(name);
  if (!format) return { ok: false, status: 415, error: `不支持上传「${name}」这种格式` };
  const mismatch = { ok: false as const, status: 415, error: `「${name}」的文件内容与扩展名 .${format.ext} 不符，可能已损坏或被改了扩展名` };
  const { ext, family } = format;
  let mediaType: string | null = null;
  let encrypted = false;
  switch (family) {
    case "pdf":
      mediaType = isPdf(bytes) ? MIME_BY_EXT.pdf : null;
      break;
    case "word":
    case "slides":
    case "sheet":
      if (ext === "xls") {
        mediaType = isCfb(bytes) ? MIME_BY_EXT.xls : null;
      } else if (isZip(bytes)) {
        mediaType = MIME_BY_EXT[ext];
      } else if (isCfb(bytes) && ext !== "ods") {
        // 设置了打开密码的 Office 文件外层是 OLE 容器：允许保留原文件，但无法提取文字或转换
        mediaType = MIME_BY_EXT[ext];
        encrypted = true;
      }
      break;
    case "doc":
      mediaType = isCfb(bytes) ? MIME_BY_EXT.doc : null;
      break;
    case "csv":
    case "markdown":
    case "text":
      mediaType = textMime(ext, bytes);
      break;
    case "zip":
      mediaType = isZip(bytes) ? MIME_BY_EXT.zip : null;
      break;
    case "image":
    case "media":
      mediaType = sniffMediaType(bytes, name);
      if (mediaType && !(mediaType.startsWith("image/") || mediaType.startsWith("video/") || mediaType.startsWith("audio/"))) mediaType = null;
      break;
  }
  if (!mediaType) return mismatch;
  return { ok: true, format, fileName: name, mediaType, encrypted };
}

// ───────────── 文件文档元数据（Document.content） ─────────────

export type FileTextStatus = "ok" | "truncated" | "empty" | "encrypted" | "failed";

export type FileDocMeta = {
  type: "oa-file";
  v: 1;
  /** docs-files/ 下的随机存储键（UUID） */
  key: string;
  fileName: string;
  ext: string;
  family: UploadFamily;
  mediaType: string;
  size: number;
  sha256: string;
  version: number;
  uploadedById: string;
  uploadedAt: string;
  textStatus: FileTextStatus;
  textChars: number;
};

export const FILE_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseFileMeta(raw: string | null | undefined): FileDocMeta | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<FileDocMeta> | null;
    if (!v || v.type !== "oa-file" || typeof v.key !== "string" || !FILE_KEY_RE.test(v.key)) return null;
    if (typeof v.fileName !== "string" || typeof v.size !== "number" || typeof v.mediaType !== "string") return null;
    const format = uploadFormatOf(v.fileName);
    return {
      type: "oa-file",
      v: 1,
      key: v.key,
      fileName: v.fileName,
      ext: format?.ext ?? fileExtension(v.fileName),
      family: format?.family ?? (v.family as UploadFamily) ?? "text",
      mediaType: v.mediaType,
      size: v.size,
      sha256: typeof v.sha256 === "string" ? v.sha256 : "",
      version: typeof v.version === "number" && v.version > 0 ? v.version : 1,
      uploadedById: typeof v.uploadedById === "string" ? v.uploadedById : "",
      uploadedAt: typeof v.uploadedAt === "string" ? v.uploadedAt : new Date(0).toISOString(),
      textStatus: (["ok", "truncated", "empty", "encrypted", "failed"] as const).includes(v.textStatus as FileTextStatus) ? (v.textStatus as FileTextStatus) : "empty",
      textChars: typeof v.textChars === "number" ? v.textChars : 0,
    };
  } catch {
    return null;
  }
}

export const TEXT_STATUS_LABEL: Record<FileTextStatus, string> = {
  ok: "已提取全文，可被搜索与 AI 检索",
  truncated: "正文较长，已提取前 30 万字用于搜索",
  empty: "未提取到文字（可能是扫描件、图片或无文本层）",
  encrypted: "文件已加密，无法提取文字",
  failed: "文字提取失败（文件可能已损坏），不影响原文件保存与下载",
};

/** 下载 / 预览响应：只有 PDF、图片（不含 SVG）与音视频允许内联，其余一律作为附件下载 */
export function canInlineFile(mediaType: string) {
  const t = mediaType.split(";")[0].trim().toLowerCase();
  if (t === "image/svg+xml") return false;
  return t === "application/pdf" || t.startsWith("image/") || t.startsWith("video/") || t.startsWith("audio/");
}

/** 响应 Content-Type：文本类统一按纯文本返回（HTML / XML / SVG 等绝不按页面解析），SVG 按二进制返回 */
export function responseMediaType(mediaType: string) {
  const t = mediaType.split(";")[0].trim().toLowerCase();
  if (t === "image/svg+xml") return "application/octet-stream";
  if (t.startsWith("text/") || t === "application/json") {
    const charset = /charset=([\w-]+)/i.exec(mediaType)?.[1] ?? "utf-8";
    return `text/plain; charset=${charset}`;
  }
  return t || "application/octet-stream";
}
