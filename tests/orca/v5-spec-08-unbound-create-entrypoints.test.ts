// OA × Orca v5 #8「未绑定仓库的项目也能把 Bot 设为负责人」——两个新建任务弹窗背后的服务端入口：
// IM 快速建任务（QuickTaskDialog → messages/task-actions createTaskFromMessage）与任务中心新建任务（NewTaskDialog → pms/actions createTask）。
// 项目没绑 Orca 仓库时，弹窗只带负责人、不带 orcaDispatch 配置（仓库 / 分支配置条只在已绑定项目出现）；服务端照常接手并以任务评论交付。
// 别人的私有 Bot（提交人没有 use）作为负责人：被拒绝，零写入，假 Bridge 领不到指令。
import "./setup-db";
import {
  addBotMember,
  createGroupAs,
  createUser,
  enableOrcaAndPms,
  grantAs,
  messageDoc,
  PLAN_RECEIPT,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  seedProject,
  sendImMessage,
  taskDetailOf,
  taskRunOf,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createTaskFromMessage } from "@/app/(app)/messages/task-actions";
import { createTask } from "@/app/(app)/pms/actions";
import { UNBOUND_DELIVERY_COMMAND } from "@/lib/orca/unbound-delivery";

let rt: RealtimeCapture;
let node: OwnerNode;
/** Bot 所有者：项目普通成员，自己把私有 Bot docs 挂进项目 */
let botOwner: V5User;
/** 项目成员（项目管理角色）：对 mimo 有 use 授权，把 mimo 带进项目，再从两个弹窗建任务 */
let lead: V5User;
let projectManager: V5User;
let project: SeededProject;
let groupId: string;
let seq = 0;
const nextTitle = (label: string) => `${label}-${++seq}`;

/** IM 快速建任务弹窗提交的同一 Server Action：先在群里发一条消息，再把它转为任务（未绑定项目不带 orcaDispatch） */
async function createFromImMessage(actor: V5User, title: string, assigneeId: string) {
  const sent = await sendImMessage(actor, groupId, messageDoc(`来源消息 ${title}`));
  assert.ok(sent.ok, sent.ok ? "" : sent.error);
  return runActionAs(actor, () =>
    createTaskFromMessage(
      { conversationId: groupId, messageId: sent.data.id, title, assigneeId, projectId: project.id, sourceVisible: true, sendCard: true },
      undefined,
    ),
  );
}

/** 任务中心「新建任务」弹窗提交的同一 Server Action（未绑定项目只带负责人，第三个参数里没有 orcaDispatch） */
async function createFromTaskCenter(actor: V5User, title: string, assigneeId: string) {
  return runActionAs(actor, () => createTask(project.id, { title, assigneeId, collaboratorIds: [], priority: "MEDIUM", dueDate: null }, {}));
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  botOwner = await createUser("Bot所有者");
  lead = await createUser("项目成员");
  projectManager = await createUser("项目管理者");
  node = await registerOwnerNode(botOwner);
  await grantAs(botOwner, node.bots.mimo.id, lead, "USE");
  project = await seedProject(projectManager, [
    { user: lead, role: "owner" },
    { user: botOwner, role: "member" },
  ]);
  assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project.id } }), 0, "项目没有绑定任何 Orca 仓库");
  const addedByLead = await addBotMember(lead, project.id, node.bots.mimo.id);
  assert.equal(addedByLead.status, 200, addedByLead.text);
  const addedByOwner = await addBotMember(botOwner, project.id, node.bots.docs.id);
  assert.equal(addedByOwner.status, 200, addedByOwner.text);
  const group = await createGroupAs(lead, "v5 #8 未绑定建任务群", [botOwner, projectManager]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  groupId = group.data.conversationId;
});

after(async () => {
  await rt.close();
});

describe("#8 未绑定项目：两个新建任务入口把自己能用的 Bot 设为负责人", () => {
  it("1. IM 从消息建任务：成功（不报 project_not_bound），假 Bridge 领到 task.deliver_requested", async () => {
    const title = nextTitle("IM 转任务给 Bot");
    const res = await createFromImMessage(lead, title, node.bots.mimo.virtualUserId);
    assert.ok(res.ok, res.ok ? "" : `${res.code ?? ""} ${res.error}`);
    assert.equal(res.data.projectId, project.id);
    assert.ok(res.data.cardMessageId, "任务卡片发回原会话");
    assert.equal(res.data.takeover.length, 1);
    assert.equal(res.data.takeover[0]?.status, "dispatched");
    assert.notEqual(res.data.takeover[0]?.reason, "project_not_bound");
    const cmd = await node.bridge.nextTaskCommand(res.data.taskId, UNBOUND_DELIVERY_COMMAND);
    assert.equal(cmd.payload.botId, node.bots.mimo.id);
    assert.equal(cmd.payload.deliverAs, "comment");
    const task = await db.task.findUniqueOrThrow({ where: { id: res.data.taskId }, select: { assigneeId: true, sourceConversationId: true } });
    assert.equal(task.assigneeId, node.bots.mimo.virtualUserId);
    assert.equal(task.sourceConversationId, groupId);
  });

  it("2. 任务中心新建任务：成功（不报 project_not_bound），假 Bridge 领到 task.deliver_requested", async () => {
    const title = nextTitle("任务中心建任务给 Bot");
    const res = await createFromTaskCenter(lead, title, node.bots.mimo.virtualUserId);
    assert.ok(res.ok, res.ok ? "" : `${res.code ?? ""} ${res.error}`);
    assert.equal(res.data.projectId, project.id);
    assert.equal(res.data.takeover.length, 1);
    assert.equal(res.data.takeover[0]?.status, "dispatched");
    assert.notEqual(res.data.takeover[0]?.reason, "project_not_bound");
    const cmd = await node.bridge.nextTaskCommand(res.data.id, UNBOUND_DELIVERY_COMMAND);
    assert.equal(cmd.payload.botId, node.bots.mimo.id);
    assert.equal(cmd.payload.deliverAs, "comment");
    const task = await db.task.findUniqueOrThrow({ where: { id: res.data.id }, select: { assigneeId: true } });
    assert.equal(task.assigneeId, node.bots.mimo.virtualUserId);
  });

  it("3. 不带 orcaDispatch 配置：两个入口都触发接手，交付以任务评论出现，不建 TaskOrcaRun", async () => {
    const im = await createFromImMessage(lead, nextTitle("IM 无配置接手"), node.bots.mimo.virtualUserId);
    assert.ok(im.ok, im.ok ? "" : `${im.code ?? ""} ${im.error}`);
    const center = await createFromTaskCenter(lead, nextTitle("任务中心无配置接手"), node.bots.mimo.virtualUserId);
    assert.ok(center.ok, center.ok ? "" : `${center.code ?? ""} ${center.error}`);
    for (const taskId of [im.data.taskId, center.data.id]) {
      const cmd = await node.bridge.nextTaskCommand(taskId, UNBOUND_DELIVERY_COMMAND);
      const done = await node.bridge.complete(cmd.id, PLAN_RECEIPT);
      assert.equal(done.status, 200, done.text);
      const detail = await taskDetailOf(lead, taskId);
      assert.ok(detail!.task.comments.some((c) => c.content.includes("实施方案")), "方案应以任务评论形式交付");
      assert.equal((await taskRunOf(lead, taskId)).body.run ?? null, null, "未绑定项目不建 TaskOrcaRun");
    }
  });
});

describe("#8 未绑定项目：别人的私有 Bot 不能经新建任务入口设为负责人", () => {
  it("4. 提交人对 Bot 没有 use：拒绝（403/404），零写入，假 Bridge 领不到指令", async () => {
    const bot = node.bots.docs;
    const tasksBefore = await db.task.count({ where: { projectId: project.id } });
    const commandsBefore = await db.orcaCommand.count({ where: { projectId: project.id } });
    const sent = await sendImMessage(lead, groupId, messageDoc("把这条转给别人的 Bot"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const messagesBefore = await db.message.count({ where: { conversationId: groupId } });

    const imTitle = nextTitle("IM 越权指派私有 Bot");
    const im = await runActionAs(lead, () =>
      createTaskFromMessage({ conversationId: groupId, messageId: sent.data.id, title: imTitle, assigneeId: bot.virtualUserId, projectId: project.id, sendCard: true }),
    );
    const centerTitle = nextTitle("任务中心越权指派私有 Bot");
    const center = await createFromTaskCenter(lead, centerTitle, bot.virtualUserId);

    for (const [label, res] of [["IM", im], ["任务中心", center]] as const) {
      assert.equal(res.ok, false, `${label} 入口应拒绝`);
      if (!res.ok) assert.ok(DENIED_CODES.has(res.code ?? ""), `${label} 入口应以 403/404 拒绝，实际 ${res.code ?? "(无 code)"} ${res.error}`);
    }
    assert.equal(await db.task.count({ where: { projectId: project.id } }), tasksBefore, "没有建出任务");
    assert.equal(await db.task.count({ where: { title: { in: [imTitle, centerTitle] } } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { projectId: project.id } }), commandsBefore, "没有入队任何指令");
    assert.equal(await db.message.count({ where: { conversationId: groupId } }), messagesBefore, "没有发出任务卡片");
    const leaked = await node.bridge.next((c) => c.payload.botId === bot.id || [imTitle, centerTitle].some((t) => JSON.stringify(c.payload).includes(t)));
    assert.equal(leaked, undefined, "假 Bridge 领不到任何指令");
  });
});

/** 403（无权，PmsForbiddenError / OrcaPluginError）/ 404（不可见）在 Server Action 结果里体现为这两个错误码 */
const DENIED_CODES = new Set(["forbidden", "not_found"]);
