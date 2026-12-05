/**
 * 旧版 Word 97-2003（.doc，OLE2 复合文档）解析：纯 JS，不依赖 LibreOffice / antiword 等系统程序。
 * 用 SheetJS 自带的 CFB 读取复合文档，按 [MS-DOC] 读取 FIB → 片段表（CLX）得到正文字符，
 * 再结合段落属性（PAPX：样式、表格、列表）与字符属性（CHPX：字号、粗斜体）还原标题、段落、列表与表格。
 * 不支持：Word 95 及更早格式、加密文件、图片与文本框内容（只提取正文文字）。
 */
import * as XLSX from "xlsx";
import { BULLET_PREFIX, dominantSize, NUMBER_PREFIX, sizeHeading } from "./extract-shared";

export class DocParseError extends Error {
  constructor(message: string, public code: "invalid" | "encrypted" | "unsupported" = "invalid") {
    super(message);
    this.name = "DocParseError";
  }
}

export type DocRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; href?: string };
export type DocBlock =
  | { type: "heading"; level: 1 | 2 | 3; runs: DocRun[] }
  | { type: "paragraph"; runs: DocRun[] }
  | { type: "list"; ordered: boolean; level: number; runs: DocRun[] }
  | { type: "table"; rows: DocRun[][][][] };

type CharProps = { bold: boolean; italic: boolean; underline: boolean; strike: boolean; hps: number | null };
type ParaProps = { istd: number; inTable: boolean; ttp: boolean; ilfo: number; ilvl: number; outline: number | null };
type Para = { runs: (DocRun & { hps: number | null })[]; props: ParaProps; cell: boolean };

const CP1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030,
  0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

const MAX_CHARS = 5_000_000;

class Reader {
  constructor(public b: Uint8Array) {}
  private check(off: number, n: number) {
    if (off < 0 || off + n > this.b.length) throw new DocParseError("Word 文档结构损坏（读取越界）");
  }
  u8(off: number) {
    this.check(off, 1);
    return this.b[off];
  }
  u16(off: number) {
    this.check(off, 2);
    return this.b[off] | (this.b[off + 1] << 8);
  }
  u32(off: number) {
    this.check(off, 4);
    return (this.b[off] | (this.b[off + 1] << 8) | (this.b[off + 2] << 16)) + this.b[off + 3] * 0x1000000;
  }
  i32(off: number) {
    this.check(off, 4);
    return this.b[off] | (this.b[off + 1] << 8) | (this.b[off + 2] << 16) | (this.b[off + 3] << 24);
  }
  utf16(off: number, chars: number) {
    this.check(off, chars * 2);
    let s = "";
    for (let i = 0; i < chars; i++) s += String.fromCharCode(this.b[off + i * 2] | (this.b[off + i * 2 + 1] << 8));
    return s;
  }
}

/** 遍历 grpprl 中的 sprm：回调参数为 sprm 编号、操作数起点与操作数长度 */
function eachSprm(r: Reader, start: number, end: number, fn: (sprm: number, op: number, size: number) => void) {
  let k = start;
  while (k + 2 <= end) {
    const sprm = r.u16(k);
    k += 2;
    const spra = sprm >> 13;
    let size = [1, 1, 2, 4, 2, 2, 0, 3][spra];
    if (spra === 6) {
      if (k >= end) break;
      if (sprm === 0xd608 || sprm === 0xd606) size = r.u16(k) + 1;
      else if (sprm === 0xc615 && r.u8(k) === 255) break;
      else size = r.u8(k) + 1;
    }
    if (k + size > end) break;
    fn(sprm, k, size);
    k += size;
  }
}

const toggle = (v: number) => v === 1 || v === 0x81;

function readStyles(table: Reader, fc: number, lcb: number) {
  const styles: { sti: number; name: string }[] = [];
  if (!lcb) return styles;
  try {
    const cbStshi = table.u16(fc);
    const cstd = table.u16(fc + 2);
    const cbBase = table.u16(fc + 4);
    let p = fc + 2 + cbStshi;
    const end = fc + lcb;
    for (let i = 0; i < cstd && p + 2 <= end; i++) {
      const cb = table.u16(p);
      if (cb >= cbBase + 2) {
        const s = p + 2;
        const sti = table.u16(s) & 0x0fff;
        const cch = table.u16(s + cbBase);
        const name = cch > 0 && cch < 256 ? table.utf16(s + cbBase + 2, cch) : "";
        styles[i] = { sti, name };
      }
      p += 2 + cb;
    }
  } catch {
    // 样式表异常时只是识别不到样式标题，不影响正文
  }
  return styles;
}

/** 列表：ilfo → LFO → lsid → LST → 该级别的编号格式（nfc = 23 为项目符号） */
function readLists(table: Reader, fcLst: number, lcbLst: number, fcLfo: number, lcbLfo: number) {
  const bulletByLsid = new Map<number, boolean[]>();
  const lsidByLfo: number[] = [];
  try {
    if (lcbLst > 2) {
      const count = table.u16(fcLst);
      const lstfs: { lsid: number; simple: boolean }[] = [];
      for (let i = 0; i < count; i++) {
        const o = fcLst + 2 + i * 28;
        lstfs.push({ lsid: table.i32(o), simple: !!(table.u8(o + 26) & 1) });
      }
      let p = fcLst + 2 + count * 28;
      for (const l of lstfs) {
        const levels: boolean[] = [];
        for (let lv = 0; lv < (l.simple ? 1 : 9); lv++) {
          const nfc = table.u8(p + 4);
          const cbChpx = table.u8(p + 24);
          const cbPapx = table.u8(p + 25);
          p += 28 + cbPapx + cbChpx;
          const cch = table.u16(p);
          p += 2 + cch * 2;
          levels.push(nfc === 23);
        }
        bulletByLsid.set(l.lsid, levels);
      }
    }
    if (lcbLfo > 4) {
      const lfoMac = table.u32(fcLfo);
      for (let i = 0; i < lfoMac && i < 10000; i++) lsidByLfo.push(table.i32(fcLfo + 4 + i * 16));
    }
  } catch {
    // 列表表异常时按项目符号处理
  }
  return (ilfo: number, ilvl: number): boolean | null => {
    const lsid = lsidByLfo[ilfo - 1];
    if (lsid === undefined) return null;
    const levels = bulletByLsid.get(lsid);
    if (!levels) return null;
    return levels[Math.min(ilvl, levels.length - 1)] ?? null;
  };
}

type Plc = { starts: number[]; pns: number[] };
function readBte(table: Reader, fc: number, lcb: number): Plc {
  const n = lcb >= 4 ? Math.floor((lcb - 4) / 8) : 0;
  const starts: number[] = [];
  const pns: number[] = [];
  for (let i = 0; i <= n; i++) starts.push(table.u32(fc + i * 4));
  for (let i = 0; i < n; i++) pns.push(table.u32(fc + (n + 1) * 4 + i * 4) & 0x3fffff);
  return { starts, pns };
}

type FkpRun<T> = { start: number; end: number; props: T };

function readPapxFkp(wd: Reader, pn: number): FkpRun<ParaProps>[] {
  const off = pn * 512;
  const crun = wd.u8(off + 511);
  const out: FkpRun<ParaProps>[] = [];
  for (let j = 0; j < crun; j++) {
    const start = wd.u32(off + j * 4);
    const end = wd.u32(off + (j + 1) * 4);
    const props: ParaProps = { istd: 0, inTable: false, ttp: false, ilfo: 0, ilvl: 0, outline: null };
    const bOff = wd.u8(off + (crun + 1) * 4 + j * 13);
    if (bOff) {
      const q = off + bOff * 2;
      const cb = wd.u8(q);
      const len = cb ? 2 * cb - 1 : 2 * wd.u8(q + 1);
      const st = cb ? q + 1 : q + 2;
      if (len >= 2) {
        props.istd = wd.u16(st);
        eachSprm(wd, st + 2, st + len, (sprm, op) => {
          if (sprm === 0x2416 || sprm === 0x244b) props.inTable = props.inTable || wd.u8(op) === 1;
          else if (sprm === 0x2417 || sprm === 0x244c) props.ttp = props.ttp || wd.u8(op) === 1;
          else if (sprm === 0x6649) props.inTable = props.inTable || wd.i32(op) > 0;
          else if (sprm === 0x460b) props.ilfo = wd.u16(op);
          else if (sprm === 0x260a) props.ilvl = wd.u8(op);
          else if (sprm === 0x2640) props.outline = wd.u8(op);
        });
      }
    }
    out.push({ start, end, props });
  }
  return out;
}

function readChpxFkp(wd: Reader, pn: number): FkpRun<CharProps>[] {
  const off = pn * 512;
  const crun = wd.u8(off + 511);
  const out: FkpRun<CharProps>[] = [];
  for (let j = 0; j < crun; j++) {
    const start = wd.u32(off + j * 4);
    const end = wd.u32(off + (j + 1) * 4);
    const props: CharProps = { bold: false, italic: false, underline: false, strike: false, hps: null };
    const bOff = wd.u8(off + (crun + 1) * 4 + j);
    if (bOff) {
      const q = off + bOff * 2;
      const cb = wd.u8(q);
      eachSprm(wd, q + 1, q + 1 + cb, (sprm, op) => {
        if (sprm === 0x0835) props.bold = toggle(wd.u8(op));
        else if (sprm === 0x0836) props.italic = toggle(wd.u8(op));
        else if (sprm === 0x0837) props.strike = toggle(wd.u8(op));
        else if (sprm === 0x2a3e) props.underline = wd.u8(op) !== 0;
        else if (sprm === 0x4a43) props.hps = wd.u16(op);
      });
    }
    out.push({ start, end, props });
  }
  return out;
}

/** 按 fc 查找所在的 FKP 区间（FKP 页按需解析并缓存） */
function fkpLookup<T>(plc: Plc, read: (pn: number) => FkpRun<T>[], fallback: T) {
  const cache = new Map<number, FkpRun<T>[]>();
  let last: FkpRun<T> | null = null;
  return (fc: number): T => {
    if (last && fc >= last.start && fc < last.end) return last.props;
    let lo = 0;
    let hi = plc.pns.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fc < plc.starts[mid]) hi = mid - 1;
      else if (fc >= plc.starts[mid + 1]) lo = mid + 1;
      else {
        idx = mid;
        break;
      }
    }
    if (idx < 0) return fallback;
    const pn = plc.pns[idx];
    let runs = cache.get(pn);
    if (!runs) {
      try {
        runs = read(pn);
      } catch {
        runs = [];
      }
      cache.set(pn, runs);
    }
    for (const r of runs) {
      if (fc >= r.start && fc < r.end) {
        last = r;
        return r.props;
      }
    }
    return fallback;
  };
}

const HEADING_NAME = /^(?:heading|标题)\s*([1-9])$/i;

function headingLevel(p: Para, styles: { sti: number; name: string }[], bodyHps: number | null, text: string): 1 | 2 | 3 | null {
  const style = styles[p.props.istd];
  let level: number | null = null;
  if (style && style.sti >= 1 && style.sti <= 9) level = style.sti;
  else if (style && HEADING_NAME.test(style.name.trim())) level = Number(HEADING_NAME.exec(style.name.trim())![1]);
  else if (style && /^title$|^标题$/i.test(style.name.trim())) level = 1;
  else if (p.props.outline !== null && p.props.outline < 9) level = p.props.outline + 1;
  else if (bodyHps) {
    const visible = p.runs.filter((r) => r.text.trim());
    const hps = Math.max(0, ...visible.map((r) => r.hps ?? 0));
    level = sizeHeading(hps / bodyHps, visible.length > 0 && visible.every((r) => r.bold), text.length);
  }
  if (level === null) return null;
  return Math.min(3, Math.max(1, level)) as 1 | 2 | 3;
}

function stripPrefix(runs: DocRun[], re: RegExp): DocRun[] {
  const out = runs.map((r) => ({ ...r }));
  let joined = "";
  for (const r of out) joined += r.text;
  const m = re.exec(joined);
  if (!m) return out;
  let cut = m[0].length;
  for (const r of out) {
    if (!cut) break;
    const take = Math.min(cut, r.text.length);
    r.text = r.text.slice(take);
    cut -= take;
  }
  return out.filter((r) => r.text);
}

function trimRuns(runs: DocRun[]): DocRun[] {
  const out = runs.filter((r) => r.text).map((r) => ({ ...r }));
  while (out.length && !out[0].text.trimStart()) out.shift();
  while (out.length && !out[out.length - 1].text.trimEnd()) out.pop();
  if (out.length) {
    out[0].text = out[0].text.replace(/^[\t ]+/, "");
    out[out.length - 1].text = out[out.length - 1].text.replace(/[\t ]+$/, "");
  }
  return out.filter((r) => r.text);
}

const cleanRun = (r: DocRun & { hps: number | null }): DocRun => {
  const out: DocRun = { text: r.text };
  if (r.bold) out.bold = true;
  if (r.italic) out.italic = true;
  if (r.underline) out.underline = true;
  if (r.strike) out.strike = true;
  if (r.href) out.href = r.href;
  return out;
};

export function parseWordDoc(bytes: Uint8Array): { blocks: DocBlock[]; text: string } {
  let cfb: { FileIndex: { name: string; content?: Uint8Array | number[] }[] };
  try {
    cfb = XLSX.CFB.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { type: "buffer" });
  } catch {
    throw new DocParseError("不是有效的 Word 97-2003 文档（复合文档结构无法读取）");
  }
  const stream = (name: string) => {
    const e = XLSX.CFB.find(cfb, name) as { content?: Uint8Array | number[] } | null;
    return e?.content ? new Reader(e.content instanceof Uint8Array ? e.content : Uint8Array.from(e.content)) : null;
  };
  const wd = stream("WordDocument");
  if (!wd) {
    if (stream("EncryptionInfo") || stream("EncryptedPackage")) throw new DocParseError("文件已加密，无法解析", "encrypted");
    throw new DocParseError("不是有效的 Word 97-2003 文档（缺少 WordDocument 流）");
  }
  if (wd.u16(0) !== 0xa5ec) throw new DocParseError("不是有效的 Word 97-2003 文档（文件标识不符）");
  const nFib = wd.u16(2);
  const flags = wd.u16(0x0a);
  if (flags & 0x0100) throw new DocParseError("文件已加密，无法解析", "encrypted");
  if (nFib < 0xc0) throw new DocParseError("暂不支持 Word 95 及更早版本的文档，请另存为 .docx 后上传", "unsupported");
  const table = stream(flags & 0x0200 ? "1Table" : "0Table");
  if (!table) throw new DocParseError("Word 文档缺少表格流（1Table / 0Table）");

  const csw = wd.u16(0x20);
  const lwOff = 0x22 + csw * 2;
  const cslw = wd.u16(lwOff);
  const rgLw = lwOff + 2;
  if (cslw < 4) throw new DocParseError("Word 文档结构损坏（FIB 长度不足）");
  const ccpText = Math.max(0, wd.i32(rgLw + 3 * 4));
  const cbOff = rgLw + cslw * 4;
  const cbRgFcLcb = wd.u16(cbOff);
  const blob = cbOff + 2;
  const pair = (i: number): [number, number] => (i < cbRgFcLcb ? [wd.u32(blob + i * 8), wd.u32(blob + i * 8 + 4)] : [0, 0]);
  const [fcStshf, lcbStshf] = pair(1);
  const [fcChpx, lcbChpx] = pair(12);
  const [fcPapx, lcbPapx] = pair(13);
  const [fcClx, lcbClx] = pair(33);
  const [fcLst, lcbLst] = pair(73);
  const [fcLfo, lcbLfo] = pair(74);
  if (!lcbClx) throw new DocParseError("Word 文档缺少片段表");

  // 片段表：CP 区间 → 在 WordDocument 流中的位置（8 位压缩字符或 UTF-16）
  type Piece = { cpStart: number; cpEnd: number; compressed: boolean; fc: number };
  let pieces: Piece[] | null = null;
  for (let p = fcClx, end = fcClx + lcbClx; p < end; ) {
    const clxt = table.u8(p);
    if (clxt === 1) p += 3 + table.u16(p + 1);
    else if (clxt === 2) {
      const lcb = table.u32(p + 1);
      const s = p + 5;
      const n = Math.floor((lcb - 4) / 12);
      const cps: number[] = [];
      for (let i = 0; i <= n; i++) cps.push(table.i32(s + i * 4));
      pieces = [];
      for (let i = 0; i < n; i++) {
        const raw = table.u32(s + (n + 1) * 4 + i * 8 + 2);
        pieces.push({ cpStart: cps[i], cpEnd: cps[i + 1], compressed: !!(raw & 0x40000000), fc: raw & 0x3fffffff });
      }
      break;
    } else throw new DocParseError("Word 文档片段表损坏");
  }
  if (!pieces) throw new DocParseError("Word 文档缺少片段表");

  const styles = readStyles(table, fcStshf, lcbStshf);
  const listBullet = readLists(table, fcLst, lcbLst, fcLfo, lcbLfo);
  const papxAt = fkpLookup(readBte(table, fcPapx, lcbPapx), (pn) => readPapxFkp(wd, pn), { istd: 0, inTable: false, ttp: false, ilfo: 0, ilvl: 0, outline: null } as ParaProps);
  const chpxAt = fkpLookup(readBte(table, fcChpx, lcbChpx), (pn) => readChpxFkp(wd, pn), { bold: false, italic: false, underline: false, strike: false, hps: null } as CharProps);

  const paras: Para[] = [];
  let runs: Para["runs"] = [];
  type Field = { phase: "instr" | "result"; instr: string; href?: string };
  const fields: Field[] = [];
  const push = (text: string, cp: CharProps) => {
    const href = [...fields].reverse().find((f) => f.phase === "result" && f.href)?.href;
    const last = runs[runs.length - 1];
    if (last && last.bold === cp.bold && last.italic === cp.italic && last.underline === cp.underline && last.strike === cp.strike && last.hps === cp.hps && last.href === href) {
      last.text += text;
    } else {
      runs.push({ text, bold: cp.bold, italic: cp.italic, underline: cp.underline, strike: cp.strike, hps: cp.hps, href });
    }
  };

  let total = 0;
  for (const pc of pieces) {
    for (let cp = Math.max(0, pc.cpStart); cp < pc.cpEnd && cp < ccpText; cp++) {
      if (++total > MAX_CHARS) throw new DocParseError("Word 文档正文过长");
      let code: number;
      let fc: number;
      if (pc.compressed) {
        fc = pc.fc / 2 + (cp - pc.cpStart);
        const b = wd.u8(fc);
        code = CP1252[b] ?? b;
      } else {
        fc = pc.fc + 2 * (cp - pc.cpStart);
        code = wd.u16(fc);
      }
      if (code === 0x13) {
        fields.push({ phase: "instr", instr: "" });
        continue;
      }
      if (code === 0x14) {
        const f = fields[fields.length - 1];
        if (f) {
          f.phase = "result";
          const m = /HYPERLINK\s+"([^"]+)"/i.exec(f.instr);
          if (m && /^(https?:|mailto:)/i.test(m[1])) f.href = m[1];
        }
        continue;
      }
      if (code === 0x15) {
        fields.pop();
        continue;
      }
      if (fields.some((f) => f.phase === "instr")) {
        const f = fields[fields.length - 1];
        if (f.phase === "instr" && f.instr.length < 2000) f.instr += String.fromCharCode(code);
        continue;
      }
      if (code === 0x0d || code === 0x07) {
        paras.push({ runs, props: papxAt(fc), cell: code === 0x07 });
        runs = [];
        continue;
      }
      let ch: string | null;
      if (code === 0x0b || code === 0x0c) ch = "\n";
      else if (code === 0x09) ch = "\t";
      else if (code === 0x1e) ch = "-";
      else if (code === 0xa0) ch = " ";
      else if (code < 0x20) ch = null;
      else ch = String.fromCharCode(code);
      if (ch !== null) push(ch, chpxAt(fc));
    }
  }
  if (runs.length) paras.push({ runs, props: { istd: 0, inTable: false, ttp: false, ilfo: 0, ilvl: 0, outline: null }, cell: false });

  // 正文字号：按字符数取最常见的字号，用来识别「放大字号」式的标题
  const sizeCount = new Map<number, number>();
  for (const p of paras) for (const r of p.runs) if (r.hps) sizeCount.set(r.hps, (sizeCount.get(r.hps) ?? 0) + r.text.length);
  const bodyHps = dominantSize(sizeCount);

  const blocks: DocBlock[] = [];
  let tableRows: DocRun[][][][] | null = null;
  let row: DocRun[][][] = [];
  let cell: DocRun[][] = [];
  const flushTable = () => {
    if (cell.length) row.push(cell);
    if (row.length) tableRows?.push(row);
    if (tableRows?.length) blocks.push({ type: "table", rows: tableRows });
    tableRows = null;
    row = [];
    cell = [];
  };
  for (const p of paras) {
    if (p.props.inTable || (p.cell && tableRows)) {
      tableRows ??= [];
      if (p.cell && p.props.ttp) {
        if (cell.length) row.push(cell);
        if (row.length) tableRows.push(row);
        row = [];
        cell = [];
        continue;
      }
      const content = trimRuns(p.runs.map(cleanRun));
      if (content.length) cell.push(content);
      if (p.cell) {
        row.push(cell);
        cell = [];
      }
      continue;
    }
    if (tableRows) flushTable();
    const text = p.runs.map((r) => r.text).join("");
    if (!text.trim()) continue;
    const level = headingLevel(p, styles, bodyHps, text.trim());
    const clean = p.runs.map(cleanRun);
    if (level) {
      blocks.push({ type: "heading", level, runs: trimRuns(clean) });
    } else if (p.props.ilfo > 0) {
      const bullet = listBullet(p.props.ilfo, p.props.ilvl);
      blocks.push({ type: "list", ordered: bullet === false, level: Math.min(p.props.ilvl, 8), runs: trimRuns(clean) });
    } else if (BULLET_PREFIX.test(text)) {
      blocks.push({ type: "list", ordered: false, level: 0, runs: trimRuns(stripPrefix(clean, BULLET_PREFIX)) });
    } else if (NUMBER_PREFIX.test(text)) {
      blocks.push({ type: "list", ordered: true, level: 0, runs: trimRuns(stripPrefix(clean, NUMBER_PREFIX)) });
    } else {
      blocks.push({ type: "paragraph", runs: trimRuns(clean) });
    }
  }
  if (tableRows) flushTable();

  return { blocks: blocks.filter((b) => b.type === "table" || b.runs.length), text: blocksToText(blocks) };
}

export function blocksToText(blocks: DocBlock[]): string {
  const line = (runs: DocRun[]) => runs.map((r) => r.text).join("");
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "table") {
      for (const r of b.rows) out.push(r.map((c) => c.map(line).join(" ")).join("\t"));
    } else out.push(line(b.runs));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
