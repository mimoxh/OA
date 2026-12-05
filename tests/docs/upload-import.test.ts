import "./setup-db";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { unzipSync } from "fflate";
import { db } from "@/lib/db";
import { loadDocUser, visibleSpaceWhere, type DocUser } from "@/lib/docs/access";
import { attachmentPath } from "@/lib/docs/attachments";
import { extractText, parseContent, type JSONNode } from "@/lib/docs/content";
import { buildDocsZip } from "@/lib/docs/export-zip";
import { parseWordDoc } from "@/lib/docs/extract-doc";
import { extractFileText } from "@/lib/docs/extract-text";
import { convertToDatabase, convertToPage, listSheets } from "@/lib/docs/upload-convert";
import {
  canInlineFile,
  checkUpload,
  parseFileMeta,
  responseMediaType,
  sanitizeUploadName,
  SHEET_IMPORT_MAX_ROWS,
  UPLOAD_MAX_BYTES,
  uploadFormatOf,
  type FileDocMeta,
} from "@/lib/docs/upload-formats";
import { cleanupDocFiles, docFilePath, docFilesDir, fileKeysOfDocs } from "@/lib/docs/upload-storage";
import {
  convertFileDocument,
  docFileResponse,
  fileDocPageData,
  fileDocSheets,
  listFileVersions,
  restoreFileVersion,
  uploadDocument,
  UploadError,
  uploadFileVersion,
} from "@/lib/docs/upload";
import { searchDocsHybrid } from "@/lib/ai/doc-semantic-search";
import { createProvider, createProviderSchema } from "@/lib/ai/admin";
import { syncProviderCapabilityModels } from "@/lib/ai/model-registry";
import { executeToolCall, loadToolContext } from "@/lib/ai/tools";
import { loadAiViewer } from "@/lib/ai/visibility";
import { startMockModelServer, type MockServer } from "../ai/mock-model-server";
import { gbk, makeDoc, makeDocx, makePdf, makePptx, makeXlsx, TINY_PNG, utf16le } from "./fixtures";

const ids: Record<string, string> = {};
const users: Record<string, DocUser> = {};
const spaces: Record<string, string> = {};
let rt: Server;
let mock: MockServer;

const enc = (s: string) => new TextEncoder().encode(s);
/** 只比较字节（SheetJS 解析时会给传入的数组挂上辅助属性） */
const sameBytes = (a: Uint8Array | ArrayBuffer, b: Uint8Array) => Buffer.from(a instanceof ArrayBuffer ? new Uint8Array(a) : a).equals(Buffer.from(b));
const fmt = (name: string) => uploadFormatOf(name)!;
const PDF = makePdf([["Quarterly report PDFUNIQUE7788", "中文合同客户回款"], ["Second page appendix"]]);
const DOCX = makeDocx({ keyword: "DOCXUNIQUE5566" });
const DOC = makeDoc([
  { text: "旧版合同标题", istd: 1 },
  { text: "第一段正文 DOCUNIQUE3344 包含粗体文字", bold: "粗体文字" },
  { text: "第二节", istd: 2 },
  { text: "编号项一", list: true },
  { text: "编号项二", list: true },
  { text: "单元格甲", cell: true },
  { text: "单元格乙", cell: true },
  { text: "", rowEnd: true },
  { text: "结尾段落" },
]);
const XLSX_FILE = makeXlsx({ keyword: "XLSXUNIQUE1122" });
const PPTX = makePptx([
  { title: "季度复盘", body: ["要点一 PPTUNIQUE9900", "要点二：客户增长"], notes: "演讲备注 NOTESUNIQUE" },
  { title: "下季度计划", body: ["继续推进项目"] },
]);
const MD_UTF8 = enc("# 产品说明书\n\n正文 **重点** 关键词 MDUNIQUE2211 [官网](https://example.com) [坏链接](javascript:alert(1))\n\n<script>alert(1)</script>\n\n- [ ] 待办\n- [x] 已办\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n```js\nconsole.log(1)\n```\n\n> 引用文字\n\n1. 第一\n2. 第二\n");
const MD_GBK = gbk("# 中文标题\n\n这是 GBK 编码的 Markdown，关键词 GBKUNIQUE6677。\n\n- 列表项\n");
const CSV_GBK = gbk("姓名,年龄,入职日期,部门\n张三,28,2024-03-01,研发\n李四,32,2023-07-15,销售\n王五,25,2025-01-10,研发\n赵六,41,2020-11-30,研发\n钱七,36,2022-05-20,销售\n");

before(async () => {
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  mock = await startMockModelServer();

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const editor = await role("editor", ["docs:view", "docs:edit", "docs:trash_empty", "ai:use"]);
  const reader = await role("reader", ["docs:view", "ai:use"]);
  const user = async (key: string, roleId: string) => {
    const u = await db.user.create({ data: { email: `${key}@upload.test`, name: key, passwordHash: "x", roleId } });
    await db.userRole.create({ data: { userId: u.id, roleId } });
    ids[key] = u.id;
    users[key] = (await loadDocUser(u.id))!;
  };
  await user("admin", adminRole.id);
  await user("alice", editor.id);
  await user("bob", editor.id);
  await user("carol", reader.id);

  spaces.alice = (await db.space.create({ data: { name: "Alice 的个人空间", createdById: ids.alice, ownerId: ids.alice, visibility: "PRIVATE" } })).id;
  spaces.team = (
    await db.space.create({
      data: {
        name: "项目组",
        createdById: ids.alice,
        visibility: "PRIVATE",
        members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.carol, role: "viewer" }] },
      },
    })
  ).id;
});

after(async () => {
  await db.$disconnect();
  await mock.close();
  await new Promise<void>((r) => rt.close(() => r()));
  rmSync(process.env.ATTACHMENT_DIR!, { recursive: true, force: true });
});

async function upload(key: string, fileName: string, bytes: Uint8Array, mode: "import" | "file", extra: { spaceId?: string; parentId?: string | null; sheet?: string } = {}) {
  return uploadDocument(users[key], { spaceId: extra.spaceId ?? spaces.alice, parentId: extra.parentId ?? null, fileName, bytes, mode, sheet: extra.sheet });
}

async function expectUploadError(p: Promise<unknown>, status: number, re?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof UploadError, String(e));
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
}

const fileGet = (key: string, docId: string, opts: { range?: string; version?: string; download?: boolean; etag?: string } = {}) =>
  docFileResponse(users[key], docId, { range: opts.range ?? null, versionId: opts.version ?? null, download: opts.download, ifNoneMatch: opts.etag ?? null });

const metaOf = async (id: string): Promise<FileDocMeta> => parseFileMeta((await db.document.findUniqueOrThrow({ where: { id } })).content)!;

function findNodes(json: JSONNode, type: string, out: JSONNode[] = []) {
  if (json.type === type) out.push(json);
  json.content?.forEach((c) => findNodes(c, type, out));
  return out;
}

describe("格式白名单与上传校验", () => {
  it("识别格式族、可转换目标与默认上传方式", () => {
    const cases: [string, string, string | null, string][] = [
      ["报告.pdf", "pdf", null, "file"],
      ["方案.docx", "word", "page", "import"],
      ["旧版.doc", "doc", "page", "import"],
      ["数据.xlsx", "sheet", "database", "file"],
      ["宏.xlsm", "sheet", "database", "file"],
      ["旧表.xls", "sheet", "database", "file"],
      ["开放.ods", "sheet", "database", "file"],
      ["名单.csv", "csv", "database", "import"],
      ["名单.tsv", "csv", "database", "import"],
      ["汇报.pptx", "slides", null, "file"],
      ["放映.ppsx", "slides", null, "file"],
      ["说明.md", "markdown", "page", "import"],
      ["说明.markdown", "markdown", "page", "import"],
      ["记录.txt", "text", "page", "import"],
      ["配置.yaml", "text", null, "file"],
      ["配置.yml", "text", null, "file"],
      ["数据.json", "text", null, "file"],
      ["数据.xml", "text", null, "file"],
      ["运行.log", "text", null, "file"],
      ["main.ts", "text", null, "file"],
      ["图.png", "image", null, "file"],
      ["包.zip", "zip", null, "file"],
    ];
    for (const [name, family, convert, mode] of cases) {
      const f = uploadFormatOf(name);
      assert.ok(f, name);
      assert.equal(f.family, family, name);
      assert.equal(f.convert, convert, name);
      assert.equal(f.defaultMode, mode, name);
    }
    for (const bad of ["病毒.exe", "旧幻灯片.ppt", "压缩.rar", "无扩展名"]) assert.equal(uploadFormatOf(bad), null, bad);
  });

  it("魔数与扩展名必须一致：拒绝空文件、超大文件、伪装文件与二进制文本", () => {
    assert.equal(checkUpload("a.pdf", PDF).ok, true);
    assert.equal(checkUpload("a.docx", DOCX).ok, true);
    assert.equal(checkUpload("a.doc", DOC).ok, true);
    assert.equal(checkUpload("a.xlsx", XLSX_FILE).ok, true);
    assert.equal(checkUpload("a.pptx", PPTX).ok, true);
    assert.equal(checkUpload("a.csv", CSV_GBK).ok, true);
    const empty = checkUpload("a.pdf", new Uint8Array());
    assert.ok(!empty.ok && empty.status === 400);
    const big = checkUpload("a.txt", new Uint8Array(UPLOAD_MAX_BYTES + 1));
    assert.ok(!big.ok && big.status === 413);
    const fake = checkUpload("假的.pdf", DOCX);
    assert.ok(!fake.ok && fake.status === 415, "zip 内容伪装成 PDF");
    const fakeDoc = checkUpload("假的.doc", PDF);
    assert.ok(!fakeDoc.ok && fakeDoc.status === 415);
    const binText = checkUpload("x.txt", Uint8Array.from([0x41, 0, 0x42, 0, 0, 1, 2]));
    assert.ok(!binText.ok && binText.status === 415, "含 NUL 的二进制不能当文本上传");
    const exe = checkUpload("setup.exe", enc("MZ"));
    assert.ok(!exe.ok && exe.status === 415);
    const utf16 = checkUpload("u16.txt", utf16le("UTF-16 文本"));
    assert.ok(utf16.ok && utf16.mediaType.includes("utf-16le"));
    const gb = checkUpload("gb.md", MD_GBK);
    assert.ok(gb.ok && gb.mediaType === "text/markdown; charset=gb18030");
  });

  it("文件名去掉路径与控制字符；存储键只能是 UUID（防路径穿越）", () => {
    assert.equal(sanitizeUploadName("../../etc/passwd.md"), "passwd.md");
    assert.equal(sanitizeUploadName("..\\..\\win\\a.txt"), "a.txt");
    assert.equal(sanitizeUploadName("bad\u0000name\u001f.pdf"), "badname.pdf");
    assert.equal(sanitizeUploadName(".hidden.txt"), "hidden.txt");
    assert.throws(() => docFilePath("../../etc/passwd"));
    assert.throws(() => docFilePath("abc"));
    assert.ok(docFilePath("123e4567-e89b-42d3-a456-426614174000").startsWith(docFilesDir()));
    assert.equal(parseFileMeta(JSON.stringify({ type: "oa-file", key: "../x", fileName: "a.pdf", size: 1, mediaType: "application/pdf" })), null);
  });

  it("响应类型：HTML / SVG 绝不内联执行，只有 PDF、图片与音视频允许内联", () => {
    assert.equal(responseMediaType("text/plain; charset=utf-8"), "text/plain; charset=utf-8");
    assert.equal(responseMediaType("text/html; charset=gb18030"), "text/plain; charset=gb18030");
    assert.equal(responseMediaType("image/svg+xml"), "application/octet-stream");
    assert.equal(canInlineFile("image/svg+xml"), false);
    assert.equal(canInlineFile("text/plain"), false);
    assert.equal(canInlineFile("application/pdf"), true);
    assert.equal(canInlineFile("image/png"), true);
  });
});

describe("全文提取（纯 JS）", () => {
  it("PDF（含中文 CMap 字体）、Word、旧版 .doc、Excel、PPT（含备注）、GBK / UTF-16 文本", async () => {
    const pdf = await extractFileText(PDF, fmt("a.pdf"));
    assert.equal(pdf.status, "ok");
    assert.match(pdf.text, /PDFUNIQUE7788/);
    assert.match(pdf.text, /中文合同客户回款/);
    assert.match(pdf.text, /Second page appendix/);
    const docx = await extractFileText(DOCX, fmt("a.docx"));
    assert.match(docx.text, /DOCXUNIQUE5566/);
    assert.match(docx.text, /负责人/, "表格文字");
    const doc = await extractFileText(DOC, fmt("a.doc"));
    assert.match(doc.text, /DOCUNIQUE3344/);
    assert.match(doc.text, /单元格甲\t单元格乙/);
    const xlsx = await extractFileText(XLSX_FILE, fmt("a.xlsx"));
    assert.match(xlsx.text, /工作表：客户合同/);
    assert.match(xlsx.text, /客户名称\t合同金额/);
    assert.match(xlsx.text, /XLSXUNIQUE1122-NOTES/, "所有工作表都提取");
    const pptx = await extractFileText(PPTX, fmt("a.pptx"));
    assert.match(pptx.text, /第 1 页\n季度复盘\n要点一 PPTUNIQUE9900/);
    assert.match(pptx.text, /备注：演讲备注 NOTESUNIQUE/);
    assert.match(pptx.text, /第 2 页\n下季度计划/);
    assert.match((await extractFileText(CSV_GBK, fmt("a.csv"))).text, /张三\t28/);
    assert.match((await extractFileText(MD_GBK, fmt("a.md"))).text, /GBKUNIQUE6677/);
    assert.match((await extractFileText(utf16le("UTF16UNIQUE 你好"), fmt("a.txt"))).text, /UTF16UNIQUE 你好/);
  });

  it("真实 Word 97-2003 文件（macOS 文本引擎导出，放大字号式标题）也能解析", () => {
    const bytes = new Uint8Array(readFileSync(path.join(__dirname, "fixtures/textutil-sample.doc")));
    const r = parseWordDoc(bytes);
    assert.deepEqual(r.blocks.filter((b) => b.type === "heading").map((b) => b.type === "heading" && [b.level, b.runs.map((x) => x.text).join("")]), [
      [1, "旧版文档标题 Alpha"],
      [2, "第二节"],
    ]);
    assert.match(r.text, /ZEBRADOC/);
    assert.ok(r.blocks.some((b) => b.type === "table"));
    assert.ok(r.blocks.some((b) => b.type === "list" && !b.ordered));
  });

  it("损坏、加密或扫描件不抛错：只标记状态", async () => {
    const broken = await extractFileText(enc("%PDF-1.4\n garbage without xref"), fmt("a.pdf"));
    assert.ok(broken.status === "failed" || broken.status === "empty", broken.status);
    const encrypted = await extractFileText(DOC, fmt("a.docx"), { encrypted: true });
    assert.equal(encrypted.status, "encrypted");
    const brokenDoc = await extractFileText(enc("not a doc"), fmt("a.doc"));
    assert.equal(brokenDoc.status, "failed");
    const scanned = await extractFileText(makePdf([[""]]), fmt("a.pdf"));
    assert.equal(scanned.status, "empty");
  });
});

describe("转换为在线文档 / 多维表格（纯转换）", () => {
  it("Markdown：保留标题、任务列表、表格、代码块、引用、链接；危险链接与脚本被过滤", async () => {
    const r = await convertToPage(MD_UTF8, fmt("a.md"), "说明.md");
    assert.equal(r.title, "产品说明书", "首个 H1 作为标题");
    const types = new Set<string>();
    const walk = (n: JSONNode) => (types.add(n.type ?? ""), n.content?.forEach(walk));
    walk(r.json);
    for (const t of ["taskList", "table", "codeBlock", "blockquote", "orderedList"]) assert.ok(types.has(t), t);
    const s = JSON.stringify(r.json);
    assert.ok(!s.includes("javascript:"), "javascript: 链接被丢弃");
    assert.ok(s.includes("https://example.com"));
    assert.ok(!findNodes(r.json, "text").some((n) => n.marks?.some((m) => m.type === "link" && String(m.attrs?.href).startsWith("javascript"))));
    assert.ok(r.warnings.some((w) => w.includes("javascript")));
    const gb = await convertToPage(MD_GBK, fmt("a.md"), "gb.md");
    assert.equal(gb.title, "中文标题");
    assert.match(extractText(gb.json), /GBKUNIQUE6677/, "GBK 自动识别，无乱码");
  });

  it("Word（.docx）：标题样式、嵌套列表、编号列表、表格（合并列）、超链接与图片", async () => {
    const images: string[] = [];
    const r = await convertToPage(DOCX, fmt("a.docx"), "方案.docx", { onImage: async (img) => (images.push(img.fileName), "/api/docs/attachments/00000000-0000-4000-8000-000000000000") });
    assert.equal(r.title, "方案");
    const headings = findNodes(r.json, "heading").map((h) => [h.attrs?.level, extractText({ type: "doc", content: [h] })]);
    assert.deepEqual(headings, [
      [1, "年度合作方案"],
      [2, "一、项目范围"],
    ]);
    const bullet = findNodes(r.json, "bulletList");
    assert.equal(bullet.length, 2, "二级项目符号嵌套在一级列表项里");
    assert.equal(findNodes(r.json, "orderedList")[0].content?.length, 2);
    const table = findNodes(r.json, "table")[0];
    assert.equal(table.content?.length, 3);
    assert.equal(table.content![0].content![0].type, "tableHeader");
    assert.equal(table.content![2].content![0].attrs?.colspan, 2);
    assert.ok(findNodes(r.json, "text").some((n) => n.marks?.some((m) => m.type === "link" && m.attrs?.href === "https://example.com/plan")));
    assert.ok(findNodes(r.json, "text").some((n) => n.text === "合同条款" && n.marks?.some((m) => m.type === "bold")));
    assert.deepEqual(images, ["image1.png"]);
    assert.equal(findNodes(r.json, "image").length, 1);
  });

  it("旧版 Word（.doc）：样式标题、编号列表、粗体与表格", async () => {
    const r = await convertToPage(DOC, fmt("a.doc"), "旧版.doc");
    assert.deepEqual(findNodes(r.json, "heading").map((h) => h.attrs?.level), [1, 2]);
    assert.equal(findNodes(r.json, "orderedList").length, 1, "LST 编号格式为十进制 → 有序列表");
    assert.equal(findNodes(r.json, "listItem").length, 2);
    assert.ok(findNodes(r.json, "text").some((n) => n.text === "粗体文字" && n.marks?.some((m) => m.type === "bold")));
    const cells = findNodes(r.json, "tableCell").map((c) => extractText({ type: "doc", content: c.content }));
    assert.deepEqual(cells, ["单元格甲", "单元格乙"]);
  });

  it("Excel → 多维表格：首行为字段、推断列类型、默认首个有数据的工作表、可指定工作表", async () => {
    const sheets = await listSheets(XLSX_FILE, "xlsx");
    assert.deepEqual(sheets.map((s) => s.name), ["说明", "客户合同"]);
    const r = await convertToDatabase(XLSX_FILE, fmt("a.xlsx"), "合同台账.xlsx", { sheet: "客户合同" });
    assert.equal(r.title, "合同台账 - 客户合同");
    assert.deepEqual(r.properties.map((p) => [p.name, p.type]), [
      ["客户名称", "title"],
      ["合同金额", "number"],
      ["签约日期", "date"],
      ["已回款", "checkbox"],
      ["状态", "select"],
      ["官网", "url"],
      ["备注", "text"],
    ]);
    assert.equal(r.rows.length, 8);
    const [, amount, date, paid, status] = r.properties;
    assert.equal(r.rows[0].title, "客户1号");
    assert.equal(r.rows[0].properties[amount.id], 1000.5);
    assert.equal(r.rows[0].properties[date.id], "2026-01-01");
    assert.equal(r.rows[1].properties[paid.id], true);
    assert.ok(status.options?.some((o) => o.id === r.rows[0].properties[status.id]));
    const first = await convertToDatabase(XLSX_FILE, fmt("a.xlsx"), "合同台账.xlsx");
    assert.equal(first.sheet, "说明", "默认首个有数据的工作表");
    await assert.rejects(convertToDatabase(XLSX_FILE, fmt("a.xlsx"), "x.xlsx", { sheet: "不存在" }), /不存在/);
  });

  it("CSV（GBK）→ 多维表格；超过 2000 行只导入前 2000 行并提示", async () => {
    const r = await convertToDatabase(CSV_GBK, fmt("a.csv"), "员工.csv");
    assert.deepEqual(r.properties.map((p) => [p.name, p.type]), [
      ["姓名", "title"],
      ["年龄", "number"],
      ["入职日期", "date"],
      ["部门", "select"],
    ]);
    assert.equal(r.rows[0].title, "张三");
    const big = enc(["编号,数值", ...Array.from({ length: SHEET_IMPORT_MAX_ROWS + 300 }, (_, i) => `R${i},${i}`)].join("\n"));
    const b = await convertToDatabase(big, fmt("a.csv"), "大表.csv");
    assert.equal(b.rows.length, SHEET_IMPORT_MAX_ROWS);
    assert.ok(b.warnings.some((w) => w.includes(`最多导入 ${SHEET_IMPORT_MAX_ROWS} 行`)), b.warnings.join());
  });
});

describe("上传入库、权限与文件流", () => {
  const docs: Record<string, string> = {};

  it("保留原文件：PDF / DOCX / DOC / XLSX / PPTX / MD 入库为 kind = file 并提取全文，原文件落在 docs-files/", async () => {
    const samples: [string, string, Uint8Array, RegExp][] = [
      ["pdf", "季度报告.pdf", PDF, /PDFUNIQUE7788/],
      ["docx", "合作方案.docx", DOCX, /DOCXUNIQUE5566/],
      ["doc", "旧版合同.doc", DOC, /DOCUNIQUE3344/],
      ["xlsx", "合同台账.xlsx", XLSX_FILE, /XLSXUNIQUE1122/],
      ["pptx", "季度复盘.pptx", PPTX, /PPTUNIQUE9900/],
      ["md", "产品说明.md", MD_UTF8, /MDUNIQUE2211/],
    ];
    for (const [key, name, bytes, re] of samples) {
      const r = await upload("alice", name, bytes, "file");
      assert.equal(r.kind, "file");
      assert.equal(r.textStatus, "ok", name);
      docs[key] = r.id;
      const row = await db.document.findUniqueOrThrow({ where: { id: r.id } });
      assert.equal(row.kind, "file");
      assert.equal(row.title, name.replace(/\.[^.]+$/, ""));
      assert.match(row.text, re);
      const meta = parseFileMeta(row.content)!;
      assert.equal(meta.fileName, name);
      assert.equal(meta.size, bytes.byteLength);
      assert.equal(meta.version, 1);
      assert.ok(existsSync(docFilePath(meta.key)));
      assert.ok(sameBytes(readFileSync(docFilePath(meta.key)), bytes), `${name} 原样落盘`);
    }
    const page = await fileDocPageData(await db.document.findUniqueOrThrow({ where: { id: docs.doc } }));
    assert.ok(page?.reading, "旧版 .doc 保留原文件时提供服务端阅读视图");
    assert.match(extractText(page!.reading!), /DOCUNIQUE3344/);
  });

  it("导入为在线文档：Markdown / Word（图片转存为受控附件）/ 旧版 .doc → page", async () => {
    const md = await upload("alice", "说明书.md", MD_UTF8, "import");
    assert.equal(md.kind, "page");
    const mdRow = await db.document.findUniqueOrThrow({ where: { id: md.id } });
    assert.equal(mdRow.title, "产品说明书");
    assert.match(mdRow.text, /MDUNIQUE2211/);
    assert.equal(parseContent(mdRow.content).type, "doc");

    const docx = await upload("alice", "合作方案.docx", DOCX, "import");
    const docxRow = await db.document.findUniqueOrThrow({ where: { id: docx.id }, include: { attachments: true } });
    assert.equal(docxRow.kind, "page");
    assert.equal(docxRow.attachments.length, 1, "内嵌图片转存为文档附件");
    const att = docxRow.attachments[0];
    assert.equal(att.mediaType, "image/png");
    assert.equal(att.spaceId, spaces.alice);
    assert.ok(sameBytes(readFileSync(attachmentPath(att.id)), TINY_PNG));
    const img = findNodes(parseContent(docxRow.content), "image")[0];
    assert.equal(img.attrs?.src, `/api/docs/attachments/${att.id}`);

    const doc = await upload("alice", "旧版合同.doc", DOC, "import");
    const docRow = await db.document.findUniqueOrThrow({ where: { id: doc.id } });
    assert.equal(docRow.kind, "page");
    assert.match(docRow.text, /DOCUNIQUE3344/);
    assert.ok(doc.warnings.some((w) => w.includes(".doc")));
  });

  it("导入为多维表格：XLSX / CSV → database，字段与行记录可查", async () => {
    const r = await upload("alice", "合同台账.xlsx", XLSX_FILE, "import", { sheet: "客户合同" });
    assert.equal(r.kind, "database");
    assert.equal(r.rows, 8);
    const schema = await db.databaseSchema.findUniqueOrThrow({ where: { documentId: r.id } });
    assert.equal(JSON.parse(schema.properties).length, 7);
    const rows = await db.document.findMany({ where: { parentId: r.id, kind: "row" }, orderBy: { sortOrder: "asc" } });
    assert.equal(rows.length, 8);
    assert.equal(rows[0].title, "客户1号");
    assert.match(rows[0].text, /XLSXUNIQUE1122/, "行记录的文本字段进入搜索文本");
    const csv = await upload("alice", "员工.csv", CSV_GBK, "import");
    assert.equal(csv.kind, "database");
    assert.equal(csv.rows, 5);
  });

  it("上传权限：他人个人空间 404、只读成员 403、不能上传到文件 / 多维表格下、不支持的格式与伪装文件被拒", async () => {
    await expectUploadError(upload("bob", "x.pdf", PDF, "file"), 404);
    await expectUploadError(upload("carol", "x.pdf", PDF, "file", { spaceId: spaces.team }), 403);
    await expectUploadError(upload("alice", "x.pdf", PDF, "file", { parentId: docs.pdf }), 400, /普通页面/);
    await expectUploadError(upload("alice", "x.exe", enc("MZ"), "file"), 415);
    await expectUploadError(upload("alice", "假的.pdf", DOCX, "file"), 415);
    await expectUploadError(upload("alice", "x.pdf", PDF, "import"), 400, /保留原文件/);
    const before = await db.document.count();
    await expectUploadError(upload("alice", "坏的.docx", enc("PK\u0003\u0004 broken"), "import"), 422);
    assert.equal(await db.document.count(), before, "转换失败不留下空文档");
    const child = await upload("alice", "子文件.pdf", PDF, "file", { parentId: (await upload("alice", "目录.md", enc("# 目录页"), "import")).id });
    assert.ok(child.id);
  });

  it("文件流：本人 200 / Range 206 / 416 / ETag 304；他人与无权限一律 404 且零内容", async () => {
    const full = await fileGet("alice", docs.pdf);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "application/pdf");
    assert.equal(full.headers.get("x-content-type-options"), "nosniff");
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.match(full.headers.get("content-disposition")!, /^inline; filename\*=UTF-8''/);
    assert.ok(sameBytes(await full.arrayBuffer(), PDF));
    const part = await fileGet("alice", docs.pdf, { range: "bytes=0-7" });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 0-7/${PDF.byteLength}`);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString("latin1"), "%PDF-1.4");
    const tail = await fileGet("alice", docs.pdf, { range: "bytes=-5" });
    assert.equal(tail.status, 206);
    assert.equal((await tail.arrayBuffer()).byteLength, 5);
    const bad = await fileGet("alice", docs.pdf, { range: `bytes=${PDF.byteLength + 10}-` });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get("content-range"), `bytes */${PDF.byteLength}`);
    const etag = full.headers.get("etag")!;
    assert.equal((await fileGet("alice", docs.pdf, { etag })).status, 304);
    const dl = await fileGet("alice", docs.docx, { download: true });
    assert.match(dl.headers.get("content-disposition")!, /^attachment;/);
    assert.match(dl.headers.get("content-security-policy")!, /sandbox/);
    await dl.arrayBuffer();

    for (const who of ["bob", "carol"]) {
      for (const id of [docs.pdf, docs.docx, "no-such-doc"]) {
        const r = await fileGet(who, id);
        assert.equal(r.status, 404, `${who} ${id}`);
        const body = await r.text();
        assert.ok(!body.includes("PDF") && !body.includes("UNIQUE"), "不泄露任何文件内容");
      }
    }
  });

  it("HTML / SVG 等文本按纯文本或下载返回（防存储型 XSS），并带 CSP sandbox", async () => {
    const html = await upload("alice", "页面.html", enc("<html><script>alert(1)</script></html>"), "file");
    const r = await fileGet("alice", html.id);
    assert.equal(r.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.match(r.headers.get("content-disposition")!, /^attachment;/);
    assert.match(r.headers.get("content-security-policy")!, /default-src 'none'.*sandbox/);
    await r.arrayBuffer();
    const svg = await upload("alice", "图.svg", enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "file");
    const s = await fileGet("alice", svg.id);
    assert.equal(s.headers.get("content-type"), "application/octet-stream");
    assert.match(s.headers.get("content-disposition")!, /^attachment;/);
    await s.arrayBuffer();
  });

  it("上传新版本：旧版本归档到 DocumentVersion，可读取历史版本；全文随新版本更新；可恢复历史版本", async () => {
    const v1 = await metaOf(docs.pdf);
    const pdf2 = makePdf([["Revised edition PDFVERSION2KEY"]]);
    const r = await uploadFileVersion(users.alice, docs.pdf, { fileName: "季度报告-修订.pdf", bytes: pdf2 });
    assert.equal(r.meta.version, 2);
    const row = await db.document.findUniqueOrThrow({ where: { id: docs.pdf } });
    assert.match(row.text, /PDFVERSION2KEY/);
    assert.doesNotMatch(row.text, /PDFUNIQUE7788/);
    const versions = await listFileVersions(users.alice, docs.pdf);
    assert.deepEqual(versions.map((v) => [v.version, v.current]), [
      [2, true],
      [1, false],
    ]);
    assert.equal(versions[1].uploadedBy?.name, "alice");
    const old = await fileGet("alice", docs.pdf, { version: versions[1].id! });
    assert.ok(sameBytes(await old.arrayBuffer(), PDF));
    const cur = await fileGet("alice", docs.pdf);
    assert.ok(sameBytes(await cur.arrayBuffer(), pdf2));
    assert.equal(existsSync(docFilePath(v1.key)), true, "旧版本文件保留");

    // 其他文档的版本 id 不能用来读取
    const foreign = await db.documentVersion.create({ data: { documentId: docs.docx, title: "x", content: row.content, createdById: ids.alice } });
    assert.equal((await fileGet("alice", docs.docx, { version: versions[1].id! })).status, 404);
    await db.documentVersion.delete({ where: { id: foreign.id } });

    await expectUploadError(uploadFileVersion(users.bob, docs.pdf, { fileName: "x.pdf", bytes: pdf2 }), 404);
    await expectUploadError(uploadFileVersion(users.alice, docs.pdf, { fileName: "x.exe", bytes: enc("MZ") }), 415);

    const restored = await restoreFileVersion(users.alice, docs.pdf, versions[1].id!);
    assert.equal(restored.meta.version, 3);
    assert.equal(restored.meta.key, v1.key);
    const after = await db.document.findUniqueOrThrow({ where: { id: docs.pdf } });
    assert.match(after.text, /PDFUNIQUE7788/);
    assert.equal((await listFileVersions(users.alice, docs.pdf)).length, 3);
  });

  it("另存为在线文档 / 多维表格：插在原文件后面，原文件保留", async () => {
    const sheets = await fileDocSheets(users.alice, docs.xlsx);
    assert.deepEqual(sheets.map((s) => s.name), ["说明", "客户合同"]);
    const db1 = await convertFileDocument(users.alice, docs.xlsx, { sheet: "客户合同" });
    assert.equal(db1.kind, "database");
    const src = await db.document.findUniqueOrThrow({ where: { id: docs.xlsx } });
    const created = await db.document.findUniqueOrThrow({ where: { id: db1.id } });
    assert.equal(created.sortOrder, src.sortOrder + 1);
    assert.equal(created.parentId, src.parentId);
    const page = await convertFileDocument(users.alice, docs.docx);
    assert.equal(page.kind, "page");
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: page.id } })).kind, "page");
    await expectUploadError(convertFileDocument(users.alice, docs.pdf), 400);
    await expectUploadError(convertFileDocument(users.bob, docs.docx), 404);
  });

  it("团队空间：只读成员可以预览下载、不能上传新版本或转换", async () => {
    const r = await upload("alice", "团队周报.pdf", makePdf([["Team weekly TEAMUNIQUE4455"]]), "file", { spaceId: spaces.team });
    const res = await fileGet("carol", r.id);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    await expectUploadError(uploadFileVersion(users.carol, r.id, { fileName: "x.pdf", bytes: PDF }), 403);
    await expectUploadError(convertFileDocument(users.carol, docs.docx), 404);
    assert.equal((await fileGet("bob", r.id)).status, 404, "非成员访问私有团队空间的文件被拒");
  });

  it("移入回收站后文件流 404，恢复后可再次访问", async () => {
    await db.document.update({ where: { id: docs.pptx }, data: { deletedAt: new Date() } });
    assert.equal((await fileGet("alice", docs.pptx)).status, 404);
    await expectUploadError(uploadFileVersion(users.alice, docs.pptx, { fileName: "x.pptx", bytes: PPTX }), 409);
    await db.document.update({ where: { id: docs.pptx }, data: { deletedAt: null } });
    const r = await fileGet("alice", docs.pptx);
    assert.equal(r.status, 200);
    await r.arrayBuffer();
  });

  it("彻底删除后清理磁盘上不再被引用的原文件（含历史版本）", async () => {
    const r = await upload("alice", "待删除.pdf", PDF, "file");
    await uploadFileVersion(users.alice, r.id, { fileName: "待删除.pdf", bytes: makePdf([["v2"]]) });
    const keys = await fileKeysOfDocs(db, [r.id]);
    assert.equal(keys.length, 2);
    // 另一个文档引用了同一个存储键（例如恢复出的副本）：该文件必须保留
    const shared = await db.document.create({ data: { spaceId: spaces.alice, kind: "file", title: "共享", content: JSON.stringify({ ...(await metaOf(r.id)) }), createdById: ids.alice } });
    await db.document.delete({ where: { id: r.id } });
    const removed = await cleanupDocFiles(db, keys);
    assert.equal(removed, 1);
    const sharedKey = (await metaOf(shared.id)).key;
    assert.ok(existsSync(docFilePath(sharedKey)));
    assert.equal(keys.filter((k) => existsSync(docFilePath(k))).length, 1);
    await db.document.delete({ where: { id: shared.id } });
    assert.equal(await cleanupDocFiles(db, [sharedKey]), 1);
    const left = await readdir(docFilesDir());
    assert.ok(!left.includes(sharedKey));
  });

  it("导出 ZIP：原文件打包到 files/ 下", async () => {
    const pages = await db.document.findMany({ where: { id: { in: [docs.pdf, docs.md] } }, select: { id: true, parentId: true, title: true, icon: true, content: true, kind: true } });
    const zip = unzipSync(await buildDocsZip(spaces.alice, pages, pages.map((p) => p.id)));
    const original = Object.keys(zip).find((k) => k.startsWith(`files/${docs.pdf}/`));
    assert.ok(original, Object.keys(zip).join());
    assert.equal(Buffer.from(zip[original]).subarray(0, 5).toString("latin1"), "%PDF-");
    const md = Object.entries(zip).find(([k]) => k.startsWith("pages/季度报告"))![1];
    assert.match(Buffer.from(md).toString("utf8"), /\[原文件：.*\]\(\.\.\/files\//);
  });

  describe("全局搜索、语义检索与 AI 读取", () => {
    before(async () => {
      const admin = (await loadAiViewer(db, ids.admin))!;
      const provider = await createProvider(
        db,
        admin,
        createProviderSchema.parse({ name: "测试嵌入", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${mock.url}/v1`, apiKey: "placeholder-key-upload-1234", allowPrivateNetwork: true, models: ["Qwen/Qwen3-8B"] }),
      );
      await syncProviderCapabilityModels(db, admin, provider.id, [
        { model: "BAAI/bge-m3", capability: "EMBEDDING" },
        { model: "BAAI/bge-reranker-v2-m3", capability: "RERANK" },
      ]);
    });

    const where = (key: string) => ({ deletedAt: null, isTemplate: false, space: visibleSpaceWhere(users[key]) });

    it("关键词：PDF / Word / Excel / PPT 上传文件的独有正文可被搜到；无权用户零命中", async () => {
      for (const [kw, id] of [
        ["PDFUNIQUE7788", docs.pdf],
        ["DOCXUNIQUE5566", docs.docx],
        ["XLSXUNIQUE1122", docs.xlsx],
        ["PPTUNIQUE9900", docs.pptx],
        ["DOCUNIQUE3344", docs.doc],
      ] as const) {
        const r = await searchDocsHybrid(db, null, kw, { where: where("alice"), limit: 10 });
        assert.ok(r.hits.some((h) => h.id === id && h.kind === "file"), kw);
        const bob = await searchDocsHybrid(db, null, kw, { where: where("bob"), limit: 10 });
        assert.deepEqual(bob.hits, [], `bob 搜不到 ${kw}`);
      }
    });

    it("语义检索：上传文件的正文生成向量后可按语义命中；无权空间的文件内容从不发送给模型", async () => {
      const r = await upload("alice", "客户回款说明.docx", makeDocx({ title: "回款流程", keyword: "SEMANTICDOC" }), "file");
      mock.requests.length = 0;
      const hits = await searchDocsHybrid(db, (await loadAiViewer(db, ids.alice))!, "客户 合同 项目", { where: where("alice"), limit: 8 });
      assert.equal(hits.mode, "hybrid");
      assert.ok(hits.hits.some((h) => h.id === r.id), JSON.stringify(hits.hits.map((h) => h.title)));
      assert.ok(hits.hits.some((h) => h.matchedBy === "semantic"));
      const indexed = await db.aiDocEmbedding.findMany({ where: { documentId: r.id } });
      assert.ok(indexed.length > 0, "文件文档建立了向量索引");

      mock.requests.length = 0;
      const bob = await searchDocsHybrid(db, (await loadAiViewer(db, ids.bob))!, "客户 合同 项目", { where: where("bob"), limit: 8 });
      assert.ok(!bob.hits.some((h) => h.id === r.id || h.id === docs.docx));
      const sent = JSON.stringify(mock.requests.map((x) => x.json));
      assert.ok(!sent.includes("SEMANTICDOC") && !sent.includes("DOCXUNIQUE5566"), "Alice 空间的文件内容从未发给模型");
    });

    it("AI 读取工具：read_accessible_doc 能读到上传文件提取的正文；无权用户被拒绝", async () => {
      const ctx = (await loadToolContext(db, ids.alice))!;
      const out = await executeToolCall({ id: "r1", type: "function", function: { name: "read_accessible_doc", arguments: JSON.stringify({ documentId: docs.xlsx }) } }, ["read_accessible_doc"], ctx);
      assert.ok(out.ok, JSON.stringify(out.result));
      const res = out.result as { text: string; href: string };
      assert.match(res.text, /XLSXUNIQUE1122/);
      assert.equal(res.href, `/docs/${docs.xlsx}`);
      const bobCtx = (await loadToolContext(db, ids.bob))!;
      const denied = await executeToolCall({ id: "r2", type: "function", function: { name: "read_accessible_doc", arguments: JSON.stringify({ documentId: docs.xlsx }) } }, ["read_accessible_doc"], bobCtx);
      assert.equal(denied.ok, false);
      assert.ok(!JSON.stringify(denied.result).includes("XLSXUNIQUE1122"));
    });
  });
});
