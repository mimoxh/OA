// 仓库策略「任务进入待办且指派给 Orca 时自动触发」（ProjectOrcaBinding.triggerStatus = ON_TODO）在任务多维表格上同样生效：
// 项目页桌面端的任务视图只有多维表格，在表格里改状态、在状态看板里拖回「待办」都走 Base 的行更新，与任务抽屉里改状态的结果一致。
import "./setup-db";
import { actorOf, addBotMember, createUser, enableOrcaAndPms, mustSucceed, RealtimeCapture, registerOwnerNode, seedProject, seedProjectBinding, updateTaskAs, type OwnerNode, type SeededProject, type V5User } from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { updateRow } from "@/lib/base/server/service";
import type { RowPatch } from "@/lib/base/core/types";

let realtime: RealtimeCapture;
let owner: V5User;
let node: OwnerNode;
let project: SeededProject;
let taskNo = 900;

/** 已指派给 Bot、还没有研发流程的进行中任务（种子：直接写表，不经指派接手） */
async function botTask(): Promise<string> {
  const row = await db.task.create({
    data: { projectId: project.id, no: taskNo++, title: "自动触发任务", reporterId: owner.id, assigneeId: node.bots.mimo.virtualUserId, status: "IN_PROGRESS" },
  });
  return row.id;
}

async function patchInTable(taskId: string, patch: RowPatch): Promise<void> {
  await updateRow({ client: db, user: await actorOf(owner) } as Parameters<typeof updateRow>[0], "pms", "task", taskId, patch);
}

const runStatus = async (taskId: string) => (await db.taskOrcaRun.findUnique({ where: { taskId }, select: { status: true } }))?.status ?? null;

before(async () => {
  realtime = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  node = await registerOwnerNode(owner);
  project = await seedProject(owner, [{ user: owner, role: "owner" }]);
  await seedProjectBinding(project, node);
  mustSucceed(await addBotMember(owner, project.id, node.bots.mimo.id), "把 Bot 拉进项目");
  await db.projectOrcaBinding.updateMany({ where: { projectId: project.id }, data: { triggerStatus: "ON_TODO" } });
});

after(async () => {
  await realtime.close();
});

describe("任务多维表格里把 Bot 任务改为待办会按仓库策略自动触发", () => {
  it("在表格里改为待办：与任务抽屉里改状态一样开启一轮研发流程", async () => {
    const viaDrawer = await botTask();
    const viaTable = await botTask();
    const drawer = await updateTaskAs(owner, viaDrawer, { status: "TODO" });
    assert.equal(drawer.ok, true);
    await patchInTable(viaTable, { properties: { sys_status: "TODO" } });
    assert.equal(await runStatus(viaDrawer), "QUEUED");
    assert.equal(await runStatus(viaTable), "QUEUED");
  });

  it("在看板里拖到待办列并定位：触发一次；只调整顺序不触发", async () => {
    const [taskId, anchorId] = [await botTask(), await botTask()];
    const position = { anchorId, place: "before" } as const;
    await patchInTable(taskId, { position });
    assert.equal(await runStatus(taskId), null);
    await patchInTable(taskId, { properties: { sys_status: "TODO" }, position });
    assert.equal(await runStatus(taskId), "QUEUED");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId } }), 1);
  });

  it("改成其他状态或只改其他字段不触发", async () => {
    const taskId = await botTask();
    await patchInTable(taskId, { properties: { sys_status: "REVIEW" } });
    await patchInTable(taskId, { title: "只改标题" });
    assert.equal(await runStatus(taskId), null);
  });
});
