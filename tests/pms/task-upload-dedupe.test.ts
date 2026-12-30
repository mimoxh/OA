// 任务附件同名自动重命名：纯函数规则、按 (taskId, scope) 隔离、并发不重名、审计记最终名、失败与中断不留临时文件
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { runSqliteImmediateTx } from "@/lib/orca/v3/tx";
import * as pms from "@/lib/pms/service";
import {
  addTaskAttachment,
  ATTACHMENT_NAME_MAX,
  clampAttachmentFileName,
  dedupeAttachmentFileName,
  taskFilesDir,
  uploadTaskAttachment,
  writeTaskUploadFile,
  type TaskAttachmentActor,
} from "@/lib/pms/task-attachments";
import type { TaskAttachmentScope } from "@/lib/pms/task-attachment-types";
import { attachStagedTaskMedia, stageTaskUpload } from "@/lib/pms/task-staged-media";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

let tmpDir = "";
let userId = "";
const actor = (): TaskAttachmentActor => ({
  id: userId,
  name: "张明",
  departmentId: null,
  dataScopes: { ...DEFAULT_DATA_SCOPES, pms: "SELF" },
  permissions: ["pms:view", "docs:view"],
});
const newTask = async (title: string) => (await pms.createTask(db, actor(), null, { title })).id;
const upload = (taskId: string, name: string, scope: TaskAttachmentScope = "ATTACHMENT", bytes: Buffer = PDF, signal?: AbortSignal) =>
  uploadTaskAttachment(db, actor(), taskId, { name, bytes }, { scope, signal });
const filesOnDisk = () => (fs.existsSync(taskFilesDir()) ? fs.readdirSync(taskFilesDir()).sort() : []);

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-task-dedupe-"));
  process.env.ATTACHMENT_DIR = path.join(tmpDir, "attachments");
  const role = await db.role.create({ data: { key: "dedupe-member", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2 } });
  userId = (await db.user.create({ data: { email: "dedupe@task.test", name: "张明", passwordHash: "x", roleId: role.id } })).id;
});

after(async () => {
  await db.$disconnect();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("dedupeAttachmentFileName", () => {
  it("不冲突时原样返回；冲突时取最小可用序号，大小写不敏感", () => {
    assert.equal(dedupeAttachmentFileName("a.pdf", []), "a.pdf");
    assert.equal(dedupeAttachmentFileName("a.pdf", ["a.pdf"]), "a (1).pdf");
    assert.equal(dedupeAttachmentFileName("a.pdf", ["a.pdf", "a (1).pdf"]), "a (2).pdf");
    assert.equal(dedupeAttachmentFileName("a.pdf", ["a.pdf", "a (2).pdf"]), "a (1).pdf");
    assert.equal(dedupeAttachmentFileName("Report.PDF", ["report.pdf", "REPORT (1).pdf"]), "Report (2).PDF");
    assert.equal(dedupeAttachmentFileName("a (1).pdf", ["a (1).pdf"]), "a (1) (1).pdf");
  });

  it("没有扩展名、仅以点开头、多个点的文件名", () => {
    assert.equal(dedupeAttachmentFileName("README", ["readme"]), "README (1)");
    assert.equal(dedupeAttachmentFileName(".env", [".env"]), ".env (1)");
    assert.equal(dedupeAttachmentFileName("site.tar.gz", ["site.tar.gz"]), "site.tar (1).gz");
    assert.equal(dedupeAttachmentFileName("结尾有点.", ["结尾有点."]), "结尾有点. (1)");
  });

  it("同一个字的组合与分解写法（macOS 文件名）算同名", () => {
    assert.equal(dedupeAttachmentFileName("caf\u00e9.pdf", ["cafe\u0301.pdf"]), "caf\u00e9 (1).pdf");
  });

  it("超长时只截主体，扩展名与序号都保留，且不切断代理对", () => {
    const long = `${"长".repeat(300)}.pdf`;
    const first = dedupeAttachmentFileName(long, []);
    assert.equal(first.length, ATTACHMENT_NAME_MAX);
    assert.ok(first.endsWith("长.pdf"));
    const second = dedupeAttachmentFileName(long, [first]);
    assert.equal(second.length, ATTACHMENT_NAME_MAX);
    assert.ok(second.endsWith("长 (1).pdf"));
    const emoji = dedupeAttachmentFileName(`${"😀".repeat(150)}.pdf`, []);
    assert.ok(emoji.length <= ATTACHMENT_NAME_MAX && emoji.isWellFormed() && emoji.endsWith(".pdf"));
    const noExt = clampAttachmentFileName("x".repeat(260));
    assert.equal(noExt.length, ATTACHMENT_NAME_MAX);
  });
});

describe("上传落库时的同名处理", () => {
  it("同任务同用途递增；返回值、数据库与审计都是最终名", async () => {
    const taskId = await newTask("同名递增");
    assert.equal((await upload(taskId, "需求.pdf")).fileName, "需求.pdf");
    const second = await upload(taskId, "需求.PDF");
    assert.equal(second.fileName, "需求 (1).PDF");
    assert.equal((await upload(taskId, "需求.pdf")).fileName, "需求 (2).pdf");
    assert.equal((await db.taskAttachment.findUniqueOrThrow({ where: { id: second.id } })).fileName, "需求 (1).PDF");
    const details = (await db.auditLog.findMany({ where: { entityId: taskId, action: "attachment_added" } })).map((a) => a.detail);
    assert.ok(details.some((d) => d?.includes("「需求 (1).PDF」")), details.join("\n"));
  });

  it("不同用途、不同任务互不影响", async () => {
    const [a, b] = [await newTask("甲"), await newTask("乙")];
    assert.equal((await upload(a, "图.png", "ATTACHMENT", PNG)).fileName, "图.png");
    assert.equal((await upload(a, "图.png", "INLINE", PNG)).fileName, "图.png");
    assert.equal((await upload(a, "图.png", "COMMENT", PNG)).fileName, "图.png");
    assert.equal((await upload(b, "图.png", "ATTACHMENT", PNG)).fileName, "图.png");
    assert.equal((await upload(a, "图.png", "COMMENT", PNG)).fileName, "图 (1).png");
  });

  it("只和上传的文件比：云文档标题不参与，否则重命名会泄露别人看不到的标题", async () => {
    const taskId = await newTask("云文档同名");
    await runSqliteImmediateTx(db, (tx) => addTaskAttachment(tx, userId, { taskId, kind: "DOC", scope: "ATTACHMENT", fileName: "薪酬.pdf", mimeType: "application/x-oa-doc", size: 0, sortOrder: 0 }));
    assert.equal((await upload(taskId, "薪酬.pdf")).fileName, "薪酬.pdf");
  });

  it("并发上传同名文件没有重复名", async () => {
    const taskId = await newTask("并发");
    const names = (await Promise.all(Array.from({ length: 8 }, () => upload(taskId, "并发.pdf")))).map((d) => d.fileName);
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 8);
    assert.deepEqual([...names].sort(), ["并发.pdf", ...Array.from({ length: 7 }, (_, i) => `并发 (${i + 1}).pdf`)].sort());
  });

  it("超过 200 字的文件名仍能上传，扩展名不丢", async () => {
    const taskId = await newTask("超长");
    const { fileName } = await upload(taskId, `${"n".repeat(240)}.pdf`);
    assert.equal(fileName.length, ATTACHMENT_NAME_MAX);
    assert.ok(fileName.endsWith(".pdf"));
  });

  it("暂存时保留原名，挂到任务上才统一重命名", async () => {
    const taskId = await newTask("暂存");
    await upload(taskId, "方案.pdf");
    const staged = [await stageTaskUpload(db, actor(), { name: "方案.pdf", bytes: PDF }), await stageTaskUpload(db, actor(), { name: "方案.pdf", bytes: PDF })];
    assert.deepEqual(staged.map((s) => s.fileName), ["方案.pdf", "方案.pdf"]);
    const { attachmentIds } = await runSqliteImmediateTx(db, (tx) => attachStagedTaskMedia(tx, actor(), taskId, { attachmentTokens: staged.map((s) => s.token) }));
    const rows = await db.taskAttachment.findMany({ where: { id: { in: attachmentIds } }, orderBy: { sortOrder: "asc" } });
    assert.deepEqual(rows.map((r) => r.fileName), ["方案 (1).pdf", "方案 (2).pdf"]);
  });
});

describe("中断与写盘失败不留文件", () => {
  it("请求已中断：不落库也不留文件", async () => {
    const taskId = await newTask("中断");
    const before = filesOnDisk();
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(upload(taskId, "中断.pdf", "ATTACHMENT", PDF, ctrl.signal));
    assert.equal(await db.taskAttachment.count({ where: { taskId } }), 0);
    assert.deepEqual(filesOnDisk(), before);
  });

  it("写盘途中中断：删掉 .tmp- 文件", async () => {
    const before = filesOnDisk();
    const ctrl = new AbortController();
    const pending = writeTaskUploadFile(new Uint8Array(32 * 1024 * 1024), ctrl.signal);
    ctrl.abort();
    await assert.rejects(pending);
    assert.deepEqual(filesOnDisk(), before);
  });

  it("改名失败：删掉 .tmp- 文件", async (t) => {
    const before = filesOnDisk();
    t.mock.method(fs.promises, "rename", async () => {
      throw new Error("磁盘已满");
    });
    await assert.rejects(writeTaskUploadFile(PDF), /磁盘已满/);
    assert.deepEqual(filesOnDisk(), before);
  });
});
