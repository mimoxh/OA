// 任务富文本渲染（纯文本兼容、GFM Markdown、内联图片、@成员、/docs/<id> 云文档胶囊、工具栏辅助）与多维表格 sys_attachments 聚合测试
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { loadTablePayload, queryRows, updateRow } from "@/lib/base/server/service";
import type { BaseContext } from "@/lib/base/server/source";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import { BaseCell } from "@/components/base/cells/base-cell";
import { TaskRichContent } from "@/components/pms/task-rich-editor";
import {
  applyToolbarCommand,
  extractMarkdownImages,
  insertMarkdownFile,
  insertMarkdownImage,
  replaceInlineBlobUrls,
  splitMentionSegments,
} from "@/lib/pms/task-rich";
import * as pms from "@/lib/pms/service";
import { attachDocsToTask, uploadTaskAttachment, type TaskAttachmentActor } from "@/lib/pms/task-attachments";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

let tmpDir = "";
const ids: Record<string, string> = {};

const actor = (): TaskAttachmentActor => ({
  id: ids.alice,
  name: "张明",
  departmentId: null,
  dataScopes: { ...DEFAULT_DATA_SCOPES, pms: "SELF" },
  permissions: ["pms:view", "docs:view"],
});

const baseCtx = (): BaseContext => ({
  client: db,
  user: actor(),
});

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-task-rich-"));
  process.env.ATTACHMENT_DIR = path.join(tmpDir, "attachments");

  const role = await db.role.create({
    data: { key: "rich-member", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2 },
  });
  ids.alice = (await db.user.create({ data: { email: "alice@rich.test", name: "张明", passwordHash: "x", roleId: role.id } })).id;

  const space = await db.space.create({ data: { name: "设计空间", visibility: "PUBLIC", createdById: ids.alice } });
  ids.doc = (
    await db.document.create({
      data: { spaceId: space.id, title: "视觉规范", kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice },
    })
  ).id;

  // 任务 1：2 张图片 + 1 份 PDF + 1 篇云文档 + 1 张 INLINE 内联图（INLINE 不计入显式摘要！）
  const t1 = await pms.createTask(db, actor(), null, { title: "带多类附件的任务" });
  ids.taskWithAtts = t1.id;
  await uploadTaskAttachment(db, actor(), t1.id, { name: "图1.png", bytes: PNG });
  await uploadTaskAttachment(db, actor(), t1.id, { name: "图2.png", bytes: PNG });
  await uploadTaskAttachment(db, actor(), t1.id, { name: "说明书.pdf", bytes: PDF });
  await attachDocsToTask(db, actor(), t1.id, [ids.doc]);
  await uploadTaskAttachment(db, actor(), t1.id, { name: "内联截图.png", bytes: PNG }, { scope: "INLINE" });

  // 任务 2：只有 INLINE 图，没有显式附件
  const t2 = await pms.createTask(db, actor(), null, { title: "无显式附件任务" });
  ids.taskEmptyAtts = t2.id;
  await uploadTaskAttachment(db, actor(), t2.id, { name: "仅内联.png", bytes: PNG }, { scope: "INLINE" });
});

after(async () => {
  await db.$disconnect();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("TaskRichContent：历史纯文本兼容、GFM、内联图片、@成员与云文档胶囊", () => {
  it("历史纯文本与 @成员 无损渲染，邮箱地址不被误判为 @提及", () => {
    const html = renderToStaticMarkup(
      createElement(TaskRichContent, {
        content: "请 @张明 今天确认一下\n联系邮箱 admin@张明.test 不应高亮",
        memberNames: ["张明", "李华"],
        compact: true,
      }),
    );
    assert.match(html, /data-task-mention="张明"/);
    assert.match(html, /admin@张明\.test/);
    const segs = splitMentionSegments("你好 @张明 和 foo@张明.com", ["张明"]);
    assert.deepEqual(segs, [
      { type: "text", text: "你好 " },
      { type: "mention", name: "张明", raw: "@张明" },
      { type: "text", text: " 和 foo@张明.com" },
    ]);
  });

  it("GFM 排版 + 内联图片 + /docs/<id> 云文档胶囊渲染，并拦截危险 URL 与原始 HTML", () => {
    const md = [
      "## 验收要点",
      "- [x] **加粗** 与 *斜体*",
      "- [ ] 参考文档 /docs/doc-abc-1",
      "",
      "![架构截图](/api/pms/tasks/t1/attachments/a1/file)",
      "![恶意脚本](javascript:alert(1))",
      "<script>alert(1)</script>",
      "",
      "```md",
      "![代码块内不渲染图片](/api/pms/tasks/t1/attachments/a2/file)",
      "```",
    ].join("\n");

    const imgs = extractMarkdownImages(md);
    assert.deepEqual(imgs, [{ src: "/api/pms/tasks/t1/attachments/a1/file", alt: "架构截图" }]);

    const html = renderToStaticMarkup(createElement(TaskRichContent, { content: md, memberNames: ["张明"] }));
    assert.match(html, /<strong[^>]*>加粗<\/strong>/);
    assert.match(html, /<em[^>]*>斜体<\/em>/);
    assert.match(html, /data-doc-id="doc-abc-1"/, "/docs/<id> 渲染为 DocLinkChip");
    assert.match(html, /data-task-inline-image="\/api\/pms\/tasks\/t1\/attachments\/a1\/file"/);
    assert.match(html, /<img[^>]+src="\/api\/pms\/tasks\/t1\/attachments\/a1\/file"/);
    assert.doesNotMatch(html, /javascript:alert/);
    assert.doesNotMatch(html, /<script>/);
  });

  it("富文本工具栏命令、插入图片与草稿 blob URL 替换", () => {
    const bold = applyToolbarCommand("hello world", 6, 11, "bold");
    assert.equal(bold.value, "hello **world**");
    const todo = applyToolbarCommand("第一项\n第二项", 0, 7, "todo");
    assert.equal(todo.value, "- [ ] 第一项\n- [ ] 第二项");
    const img = insertMarkdownImage("前文", 2, "截图[1].png", "blob:http://127.0.0.1:3000/abc");
    assert.equal(img.value, "前文\n![截图1.png](blob:http://127.0.0.1:3000/abc)");
    // 文件链接与图片同样另起一行；文件名里的方括号会破坏链接语法，去掉
    assert.deepEqual(insertMarkdownFile("请看附件", 4, "报告[终稿].pdf", "/f"), { value: "请看附件\n[报告终稿.pdf](/f)", cursor: 19 });
    const replaced = replaceInlineBlobUrls(img.value, new Map([["blob:http://127.0.0.1:3000/abc", "/api/pms/tasks/t1/attachments/a9/file"]]));
    assert.equal(replaced, "前文\n![截图1.png](/api/pms/tasks/t1/attachments/a9/file)");
  });
});

describe("pms.task 多维表格 sys_attachments 系统列聚合与单元格渲染", () => {
  it("sys_attachments 位于 sys_description 与 sys_deliverable 之间，只读、批量聚合精准且忽略 INLINE", async () => {
    const payload = await loadTablePayload(baseCtx(), "pms", "task");
    const fieldIds = payload.table.fields.map((f) => f.id);
    const descIdx = fieldIds.indexOf("sys_description");
    const attIdx = fieldIds.indexOf("sys_attachments");
    const delivIdx = fieldIds.indexOf("sys_deliverable");
    assert.ok(descIdx >= 0 && attIdx === descIdx + 1 && delivIdx === attIdx + 1, "sys_attachments 位于描述与交付物之间");
    assert.equal(payload.table.fields[attIdx].name, "附件与资料");

    // 禁止直接写 sys_attachments
    await assert.rejects(
      updateRow(baseCtx(), "pms", "task", ids.taskWithAtts, { properties: { sys_attachments: "篡改" } }),
      (e: { status?: number }) => e.status === 422,
    );

    const page = await queryRows(baseCtx(), "pms", "task", {});
    const rowWith = page.rows.find((r) => r.id === ids.taskWithAtts)!;
    const rowEmpty = page.rows.find((r) => r.id === ids.taskEmptyAtts)!;
    assert.deepEqual(rowWith.attachments, { images: 2, files: 1, docs: 1, total: 4 });
    assert.equal(rowWith.properties.sys_attachments, "🖼️ 2 · 📄 1 · 📝 1");
    assert.equal(rowEmpty.attachments, null, "仅有 INLINE 图时不计入显式附件摘要");
    assert.equal(rowEmpty.properties.sys_attachments, undefined);

    // 筛选 is_not_empty / is_empty
    const nonEmpty = await queryRows(baseCtx(), "pms", "task", {
      filters: [{ propertyId: "sys_attachments", operator: "is_not_empty" }],
    });
    assert.deepEqual(nonEmpty.rows.map((r) => r.id), [ids.taskWithAtts]);
    const emptyOnly = await queryRows(baseCtx(), "pms", "task", {
      filters: [{ propertyId: "sys_attachments", operator: "is_empty" }],
    });
    assert.deepEqual(emptyOnly.rows.map((r) => r.id), [ids.taskEmptyAtts]);

    // BaseCell 渲染徽标摘要与空态
    const attField: FieldDefinition = payload.table.fields[attIdx];
    const renderCell = (r: RowDTO) =>
      renderToStaticMarkup(
        createElement(BaseCell, {
          row: r,
          def: attField,
          table: { tableKind: "base", tableRef: "pms.task" },
          members: [],
          relatedDatabases: {},
          canWrite: true,
          onUpdateProperty: () => {},
          onUpdateRelation: () => {},
          onOpenRow: () => {},
        }),
      );
    const iconCountPattern = (iconClass: string, count: number) =>
      new RegExp(
        `<svg[^>]*class="[^"]*(?:^|\\s)${iconClass}(?:\\s|")[^"]*"[^>]*>(?:(?!<\\/svg>)[\\s\\S])*<\\/svg><span[^>]*>${count}<\\/span>`,
      );
    const filledHtml = renderCell(rowWith);
    assert.match(filledHtml, iconCountPattern("lucide-image", 2));
    assert.match(filledHtml, iconCountPattern("lucide-file", 1));
    assert.match(filledHtml, iconCountPattern("lucide-file-text", 1));
    // 反向守卫：把文件计数改为 9、云文档计数仍为 1 时，file=1 断言必须失败，绝不能跨节点匹配到相邻图标的 1
    const mutatedHtml = renderCell({
      ...rowWith,
      attachments: { images: 2, files: 9, docs: 1, total: 12 },
    });
    assert.match(mutatedHtml, iconCountPattern("lucide-file", 9));
    assert.doesNotMatch(mutatedHtml, iconCountPattern("lucide-file", 1));
    assert.match(mutatedHtml, iconCountPattern("lucide-file-text", 1));
    const emptyHtml = renderCell(rowEmpty);
    assert.match(emptyHtml, /data-task-attachments-cell="empty"/);
    assert.doesNotMatch(emptyHtml, /lucide-image|lucide-file/);
  });
});
