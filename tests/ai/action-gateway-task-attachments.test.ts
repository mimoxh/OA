// 动作「添加任务附件」（#21）里验收用例没有覆盖的部分：谁算参与任务、重复添加、撤销、上限、私密支线的文件、作为复合计划的步骤。
import "./setup-db";
import { loadCurrentUser, renderNode } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { approveActionPlan } from "@/lib/ai/actions/plan";
import { confirmDraft } from "@/lib/ai/drafts";
import { CardView } from "@/components/im/card-view";
import { db } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import type { Card } from "@/lib/im/types";
import * as pms from "@/lib/pms/service";
import { deleteTaskAttachment, listTaskAttachments, taskAttachmentFileResponse } from "@/lib/pms/task-attachments";
import { PDF, PNG, sendChatFile, tempStorage } from "../oa-5tasks/files";
import { all, byAttr, textOf } from "../oa-5tasks/support";
import { setupGateway, type Fixture } from "./gateway-fixture";

const ACTION = "pms_add_task_attachments";
const MB = 1024 * 1024;
const storage = tempStorage();
let f: Fixture;
let ids: Record<string, string>;

const alice = async () => (await loadCurrentUser(ids.alice))!;
const newTask = async (title: string) => (await pms.createTask(db, await alice(), null, { title })).id;
const attached = async (taskId: string) => listTaskAttachments(db, await alice(), taskId);
const names = async (taskId: string) => (await attached(taskId)).map((a) => a.fileName);
const contentOf = async (taskId: string, attachmentId: string) => Buffer.from(await (await taskAttachmentFileResponse(db, await alice(), taskId, attachmentId, {})).arrayBuffer()).toString("utf8");
const call = async (who: string, args: Record<string, unknown>) => f.call(await f.ctx(who), ACTION, args);
async function add(who: string, args: Record<string, unknown>) {
  const r = await call(who, args);
  assert.equal(r.ok, true, JSON.stringify(r.result));
  return r.result;
}
async function refused(args: Record<string, unknown>): Promise<string> {
  const r = await call("alice", args);
  assert.equal(r.ok, false, JSON.stringify(r.result));
  return r.result.error;
}
const md = (name: string, text = "正文") => ({ name, text });

before(async () => {
  const perms = ["pms:view", "docs:view", "ai:use"];
  f = await setupGateway(["alice", "bob", "carol", "pm"].map((key) => ({ key, perms, scopes: { pms: "SELF" } })));
  ids = f.ids;
  ids.project = (
    await db.project.create({
      data: { code: "ALP", name: "Alpha", ownerId: ids.pm, status: "ACTIVE", members: { create: [{ userId: ids.pm, role: "owner" }, ...["alice", "bob", "carol"].map((k) => ({ userId: ids[k], role: "member" }))] } },
    })
  ).id;
  const space = await db.space.create({ data: { name: "产品", visibility: "PUBLIC", createdById: ids.admin } });
  ids.doc = (await db.document.create({ data: { spaceId: space.id, title: "需求说明", kind: "page", content: "{}", createdById: ids.admin, updatedById: ids.admin } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "需求沟通", [ids.bob]))).id;
});

after(async () => {
  await f.close();
  storage.cleanup();
});

describe("谁算参与任务", () => {
  it("项目任务的创建人、负责人、协作人直接执行；只是同项目的人（包括项目负责人）要先确认", async () => {
    const task = await db.task.create({ data: { projectId: ids.project, no: 1, title: "接口联调", reporterId: ids.bob, assigneeId: ids.alice, collaborators: { create: { userId: ids.carol } } } });
    const risks: Record<string, string> = {};
    for (const who of ["bob", "alice", "carol", "pm"]) risks[who] = (await add(who, { taskId: task.id, files: [md(`${who}.md`)] })).risk;
    assert.deepEqual(risks, { bob: "L1", alice: "L1", carol: "L1", pm: "L2" });
  });
});

describe("要确认的卡片", () => {
  const propose = async (name: string) => {
    const task = await db.task.create({ data: { projectId: ids.project, no: ++no, title: name, reporterId: ids.bob } });
    const { draftId } = await add("pm", { taskId: task.id, files: [md(`${name}.md`, "机密正文")] });
    return { task: task.id, draft: await db.aiActionDraft.findUniqueOrThrow({ where: { id: draftId } }) };
  };
  let no = 100;

  it("只存令牌，不存文件内容，并提示上传的文件只保留 1 小时", async () => {
    const { draft } = await propose("纪要");
    assert.ok(!JSON.stringify(draft).includes("机密正文"));
    assert.match(draft.payload, /tsu_/);
    assert.match((await f.card(draft.id)).draft!.action!.warning!, /只保留 1 小时/);
  });

  it("过了 1 小时才确认：执行失败并说明文件已过期，任务上什么都没多", async () => {
    const { task, draft } = await propose("过期");
    const [token] = JSON.parse(draft.payload).uploadTokens;
    const meta = path.join(process.env.ATTACHMENT_DIR!, "task-staging", `${token.slice("tsu_".length)}.json`);
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), createdAt: new Date(Date.now() - 61 * 60_000).toISOString() }));
    const { status, error } = await confirmDraft(db, draft.id, ids.pm);
    assert.equal(status, "FAILED");
    assert.match(error!, /已过期/);
    assert.equal(await db.taskAttachment.count({ where: { taskId: task } }), 0);
  });
});

describe("重复添加与撤销", () => {
  it("已经挂着的不重复挂：全是旧的就说明原因，混着新的只加新的，撤销也只撤这次加的", async () => {
    const task = await newTask("重复添加");
    const [a, b] = [await sendChatFile(ids.group, ids.bob, "合同.pdf", PDF), await sendChatFile(ids.group, ids.bob, "现场.png", PNG)];
    await add("alice", { taskId: task, messageIds: [a.messageId], docIds: [ids.doc] });
    assert.match(await refused({ taskId: task, messageIds: [a.messageId], docIds: [ids.doc] }), /已经在该任务的附件里/);
    const again = await add("alice", { taskId: task, messageIds: [a.messageId, b.messageId] });
    assert.deepEqual(again.fields.map((x: { value: string }) => x.value), ["现场.png"]);
    await undoActionDraft(db, again.draftId, ids.alice);
    assert.deepEqual(await names(task), ["需求说明", "合同.pdf"]);
  });

  it("撤销会删掉直接上传的文件；其中有的已被手动移除时撤销剩下的，全没了就说明", async () => {
    const task = await newTask("撤销");
    const before = storage.taskFiles();
    const r = await add("alice", { taskId: task, files: [md("一.md"), md("二.md")] });
    const [first] = await attached(task);
    await deleteTaskAttachment(db, await alice(), task, first.id);
    const { message } = await undoActionDraft(db, r.draftId, ids.alice);
    assert.match(message, /1 个附件/);
    assert.deepEqual([await names(task), storage.taskFiles()], [[], before]);

    const next = await add("alice", { taskId: task, files: [md("三.md")] });
    for (const a of await attached(task)) await deleteTaskAttachment(db, await alice(), task, a.id);
    await assert.rejects(undoActionDraft(db, next.draftId, ids.alice), /已经被移除/);
  });
});

describe("来源校验", () => {
  it("超过数量或大小、内容给法不对都明确拒绝，不留文件", async () => {
    const task = await newTask("上限");
    const before = storage.taskFiles();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `id_${i}`);
    const big = "字".repeat((10 * MB) / 3 + 1);
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ messageIds: many(11) }, /最多 10 个聊天文件/],
      [{ docIds: many(11) }, /最多 10 个云文档/],
      [{ uploadTokens: many(21) }, /最多 20 个上传的文件/],
      [{ files: many(6).map((n) => md(`${n}.md`)) }, /最多直接给出 5 个文件/],
      [{ files: [md("小.md"), md("大.md", big)] }, /「大\.md」超过 10MB/],
      [{ files: many(5).map((n) => md(`${n}.md`, "a".repeat(9 * MB))) }, /合计超过 40MB/],
      [{ files: [{ name: "空.md" }] }, /text 和 contentBase64/],
      [{ files: [{ name: "两份.md", text: "a", contentBase64: "YQ==" }] }, /text 和 contentBase64/],
      [{ files: [{ name: "图.png", contentBase64: "这不是编码！" }] }, /不是有效的 base64/],
    ];
    for (const [args, reason] of cases) assert.match(await refused({ taskId: task, ...args }), reason);
    assert.deepEqual([await names(task), storage.taskFiles()], [[], before]);
  });

  it("base64 带 data: 前缀或换行也能识别", async () => {
    const task = await newTask("编码");
    const encoded = PNG.toString("base64").replace(/(.{40})/g, "$1\n");
    await add("alice", { taskId: task, files: [{ name: "图.png", contentBase64: `data:image/png;base64,${encoded}` }] });
    assert.deepEqual(await names(task), ["图.png"]);
  });

  it("私密支线里的文件与不存在的消息回应相同", async () => {
    const task = await newTask("支线");
    const hidden = await sendChatFile(ids.group, ids.alice, "支线文件.pdf", PDF);
    await db.message.update({ where: { id: hidden.messageId }, data: { orcaBranchBotId: "private-bot" } });
    assert.equal(await refused({ taskId: task, messageIds: [hidden.messageId] }), await refused({ taskId: task, messageIds: ["no_such_message"] }));
  });
});

describe("作为复合计划的步骤", () => {
  const propose = async (args: object) =>
    f.call(await f.ctx("alice"), "propose_action_plan", { title: "建任务并挂上纪要", steps: [{ action: "pms_create_task", args: { title: "跟进上线" } }, { action: ACTION, args: { taskId: "{{$step.0.id}}", ...args } }] });

  it("批准后把当时给出的内容挂到前一步新建的任务上；计划记录和卡片里没有文件内容和令牌", async () => {
    const r = await propose({ files: [md("会议纪要.md", "# 纪要\n\n按期上线。\n")] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    const plan = await db.aiActionPlan.findUniqueOrThrow({ where: { id: r.result.planId } });
    const step = async () => (JSON.parse((await db.message.findUniqueOrThrow({ where: { id: plan.messageId! } })).content) as Card).plan!.steps[1];
    assert.ok(!plan.steps.includes("按期上线"));
    assert.deepEqual((await step()).args?.map((a) => a.label + "：" + a.value), ["任务：‹第 1 步·id›", "上传的文件：1 个"]);

    assert.equal((await approveActionPlan(db, plan.id, ids.alice)).status, "COMPLETED");
    const task = await db.task.findFirstOrThrow({ where: { title: "跟进上线" } });
    const [file] = await attached(task.id);
    assert.equal(file.fileName, "会议纪要.md");
    assert.equal(await contentOf(task.id, file.id), "# 纪要\n\n按期上线。\n");
    assert.deepEqual((await step()).fields, [{ label: "上传的文件", value: "会议纪要.md", href: file.url }]);
  });

  it("文件内容里引用前面步骤的产出时直接拒绝，不会把占位符原样写进文件", async () => {
    const r = await propose({ files: [md("链接.md", "任务地址 {{$step.0.href}}")] });
    assert.equal(r.ok, false);
    assert.match(r.result.error, /文件内容里不能引用/);
  });
});

describe("回执卡", () => {
  it("每个附件都能点开：文件在页内预览，云文档进文档页；撤销后只剩名字", async () => {
    const task = await newTask("回执");
    const chat = await sendChatFile(ids.group, ids.bob, "报价.pdf", PDF);
    const r = await add("alice", { taskId: task, messageIds: [chat.messageId], docIds: [ids.doc] });
    const view = async () => renderNode(createElement(CardView, { messageId: "m", card: await f.card(r.draftId), meId: ids.alice }));

    const before = await view();
    const file = (await attached(task)).find((a) => a.kind === "IM_FILE")!;
    assert.deepEqual(byAttr(before, "data-task-file-link").map((a) => [textOf(a), a.attrs.href]), [["报价.pdf", file.url]]);
    assert.deepEqual(byAttr(before, "href", `/docs/${ids.doc}`).map(textOf), ["需求说明"]);

    await undoActionDraft(db, r.draftId, ids.alice);
    const undone = await view();
    assert.ok(textOf(undone).includes("报价.pdf") && textOf(undone).includes("已移除本次添加的 2 个附件"));
    assert.deepEqual(all(undone, (e) => e.tag === "a"), []);
  });
});
