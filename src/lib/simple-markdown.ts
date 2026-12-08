/**
 * 聊天消息 / AI 回复 / 公告等使用的轻量 Markdown 解析器：纯函数，不依赖 React 与 DOM，输出块级 + 行内 AST，
 * 由 `@/components/oa/markdown` 渲染成 React 节点（不拼 HTML 字符串，原始 HTML 一律按文本显示）。
 *
 * 块级：标题、段落（单个换行即换行）、无序 / 有序 / 任务列表（可嵌套）、引用、分隔线、围栏代码块、GFM 表格。
 * 行内：粗体、斜体、删除线、行内代码、链接（只保留 http(s) / mailto / tel / 站内路径）、反斜杠转义。
 *
 * 针对大模型的真实输出做了容错：
 * - 表格可以紧贴上下文文字出现（前后没有空行）；表格之后不以竖线开头的文字行不会被并进表格；
 * - 表头与分隔行列数不一致、数据行缺列 / 多列都能显示；`\|` 与行内代码里的竖线不切列；
 * - 没有分隔行的「状态: 进行中 | 负责人: admin」这类文字不会被当成表格；
 * - streaming（流式生成中）：末尾还没写完的表头先不显示，分隔行写到一半即按表格显示，半截的数据行直接进表格，
 *   半截链接只显示文字、未闭合的 ** 先不显示，避免原始标记闪烁。
 */

export type MdAlign = "left" | "center" | "right" | null;

export type MdInline =
  | { type: "text"; text: string }
  | { type: "strong" | "em" | "del"; children: MdInline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: MdInline[] }
  | { type: "image"; src: string; alt: string }
  | { type: "br" };

/** content：首行（及紧随其后的续行）；children：嵌套列表、表格、代码块等 */
export type MdListItem = { checked: boolean | null; content: MdInline[]; children: MdBlock[] };

export type MdTable = { type: "table"; align: MdAlign[]; head: MdInline[][]; rows: MdInline[][][] };

export type MdBlock =
  | { type: "paragraph"; lines: MdInline[][] }
  | { type: "heading"; level: number; content: MdInline[] }
  | { type: "hr" }
  | { type: "code"; lang: string; text: string }
  | { type: "list"; ordered: boolean; start: number; items: MdListItem[] }
  | { type: "quote"; children: MdBlock[] }
  | MdTable;

export type MarkdownOptions = { streaming?: boolean; images?: boolean };

const FENCE_RE = /^( *)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>[ \t]?/;
/** 列表项：- * + •（大模型常用）或 1. / 1)；无序标记后可以暂时没有内容（流式中刚写出「- 」） */
const LIST_RE = /^( *)([-*+•]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*$)/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
/** 行内强调 / 链接的最大嵌套层数；块级（引用、列表）的最大嵌套层数 */
const MAX_DEPTH = 6;
const MAX_NEST = 8;

// ── 行内 ──

function runLength(s: string, i: number, ch: string): number {
  let n = 0;
  while (s[i + n] === ch) n++;
  return n;
}

/** 从 from 起找恰好 n 个反引号的闭合串，返回起始下标或 -1 */
function findBackticks(s: string, from: number, n: number): number {
  let j = s.indexOf("`", from);
  while (j >= 0) {
    const run = runLength(s, j, "`");
    if (run === n) return j;
    j = s.indexOf("`", j + run);
  }
  return -1;
}

/** 跳过 i 处的反引号串：能闭合就跳过整个行内代码，否则只跳过这串反引号 */
function skipCode(s: string, i: number): number {
  const n = runLength(s, i, "`");
  const close = findBackticks(s, i + n, n);
  return close >= 0 ? close + n : i + n;
}

function codeText(raw: string): string {
  const t = raw.replace(/\n/g, " ");
  return t.length > 2 && t.startsWith(" ") && t.endsWith(" ") && t.trim() ? t.slice(1, -1) : t;
}

/** 链接地址白名单：http(s)、mailto、tel、站内路径（不含 //host 与 /\host 这类协议相对地址）；其余（javascript: / data: 等）一律拒绝 */
export function safeHref(raw: string): string | null {
  const url = raw.trim();
  if (!url || /[\u0000-\u0020\u007f]/.test(url)) return null;
  if (/^https?:\/\/[^/\\]/i.test(url) || /^(?:mailto|tel):/i.test(url)) return url;
  if (url.startsWith("/") && !/^\/[/\\]/.test(url)) return url;
  return null;
}

/** 内联图片地址白名单（仅 images: true 时启用）：站内路径、http(s) 以及本地草稿 blob: 预览地址，拒绝 javascript: / data: 等 */
export function safeImageSrc(raw: string): string | null {
  const url = raw.trim();
  if (!url || /[\u0000-\u0020\u007f]/.test(url)) return null;
  if (url.startsWith("/") && !/^\/[/\\]/.test(url)) return url;
  if (/^https?:\/\/[^/\\]/i.test(url)) return url;
  if (/^blob:https?:\/\/[^/\\]/i.test(url)) return url;
  return null;
}

/**
 * 单次行内解析的缓存：括号配对一次线性扫描算好；强调标记从某处起找不到闭合时记下来，
 * 后面同类标记直接跳过，避免「_a _a _a…」「[[[[…」这类异常长文本退化成平方复杂度。
 */
type InlineScan = { pairs: Map<string, Map<number, number>>; fail: Map<string, number> };

/** open → close 的配对位置（跳过反斜杠转义与行内代码） */
function pairsOf(scan: InlineScan, s: string, open: string, close: string): Map<number, number> {
  let pairs = scan.pairs.get(open);
  if (pairs) return pairs;
  pairs = new Map();
  const stack: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "`") i = skipCode(s, i) - 1;
    else if (c === open) stack.push(i);
    else if (c === close && stack.length) pairs.set(stack.pop()!, i);
  }
  scan.pairs.set(open, pairs);
  return pairs;
}

const MAX_LABEL = 1000;
const MAX_DEST = 2048;
/** 链接括号内：地址（<…> 或不含空白）+ 可选标题 */
const DEST_RE = /^[ \t]*(?:<([^<>\n]*)>|([^\s<>]*))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/;

/** 解析 i 处（指向「[」）的 [文字](地址 "标题")；不是合法链接时返回 null */
function parseLink(scan: InlineScan, s: string, i: number): { label: string; url: string; end: number } | null {
  const j = pairsOf(scan, s, "[", "]").get(i);
  if (j === undefined || j - i > MAX_LABEL || s[j + 1] !== "(") return null;
  const e = pairsOf(scan, s, "(", ")").get(j + 1);
  if (e === undefined || e - j > MAX_DEST) return null;
  const m = DEST_RE.exec(s.slice(j + 2, e));
  if (!m) return null;
  return { label: s.slice(i + 1, j), url: (m[1] ?? m[2]).replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: e + 1 };
}

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

/**
 * 找强调的闭合标记。规则比 CommonMark 宽松：闭合标记前不是空白即可（「**状态：**进行中」这类中文写法也能加粗）；
 * 下划线不在单词内部开合（snake_case 不会变斜体）；单个 ~ 不算删除线（「1~3 天」）。
 */
function findCloser(scan: InlineScan, s: string, from: number, ch: string, len: number): { innerEnd: number; end: number } | null {
  const key = ch + len;
  if (from >= (scan.fail.get(key) ?? Infinity)) return null;
  let j = from;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") {
      j = skipCode(s, j);
      continue;
    }
    if (c !== ch) {
      j++;
      continue;
    }
    const n = runLength(s, j, ch);
    const fits = ch === "~" ? n === 2 : len === 3 ? n >= 3 : n === len || n === 3;
    if (fits && j > from && !/\s/.test(s[j - 1]) && !(ch === "_" && isWordChar(s[j + n]))) {
      const innerEnd = len === 3 ? j : j + n - len;
      return { innerEnd, end: innerEnd + len };
    }
    j += n;
  }
  scan.fail.set(key, from);
  return null;
}

function parseEmphasis(scan: InlineScan, s: string, i: number, depth: number, inLink: boolean, images: boolean): { node: MdInline; end: number } | null {
  const ch = s[i];
  const run = runLength(s, i, ch);
  if (ch === "~" && run !== 2) return null;
  const len = Math.min(run, 3);
  const start = i + len;
  if (start >= s.length || /\s/.test(s[start])) return null;
  if (ch === "_" && isWordChar(s[i - 1])) return null;
  const close = findCloser(scan, s, start, ch, len);
  if (!close) return null;
  const children = inlineNodes(s.slice(start, close.innerEnd), depth + 1, inLink, images);
  const node: MdInline =
    ch === "~"
      ? { type: "del", children }
      : len === 1
        ? { type: "em", children }
        : len === 2
          ? { type: "strong", children }
          : { type: "strong", children: [{ type: "em", children }] };
  return { node, end: close.end };
}

function inlineNodes(s: string, depth: number, inLink: boolean, images: boolean): MdInline[] {
  const out: MdInline[] = [];
  const scan: InlineScan = { pairs: new Map(), fail: new Map() };
  let buf = "";
  const flush = () => {
    if (buf) out.push({ type: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const n = runLength(s, i, "`");
      const close = findBackticks(s, i + n, n);
      if (close >= 0) {
        flush();
        out.push({ type: "code", text: codeText(s.slice(i + n, close)) });
        i = close + n;
      } else {
        buf += s.slice(i, i + n);
        i += n;
      }
      continue;
    }
    if (depth < MAX_DEPTH) {
      if (c === "<") {
        const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i, i + MAX_DEST));
        const href = auto && !inLink ? safeHref(auto[1]) : null;
        if (auto && href) {
          flush();
          out.push({ type: "link", href, children: [{ type: "text", text: auto[1] }] });
          i += auto[0].length;
          continue;
        }
      }
      if (c === "[" || (c === "!" && s[i + 1] === "[")) {
        const isImg = c === "!";
        const link = parseLink(scan, s, isImg ? i + 1 : i);
        if (link) {
          flush();
          if (isImg && images) {
            const src = safeImageSrc(link.url);
            if (src) out.push({ type: "image", src, alt: link.label });
            else if (link.label) out.push({ type: "text", text: link.label });
            i = link.end;
            continue;
          }
          // 图片不在聊天里自动加载外部地址，按普通链接显示替代文字；嵌套链接与不安全地址只保留文字
          const children = inlineNodes(link.label, depth + 1, true, images);
          const href = inLink ? null : safeHref(link.url);
          if (href) out.push({ type: "link", href, children: children.length ? children : [{ type: "text", text: href }] });
          else out.push(...children);
          i = link.end;
          continue;
        }
      }
      if (c === "*" || c === "_" || c === "~") {
        const em = parseEmphasis(scan, s, i, depth, inLink, images);
        if (em) {
          flush();
          out.push(em.node);
          i = em.end;
        } else {
          // ***x** 之类先把多出来的一个当文字，剩下的 ** 还能继续配对
          const n = runLength(s, i, c);
          const take = n >= 3 ? 1 : n;
          buf += s.slice(i, i + take);
          i += take;
        }
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

export function parseInline(text: string, images = false): MdInline[] {
  return inlineNodes(text, 0, false, images);
}

/** 行内节点的纯文本（用于估算表格列宽、预览等） */
export function inlineText(nodes: MdInline[]): string {
  return nodes
    .map((n) => (n.type === "text" || n.type === "code" ? n.text : n.type === "image" ? n.alt : n.type === "br" ? " " : inlineText(n.children)))
    .join("");
}

// ── 表格 ──

type RowParts = { cells: string[]; pipes: number; leading: boolean };

/** 按未转义、且不在行内代码中的竖线切分一行；去掉外侧竖线；\| 还原为 | */
function splitRow(line: string): RowParts {
  const s = line.trim();
  const cells: string[] = [];
  let cur = "";
  let pipes = 0;
  let trailing = false;
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    trailing = false;
    if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1] === "|" ? "|" : s.slice(i, i + 2);
      i += 2;
    } else if (c === "`") {
      const end = skipCode(s, i);
      cur += s.slice(i, end).replace(/\\\|/g, "|");
      i = end;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
      pipes++;
      trailing = true;
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  if (!trailing) cells.push(cur);
  const leading = s.startsWith("|");
  if (leading) cells.shift();
  return { cells: cells.map((c) => c.trim()), pipes, leading };
}

/** 是否含有可以切列的竖线（转义的 \| 和行内代码里的不算） */
function hasPipe(line: string): boolean {
  return splitRow(line).pipes > 0;
}

/**
 * 分隔行（|---|:---:|---:|）→ 各列对齐方式。必须含竖线（单独的 --- 是分隔线）；
 * partial：流式中末尾还没写完的分隔行，最后一个单元格允许是 "" / ":" / ":--"，单独一个「|」也算。
 */
function parseDelimiter(line: string, partial: boolean): MdAlign[] | null {
  const t = line.trim();
  if (!t.includes("|")) return null;
  const { cells, leading } = splitRow(t);
  if (!cells.length) return partial && leading ? [] : null;
  const align: MdAlign[] = [];
  for (let k = 0; k < cells.length; k++) {
    const c = cells[k];
    if (/^:?-+:?$/.test(c)) align.push(c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : c.startsWith(":") ? "left" : null);
    else if (partial && k === cells.length - 1 && /^:?-*$/.test(c)) align.push(c.startsWith(":") ? "left" : null);
    else return null;
  }
  return align;
}

/** lines[i] 是否开始一张表格（表头 + 下一行是分隔行），是则返回对齐方式 */
function tableAt(lines: string[], i: number, streaming: boolean): MdAlign[] | null {
  if (i + 1 >= lines.length || !hasPipe(lines[i])) return null;
  return parseDelimiter(lines[i + 1], streaming && i + 1 === lines.length - 1);
}

function buildTable(headLine: string, align: MdAlign[], rowLines: string[], images: boolean): MdTable {
  const head = splitRow(headLine).cells;
  const rows = rowLines.map((l) => splitRow(l).cells);
  const used = (r: string[]) => {
    let n = r.length;
    while (n > 0 && !r[n - 1]) n--;
    return n;
  };
  // 列数以表头为准；个别数据行多写了列时补出空表头列，宁可多一列也不丢内容
  const cols = rows.reduce((n, r) => Math.max(n, used(r)), Math.max(head.length, 1));
  const fill = (r: string[]) => Array.from({ length: cols }, (_, k) => parseInline(r[k] ?? "", images));
  return { type: "table", align: Array.from({ length: cols }, (_, k) => align[k] ?? null), head: fill(head), rows: rows.map(fill) };
}

const CJK_WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;

/** 显示宽度：中日韩 / 全角字符按 2，其余按 1 */
export function textWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += CJK_WIDE.test(ch) || (ch.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
  return w;
}

/** 单元格都不超过这个显示宽度（约 10 个汉字）的列不折行，编号、状态、日期等短列保持一行 */
export const SHORT_CELL_WIDTH = 20;

/** 每列是否是需要折行的长文本列 */
export function wrapColumns(table: MdTable): boolean[] {
  return table.align.map((_, c) => [table.head, ...table.rows].some((r) => textWidth(inlineText(r[c] ?? [])) > SHORT_CELL_WIDTH));
}

// ── 块级 ──

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isFenceOpen(line: string): RegExpExecArray | null {
  const m = FENCE_RE.exec(line);
  // ```code``` 写在同一行是行内代码，不是围栏
  return m && !(m[2][0] === "`" && m[3].includes("`")) ? m : null;
}

function isFenceClose(line: string, fence: string): boolean {
  const m = /^ *(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1][0] === fence[0] && m[1].length >= fence.length;
}

function isListLine(line: string): RegExpExecArray | null {
  return HR_RE.test(line) ? null : LIST_RE.exec(line);
}

/** lines[i] 是否开始一个新的块（用于结束段落 / 列表项首行的续行） */
function startsBlock(lines: string[], i: number, streaming: boolean): boolean {
  const line = lines[i];
  return !!isFenceOpen(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || !!LIST_RE.exec(line) || !!tableAt(lines, i, streaming);
}

/** 流式中末尾以竖线开头、还没等到分隔行的行：多半是正在输出的表头，先不显示 */
function pendingHeader(lines: string[], i: number, streaming: boolean): boolean {
  if (!streaming || !lines[i].trim().startsWith("|")) return false;
  const last = lines.length - 1;
  return i === last || (i === last - 1 && !lines[last].trim());
}

function dedent(lines: string[]): string[] {
  const min = lines.reduce((n, l) => (l.trim() ? Math.min(n, indentOf(l)) : n), Infinity);
  return Number.isFinite(min) && min > 0 ? lines.map((l) => l.slice(Math.min(min, indentOf(l)))) : lines;
}

function inlineLines(lines: string[], images: boolean): MdInline[] {
  const out: MdInline[] = [];
  lines.forEach((l, k) => {
    if (k > 0) out.push({ type: "br" });
    out.push(...parseInline(l.trim(), images));
  });
  return out;
}

function buildItem(first: string, rest: string[], streaming: boolean, images: boolean, nest: number): MdListItem {
  const task = TASK_RE.exec(first);
  const lines = [task ? first.slice(task[0].length) : first, ...dedent(rest)];
  let n = 1;
  while (n < lines.length && lines[n].trim() && !startsBlock(lines, n, streaming) && !pendingHeader(lines, n, streaming)) n++;
  return { checked: task ? task[1] !== " " : null, content: inlineLines(lines.slice(0, n), images), children: parseBlocks(lines.slice(n), streaming, images, nest + 1) };
}

function parseList(lines: string[], i: number, streaming: boolean, images: boolean, nest: number): [MdBlock, number] {
  const head = isListLine(lines[i])!;
  const base = head[1].length;
  const ordered = /\d/.test(head[2]);
  const sibling = (m: RegExpExecArray | null) => !!m && m[1].length < base + 2 && /\d/.test(m[2]) === ordered;
  const items: MdListItem[] = [];
  let j = i;
  while (j < lines.length) {
    const m = isListLine(lines[j])!;
    const indent = m[1].length;
    const rest: string[] = [];
    let k = j + 1;
    while (k < lines.length) {
      const line = lines[k];
      if (!line.trim()) {
        // 空行之后仍缩进的内容属于本项（宽松列表），否则本项结束
        let n = k + 1;
        while (n < lines.length && !lines[n].trim()) n++;
        if (n < lines.length && indentOf(lines[n]) > indent && !(isListLine(lines[n]) && indentOf(lines[n]) < indent + 2)) {
          rest.push(...lines.slice(k, n));
          k = n;
          continue;
        }
        break;
      }
      const ind = indentOf(line);
      const fence = isFenceOpen(line);
      if (fence && ind > indent) {
        // 列表项里的代码块：一直收到闭合围栏（代码行本身的缩进可能更少）
        rest.push(line);
        k++;
        while (k < lines.length && !isFenceClose(lines[k], fence[2])) rest.push(lines[k++]);
        if (k < lines.length) rest.push(lines[k++]);
        continue;
      }
      if (isListLine(line) ? ind >= indent + 2 : ind > indent) {
        rest.push(line);
        k++;
        continue;
      }
      break;
    }
    items.push(buildItem(m[3] ?? "", rest, streaming && k >= lines.length, images, nest));
    j = k;
    let n = j;
    while (n < lines.length && !lines[n].trim()) n++;
    if (n >= lines.length || !sibling(isListLine(lines[n]))) break;
    j = n;
  }
  return [{ type: "list", ordered, start: ordered ? parseInt(head[2], 10) : 1, items }, j];
}

function parseBlocks(lines: string[], streaming: boolean, images: boolean, nest = 0): MdBlock[] {
  const out: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = isFenceOpen(line);
    if (fence) {
      const pad = fence[1].length;
      const code: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fence[2])) {
        const l = lines[i++];
        code.push(l.slice(Math.min(pad, indentOf(l))));
      }
      i++;
      out.push({ type: "code", lang: fence[3].trim().split(/\s+/)[0] ?? "", text: code.join("\n") });
      continue;
    }
    const h = HEADING_RE.exec(line);
    if (h) {
      out.push({ type: "heading", level: h[1].length, content: parseInline(h[2], images) });
      i++;
      continue;
    }
    if (HR_RE.test(line)) {
      out.push({ type: "hr" });
      i++;
      continue;
    }
    // 超过嵌套上限的引用 / 列表按普通文字显示（防止异常输入递归过深）
    if (QUOTE_RE.test(line) && nest < MAX_NEST) {
      const body: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) body.push(lines[i++].replace(QUOTE_RE, ""));
      out.push({ type: "quote", children: parseBlocks(body, streaming && i >= lines.length, images, nest + 1) });
      continue;
    }
    if (isListLine(line) && nest < MAX_NEST) {
      const [list, next] = parseList(lines, i, streaming, images, nest);
      out.push(list);
      i = next;
      continue;
    }
    const align = tableAt(lines, i, streaming);
    if (align) {
      // 表头带外侧竖线时，数据行也必须以竖线开头：表格后紧跟的普通文字（哪怕含有竖线）不会被并进表格
      const piped = line.trim().startsWith("|");
      const rows: string[] = [];
      let j = i + 2;
      while (j < lines.length) {
        const row = lines[j];
        if (!row.trim()) break;
        // 紧接着又是一张表（下一行是完整的分隔行）
        if (!(streaming && j + 1 === lines.length - 1) && tableAt(lines, j, false)) break;
        if (piped ? !row.trim().startsWith("|") : !hasPipe(row) || startsBlock(lines, j, false)) break;
        // 流式中刚写出「|」的下一行还没有内容，先不画空行
        if (!(streaming && j === lines.length - 1 && splitRow(row).cells.every((c) => !c))) rows.push(row);
        j++;
      }
      out.push(buildTable(line, align, rows, images));
      i = j;
      continue;
    }
    if (pendingHeader(lines, i, streaming)) break;
    const para = [line];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() && !startsBlock(lines, j, streaming) && !pendingHeader(lines, j, streaming)) para.push(lines[j++]);
    out.push({ type: "paragraph", lines: para.map((l) => parseInline(l.trim(), images)) });
    i = j;
  }
  return out;
}

/** 流式中最后一行：半截链接只显示文字，未闭合的 ** 先不显示（不在代码块内时） */
function tidyStreamingTail(line: string): string {
  let s = line.replace(/!?\[([^\]\n]*)(\]\([^)\n]*)?$/, "$1");
  const plain = s.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
  const stars = plain.match(/\*\*/g)?.length ?? 0;
  if (stars % 2 === 1) {
    const at = plain.lastIndexOf("**");
    s = s.slice(0, at) + s.slice(at + 2);
  }
  return s;
}

export function parseMarkdown(source: string, opts: MarkdownOptions = {}): MdBlock[] {
  const streaming = !!opts.streaming;
  const images = !!opts.images;
  const lines = source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^[ \t]+/, (ws) => ws.replace(/\t/g, "    ")));
  if (streaming) {
    const fences = lines.filter((l) => /^ *(`{3,}|~{3,})/.test(l)).length;
    const last = lines.length - 1;
    if (fences % 2 === 0) lines[last] = tidyStreamingTail(lines[last]);
  }
  return parseBlocks(lines, streaming, images);
}

// ── 原子占位与自动链接（渲染层使用；行内代码与代码块不会经过这里） ──

/** 原子占位符 \uE000{n}\uE001：代表第 n 个原子节点（如 IM 的 @提及）。解析器把它当普通文字，渲染时在正文里换成组件、在代码里换成纯文字 */
export const ATOM_RE = /\uE000(\d+)\uE001/g;

export function atomToken(index: number): string {
  return `\uE000${index}\uE001`;
}

/** 去掉原文里的占位符字符，防止伪造原子节点 */
export function stripAtomChars(text: string): string {
  return text.replace(/[\uE000\uE001]/g, "");
}

/** 自动识别站内路径时允许的一级路由；其余以 / 开头的文字（/new 等聊天命令、/v1/chat 接口路径）一律不当链接 */
export const SITE_ROUTES: ReadonlySet<string> = new Set(["docs", "pms", "crm", "oa", "work", "studio", "messages", "settings", "inbox", "contacts", "erp", "finance", "wms", "tms", "me", "download", "orca"]);

export type AutolinkPart = { text: string; href?: string };

/** http(s) / mailto 完整地址，或以 / 开头的站内路径候选 */
const AUTOLINK_RE = /(?:https?:\/\/|mailto:)[^\s<>"'`\uE000\uE001（）【】「」『』《》，。；！？、]+|\/[A-Za-z][\w-]*(?:[/?#][\w\-./?#=&%~+:@!$*,;]*)?/gi;
/** 站内路径前只能是行首、空白、左括号 / 引号或全角冒号：「系统级模型/Hermes」「develop/master」「1440/390」都不是链接 */
const PATH_BOUNDARY = /[\s(（[【「『“"'：]/;
const URL_TAIL = /[.,;:!?*_~'"]+$/;

function trimUrlTail(url: string): string {
  let u = url.replace(URL_TAIL, "");
  // 末尾多出来的右括号（「(见 https://x.test/a)」）不属于地址
  while (u.endsWith(")") && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) u = u.slice(0, -1).replace(URL_TAIL, "");
  return u;
}

/**
 * 纯文本里的自动链接：http(s):// 与 mailto: 地址，以及前面是行首 / 空白 / 左括号、且一级路由在白名单内的站内路径；
 * 去掉末尾标点与多余右括号。只用于正文文字节点，行内代码与代码块里的地址、路径不会被识别。
 */
export function splitAutolinks(text: string): AutolinkPart[] {
  const parts: AutolinkPart[] = [];
  let last = 0;
  for (const m of text.matchAll(AUTOLINK_RE)) {
    const start = m.index ?? 0;
    const raw = m[0];
    let href: string | null = null;
    if (raw.startsWith("/")) {
      const route = /^\/([A-Za-z][\w-]*)/.exec(raw)?.[1] ?? "";
      if ((start === 0 || PATH_BOUNDARY.test(text[start - 1])) && SITE_ROUTES.has(route)) href = trimUrlTail(raw);
    } else {
      const url = trimUrlTail(raw);
      if (/^mailto:[^\s@]+@[^\s@]+$/i.test(url) || /^https?:\/\/[^/\\]/i.test(url)) href = url;
    }
    if (!href) continue;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: href, href });
    last = start + href.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
