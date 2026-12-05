/**
 * 测试用的真实文件样本构造器（PDF / Word .docx / Word 97-2003 .doc / Excel / PowerPoint / GBK 文本）。
 * 全部按各格式规范在内存里生成，不依赖 Office、LibreOffice 等外部程序；E2E 也复用它生成上传样本。
 */
import { strToU8, zipSync } from "fflate";
import * as XLSX from "xlsx";
import cptable from "xlsx/dist/cpexcel.js";

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 1×1 PNG */
export const TINY_PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

/** GBK（代码页 936）编码 */
export function gbk(text: string): Uint8Array {
  return Uint8Array.from(cptable.utils.encode(936, text) as ArrayLike<number>);
}

export function utf16le(text: string): Uint8Array {
  return Uint8Array.from([0xff, 0xfe, ...Buffer.from(text, "utf16le")]);
}

// ───────────── PDF ─────────────

/**
 * 每页若干行：纯 ASCII 行用 Helvetica，含中文的行用 Adobe 标准中文字体 STSong-Light（UniGB-UCS2-H，非嵌入），
 * 提取中文需要 pdf.js 的 CMap，正好覆盖服务端 cMapUrl 配置。
 */
export function makePdf(pages: string[][]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => objs.push(s);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 1
  add("<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [3 0 R] >>"); // 2
  add("<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 4 0 R /DW 1000 >>"); // 3
  add("<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>"); // 4
  add(""); // 5 = Pages（最后填）
  const kids: number[] = [];
  for (const lines of pages) {
    const ops = lines
      .map((l, i) => {
        const move = i === 0 ? "72 720 Td" : "0 -28 Td";
        if (/^[\x20-\x7e]*$/.test(l)) return `/F1 16 Tf ${move} (${l.replace(/[\\()]/g, (c) => `\\${c}`)}) Tj`;
        const hex = [...l].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("");
        return `/F2 16 Tf ${move} <${hex}> Tj`;
      })
      .join(" ");
    const stream = `BT ${ops} ET`;
    add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    const contentId = objs.length;
    add(`<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 1 0 R /F2 2 0 R >> >> /Contents ${contentId} 0 R >>`);
    kids.push(objs.length);
  }
  objs[4] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  add("<< /Type /Catalog /Pages 5 0 R >>");
  const root = objs.length;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(out, "latin1"));
}

// ───────────── Word（.docx） ─────────────

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

const wRun = (text: string, rPr = "") => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
const wPara = (inner: string, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
const wImage = (rid: string) =>
  `<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="图片 1" descr="示意图"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

export function makeDocx(opts: { title?: string; keyword?: string; withImage?: boolean } = {}): Uint8Array {
  const title = opts.title ?? "年度合作方案";
  const kw = opts.keyword ?? "DOCXKEYWORD";
  const body = [
    wPara(wRun(title), '<w:pStyle w:val="Heading1"/>'),
    wPara(`${wRun("本方案面向重点客户，")}${wRun("合同条款", "<w:b/>")}${wRun(`需要法务审核，关键词 ${kw}。`)}<w:hyperlink r:id="rIdLink">${wRun("参考链接", '<w:rStyle w:val="Hyperlink"/>')}</w:hyperlink>`),
    wPara(wRun("一、项目范围"), '<w:pStyle w:val="Heading2"/>'),
    wPara(wRun("交付周报与会议纪要"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
    wPara(wRun("子项：每周五同步"), '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr>'),
    wPara(wRun("第一步：签署合同"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'),
    wPara(wRun("第二步：项目启动"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'),
    `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>` +
      `<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>${wPara(wRun("阶段"))}</w:tc><w:tc>${wPara(wRun("负责人"))}</w:tc></w:tr>` +
      `<w:tr><w:tc>${wPara(wRun("启动"))}</w:tc><w:tc>${wPara(wRun("张三"))}</w:tc></w:tr>` +
      `<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${wPara(wRun("合并单元格说明"))}</w:tc></w:tr></w:tbl>`,
    ...(opts.withImage === false ? [] : [wPara(wImage("rIdImg"))]),
    wPara(wRun("结尾段落：感谢阅读。")),
  ].join("");
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    "word/_rels/document.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdNum" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/plan" TargetMode="External"/><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>`,
    ),
    "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`),
    "word/styles.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W_NS}><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style></w:styles>`,
    ),
    "word/numbering.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W_NS}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
    ),
    "word/media/image1.png": TINY_PNG,
  };
  return zipSync(files);
}

// ───────────── Word 97-2003（.doc，OLE2 复合文档） ─────────────

export type DocPara = {
  text: string;
  /** 0 = Normal，1 = heading 1，2 = heading 2 */
  istd?: number;
  /** 列表：ilfo = 1 指向唯一的编号列表 */
  list?: boolean;
  cell?: boolean;
  rowEnd?: boolean;
  /** 粗体的片段（必须是 text 的子串） */
  bold?: string;
};

const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const utf16 = (s: string) => [...Buffer.from(s, "utf16le")];

/**
 * 按 [MS-DOC] 构造最小可用的 Word 97 文档：FIB + UTF-16 正文 + 片段表（CLX）+ 样式表（STSH）+
 * 段落 / 字符属性 FKP（PAPX / CHPX）+ 编号列表（PlfLst / PlfLfo），用 SheetJS CFB 写成复合文档。
 */
export function makeDoc(paras: DocPara[]): Uint8Array {
  const TEXT_FC = 0x400;
  let text = "";
  const paraRanges: { start: number; end: number; p: DocPara }[] = [];
  for (const p of paras) {
    const start = text.length;
    text += p.text + (p.cell || p.rowEnd ? "\x07" : "\r");
    paraRanges.push({ start, end: text.length, p });
  }
  const textBytes = utf16(text);
  const fcOf = (cp: number) => TEXT_FC + cp * 2;

  // PAPX FKP
  const papx = new Array(512).fill(0);
  const crunP = paraRanges.length;
  paraRanges.forEach((r, i) => {
    papx.splice(i * 4, 4, ...u32(fcOf(r.start)));
  });
  papx.splice(crunP * 4, 4, ...u32(fcOf(text.length)));
  let off = (crunP + 1) * 4 + crunP * 13;
  if (off % 2) off += 1;
  paraRanges.forEach(({ p }, i) => {
    const sprms: number[] = [];
    if (p.cell || p.rowEnd) sprms.push(...u16(0x2416), 1);
    if (p.rowEnd) sprms.push(...u16(0x2417), 1);
    if (p.list) sprms.push(...u16(0x460b), ...u16(1), ...u16(0x260a), 0);
    const grp = [...u16(p.istd ?? 0), ...sprms];
    const rec = grp.length % 2 ? [(grp.length + 1) / 2, ...grp] : [0, grp.length / 2, ...grp];
    papx.splice(off, rec.length, ...rec);
    papx[(crunP + 1) * 4 + i * 13] = off / 2;
    off += rec.length + (rec.length % 2);
  });
  papx[511] = crunP;

  // CHPX FKP：每段一个默认 run，粗体片段单独一个 run（sprmCFBold）
  const runs: { start: number; end: number; bold: boolean }[] = [];
  for (const { start, end, p } of paraRanges) {
    const i = p.bold ? p.text.indexOf(p.bold) : -1;
    if (i < 0) runs.push({ start, end, bold: false });
    else {
      if (i > 0) runs.push({ start, end: start + i, bold: false });
      runs.push({ start: start + i, end: start + i + p.bold!.length, bold: true });
      runs.push({ start: start + i + p.bold!.length, end, bold: false });
    }
  }
  const chpx = new Array(512).fill(0);
  runs.forEach((r, i) => chpx.splice(i * 4, 4, ...u32(fcOf(r.start))));
  chpx.splice(runs.length * 4, 4, ...u32(fcOf(text.length)));
  let coff = (runs.length + 1) * 4 + runs.length;
  if (coff % 2) coff += 1;
  const boldRec = [3, ...u16(0x0835), 1];
  const boldAt = coff;
  chpx.splice(boldAt, boldRec.length, ...boldRec);
  runs.forEach((r, i) => (chpx[(runs.length + 1) * 4 + i] = r.bold ? boldAt / 2 : 0));
  chpx[511] = runs.length;

  const textEnd = TEXT_FC + textBytes.length;
  const papxPn = Math.ceil(textEnd / 512);
  const chpxPn = papxPn + 1;

  // 1Table：STSH、CLX、PlcBtePapx、PlcBteChpx、PlfLst、PlfLfo
  const table: number[] = [];
  const at = () => table.length;
  const style = (sti: number, name: string) => {
    const std = [...u16(sti), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u16(name.length), ...utf16(name), 0, 0];
    return [...u16(std.length), ...std];
  };
  const fcStshf = at();
  table.push(...u16(18), ...u16(3), ...u16(10), ...new Array(14).fill(0), ...style(0, "Normal"), ...style(1, "heading 1"), ...style(2, "heading 2"));
  const lcbStshf = at() - fcStshf;
  const fcClx = at();
  table.push(2, ...u32(16), ...u32(0), ...u32(text.length), ...u16(0), ...u32(TEXT_FC), ...u16(0));
  const lcbClx = at() - fcClx;
  const fcPapx = at();
  table.push(...u32(fcOf(0)), ...u32(fcOf(text.length)), ...u32(papxPn));
  const lcbPapx = at() - fcPapx;
  const fcChpx = at();
  table.push(...u32(fcOf(0)), ...u32(fcOf(text.length)), ...u32(chpxPn));
  const lcbChpx = at() - fcChpx;
  const LSID = 0x1234abcd;
  const fcLst = at();
  table.push(...u16(1), ...u32(LSID), ...u32(0), ...new Array(18).fill(0xff), 1, 0);
  table.push(...u32(1), 0 /* nfc = decimal */, 0, ...new Array(9).fill(0), 0, ...u32(0), ...u32(0), 0, 0, 0, 0, ...u16(2), ...utf16("\x00."));
  const lcbLst = at() - fcLst;
  const fcLfo = at();
  table.push(...u32(1), ...u32(LSID), ...u32(0), ...u32(0), 0, 0, 0, 0, ...u32(0xffffffff));
  const lcbLfo = at() - fcLfo;

  // WordDocument：FIB（Word 97：csw = 14、cslw = 22、cbRgFcLcb = 93）
  const fib = new Array(0x9a + 93 * 8 + 2).fill(0);
  fib.splice(0, 4, ...u16(0xa5ec), ...u16(0x00c1));
  fib.splice(0x0a, 2, ...u16(0x0200 | 0x1000));
  fib.splice(0x20, 2, ...u16(14));
  fib.splice(0x3e, 2, ...u16(22));
  fib.splice(0x40, 4, ...u32(textEnd));
  fib.splice(0x40 + 12, 4, ...u32(text.length));
  fib.splice(0x98, 2, ...u16(93));
  const setPair = (i: number, fc: number, lcb: number) => fib.splice(0x9a + i * 8, 8, ...u32(fc), ...u32(lcb));
  setPair(1, fcStshf, lcbStshf);
  setPair(12, fcChpx, lcbChpx);
  setPair(13, fcPapx, lcbPapx);
  setPair(33, fcClx, lcbClx);
  setPair(73, fcLst, lcbLst);
  setPair(74, fcLfo, lcbLfo);

  const wd = new Array((chpxPn + 1) * 512).fill(0);
  wd.splice(0, fib.length, ...fib);
  wd.splice(TEXT_FC, textBytes.length, ...textBytes);
  wd.splice(papxPn * 512, 512, ...papx);
  wd.splice(chpxPn * 512, 512, ...chpx);

  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, "WordDocument", Buffer.from(wd));
  XLSX.CFB.utils.cfb_add(cfb, "1Table", Buffer.from(table));
  return Uint8Array.from(XLSX.CFB.write(cfb, { type: "array" }) as ArrayLike<number>);
}

// ───────────── Excel ─────────────

export function makeXlsx(opts: { keyword?: string; rows?: number } = {}): Uint8Array {
  const kw = opts.keyword ?? "XLSXKEYWORD";
  const wb = XLSX.utils.book_new();
  const notes = XLSX.utils.aoa_to_sheet([["说明"], [`这是说明工作表，关键词 ${kw}-NOTES`]]);
  const statuses = ["进行中", "已完成", "待开始"];
  const rows: unknown[][] = [["客户名称", "合同金额", "签约日期", "已回款", "状态", "官网", "备注"]];
  const n = opts.rows ?? 8;
  for (let i = 1; i <= n; i++) {
    rows.push([`客户${i}号`, 1000 * i + 0.5, new Date(Date.UTC(2026, 0, i)), i % 2 === 0, statuses[i % 3], `https://c${i}.example.com`, i === 1 ? `重点客户 ${kw}` : `备注 ${i}`]);
  }
  const data = XLSX.utils.aoa_to_sheet(rows, { cellDates: false });
  XLSX.utils.book_append_sheet(wb, notes, "说明");
  XLSX.utils.book_append_sheet(wb, data, "客户合同");
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

// ───────────── PowerPoint ─────────────

const P_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = (items: [string, string, string][]) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join("")}</Relationships>`;
const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const shape = (id: number, name: string, y: number, h: number, paras: string[], size: number) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="${y}"/><a:ext cx="8229600" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paras.map((t) => `<a:p><a:r><a:rPr lang="zh-CN" sz="${size}"/><a:t>${xmlEsc(t)}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp>`;

const THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

export function makePptx(slides: { title: string; body: string[]; notes?: string }[]): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  const put = (name: string, xml: string) => (files[name] = strToU8(xml));
  const ct = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
  ];
  slides.forEach((s, i) => {
    const n = i + 1;
    ct.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    put(`ppt/slides/slide${n}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${P_NS}><p:cSld><p:spTree>${GRP}${shape(2, "标题", 457200, 1143000, [s.title], 3600)}${shape(3, "正文", 1828800, 4114800, s.body, 2400)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    const rels: [string, string, string][] = [["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]];
    if (s.notes) {
      rels.push(["rId2", "notesSlide", `../notesSlides/notesSlide${n}.xml`]);
      ct.push(`<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      put(
        `ppt/notesSlides/notesSlide${n}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes ${P_NS}><p:cSld><p:spTree>${GRP}<p:sp><p:nvSpPr><p:cNvPr id="2" name="幻灯片图像"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="备注"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>${xmlEsc(s.notes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      );
      put(`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`, REL([["rId1", "slide", `../slides/slide${n}.xml`]]));
    }
    put(`ppt/slides/_rels/slide${n}.xml.rels`, REL(rels));
  });
  put(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${ct.join("")}</Types>`,
  );
  put("_rels/.rels", REL([["rId1", "officeDocument", "ppt/presentation.xml"]]));
  put(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${P_NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join("")}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  );
  put(
    "ppt/_rels/presentation.xml.rels",
    REL([["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ...slides.map((_, i): [string, string, string] => [`rId${i + 2}`, "slide", `slides/slide${i + 1}.xml`]), ["rIdTheme", "theme", "theme/theme1.xml"]]),
  );
  put(
    "ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster ${P_NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GRP}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
  );
  put("ppt/slideMasters/_rels/slideMaster1.xml.rels", REL([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]]));
  put("ppt/slideLayouts/slideLayout1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout ${P_NS} type="blank"><p:cSld name="空白"><p:spTree>${GRP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
  put("ppt/slideLayouts/_rels/slideLayout1.xml.rels", REL([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]));
  put("ppt/theme/theme1.xml", THEME);
  return zipSync(files);
}
