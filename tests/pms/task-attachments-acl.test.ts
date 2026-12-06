// 任务附件与关联资料（UPLOAD / DOC / IM_FILE / INLINE）权限、隐私隔离、安全流式读取、级联清盘与 0022 迁移测试
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { createGroup, getOrCreateDirect, recallMessage, sendAttachmentMessage } from "@/lib/im/service";
import { getStorage, makeStorageKey } from "@/lib/storage";
import * as pms from "@/lib/pms/service";
import {
  attachDocsToTask,
  attachImFilesToTask,
  deleteTaskAttachment,
  listTaskAttachments,
  resolveTaskUploadPath,
  TaskAttachmentError,
  taskAttachmentFileResponse,
  uploadTaskAttachment,
  type TaskAttachmentActor,
} from "@/lib/pms/task-attachments";
import { migrate } from "../../server/desktop/migrate";

// 合法 1×1 PNG（通过魔数 + 扩展名双校验）
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
const VALID_MD = Buffer.from("# 设计说明\n\n这是 Markdown 附件正文。\n", "utf8");

let tmpDir = "";
const ids: Record<string, string> = {};

const actor = (key: string, extraPerms: string[] = []): TaskAttachmentActor => ({
  id: ids[key],
  name: key === "alice" ? "张明" : key === "bob" ? "李华" : key === "carol" ? "王敏" : "赵强",
  departmentId: null,
  dataScopes: { ...DEFAULT_DATA_SCOPES, pms: "SELF" },
  permissions: ["pms:view", "docs:view", ...extraPerms],
});

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-task-att-acl-"));
  process.env.ATTACHMENT_DIR = path.join(tmpDir, "attachments");
  process.env.STORAGE_LOCAL_DIR = path.join(tmpDir, "im-uploads");
  delete process.env.S3_BUCKET;
  delete process.env.STORAGE_DRIVER;
  (globalThis as unknown as { __oaStorage?: unknown }).__oaStorage = undefined;

  const role = await db.role.create({
    data: { key: "att-acl-member", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2 },
  });
  for (const key of ["alice", "bob", "carol", "dave"]) {
    const name = key === "alice" ? "张明" : key === "bob" ? "李华" : key === "carol" ? "王敏" : "赵强";
    ids[key] = (
      await db.user.create({
        data: { email: `${key}@task-att.test`, name, passwordHash: "x", roleId: role.id },
      })
    ).id;
  }

  // 创建公开空间 & alice 私有空间云文档
  const pubSpace = await db.space.create({
    data: { name: "公共产品空间", visibility: "PUBLIC", createdById: ids.alice },
  });
  const privSpace = await db.space.create({
    data: {
      name: "财务机密空间",
      visibility: "PRIVATE",
      createdById: ids.alice,
      members: { create: [{ userId: ids.alice, role: "owner" }] },
    },
  });
  ids.pubDoc = (
    await db.document.create({
      data: { spaceId: pubSpace.id, title: "年度产品路线图", kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice },
    })
  ).id;
  ids.privDoc = (
    await db.document.create({
      data: { spaceId: privSpace.id, title: "绝密薪酬调整方案2026", kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice },
    })
  ).id;
  ids.rowDoc = (
    await db.document.create({
      data: { spaceId: pubSpace.id, title: "多维表格单行", kind: "row", content: "{}", createdById: ids.alice, updatedById: ids.alice },
    })
  ).id;

  // 创建 alice & dave 的私密小群（bob / carol 均不在该群内！）
  ids.secretGroup = (
    await db.$transaction((tx) => createGroup(tx, ids.alice, "核心高管绝密群", [ids.dave]))
  ).id;

  // dave 在私密小群中发了一张图片、一份 PDF、以及一条随后被撤回的文件消息
  const storage = getStorage();
  const imgKey = makeStorageKey("im", "架构图.png");
  await storage.put(imgKey, VALID_PNG, "image/png");
  const imImgAtt = await db.attachment.create({
    data: {
      key: imgKey,
      filename: "架构图.png",
      mimeType: "image/png",
      size: VALID_PNG.byteLength,
      width: 1,
      height: 1,
      uploaderId: ids.dave,
      conversationId: ids.secretGroup,
    },
  });
  ids.imImgAtt = imImgAtt.id;
  ids.imImgMsg = (await sendAttachmentMessage(db, { conversationId: ids.secretGroup, senderId: ids.dave, attachmentId: imImgAtt.id })).dto.id;

  const pdfKey = makeStorageKey("im", "机密合同.pdf");
  await storage.put(pdfKey, VALID_PDF, "application/pdf");
  const imPdfAtt = await db.attachment.create({
    data: {
      key: pdfKey,
      filename: "机密合同.pdf",
      mimeType: "application/pdf",
      size: VALID_PDF.byteLength,
      uploaderId: ids.dave,
      conversationId: ids.secretGroup,
    },
  });
  ids.imPdfAtt = imPdfAtt.id;
  ids.imPdfMsg = (await sendAttachmentMessage(db, { conversationId: ids.secretGroup, senderId: ids.dave, attachmentId: imPdfAtt.id })).dto.id;

  const recKey = makeStorageKey("im", "已撤回附件.pdf");
  await storage.put(recKey, VALID_PDF, "application/pdf");
  const recAtt = await db.attachment.create({
    data: {
      key: recKey,
      filename: "已撤回附件.pdf",
      mimeType: "application/pdf",
      size: VALID_PDF.byteLength,
      uploaderId: ids.dave,
      conversationId: ids.secretGroup,
    },
  });
  ids.recalledAtt = recAtt.id;
  const recMsg = (await sendAttachmentMessage(db, { conversationId: ids.secretGroup, senderId: ids.dave, attachmentId: recAtt.id })).dto;
  ids.recalledMsg = recMsg.id;
  await recallMessage(db, recMsg.id, ids.dave);

  // carol 与 dave 的单聊（alice 不在其中，用来测伪造关联拦截）
  ids.carolDirect = (await getOrCreateDirect(db, ids.carol, ids.dave)).id;
  const foreignKey = makeStorageKey("im", "他人私聊文件.pdf");
  await storage.put(foreignKey, VALID_PDF, "application/pdf");
  const foreignAtt = await db.attachment.create({
    data: {
      key: foreignKey,
      filename: "他人私聊文件.pdf",
      mimeType: "application/pdf",
      size: VALID_PDF.byteLength,
      uploaderId: ids.carol,
      conversationId: ids.carolDirect,
    },
  });
  ids.foreignAtt = foreignAtt.id;
  ids.foreignMsg = (await sendAttachmentMessage(db, { conversationId: ids.carolDirect, senderId: ids.carol, attachmentId: foreignAtt.id })).dto.id;

  // alice 创建独立任务，邀请 bob 作为协作人（carol 无权查看该任务）
  const task = await pms.createTask(db, actor("alice"), null, {
    title: "Q4 架构升级与安全评审",
    collaboratorIds: [ids.bob],
  });
  ids.task = task.id;
});

after(async () => {
  await db.$disconnect();
  (globalThis as unknown as { __oaStorage?: unknown }).__oaStorage = undefined;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("任务附件 UPLOAD / INLINE：魔数校验、安全流式读取与作用域隔离", () => {
  it("本地上传支持图片与文档（魔数不符 / 空文件被拒）；INLINE 仅接受安全图片且不污染显式附件列表", async () => {
    const imgDto = await uploadTaskAttachment(db, actor("alice"), ids.task, { name: "原型图.png", bytes: VALID_PNG, width: 1, height: 1 });
    assert.equal(imgDto.kind, "UPLOAD");
    assert.equal(imgDto.scope, "ATTACHMENT");
    assert.equal(imgDto.isImage, true);
    assert.ok(imgDto.url?.includes(`/api/pms/tasks/${ids.task}/attachments/${imgDto.id}/file`));
    ids.uploadImg = imgDto.id;

    const mdDto = await uploadTaskAttachment(db, actor("alice"), ids.task, { name: "设计说明.md", bytes: VALID_MD });
    assert.equal(mdDto.kind, "UPLOAD");
    assert.equal(mdDto.isImage, false);
    ids.uploadMd = mdDto.id;

    // 伪造扩展名（纯文本冒充 PNG）被 checkUpload 拦截
    await assert.rejects(
      uploadTaskAttachment(db, actor("alice"), ids.task, { name: "fake.png", bytes: Buffer.from("not-a-png") }),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 415,
    );

    // INLINE 拒绝非图片 PDF
    await assert.rejects(
      uploadTaskAttachment(db, actor("alice"), ids.task, { name: "doc.pdf", bytes: VALID_PDF }, { scope: "INLINE" }),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 415,
    );

    // INLINE 上传 PNG 成功，且不出现在默认 ATTACHMENT 列表
    const inlineDto = await uploadTaskAttachment(db, actor("alice"), ids.task, { name: "评论截图.png", bytes: VALID_PNG }, { scope: "INLINE" });
    assert.equal(inlineDto.scope, "INLINE");
    ids.inlineImg = inlineDto.id;

    const visibleList = await listTaskAttachments(db, actor("bob"), ids.task);
    assert.ok(visibleList.some((a) => a.id === imgDto.id));
    assert.ok(visibleList.some((a) => a.id === mdDto.id));
    assert.ok(!visibleList.some((a) => a.id === inlineDto.id), "INLINE 插图不得污染显式附件列表");

    // 协作人 bob 可通过统一路由流式读取显式与 INLINE 附件，支持 Range 206 与 ETag 304；无关人员 carol 返回 404
    const resFull = await taskAttachmentFileResponse(db, actor("bob"), ids.task, inlineDto.id, {});
    assert.equal(resFull.status, 200);
    assert.equal(resFull.headers.get("x-content-type-options"), "nosniff");
    assert.match(resFull.headers.get("content-security-policy") ?? "", /sandbox/);
    const etag = resFull.headers.get("etag");
    assert.ok(etag);
    const bytes = new Uint8Array(await resFull.arrayBuffer());
    assert.deepEqual(Buffer.from(bytes), VALID_PNG);

    const res304 = await taskAttachmentFileResponse(db, actor("bob"), ids.task, inlineDto.id, { ifNoneMatch: etag });
    assert.equal(res304.status, 304);

    const resRange = await taskAttachmentFileResponse(db, actor("bob"), ids.task, mdDto.id, { range: "bytes=0-7" });
    assert.equal(resRange.status, 206);
    assert.equal((await resRange.arrayBuffer()).byteLength, 8);

    const resCarol = await taskAttachmentFileResponse(db, actor("carol"), ids.task, inlineDto.id, {});
    assert.equal(resCarol.status, 404);
    await assert.rejects(listTaskAttachments(db, actor("carol"), ids.task), (e: unknown) => e instanceof TaskAttachmentError && e.status === 404);
  });
});

describe("1A 聊天文件跨成员共享与隐私铁律（IM_FILE）", () => {
  it("alice 关联私密小群文件后，不在群里的协作人 bob 可正常预览下载且 JSON 0 泄露会话名/发送人；无关第三人 carol 返回 404", async () => {
    const attached = await attachImFilesToTask(db, actor("alice"), ids.task, [
      { attachmentId: ids.imImgAtt, conversationId: ids.secretGroup, messageId: ids.imImgMsg },
      { attachmentId: ids.imPdfAtt, conversationId: ids.secretGroup, messageId: ids.imPdfMsg },
    ]);
    assert.equal(attached.length, 2);
    const [imImg, imPdf] = attached;
    ids.taskImImg = imImg.id;
    ids.taskImPdf = imPdf.id;

    // 同一聊天附件重复关联自动去重
    const dup = await attachImFilesToTask(db, actor("alice"), ids.task, [
      { attachmentId: ids.imImgAtt, conversationId: ids.secretGroup, messageId: ids.imImgMsg },
    ]);
    assert.equal(dup.length, 0);

    // 1) 原会话成员 alice 可拿到 sourceMessageHref 定位原消息
    const listForAlice = await listTaskAttachments(db, actor("alice"), ids.task);
    const aliceIm = listForAlice.find((a) => a.id === imImg.id)!;
    assert.ok(aliceIm.sourceMessageHref?.startsWith(`/messages/${ids.secretGroup}`), "原会话成员可拿到定位链接");

    // 2) 非原会话成员的协作人 bob：正常看到文件本身，但 JSON 中 0 泄露原会话名「核心高管绝密群」、原发言人「赵强」、或会话 ID
    const listForBob = await listTaskAttachments(db, actor("bob"), ids.task);
    const bobImImg = listForBob.find((a) => a.id === imImg.id)!;
    const bobImPdf = listForBob.find((a) => a.id === imPdf.id)!;
    assert.equal(bobImImg.fileName, "架构图.png");
    assert.equal(bobImImg.sourceMessageHref, null, "非原会话成员绝不拿到原消息链接");
    assert.equal(bobImPdf.sourceMessageHref, null);
    const serialized = JSON.stringify([bobImImg, bobImPdf]);
    assert.equal(serialized.includes("核心高管绝密群"), false, "不得泄露原群聊名称");
    assert.equal(serialized.includes("赵强"), false, "不得泄露原聊天发送人姓名");
    assert.equal(serialized.includes(ids.secretGroup), false, "不得泄露原会话 ID");
    assert.equal(serialized.includes(ids.imImgMsg), false, "不得泄露原消息 ID");

    // 3) bob 通过统一受控路由流式读取图片和 PDF（PDF 不带 sandbox CSP 以便内置阅读器渲染）
    const resImg = await taskAttachmentFileResponse(db, actor("bob"), ids.task, imImg.id, {});
    assert.equal(resImg.status, 200);
    assert.deepEqual(Buffer.from(await resImg.arrayBuffer()), VALID_PNG);

    const resPdf = await taskAttachmentFileResponse(db, actor("bob"), ids.task, imPdf.id, {});
    assert.equal(resPdf.status, 200);
    assert.equal(resPdf.headers.get("content-type"), "application/pdf");
    assert.equal(resPdf.headers.get("content-security-policy"), null, "PDF 响应不加 sandbox CSP");
    assert.deepEqual(Buffer.from(await resPdf.arrayBuffer()), VALID_PDF);

    // 4) 无权查看任务的 carol 访问 IM_FILE 流返回 404
    const resCarol = await taskAttachmentFileResponse(db, actor("carol"), ids.task, imPdf.id, {});
    assert.equal(resCarol.status, 404);
  });

  it("非会话成员伪造 imAttachmentId 关联被 403 拦截；已撤回消息拒绝关联", async () => {
    // alice 不在 carol-dave 单聊中，试图伪造关联他人聊天文件 -> 403
    await assert.rejects(
      attachImFilesToTask(db, actor("alice"), ids.task, [
        { attachmentId: ids.foreignAtt, conversationId: ids.carolDirect, messageId: ids.foreignMsg },
      ]),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 403,
    );

    // 传自己的群 ID 但混入他人单聊的 attachmentId -> 403
    await assert.rejects(
      attachImFilesToTask(db, actor("alice"), ids.task, [
        { attachmentId: ids.foreignAtt, conversationId: ids.secretGroup },
      ]),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 403,
    );

    // 已撤回的消息拒绝关联 -> 422
    await assert.rejects(
      attachImFilesToTask(db, actor("alice"), ids.task, [
        { attachmentId: ids.recalledAtt, conversationId: ids.secretGroup, messageId: ids.recalledMsg },
      ]),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 422,
    );
  });
});

describe("OA 云文档关联（DOC）：实时权限水合与防泄露", () => {
  it("alice 关联公开+私有云文档后，无私有空间权限的 bob 看到 forbidden 锁标且 0 泄露私有文档标题；不支持 row 与重复关联", async () => {
    const added = await attachDocsToTask(db, actor("alice"), ids.task, [ids.pubDoc, ids.privDoc, ids.pubDoc]);
    assert.equal(added.length, 2, "同一次请求内重复 docId 去重");

    // 再次关联同一文档自动跳过
    const again = await attachDocsToTask(db, actor("alice"), ids.task, [ids.pubDoc]);
    assert.equal(again.length, 0);

    // row 类型文档拒绝关联
    await assert.rejects(
      attachDocsToTask(db, actor("alice"), ids.task, [ids.rowDoc]),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 422,
    );

    // bob 无权访问 privDoc，试图主动关联 privDoc 被 403 拦截
    await assert.rejects(
      attachDocsToTask(db, actor("bob"), ids.task, [ids.privDoc]),
      (e: unknown) => e instanceof TaskAttachmentError && e.status === 403,
    );

    // bob 查看任务附件列表：公开文档正常显示，私有文档为 forbidden 且完全不泄露「绝密薪酬调整方案2026」
    const bobList = await listTaskAttachments(db, actor("bob"), ids.task);
    const pub = bobList.find((a) => a.docId === ids.pubDoc)!;
    const priv = bobList.find((a) => a.docId === ids.privDoc)!;
    assert.equal(pub.doc?.status, "ok");
    assert.equal(pub.fileName, "年度产品路线图");
    assert.equal(priv.doc?.status, "forbidden");
    assert.equal(priv.fileName, "无权限访问的文档");
    assert.equal(JSON.stringify(priv).includes("绝密薪酬"), false, "绝不泄露无权访问的私有文档标题");
  });
});

describe("删除附件与删除任务的磁盘文件物理清理 + 0022 迁移验证", () => {
  it("删除单个 UPLOAD 附件同步清理磁盘文件；删除任务后剩余 UPLOAD 与 INLINE 磁盘文件全部物理清除，原 IM 存储文件保留", async () => {
    const mdRow = await db.taskAttachment.findUniqueOrThrow({ where: { id: ids.uploadMd } });
    const imgRow = await db.taskAttachment.findUniqueOrThrow({ where: { id: ids.uploadImg } });
    const inlineRow = await db.taskAttachment.findUniqueOrThrow({ where: { id: ids.inlineImg } });
    const mdDisk = resolveTaskUploadPath(mdRow.storagePath!);
    const imgDisk = resolveTaskUploadPath(imgRow.storagePath!);
    const inlineDisk = resolveTaskUploadPath(inlineRow.storagePath!);
    assert.equal(fs.existsSync(mdDisk), true);
    assert.equal(fs.existsSync(imgDisk), true);
    assert.equal(fs.existsSync(inlineDisk), true);

    // 删除单个附件：磁盘文件即刻清除
    await deleteTaskAttachment(db, actor("alice"), ids.task, ids.uploadMd);
    assert.equal(fs.existsSync(mdDisk), false, "删除 UPLOAD 附件后磁盘文件立即清除");

    // 删除整个任务：级联清除 DB 行与磁盘上剩余的 UPLOAD + INLINE 文件，但不删除 IM 原文件
    await pms.deleteTask(db, actor("alice"), ids.task);
    assert.equal(await db.taskAttachment.count({ where: { taskId: ids.task } }), 0);
    assert.equal(fs.existsSync(imgDisk), false, "删除任务后显式 UPLOAD 文件已物理清除");
    assert.equal(fs.existsSync(inlineDisk), false, "删除任务后 INLINE 内联图片已物理清除");

    const imAttStillExists = await db.attachment.findUnique({ where: { id: ids.imImgAtt } });
    assert.ok(imAttStillExists, "删除任务不影响原聊天 Attachment");
    const imObj = await getStorage().get(imAttStillExists.key);
    assert.ok(imObj, "原聊天存储文件保持完整");
  });

  it("0022_task_attachments.sql 迁移可从 0001..0022 全量无错重放，且 TaskAttachment 外键级联规则正确", () => {
    const migDir = path.resolve(process.cwd(), "desktop/migrations");
    const files = fs.readdirSync(migDir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    assert.ok(files.includes("0022_task_attachments.sql"));
    const dbFile = path.join(tmpDir, "mig22.db");
    const applied = migrate(dbFile, migDir, path.join(tmpDir, "mig22-bak"));
    assert.deepEqual(applied, files);

    const raw = new Database(dbFile);
    try {
      raw.pragma("foreign_keys = ON");
      const fks = raw.prepare(`PRAGMA foreign_key_list("TaskAttachment")`).all() as Array<{ table: string; from: string; on_delete: string }>;
      assert.ok(fks.some((f) => f.from === "taskId" && f.table === "Task" && f.on_delete === "CASCADE"));
      assert.ok(fks.some((f) => f.from === "imAttachmentId" && f.table === "Attachment" && f.on_delete === "SET NULL"));
    } finally {
      raw.close();
    }
  });
});
