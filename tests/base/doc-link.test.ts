// 云文档智能链接：链接识别与规范化、文本内嵌链接切分、快速预览（peek）服务的权限隔离、胶囊与单元格的渲染
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import {
  DOC_RESERVED_SLUGS,
  docHref,
  normalizeLinkInput,
  parseDocLinkId,
  parseLinkValue,
  splitDocLinks,
} from "@/lib/base/core/doc-link";
import type { FieldDefinition, RowDTO, TableRef } from "@/lib/base/core/types";
import type { DocUser } from "@/lib/docs/access";
import { docPeekResponse, peekDocument, peekStatusCode, type DocPeekDetail } from "@/lib/docs/peek";
import { DocLinkCell, DocLinkChip, TextWithDocLinks } from "@/components/base/cells/doc-link-cell";
import DefaultDocLinkCell from "@/components/base/cells/doc-link-cell";
import { assertLinearTime } from "../linear-time";
import { BASE_CELLS } from "@/components/base/cells/registry";
import { DocKindIcon, docKindLabel } from "@/components/docs/doc-peek-panel";

const ORIGIN = "https://oa.example.com";

describe("站内文档链接识别 parseDocLinkId", () => {
  it("相对路径 /docs/<id> 取出文档 id，查询串、锚点与结尾斜杠不影响", () => {
    assert.equal(parseDocLinkId("/docs/abc123"), "abc123");
    assert.equal(parseDocLinkId("  /docs/cm_9x-Y  "), "cm_9x-Y");
    assert.equal(parseDocLinkId("/docs/abc?from=im&x=1"), "abc");
    assert.equal(parseDocLinkId("/docs/abc#heading-2"), "abc");
    assert.equal(parseDocLinkId("/docs/abc?x=1#h"), "abc");
    assert.equal(parseDocLinkId("/docs/abc/"), "abc");
    assert.equal(parseDocLinkId("/docs/abc/?x=1"), "abc");
  });

  it("同源的绝对地址（http / https）也算，源的大小写与结尾斜杠不影响", () => {
    assert.equal(parseDocLinkId("https://oa.example.com/docs/abc", ORIGIN), "abc");
    assert.equal(parseDocLinkId("https://OA.Example.com/docs/abc?x=1#h", ORIGIN), "abc");
    assert.equal(parseDocLinkId("https://oa.example.com/docs/abc", `${ORIGIN}/`), "abc");
    assert.equal(parseDocLinkId("http://127.0.0.1:3000/docs/abc#t", "http://127.0.0.1:3000"), "abc");
  });

  it("其他站点、不同端口或协议、不知道当前源时的绝对地址都不算站内文档", () => {
    assert.equal(parseDocLinkId("https://other.example.com/docs/abc", ORIGIN), null);
    assert.equal(parseDocLinkId("https://oa.example.com:8443/docs/abc", ORIGIN), null);
    assert.equal(parseDocLinkId("http://oa.example.com/docs/abc", ORIGIN), null);
    assert.equal(parseDocLinkId("https://oa.example.com.evil.com/docs/abc", ORIGIN), null);
    assert.equal(parseDocLinkId("https://oa.example.com@evil.com/docs/abc", ORIGIN), null);
    assert.equal(parseDocLinkId("https://oa.example.com/docs/abc", null), null);
    assert.equal(parseDocLinkId("https://oa.example.com/docs/abc"), null, "测试进程里没有 window");
  });

  it("保留路径、更深的子路径与非文档路径不算", () => {
    for (const slug of ["trash", "graph", "new", "spaces", "templates", "Trash", "GRAPH"]) {
      assert.equal(parseDocLinkId(`/docs/${slug}`), null, slug);
      assert.equal(parseDocLinkId(`${ORIGIN}/docs/${slug}?x=1`, ORIGIN), null, slug);
    }
    assert.deepEqual([...DOC_RESERVED_SLUGS].sort(), ["graph", "new", "spaces", "templates", "trash"]);
    for (const bad of ["", "   ", "/docs", "/docs/", "/docs/abc/edit", "/docs/spaces/s1", "/docsabc", "/documents/abc", "docs/abc", "//docs/abc", "/docs/a b", "/docs/abc<script>", `/docs/${"a".repeat(65)}`, "/pms/tasks/abc"]) {
      assert.equal(parseDocLinkId(bad, ORIGIN), null, bad);
    }
    assert.equal(parseDocLinkId(null), null);
    assert.equal(parseDocLinkId(undefined), null);
  });
});

describe("链接字段的值 parseLinkValue / normalizeLinkInput", () => {
  it("区分空值、站内云文档、普通网址与不安全的地址", () => {
    assert.deepEqual(parseLinkValue(null), { kind: "empty" });
    assert.deepEqual(parseLinkValue("   "), { kind: "empty" });
    assert.deepEqual(parseLinkValue("/docs/abc?x=1#h"), { kind: "doc", docId: "abc", href: "/docs/abc" });
    assert.deepEqual(parseLinkValue(`${ORIGIN}/docs/abc`, ORIGIN), { kind: "doc", docId: "abc", href: "/docs/abc" });
    assert.deepEqual(parseLinkValue("https://example.com/a?b=1"), { kind: "url", href: "https://example.com/a?b=1", external: true });
    assert.deepEqual(parseLinkValue("http://10.0.0.8:8080/wiki"), { kind: "url", href: "http://10.0.0.8:8080/wiki", external: true });
    assert.deepEqual(parseLinkValue("https://other.example.com/docs/abc", ORIGIN), { kind: "url", href: "https://other.example.com/docs/abc", external: true });
    assert.deepEqual(parseLinkValue("/docs/trash"), { kind: "url", href: "/docs/trash", external: false });
    assert.deepEqual(parseLinkValue("/pms/tasks/t1"), { kind: "url", href: "/pms/tasks/t1", external: false });
    for (const bad of ["javascript:alert(1)", "//evil.example.com", "data:text/html,<b>x</b>", "随便写的字"]) {
      assert.deepEqual(parseLinkValue(bad), { kind: "text", text: bad }, bad);
    }
    assert.equal(docHref("abc"), "/docs/abc");
  });

  it("输入规范化：本站文档地址变成 /docs/<id>，缺协议的域名补 https://，不合理的输入返回 null", () => {
    assert.equal(normalizeLinkInput(""), "");
    assert.equal(normalizeLinkInput("   "), "");
    assert.equal(normalizeLinkInput(null), "");
    assert.equal(normalizeLinkInput(` ${ORIGIN}/docs/abc?from=share#h1 `, ORIGIN), "/docs/abc");
    assert.equal(normalizeLinkInput("http://127.0.0.1:3000/docs/abc", "http://127.0.0.1:3000"), "/docs/abc");
    assert.equal(normalizeLinkInput("/docs/abc#h"), "/docs/abc");
    assert.equal(normalizeLinkInput("https://other.example.com/docs/abc", ORIGIN), "https://other.example.com/docs/abc");
    assert.equal(normalizeLinkInput(`${ORIGIN}/docs/trash`, ORIGIN), `${ORIGIN}/docs/trash`);
    assert.equal(normalizeLinkInput("https://example.com/a?b=1"), "https://example.com/a?b=1");
    assert.equal(normalizeLinkInput("example.com/path?x=1"), "https://example.com/path?x=1");
    assert.equal(normalizeLinkInput("www.feishu.cn"), "https://www.feishu.cn");
    assert.equal(normalizeLinkInput("localhost:3000/x"), "https://localhost:3000/x");
    assert.equal(normalizeLinkInput("192.168.1.10:8080"), "https://192.168.1.10:8080");
    assert.equal(normalizeLinkInput("mailto:a@example.com"), "mailto:a@example.com");
    assert.equal(normalizeLinkInput("/pms/tasks/t1"), "/pms/tasks/t1");
    for (const bad of ["javascript:alert(1)", "//evil.example.com", "data:text/html,x", "随便写的字", "hello world", "https://", "https://exa mple.com", "ftp://example.com/x", "abc"]) {
      assert.equal(normalizeLinkInput(bad, ORIGIN), null, bad);
    }
  });
});

describe("文本内嵌文档链接切分 splitDocLinks", () => {
  it("把文字里的 /docs/<id> 与同源绝对地址切成文档片段，其余保持原文", () => {
    assert.deepEqual(splitDocLinks("方案见 /docs/abc 和 /docs/def?x=1#h，请查收"), [
      { type: "text", text: "方案见 " },
      { type: "doc", docId: "abc", href: "/docs/abc", raw: "/docs/abc" },
      { type: "text", text: " 和 " },
      { type: "doc", docId: "def", href: "/docs/def", raw: "/docs/def?x=1#h" },
      { type: "text", text: "，请查收" },
    ]);
    assert.deepEqual(splitDocLinks(`看这里：${ORIGIN}/docs/abc。谢谢`, ORIGIN), [
      { type: "text", text: "看这里：" },
      { type: "doc", docId: "abc", href: "/docs/abc", raw: `${ORIGIN}/docs/abc` },
      { type: "text", text: "。谢谢" },
    ]);
    assert.deepEqual(splitDocLinks("/docs/abc"), [{ type: "doc", docId: "abc", href: "/docs/abc", raw: "/docs/abc" }]);
    assert.deepEqual(splitDocLinks("（/docs/abc）/docs/def."), [
      { type: "text", text: "（" },
      { type: "doc", docId: "abc", href: "/docs/abc", raw: "/docs/abc" },
      { type: "text", text: "）" },
      { type: "doc", docId: "def", href: "/docs/def", raw: "/docs/def" },
      { type: "text", text: "." },
    ]);
    const joined = splitDocLinks("a /docs/x1\n/docs/x2 b").map((s) => (s.type === "doc" ? s.raw : s.text)).join("");
    assert.equal(joined, "a /docs/x1\n/docs/x2 b", "切分后拼回原文");
  });

  it("其他站点的地址、保留路径、子路径和紧挨着其他字符的写法都留作普通文字", () => {
    for (const plain of [
      "https://other.example.com/docs/abc",
      "example.com/docs/abc",
      "/docs/trash 与 /docs/graph、/docs/new、/docs/spaces",
      "/docs/abc/edit",
      "路径a/docs/abc",
      "api/v1/docs/abc",
      "没有链接的文字",
      `${ORIGIN}/docs/abc`,
    ]) {
      const origin = plain.startsWith(ORIGIN) ? "https://another.example.com" : ORIGIN;
      assert.deepEqual(splitDocLinks(plain, origin), [{ type: "text", text: plain }], plain);
    }
    assert.deepEqual(splitDocLinks(""), []);
    assert.deepEqual(splitDocLinks(null), []);
  });

  it("超长文本线性完成", async () => {
    const text = (n: number) => "/docs/a ".repeat(n) + "/docs/".repeat(n);
    await assertLinearTime("splitDocLinks", splitDocLinks, text, 20000);
    assert.equal(splitDocLinks(text(20000)).filter((s) => s.type === "doc").length, 20000);
  });
});

// ───────────── peek 服务 ─────────────

const ids: Record<string, string> = {};
const user = (key: string, permissions = ["docs:view", "docs:edit"]): DocUser => ({ id: ids[key], permissions });
const SECRET_TITLE = "机密并购方案TITLE9911";
const SECRET_BODY = "机密正文BODY7733";
const FILE_KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";
const fileMeta = (fileName: string, mediaType: string, version = 2) =>
  JSON.stringify({ type: "oa-file", v: 1, key: FILE_KEY, fileName, ext: fileName.split(".").pop(), family: "pdf", mediaType, size: 4096, sha256: "ab", version, uploadedById: ids.alice, uploadedAt: "2026-01-01T00:00:00.000Z", textStatus: "ok", textChars: 10 });
const pageContent = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

before(async () => {
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "docs:edit"]), permVersion: 2 } });
  for (const key of ["alice", "bob"]) ids[key] = (await db.user.create({ data: { email: `${key}@peek.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  ids.team = (await db.space.create({ data: { name: "研发空间", visibility: "PUBLIC", createdById: ids.alice, members: { create: [{ userId: ids.alice, role: "editor" }] } } })).id;
  ids.secret = (await db.space.create({ data: { name: "机密空间SPACE5522", visibility: "PRIVATE", createdById: ids.bob, members: { create: [{ userId: ids.bob, role: "owner" }] } } })).id;
  const mk = async (key: string, data: { spaceId: string; kind?: string; title: string; content?: string; icon?: string; text?: string; parentId?: string }) => {
    ids[key] = (await db.document.create({ data: { ...data, createdById: ids.alice } })).id;
  };
  await mk("page", { spaceId: ids.team, title: "接口设计说明", icon: "📘", content: pageContent("公开正文PUB1"), text: "公开正文PUB1" });
  await mk("untitled", { spaceId: ids.team, title: "" });
  await mk("pdf", { spaceId: ids.team, kind: "file", title: "季度报告", content: fileMeta("季度报告.pdf", "application/pdf") });
  await mk("brokenFile", { spaceId: ids.team, kind: "file", title: "坏文件", content: "{}" });
  await mk("database", { spaceId: ids.team, kind: "database", title: "需求池" });
  await mk("row", { spaceId: ids.team, kind: "row", title: "登录页改版", parentId: ids.database, content: pageContent("行正文ROW1") });
  await mk("board", { spaceId: ids.team, kind: "whiteboard", title: "架构草图", content: JSON.stringify({ elements: [] }) });
  await mk("trashed", { spaceId: ids.team, title: "已删除的文档TRASH1", content: pageContent("回收站正文") });
  await db.document.update({ where: { id: ids.trashed }, data: { deletedAt: new Date() } });
  await mk("secretPage", { spaceId: ids.secret, title: SECRET_TITLE, content: pageContent(SECRET_BODY), text: SECRET_BODY });
  await mk("secretPdf", { spaceId: ids.secret, kind: "file", title: SECRET_TITLE, content: fileMeta("机密FILE8844.pdf", "application/pdf") });
  await mk("secretTrashed", { spaceId: ids.secret, title: SECRET_TITLE });
  await db.document.update({ where: { id: ids.secretTrashed }, data: { deletedAt: new Date() } });
});

after(async () => {
  await db.$disconnect();
});

const LEAKS = [SECRET_TITLE, SECRET_BODY, "机密FILE8844", "机密空间SPACE5522", FILE_KEY, "已删除的文档TRASH1", "回收站正文"];
const assertNoLeak = (body: string) => {
  for (const s of LEAKS) assert.ok(!body.includes(s), `响应里不应出现「${s}」：${body}`);
};

describe("快速预览 peekDocument", () => {
  it("有权查看的在线文档：摘要只有标题等元数据，完整预览额外带只读正文", async () => {
    const summary = await peekDocument(user("alice"), ids.page, { summary: true });
    assert.equal(summary.status, "ok");
    const { updatedAt, ...rest } = summary as DocPeekDetail;
    assert.deepEqual(rest, { status: "ok", id: ids.page, title: "接口设计说明", icon: "📘", kind: "page", spaceName: "研发空间" });
    assert.match(updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(!JSON.stringify(summary).includes("公开正文PUB1"));

    const full = (await peekDocument(user("alice"), ids.page)) as DocPeekDetail;
    assert.equal(full.status, "ok");
    assert.deepEqual(full.content, JSON.parse(pageContent("公开正文PUB1")));
    assert.equal(((await peekDocument(user("alice"), ids.untitled)) as DocPeekDetail).title, "无标题");
    // 公开空间的非成员同样可以预览
    assert.equal(((await peekDocument(user("bob"), ids.page)) as DocPeekDetail).title, "接口设计说明");
  });

  it("上传文件：返回文件名、类型、大小、扩展名与按权限校验的预览 / 下载地址，不带存储键与正文", async () => {
    for (const summaryOnly of [true, false]) {
      const r = (await peekDocument(user("alice"), ids.pdf, { summary: summaryOnly })) as DocPeekDetail;
      assert.equal(r.kind, "file");
      assert.deepEqual(r.fileMeta, {
        fileName: "季度报告.pdf",
        mimeType: "application/pdf",
        size: 4096,
        fileExt: "pdf",
        previewUrl: `/api/docs/${ids.pdf}/file?v=2`,
        downloadUrl: `/api/docs/${ids.pdf}/file?v=2&download=1`,
      });
      assert.equal(r.content, undefined);
      assert.ok(!JSON.stringify(r).includes(FILE_KEY));
    }
    const broken = (await peekDocument(user("alice"), ids.brokenFile)) as DocPeekDetail;
    assert.equal(broken.status, "ok");
    assert.equal(broken.fileMeta, undefined);
  });

  it("多维表格 / 白板只有摘要；表格记录带正文", async () => {
    const database = (await peekDocument(user("alice"), ids.database)) as DocPeekDetail;
    assert.deepEqual([database.kind, database.title, database.spaceName, database.content, database.fileMeta], ["database", "需求池", "研发空间", undefined, undefined]);
    const board = (await peekDocument(user("alice"), ids.board)) as DocPeekDetail;
    assert.deepEqual([board.kind, board.title, board.content], ["whiteboard", "架构草图", undefined]);
    const row = (await peekDocument(user("alice"), ids.row)) as DocPeekDetail;
    assert.equal(row.kind, "row");
    assert.deepEqual(row.content, JSON.parse(pageContent("行正文ROW1")));
    assert.equal(((await peekDocument(user("alice"), ids.row, { summary: true })) as DocPeekDetail).content, undefined);
  });

  it("云文档改名后立刻返回最新标题", async () => {
    await db.document.update({ where: { id: ids.page }, data: { title: "接口设计说明 v2" } });
    assert.equal(((await peekDocument(user("alice"), ids.page, { summary: true })) as DocPeekDetail).title, "接口设计说明 v2");
    assert.equal(((await peekDocument(user("alice"), ids.page)) as DocPeekDetail).title, "接口设计说明 v2");
    await db.document.update({ where: { id: ids.pdf }, data: { title: "季度报告（终版）" } });
    const res = await docPeekResponse(user("alice"), ids.pdf, { summary: true });
    assert.equal(((await res.json()) as DocPeekDetail).title, "季度报告（终版）");
  });

  it("无权访问私有空间：只返回 forbidden，不含标题、正文、文件信息与空间名", async () => {
    for (const id of [ids.secretPage, ids.secretPdf, ids.secretTrashed]) {
      for (const summaryOnly of [true, false]) {
        const r = await peekDocument(user("alice"), id, { summary: summaryOnly });
        assert.deepEqual(r, { status: "forbidden" });
      }
    }
    // 没有文档查看权限的人连公开空间的文档也看不到
    assert.deepEqual(await peekDocument(user("alice", []), ids.page), { status: "forbidden" });
    // 空间成员照常可以看
    const own = (await peekDocument(user("bob"), ids.secretPage)) as DocPeekDetail;
    assert.equal(own.title, SECRET_TITLE);
    assert.equal(own.spaceName, "机密空间SPACE5522");
    assert.ok(JSON.stringify(own.content).includes(SECRET_BODY));
    assert.equal(((await peekDocument(user("bob"), ids.secretPdf)) as DocPeekDetail).fileMeta?.fileName, "机密FILE8844.pdf");
  });

  it("回收站里的文档与不存在的文档返回 not_found，不带标题", async () => {
    assert.deepEqual(await peekDocument(user("alice"), ids.trashed), { status: "not_found" });
    assert.deepEqual(await peekDocument(user("alice"), ids.trashed, { summary: true }), { status: "not_found" });
    assert.deepEqual(await peekDocument(user("bob"), ids.secretTrashed), { status: "not_found" });
    for (const id of ["nope", "", "a".repeat(200), "../etc/passwd"]) assert.deepEqual(await peekDocument(user("alice"), id), { status: "not_found" }, id);
    // 恢复后重新可见
    await db.document.update({ where: { id: ids.trashed }, data: { deletedAt: null } });
    assert.equal((await peekDocument(user("alice"), ids.trashed)).status, "ok");
    await db.document.update({ where: { id: ids.trashed }, data: { deletedAt: new Date() } });
  });
});

describe("GET /api/docs/[id]/peek 的响应 docPeekResponse", () => {
  it("有权 200、无权 403、回收站 / 不存在 404，一律不缓存", async () => {
    const ok = await docPeekResponse(user("alice"), ids.page, { summary: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(((await ok.json()) as DocPeekDetail).id, ids.page);

    for (const [id, status, body] of [
      [ids.secretPage, 403, { status: "forbidden" }],
      [ids.secretPdf, 403, { status: "forbidden" }],
      [ids.secretTrashed, 403, { status: "forbidden" }],
      [ids.trashed, 404, { status: "not_found" }],
      ["missing", 404, { status: "not_found" }],
    ] as const) {
      for (const summaryOnly of [true, false]) {
        const res = await docPeekResponse(user("alice"), id, { summary: summaryOnly });
        assert.equal(res.status, status, id);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const text = await res.text();
        assertNoLeak(text);
        assert.deepEqual(JSON.parse(text), body);
      }
    }
    assert.equal(peekStatusCode({ status: "forbidden" }), 403);
    assert.equal(peekStatusCode({ status: "not_found" }), 404);
  });

  it("停用「文档」应用后一律 not_found", async () => {
    await db.appSetting.upsert({ where: { key: "docs" }, create: { key: "docs", enabled: false }, update: { enabled: false } });
    try {
      assert.deepEqual(await peekDocument(user("alice"), ids.page), { status: "not_found" });
    } finally {
      await db.appSetting.update({ where: { key: "docs" }, data: { enabled: true } });
    }
    assert.equal((await peekDocument(user("alice"), ids.page)).status, "ok");
  });
});

// ───────────── 渲染 ─────────────

const TABLE: TableRef = { tableKind: "base", tableRef: "pms.task" };
const FIELD: FieldDefinition = { id: "link", name: "链接", type: "url" };
const ROW: RowDTO = { id: "row1", title: "行", icon: null, cover: null, sortOrder: 0, properties: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", relations: {}, computed: {} };
const cell = (value: string | null, editable = false, onChange?: (v: string | null) => void) =>
  renderToStaticMarkup(createElement(DocLinkCell, { table: TABLE, field: FIELD, row: ROW, value, editable, onChange }));

describe("链接单元格与智能胶囊的渲染", () => {
  it("注册表里的链接单元格就是 DocLinkCell（默认导出与命名导出一致）", () => {
    assert.equal(BASE_CELLS.url, DocLinkCell);
    assert.equal(DefaultDocLinkCell, DocLinkCell);
  });

  it("站内文档链接渲染成胶囊：链接规范成 /docs/<id>，不开新窗口；元数据水合前不显示地址原文", () => {
    const html = cell("/docs/abc?from=x#h");
    assert.match(html, /<a href="\/docs\/abc"/);
    assert.match(html, /data-doc-chip="loading"/);
    assert.match(html, /data-doc-id="abc"/);
    assert.doesNotMatch(html, /target=/);
    assert.doesNotMatch(html, /from=x/);
    const chip = renderToStaticMarkup(createElement(DocLinkChip, { docId: "abc" }));
    assert.match(chip, /^<a href="\/docs\/abc"/);
  });

  it("普通网址带外链图标并在新窗口打开；保留路径是站内普通链接；危险地址只当文字", () => {
    const external = cell("https://example.com/a?b=1");
    assert.match(external, /<a href="https:\/\/example\.com\/a\?b=1"/);
    assert.match(external, /target="_blank"/);
    assert.match(external, /rel="noopener noreferrer"/);
    assert.match(external, /<svg/);
    assert.doesNotMatch(external, /data-doc-chip/);
    const reserved = cell("/docs/trash");
    assert.match(reserved, /<a href="\/docs\/trash"/);
    assert.doesNotMatch(reserved, /data-doc-chip|target=/);
    for (const bad of ["javascript:alert(1)", "//evil.example.com", "data:text/html,<b>x</b>"]) {
      const html = cell(bad, true, () => {});
      assert.doesNotMatch(html, /<a /, bad);
      assert.doesNotMatch(html, /<b>/, bad);
    }
  });

  it("空值：只读时不渲染内容，可编辑时给出添加入口；有值且可编辑时带修改按钮", () => {
    assert.equal(cell(null), "");
    assert.equal(cell("   "), "");
    assert.equal(cell(null, true), "", "没有 onChange 时按只读处理");
    assert.match(cell(null, true, () => {}), /data-doc-link-add[^>]*>.*添加文档或链接/);
    assert.match(cell("/docs/abc", true, () => {}), /data-doc-link-edit/);
    assert.match(cell("https://example.com", true, () => {}), /data-doc-link-edit/);
    assert.doesNotMatch(cell("/docs/abc"), /data-doc-link-edit/);
  });

  it("TextWithDocLinks 把文字里的文档链接换成胶囊，其余文字转义后原样保留", () => {
    const html = renderToStaticMarkup(createElement(TextWithDocLinks, { text: "方案 <b>见</b> /docs/abc 与 /docs/def，另见 /docs/trash" }));
    assert.equal((html.match(/data-doc-chip=/g) ?? []).length, 2);
    assert.match(html, /<a href="\/docs\/abc"/);
    assert.match(html, /<a href="\/docs\/def"/);
    assert.match(html, /方案 &lt;b&gt;见&lt;\/b&gt; /);
    assert.match(html, /，另见 \/docs\/trash/);
    assert.doesNotMatch(html, /<b>/);
    assert.equal(renderToStaticMarkup(createElement(TextWithDocLinks, { text: "" })), "");
    assert.equal(renderToStaticMarkup(createElement(TextWithDocLinks, { text: null })), "");
  });

  it("格式图标按类型区分：PDF / Word / Excel / PPT / Markdown / 图片 / 在线文档 / 多维表格 / 白板", () => {
    const file = (fileName: string, mimeType: string) => ({ kind: "file", icon: null, fileMeta: { fileName, mimeType, size: 1, fileExt: fileName.split(".").pop() ?? "", previewUrl: "", downloadUrl: "" } });
    const icon = (doc: Parameters<typeof DocKindIcon>[0]["doc"]) => renderToStaticMarkup(createElement(DocKindIcon, { doc }));
    const cases: [Parameters<typeof DocKindIcon>[0]["doc"], string, string][] = [
      [file("a.pdf", "application/pdf"), "pdf", "PDF"],
      [file("a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "docx", "Word"],
      [file("a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), "xlsx", "表格"],
      [file("a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"), "pptx", "演示文稿"],
      [file("a.md", "text/markdown"), "md", "Markdown"],
      [file("a.png", "image/png"), "png", "图片"],
      [{ kind: "page", icon: null }, "page", "在线文档"],
      [{ kind: "page", icon: "📘" }, "emoji", "在线文档"],
      [{ kind: "database", icon: "🗃️" }, "database", "多维表格"],
      [{ kind: "whiteboard", icon: null }, "whiteboard", "白板"],
      [{ kind: "row", icon: null }, "row", "表格记录"],
    ];
    const seen = new Set<string>();
    for (const [doc, key, label] of cases) {
      const html = icon(doc);
      assert.match(html, new RegExp(`data-doc-icon="${key}"`), key);
      assert.match(docKindLabel(doc), new RegExp(label), `${key} → ${docKindLabel(doc)}`);
      seen.add(html.replace(/data-doc-icon="[^"]*"/, ""));
    }
    assert.ok(seen.size >= 8, "不同类型的图标外观各不相同");
  });
});
