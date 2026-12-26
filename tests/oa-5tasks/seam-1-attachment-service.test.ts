// Seam 1（PRJ001-23）任务附件服务：增删留痕与扫描钩子（#18）、聊天消息撤回后不可再读（#19）、评论带文档与删评论清理（#20）。
// 只从对外入口观察：附件 / 暂存 / 文件路由、评论 Server Action、任务页、审计列表查询；登录态之外全是真实代码与真实库。
import "./setup-db";
import { drainAfterTasks, loadCurrentUser, renderPage, setSessionUser } from "./render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { recallMessageAction } from "@/app/(app)/messages/actions";
import { addTaskComment, deleteTaskComment } from "@/app/(app)/pms/actions";
import TaskPage from "@/app/(app)/pms/tasks/[id]/page";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import { DELETE as deleteAttachmentRoute } from "@/app/api/pms/tasks/[taskId]/attachments/[attachmentId]/route";
import { GET as fileRoute } from "@/app/api/pms/tasks/[taskId]/attachments/[attachmentId]/file/route";
import { GET as listRoute, POST as addRoute } from "@/app/api/pms/tasks/[taskId]/attachments/route";
import { POST as stageRoute } from "@/app/api/pms/tasks/staged-uploads/route";
import { auditActionLabel } from "@/lib/audit-labels";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { db } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import * as pms from "@/lib/pms/service";
import type { TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import { MD, PDF, PNG, sendChatFile, startRealtimeSink, tempStorage } from "./files";
import { all, byAttr, loadModule, pending } from "./support";

type AttachmentScanner = (file: { fileName: string; mimeType: string; bytes: Uint8Array; actorId: string }) => Promise<{ ok: true } | { ok: false; reason: string }>;
type ScanModule = { registerAttachmentScanner: (scanner: AttachmentScanner) => () => void };

const storage = tempStorage();
const ids: Record<string, string> = {};
let stopRealtime: () => Promise<void>;
const PRIVATE_TITLE = "绝密薪酬调整方案";
const GROUP_NAME = "核心高管群";

async function as<T>(who: string, run: () => Promise<T>): Promise<T> {
  setSessionUser(ids[who]);
  try {
    const result = await run();
    await drainAfterTasks();
    return result;
  } finally {
    setSessionUser(null);
  }
}

const url = (path: string) => new URL(path, "http://oa.test");
const taskCtx = (taskId: string) => ({ params: Promise.resolve({ taskId }) });
const jsonOf = async (res: Response) => ({ status: res.status, body: (await res.json()) as { attachments?: TaskAttachmentDTO[]; error?: string } });

const filesForm = (name: string, bytes: Buffer, scope?: string) => {
  const form = new FormData();
  if (scope) form.set("scope", scope);
  form.append("files", new File([new Uint8Array(bytes)], name));
  return form;
};
const post = (who: string, taskId: string, body: FormData | object) =>
  as(who, async () =>
    jsonOf(
      await addRoute(
        new NextRequest(url(`/api/pms/tasks/${taskId}/attachments`), body instanceof FormData ? { method: "POST", body } : { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
        taskCtx(taskId),
      ),
    ),
  );
/** 上传一个文件，必须成功 */
async function upload(who: string, taskId: string, name: string, bytes: Buffer, scope?: string): Promise<TaskAttachmentDTO> {
  const res = await post(who, taskId, filesForm(name, bytes, scope));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.attachments![0];
}
const list = async (who: string, taskId: string, scope = "ATTACHMENT") =>
  (await as(who, async () => jsonOf(await listRoute(new NextRequest(url(`/api/pms/tasks/${taskId}/attachments?scope=${scope}`)), taskCtx(taskId))))).body.attachments ?? [];
const open = (who: string, att: { taskId: string; id: string }, init: { download?: boolean; headers?: Record<string, string> } = {}) =>
  as(who, () =>
    fileRoute(new NextRequest(url(`/api/pms/tasks/${att.taskId}/attachments/${att.id}/file${init.download ? "?download=1" : ""}`), { headers: init.headers }), {
      params: Promise.resolve({ taskId: att.taskId, attachmentId: att.id }),
    }),
  );
const remove = (who: string, att: { taskId: string; id: string }) =>
  as(who, () => deleteAttachmentRoute(new NextRequest(url("/"), { method: "DELETE" }), { params: Promise.resolve({ taskId: att.taskId, attachmentId: att.id }) }));

const newTask = async (title: string, description: string | null = null) =>
  (await pms.createTask(db, (await loadCurrentUser(ids.alice))!, null, { title, description, collaboratorIds: [ids.bob] })).id;

/** alice 发一条评论并返回它的 id */
async function comment(taskId: string, content: string): Promise<string> {
  assert.deepEqual(await as("alice", () => addTaskComment(taskId, content)), { ok: true, data: undefined });
  return (await loadTaskDetail((await loadCurrentUser(ids.alice))!, taskId))!.task.comments.at(-1)!.id;
}
const uncomment = async (id: string) => assert.deepEqual(await as("alice", () => deleteTaskComment(id)), { ok: true, data: undefined });

before(async () => {
  stopRealtime = await startRealtimeSink();
  const role = await db.role.create({ data: { key: "member-5t", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
  for (const [key, name] of Object.entries({ alice: "张明", bob: "李华", carol: "王敏", dave: "赵强" })) {
    ids[key] = (await db.user.create({ data: { email: `${key}@oa5.test`, name, passwordHash: "x", roleId: role.id } })).id;
  }
  const secret = await db.space.create({ data: { name: "薪酬", visibility: "PRIVATE", createdById: ids.alice, members: { create: [{ userId: ids.alice, role: "owner" }] } } });
  ids.privateDoc = (await db.document.create({ data: { spaceId: secret.id, title: PRIVATE_TITLE, kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, GROUP_NAME, [ids.dave]))).id;
});

after(async () => {
  await db.$disconnect();
  await stopRealtime();
  storage.cleanup();
});

describe("#18 附件增删留痕，上传经过可插拔的扫描钩子", () => {
  const auditOf = async (taskId: string, action: string) =>
    (await loadAuditListForViewer(db, { id: ids.alice }, { entityType: "task", action, page: 1, pageSize: 100 })).rows.filter((r) => r.entityId === taskId);

  it("上传、关联聊天文件、关联云文档、删除各留一条审计：谁、对哪个文件；任务动态里也看得到", pending("#18 附件增删审计"), async () => {
    const task = await newTask("审计");
    const png = await upload("alice", task, "原型图.png", PNG);
    const chat = await sendChatFile(ids.group, ids.dave, "架构图.png", PNG);
    assert.equal((await post("alice", task, { imItems: [chat] })).status, 201);
    assert.equal((await post("alice", task, { docIds: [ids.privateDoc] })).status, 201);
    assert.equal((await remove("alice", png)).status, 200);

    const added = await auditOf(task, "attachment_added");
    assert.equal(added.length, 3);
    assert.ok(added.every((r) => r.userId === ids.alice));
    const text = added.map((r) => r.detail).join("\n");
    for (const name of ["原型图.png", "架构图.png"]) assert.ok(text.includes(name), name);
    const removed = await auditOf(task, "attachment_removed");
    assert.deepEqual(removed.map((r) => [r.userId, r.detail?.includes("原型图.png")]), [[ids.alice, true]]);

    const activity = (await loadTaskDetail((await loadCurrentUser(ids.bob))!, task))!.task.activity.map((a) => a.detail).join("\n");
    assert.ok(activity.includes("原型图.png"));
  });

  it("审计文字不带私有云文档的标题和来源会话名（任务动态对所有能看任务的人可见）", pending("#18 附件增删审计"), async () => {
    const task = await newTask("审计不泄露");
    const chat = await sendChatFile(ids.group, ids.dave, "纪要.pdf", PDF);
    await post("alice", task, { imItems: [chat], docIds: [ids.privateDoc] });
    const rows = await auditOf(task, "attachment_added");
    assert.ok(rows.length > 0);
    const text = JSON.stringify(rows.map((r) => r.detail));
    for (const secret of [PRIVATE_TITLE, GROUP_NAME]) assert.ok(!text.includes(secret), secret);
  });

  it("审计页显示两个动作的中文名", pending("#18 附件增删审计"), () => {
    for (const action of ["attachment_added", "attachment_removed"]) assert.match(auditActionLabel(action), /[一-龥]/, action);
  });

  it("注册的扫描器拒绝时，正式上传和暂存上传都被拒绝并给出原因，不留附件也不留文件；取消注册后恢复放行", pending("#18 扫描钩子"), async () => {
    const { registerAttachmentScanner } = await loadModule<ScanModule>("@/lib/pms/attachment-scan", ["registerAttachmentScanner"]);
    const task = await newTask("扫描");
    const seen: string[] = [];
    const unregister = registerAttachmentScanner(async (file) => {
      seen.push(`${file.fileName}|${file.mimeType.split(";")[0]}|${file.bytes.byteLength}|${file.actorId}`);
      return { ok: false, reason: "命中敏感内容" };
    });
    const before = storage.taskFiles();
    try {
      const direct = await post("alice", task, filesForm("报告.pdf", PDF));
      assert.equal(direct.status, 422);
      assert.match(direct.body.error ?? "", /命中敏感内容/);
      const staged = await as("alice", async () => jsonOf(await stageRoute(new NextRequest(url("/api/pms/tasks/staged-uploads"), { method: "POST", body: filesForm("报告.pdf", PDF) }))));
      assert.equal(staged.status, 422);
    } finally {
      unregister();
    }
    const expected = `报告.pdf|application/pdf|${PDF.byteLength}|${ids.alice}`;
    assert.deepEqual(seen, [expected, expected]);
    assert.deepEqual(await list("alice", task), []);
    assert.deepEqual(storage.taskFiles(), before);
    await upload("alice", task, "报告.pdf", PDF);
  });

  it("扫描器自己出错时按不通过处理，不放行没扫过的文件", pending("#18 扫描钩子"), async () => {
    const { registerAttachmentScanner } = await loadModule<ScanModule>("@/lib/pms/attachment-scan", ["registerAttachmentScanner"]);
    const task = await newTask("扫描器故障");
    const unregister = registerAttachmentScanner(async () => {
      throw new Error("scanner offline");
    });
    try {
      assert.ok((await post("alice", task, filesForm("报告.pdf", PDF))).status >= 400);
    } finally {
      unregister();
    }
    assert.deepEqual(await list("alice", task), []);
  });
});

describe("#19 聊天消息撤回后，任务里引用它的附件不可再读", () => {
  it("撤回后打开、下载、断点续传、带缓存标记重验都拿不到内容；列表标为不可用且不再显示原文件名", pending("#19 撤回校验"), async () => {
    const task = await newTask("撤回");
    const chat = await sendChatFile(ids.group, ids.dave, "裁员名单.pdf", PDF);
    const att = (await post("alice", task, { imItems: [chat] })).body.attachments![0];
    const opened = await open("bob", att);
    assert.equal(opened.status, 200, "撤回前协作人能打开");
    const etag = opened.headers.get("etag")!;

    assert.equal((await as("dave", () => recallMessageAction(chat.messageId))).ok, true);

    const ways: Parameters<typeof open>[2][] = [{}, { download: true }, { headers: { range: "bytes=0-3" } }, { headers: { "if-none-match": etag } }];
    for (const who of ["alice", "bob"]) {
      for (const init of ways) {
        const res = await open(who, att, init);
        assert.equal(res.status, 410, `${who} ${JSON.stringify(init)}`);
        assert.ok(!(await res.text()).includes("%PDF"));
      }
      const [dto] = await list(who, task);
      assert.deepEqual([dto.unavailable, dto.url, dto.downloadUrl], [true, null, null]);
      assert.ok(!JSON.stringify(dto).includes("裁员名单"));
    }
  });

  it("没撤回的聊天文件不受影响；看不到任务的人始终是 404", async () => {
    const task = await newTask("未撤回");
    const chat = await sendChatFile(ids.group, ids.dave, "架构图.png", PNG);
    const att = (await post("alice", task, { imItems: [chat] })).body.attachments![0];
    const res = await open("bob", att);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
    assert.equal((await open("carol", att)).status, 404);
  });
});

describe("#20 评论可以带文档；删评论时清理不再被引用的文件", () => {
  it("评论里上传的文档只跟着评论：不进任务的附件列表，能看任务的人可以打开，其他人 404", pending("#20 评论附件"), async () => {
    const task = await newTask("评论附件");
    const doc = await upload("alice", task, "评审意见.pdf", PDF, "COMMENT");
    assert.equal(doc.scope, "COMMENT");
    await comment(task, `请看 [${doc.fileName}](${doc.url})`);
    assert.deepEqual(await list("bob", task), []);
    assert.equal((await open("bob", doc)).status, 200);
    assert.equal((await open("carol", doc)).status, 404);
  });

  it("评论文档与任务附件同一套校验：改了扩展名的文件被拒绝", async () => {
    const task = await newTask("评论附件校验");
    assert.equal((await post("alice", task, filesForm("假图.png", MD, "COMMENT"))).status, 415);
  });

  it("任务页的评论框能选择文档上传（不只是图片）", pending("#20 评论附件"), async () => {
    const task = await newTask("评论框入口");
    const page = await renderPage(ids.alice, TaskPage, { pathname: `/pms/tasks/${task}`, params: { id: task } });
    const [box] = byAttr(page, "data-task-comment-box");
    assert.ok(box, "任务页有评论框");
    const accepts = all(box, (e) => e.tag === "input" && e.attrs.type === "file").map((e) => e.attrs.accept ?? "");
    assert.ok(accepts.some((a) => a.includes(".pdf")), `评论框里的文件选择：${JSON.stringify(accepts)}`);
  });

  it("删评论后，只被它引用的内联图片和文档连同磁盘文件一起清掉", pending("#20 删评论清理"), async () => {
    const task = await newTask("清理");
    const before = storage.taskFiles();
    const image = await upload("alice", task, "截图.png", PNG, "INLINE");
    const doc = await upload("alice", task, "评审意见.pdf", PDF, "COMMENT");
    const id = await comment(task, `![截图](${image.url})\n[评审意见](${doc.url})`);
    await uncomment(id);
    assert.deepEqual(await list("alice", task, "ALL"), []);
    assert.equal((await open("alice", image)).status, 404);
    assert.deepEqual(storage.taskFiles(), before);
  });

  it("同一张图还被另一条评论引用时先留着，最后一条引用删掉才清", pending("#20 删评论清理"), async () => {
    const task = await newTask("共用图片");
    const image = await upload("alice", task, "截图.png", PNG, "INLINE");
    const first = await comment(task, `![截图](${image.url})`);
    const second = await comment(task, `再看一眼 ![截图](${image.url})`);
    await uncomment(first);
    assert.equal((await open("bob", image)).status, 200);
    await uncomment(second);
    assert.equal((await open("bob", image)).status, 404);
  });

  it("删评论不会误删：描述里还在用的图片、任务的正式附件、别的任务的图片", async () => {
    const task = await newTask("不误删");
    const other = await newTask("别的任务");
    const inDescription = await upload("alice", task, "描述图.png", PNG, "INLINE");
    await pms.updateTask(db, (await loadCurrentUser(ids.alice))!, task, { description: `![描述图](${inDescription.url})` });
    const formal = await upload("alice", task, "合同.pdf", PDF);
    const foreign = await upload("alice", other, "别的图.png", PNG, "INLINE");
    const id = await comment(task, [inDescription, formal, foreign].map((a) => `![x](${a.url})`).join("\n"));
    await uncomment(id);
    for (const att of [inDescription, formal, foreign]) assert.equal((await open("alice", att)).status, 200, att.fileName);
  });
});
