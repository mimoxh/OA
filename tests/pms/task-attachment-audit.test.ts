// 任务附件留痕（#18）里验收用例没有覆盖的入口：新建任务、消息转任务带进来的资料也要有审计；附件与审计同生共死。
import "./setup-db";
import { drainAfterTasks, loadCurrentUser, setSessionUser } from "../orca/v5-session";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createTaskFromMessage } from "@/app/(app)/messages/task-actions";
import { createTask } from "@/app/(app)/pms/actions";
import { db } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import { attachDocsToTask, deleteTaskAttachment, listTaskAttachments, taskAttachmentFileResponse, uploadTaskAttachment } from "@/lib/pms/task-attachments";
import { stageTaskUpload } from "@/lib/pms/task-staged-media";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { PDF, PNG, sendChatFile, startRealtimeSink, tempStorage } from "../oa-5tasks/files";

const storage = tempStorage();
const ids: Record<string, string> = {};
let stopRealtime: () => Promise<void>;

const alice = async () => (await loadCurrentUser(ids.alice))!;
async function asAlice<T>(run: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>): Promise<T> {
  setSessionUser(ids.alice);
  try {
    const res = await run();
    await drainAfterTasks();
    assert.ok(res.ok, JSON.stringify(res));
    return res.data;
  } finally {
    setSessionUser(null);
  }
}
/** 任务上的附件审计文字，按时间先后 */
const trail = async (taskId: string) =>
  (await db.auditLog.findMany({ where: { entityType: "task", entityId: taskId, action: { startsWith: "attachment_" }, userId: ids.alice }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((a) => a.detail);

before(async () => {
  stopRealtime = await startRealtimeSink();
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["pms:view", "docs:view"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
  for (const [key, name] of Object.entries({ alice: "张明", dave: "赵强" })) {
    ids[key] = (await db.user.create({ data: { email: `${key}@audit.test`, name, passwordHash: "x", roleId: role.id } })).id;
  }
  const space = await db.space.create({ data: { name: "产品", visibility: "PUBLIC", createdById: ids.alice } });
  ids.doc = (await db.document.create({ data: { spaceId: space.id, title: "需求说明", kind: "page", content: "{}", createdById: ids.alice, updatedById: ids.alice } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "需求沟通", [ids.dave]))).id;
});

after(async () => {
  await db.$disconnect();
  await stopRealtime();
  storage.cleanup();
});

describe("附件随任务一起创建时同样留痕", () => {
  it("新建任务带上的本地文件、云文档、聊天文件各留一条；描述里的内联图片不单独留", async () => {
    const placeholder = "blob:http://127.0.0.1:3000/1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b";
    const file = await stageTaskUpload(db, { id: ids.alice }, { name: "需求.pdf", bytes: PDF });
    const image = await stageTaskUpload(db, { id: ids.alice }, { name: "截图.png", bytes: PNG }, { scope: "INLINE" });
    const chat = await sendChatFile(ids.group, ids.dave, "架构图.png", PNG);
    const media = { attachmentTokens: [file.token], inlineImages: [{ token: image.token, placeholder }], docIds: [ids.doc], imItems: [chat] };
    const task = await asAlice(() => createTask(null, { title: "登录改版", description: `![截图](${placeholder})` }, { media }));
    assert.deepEqual((await trail(task.id)).sort(), ["关联了一篇云文档", "关联了聊天文件「架构图.png」", "添加了附件「需求.pdf」"].sort());
  });

  it("把聊天里的文件消息转成任务：自动带入的文件留一条", async () => {
    const chat = await sendChatFile(ids.group, ids.dave, "报价单.pdf", PDF);
    const task = await asAlice(() => createTaskFromMessage({ conversationId: ids.group, messageId: chat.messageId, title: "核对报价", sendCard: false }));
    assert.deepEqual(await trail(task.taskId), ["关联了聊天文件「报价单.pdf」"]);
  });
});

describe("附件与审计同生共死", () => {
  /** 审计写不进去时执行 run */
  async function withoutAudit(run: () => Promise<void>) {
    await db.$executeRawUnsafe(`CREATE TRIGGER audit_down BEFORE INSERT ON "AuditLog" WHEN NEW.action LIKE 'attachment_%' BEGIN SELECT RAISE(ABORT, 'audit down'); END`);
    try {
      await run();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER audit_down`);
    }
  }

  it("留痕失败时附件不算添加成功：没有附件行，也不留磁盘文件", async () => {
    const task = await asAlice(() => createTask(null, { title: "留痕失败" }));
    const before = storage.taskFiles();
    await withoutAudit(async () => {
      await assert.rejects(uploadTaskAttachment(db, await alice(), task.id, { name: "合同.pdf", bytes: PDF }));
      await assert.rejects(attachDocsToTask(db, await alice(), task.id, [ids.doc]));
    });
    assert.deepEqual(await listTaskAttachments(db, await alice(), task.id), []);
    assert.deepEqual(storage.taskFiles(), before);
  });

  it("移除时留痕失败：附件和文件都还在", async () => {
    const task = await asAlice(() => createTask(null, { title: "移除失败" }));
    const file = await uploadTaskAttachment(db, await alice(), task.id, { name: "合同.pdf", bytes: PDF });
    await withoutAudit(async () => assert.rejects(deleteTaskAttachment(db, await alice(), task.id, file.id)));
    const res = await taskAttachmentFileResponse(db, await alice(), task.id, file.id, {});
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF);
  });

  it("移除是更大事务里的一步（如撤销 AI 添加的附件）时，提交之后才删磁盘文件", async () => {
    const task = await asAlice(() => createTask(null, { title: "外层事务" }));
    const file = await uploadTaskAttachment(db, await alice(), task.id, { name: "合同.pdf", bytes: PDF });
    const files = storage.taskFiles();
    const remove = (fail: boolean) =>
      withRealtimeBuffer(() =>
        db.$transaction(async (tx) => {
          await deleteTaskAttachment(tx, await alice(), task.id, file.id);
          if (fail) throw new Error("后面的步骤失败");
        }),
      );
    await assert.rejects(remove(true), /后面的步骤失败/);
    assert.deepEqual([(await listTaskAttachments(db, await alice(), task.id)).length, storage.taskFiles()], [1, files]);
    await (await remove(false)).flush();
    assert.equal(storage.taskFiles().length, files.length - 1);
  });
});
