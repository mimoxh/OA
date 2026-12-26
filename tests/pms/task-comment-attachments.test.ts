// 评论附件与删评论清理（#20）里验收用例没有覆盖的部分：清理与事务的先后、被复制到别处的图片、没发出去的文件、留痕与角标、AI 撤销评论。
import "./setup-db";
import { loadCurrentUser, renderPage } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import TaskPage from "@/app/(app)/pms/tasks/[id]/page";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { db } from "@/lib/db";
import * as pms from "@/lib/pms/service";
import { listTaskAttachments, loadTaskAttachmentSummaries, uploadTaskAttachment } from "@/lib/pms/task-attachments";
import type { TaskAttachmentScope } from "@/lib/pms/task-attachment-types";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { PDF, PNG, tempStorage } from "../oa-5tasks/files";
import { byAttr, textOf } from "../oa-5tasks/support";

const storage = tempStorage();
let f: Fixture;

const alice = async () => (await loadCurrentUser(f.ids.alice))!;
const newTask = async (title: string, description: string | null = null) => (await pms.createTask(db, await alice(), null, { title, description })).id;
const upload = async (taskId: string, name: string, bytes: Buffer, scope: TaskAttachmentScope) => uploadTaskAttachment(db, await alice(), taskId, { name, bytes }, { scope });
const comment = async (taskId: string, content: string) => (await pms.addTaskComment(db, await alice(), taskId, content)).id;
const names = async (taskId: string) => (await listTaskAttachments(db, await alice(), taskId, { scope: "ALL" })).map((a) => a.fileName);

before(async () => {
  f = await setupGateway([{ key: "alice", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } }]);
});

after(async () => {
  await f.close();
  storage.cleanup();
});

describe("删评论清理附件", () => {
  it("删除所在的事务回滚时，评论、附件和文件都还在；提交之后才删磁盘文件", async () => {
    const task = await newTask("回滚");
    const doc = await upload(task, "评审意见.pdf", PDF, "COMMENT");
    const id = await comment(task, `[评审意见](${doc.url})`);
    const files = storage.taskFiles();
    const remove = (fail: boolean) =>
      withRealtimeBuffer(() =>
        db.$transaction(async (tx) => {
          await pms.deleteTaskComment(tx, await alice(), id);
          if (fail) throw new Error("后面的步骤失败");
        }),
      );

    await assert.rejects(remove(true), /后面的步骤失败/);
    assert.deepEqual([await names(task), storage.taskFiles()], [["评审意见.pdf"], files]);

    const { flush } = await remove(false);
    assert.deepEqual(await names(task), []);
    await flush();
    assert.equal(storage.taskFiles().length, files.length - 1);
  });

  it("图片的 Markdown 被复制到别的任务描述里：留下，两边都还能看", async () => {
    const task = await newTask("原任务");
    const image = await upload(task, "流程图.png", PNG, "INLINE");
    await newTask("引用它的任务", `参考 ![流程图](${image.url})`);
    await pms.deleteTaskComment(db, await alice(), await comment(task, `![流程图](${image.url})`));
    assert.deepEqual(await names(task), ["流程图.png"]);
  });

  it("撤销 AI 发的评论时走同一套清理", async () => {
    const task = await newTask("AI 评论");
    const doc = await upload(task, "测试报告.pdf", PDF, "COMMENT");
    const before = storage.taskFiles().length;
    const r = await f.call(await f.ctx("alice"), "pms_add_task_comment", { taskId: task, content: `报告见 [测试报告](${doc.url})` });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    await undoActionDraft(db, r.result.draftId, f.ids.alice);
    assert.deepEqual(await names(task), []);
    assert.equal(storage.taskFiles().length, before - 1);
  });
});

describe("选了文件却没把评论发出去", () => {
  it("放了一天以上的，下次有人在这个任务的评论里传文件时清掉；一天以内的草稿和已经发出的不动", async () => {
    const task = await newTask("没发出去");
    const stale = await upload(task, "放弃的草稿.pdf", PDF, "COMMENT");
    const sent = await upload(task, "已发出.pdf", PDF, "COMMENT");
    await comment(task, `[已发出](${sent.url})`);
    const yesterday = new Date(Date.now() - 25 * 3600_000);
    await db.taskAttachment.updateMany({ where: { id: { in: [stale.id, sent.id] } }, data: { createdAt: yesterday } });
    await upload(task, "正在写.pdf", PDF, "COMMENT");
    assert.deepEqual(await names(task), ["已发出.pdf", "正在写.pdf"]);
    await upload(task, "另一个.pdf", PDF, "COMMENT");
    assert.deepEqual(await names(task), ["已发出.pdf", "正在写.pdf", "另一个.pdf"]);
  });
});

describe("评论附件的留痕与显示", () => {
  it("添加和随评论移除各留一条，写明是评论附件；不计入任务的附件角标", async () => {
    const task = await newTask("留痕");
    const doc = await upload(task, "纪要.pdf", PDF, "COMMENT");
    assert.equal((await loadTaskAttachmentSummaries(db, [task])).get(task), undefined);
    await pms.deleteTaskComment(db, await alice(), await comment(task, `[纪要](${doc.url})`));
    const trail = await db.auditLog.findMany({ where: { entityType: "task", entityId: task, action: { startsWith: "attachment_" } }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(trail.map((a) => [a.detail, a.userId]), [["添加了评论附件「纪要.pdf」", f.ids.alice], ["移除了评论附件「纪要.pdf」", f.ids.alice]]);
  });

  it("评论里的附件链接显示成带文件名的文件卡，点开在页内预览；普通链接照旧", async () => {
    const task = await newTask("显示");
    const doc = await upload(task, "评审意见.pdf", PDF, "COMMENT");
    await comment(task, `请看 [评审意见.pdf](${doc.url}) 和 [官网](https://example.com)`);
    const page = await renderPage(f.ids.alice, TaskPage, { pathname: `/pms/tasks/${task}`, params: { id: task } });
    const [chip] = byAttr(page, "data-task-file-link");
    assert.deepEqual([chip?.tag, chip?.attrs.href], ["a", doc.url]);
    assert.equal(textOf(chip), "评审意见.pdf");
    assert.equal(byAttr(page, "href", "https://example.com").length, 1);
  });
});
