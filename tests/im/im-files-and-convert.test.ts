// 跨会话聊天文件检索（GET /api/im/files 核心）与 IM 图片 / 文件 / 分享云文档「转为任务」自动关联测试
import "./task-setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { createGroup, getOrCreateDirect, recallMessage, sendAttachmentMessage, sendTextMessage, buildPlainTiptapDoc, shareRefMessage } from "@/lib/im/service";
import { searchImFiles } from "@/lib/im/files-query";
import { createTaskFromMessage, type TaskCardActor } from "@/lib/im/task-cards";
import { getStorage, makeStorageKey, parseImageDim } from "@/lib/storage";
import { prefillAttachmentsFromMessage, taskDraftFromMessage } from "@/components/im/quick-task-model";
import type { MessageDTO } from "@/lib/im/types";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

let tmpDir = "";
const ids: Record<string, string> = {};

const actor = (key: string): TaskCardActor => ({
  id: ids[key],
  name: key,
  departmentId: null,
  dataScopes: DEFAULT_DATA_SCOPES,
  permissions: ["pms:view", "docs:view"],
});

async function putImFile(convId: string, senderKey: string, filename: string, mimeType: string, bytes: Buffer) {
  const key = makeStorageKey("im", filename);
  await getStorage().put(key, bytes, mimeType);
  const att = await db.attachment.create({
    data: {
      key,
      filename,
      mimeType,
      size: bytes.byteLength,
      width: mimeType.startsWith("image/") ? 1 : null,
      height: mimeType.startsWith("image/") ? 1 : null,
      uploaderId: ids[senderKey],
      conversationId: convId,
    },
  });
  const sent = await sendAttachmentMessage(db, { conversationId: convId, senderId: ids[senderKey], attachmentId: att.id });
  return { att, msg: sent.dto };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-im-files-convert-"));
  process.env.STORAGE_LOCAL_DIR = path.join(tmpDir, "uploads");
  delete process.env.S3_BUCKET;
  delete process.env.STORAGE_DRIVER;
  (globalThis as unknown as { __oaStorage?: unknown }).__oaStorage = undefined;

  const role = await db.role.create({
    data: { key: "im-files-member", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2 },
  });
  for (const key of ["alice", "bob", "carol", "dave"]) {
    ids[key] = (await db.user.create({ data: { email: `${key}@im-files.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }

  ids.direct = (await getOrCreateDirect(db, ids.alice, ids.bob)).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "研发发布群", [ids.bob]))).id;
  ids.carolOnly = (await db.$transaction((tx) => createGroup(tx, ids.carol, "财务私密群", [ids.dave]))).id;
  ids.studioConv = (
    await db.conversation.create({
      data: { type: "DIRECT", studio: true, members: { create: [{ userId: ids.alice, role: "MEMBER" }] } },
    })
  ).id;

  // 在 direct 发 1 张图 + 1 个文件 + 1 个撤回文件
  const dImg = await putImFile(ids.direct, "bob", "首页截图.png", "image/png", PNG);
  ids.dImgAtt = dImg.att.id;
  ids.dImgMsg = dImg.msg.id;

  const dPdf = await putImFile(ids.direct, "alice", "季度报价单.pdf", "application/pdf", PDF);
  ids.dPdfAtt = dPdf.att.id;
  ids.dPdfMsg = dPdf.msg.id;

  const dRec = await putImFile(ids.direct, "alice", "撤回的草稿.pdf", "application/pdf", PDF);
  await recallMessage(db, dRec.msg.id, ids.alice);

  // 在 group 发 1 张图 + 1 个文件
  const gImg = await putImFile(ids.group, "alice", "发布架构图.png", "image/png", PNG);
  ids.gImgAtt = gImg.att.id;
  ids.gImgMsg = gImg.msg.id;

  const gPdf = await putImFile(ids.group, "bob", "上线检查清单.pdf", "application/pdf", PDF);
  ids.gPdfAtt = gPdf.att.id;
  ids.gPdfMsg = gPdf.msg.id;

  // carol 私密群里的文件（alice 不可见）
  await putImFile(ids.carolOnly, "carol", "季度报价单-机密.pdf", "application/pdf", PDF);

  // studio 会话里的文件（应被排除）
  const sKey = makeStorageKey("im", "studio文件.pdf");
  await getStorage().put(sKey, PDF, "application/pdf");
  const sAtt = await db.attachment.create({
    data: { key: sKey, filename: "studio文件.pdf", mimeType: "application/pdf", size: PDF.byteLength, uploaderId: ids.alice, conversationId: ids.studioConv },
  });
  await db.message.create({
    data: {
      conversationId: ids.studioConv,
      seq: 1,
      senderId: ids.alice,
      type: "FILE",
      content: JSON.stringify({ attachmentId: sAtt.id, url: `/api/im/files/${sAtt.id}`, filename: sAtt.filename, mimeType: sAtt.mimeType, size: sAtt.size }),
      text: "[文件] studio文件.pdf",
    },
  });

  // 创建云文档并分享到群聊
  const space = await db.space.create({ data: { name: "产品空间", visibility: "PUBLIC", createdById: ids.alice } });
  ids.sharedDoc = (
    await db.document.create({
      data: { spaceId: space.id, title: "2026 年度发布计划", kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice },
    })
  ).id;
  ids.sharedDocMsg = (
    await shareRefMessage(db, { ...actor("alice"), permissions: ["docs:view"] }, { conversationId: ids.group, refType: "document", refId: ids.sharedDoc })
  ).dto.id;

  ids.linkDocMsg = (
    await sendTextMessage(db, {
      conversationId: ids.direct,
      senderId: ids.bob,
      content: buildPlainTiptapDoc(`请审阅这篇方案 /docs/${ids.sharedDoc} 并在周五前反馈`),
    })
  ).dto.id;
});

after(async () => {
  await db.$disconnect();
  (globalThis as unknown as { __oaStorage?: unknown }).__oaStorage = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("跨会话聊天文件检索（searchImFiles / GET /api/im/files）", () => {
  it("仅返回当前人所在正常单聊/群聊的未撤回图片与文件，排除他人会话、studio 会话与已撤回消息", async () => {
    const res = await searchImFiles(db, ids.alice, {});
    const names = res.items.map((x) => x.fileName);
    assert.equal(res.items.length, 4);
    assert.ok(names.includes("首页截图.png"));
    assert.ok(names.includes("季度报价单.pdf"));
    assert.ok(names.includes("发布架构图.png"));
    assert.ok(names.includes("上线检查清单.pdf"));
    assert.ok(!names.includes("撤回的草稿.pdf"), "已撤回消息被排除");
    assert.ok(!names.includes("季度报价单-机密.pdf"), "他人会话文件被排除");
    assert.ok(!names.includes("studio文件.pdf"), "AI Studio 会话被排除");
    assert.deepEqual(
      res.conversations.map((c) => c.id).sort(),
      [ids.direct, ids.group].sort(),
    );
  });

  it("按类型（image / file）、文件名关键字 q、会话 conversationId 与游标分页精准筛选", async () => {
    const imgs = await searchImFiles(db, ids.alice, { kind: "image" });
    assert.equal(imgs.items.length, 2);
    assert.ok(imgs.items.every((x) => x.kind === "image"));

    const filesOnly = await searchImFiles(db, ids.alice, { kind: "file" });
    assert.equal(filesOnly.items.length, 2);
    assert.ok(filesOnly.items.every((x) => x.kind === "file"));

    // 按文件名搜图片（Message.text 只有 [图片]，必须按 Attachment.filename 命中）
    const qImg = await searchImFiles(db, ids.alice, { q: "架构图" });
    assert.deepEqual(qImg.items.map((x) => x.fileName), ["发布架构图.png"]);

    // 按文件名搜文档
    const qPdf = await searchImFiles(db, ids.alice, { q: "报价单" });
    assert.deepEqual(qPdf.items.map((x) => x.fileName), ["季度报价单.pdf"]);

    // 按会话过滤 + 传入无权会话返回空
    const byGroup = await searchImFiles(db, ids.alice, { conversationId: ids.group });
    assert.equal(byGroup.items.length, 2);
    assert.ok(byGroup.items.every((x) => x.conversationId === ids.group));
    const foreign = await searchImFiles(db, ids.alice, { conversationId: ids.carolOnly });
    assert.deepEqual(foreign.items, []);

    // 分页：limit=2 翻两页覆盖全部 4 条不重复
    const p1 = await searchImFiles(db, ids.alice, { limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    const p2 = await searchImFiles(db, ids.alice, { limit: 2, cursor: p1.nextCursor });
    assert.equal(p2.items.length, 2);
    assert.equal(new Set([...p1.items, ...p2.items].map((x) => x.attachmentId)).size, 4);
  });
});

describe("IM 图片 / 文件 / 分享云文档消息「转为任务」自动预填与入库", () => {
  it("前端预填模型：图片 / 文件预填 imFiles；分享云文档预填 docs 并优化「分享了文档」默认标题", () => {
    const imgPrefill = prefillAttachmentsFromMessage({
      id: "m1",
      conversationId: "c1",
      type: "IMAGE",
      text: "[图片]",
      content: { attachmentId: "att1", url: "/api/im/files/att1", filename: "首页截图.png", mimeType: "image/png", size: 123 },
    });
    assert.equal(imgPrefill.imFiles.length, 1);
    assert.equal(imgPrefill.imFiles[0].attachmentId, "att1");
    assert.equal(imgPrefill.imFiles[0].isImage, true);

    const sharedMsg: Pick<MessageDTO, "id" | "conversationId" | "type" | "text" | "content" | "links"> = {
      id: "m2",
      conversationId: "c1",
      type: "TEXT",
      text: "分享了文档",
      content: null,
      links: [{ type: "document", id: "doc123" }],
    };
    const docPrefill = prefillAttachmentsFromMessage(sharedMsg);
    assert.deepEqual(docPrefill.docs, [{ docId: "doc123" }]);

    const draftNoTitle = taskDraftFromMessage(sharedMsg);
    assert.notEqual(draftNoTitle.title, "分享了文档");
    assert.equal(draftNoTitle.title, "跟进云文档");

    const draftWithTitle = taskDraftFromMessage(sharedMsg, { docTitle: "2026 年度发布计划" });
    assert.equal(draftWithTitle.title, "处理文档：2026 年度发布计划");
  });

  it("图片宽高只收 1–20000 的整数：表单里的文字和内部传的数字同一套规则，其余当作没有", () => {
    for (const ok of ["1", " 640 ", "20000", 1, 640, 20000]) assert.equal(parseImageDim(ok), Number(ok));
    for (const bad of [null, undefined, "", "  ", "abc", "1.5", "0", "-1", "20001", 0, -1, 1.5, 20001, Number.NaN, new File([], "a.png")]) assert.equal(parseImageDim(bad), null);
  });

  it("服务端 createTaskFromMessage：图片 / 文件 / 分享云文档消息自动写入对应 TaskAttachment；显式传空数组时尊重用户移除", async () => {
    // 1. 图片消息转任务 -> 自动挂载 IM_FILE
    const fromImg = await createTaskFromMessage(db, actor("alice"), {
      conversationId: ids.direct,
      messageId: ids.dImgMsg,
      title: "修复首页样式问题",
    });
    const imgAtts = await db.taskAttachment.findMany({ where: { taskId: fromImg.taskId } });
    assert.equal(imgAtts.length, 1);
    assert.equal(imgAtts[0].kind, "IM_FILE");
    assert.equal(imgAtts[0].imAttachmentId, ids.dImgAtt);

    // 2. 文件消息转任务 -> 自动挂载 IM_FILE
    const fromPdf = await createTaskFromMessage(db, actor("alice"), {
      conversationId: ids.group,
      messageId: ids.gPdfMsg,
      title: "核对上线检查清单",
    });
    const pdfAtts = await db.taskAttachment.findMany({ where: { taskId: fromPdf.taskId } });
    assert.equal(pdfAtts.length, 1);
    assert.equal(pdfAtts[0].kind, "IM_FILE");
    assert.equal(pdfAtts[0].imAttachmentId, ids.gPdfAtt);

    // 3. 分享云文档消息转任务 -> 自动挂载 DOC
    const fromSharedDoc = await createTaskFromMessage(db, actor("alice"), {
      conversationId: ids.group,
      messageId: ids.sharedDocMsg,
      title: "处理文档：2026 年度发布计划",
    });
    const docAtts = await db.taskAttachment.findMany({ where: { taskId: fromSharedDoc.taskId } });
    assert.equal(docAtts.length, 1);
    assert.equal(docAtts[0].kind, "DOC");
    assert.equal(docAtts[0].docId, ids.sharedDoc);

    // 4. 文本正文含 /docs/<id> 链接转任务 -> 自动挂载 DOC
    const fromLinkDoc = await createTaskFromMessage(db, actor("alice"), {
      conversationId: ids.direct,
      messageId: ids.linkDocMsg,
      title: "审阅发布方案",
    });
    const linkDocAtts = await db.taskAttachment.findMany({ where: { taskId: fromLinkDoc.taskId } });
    assert.equal(linkDocAtts.length, 1);
    assert.equal(linkDocAtts[0].kind, "DOC");
    assert.equal(linkDocAtts[0].docId, ids.sharedDoc);

    // 5. 显式传空数组 imItems: [] 时不自动挂载（用户在弹窗中主动移除）
    const removedInDialog = await createTaskFromMessage(db, actor("alice"), {
      conversationId: ids.direct,
      messageId: ids.dPdfMsg,
      title: "无需带附件的任务",
      imItems: [],
      docIds: [],
    });
    assert.equal(await db.taskAttachment.count({ where: { taskId: removedInDialog.taskId } }), 0);
  });
});
