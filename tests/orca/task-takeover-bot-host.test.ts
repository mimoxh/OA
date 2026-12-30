// Bot 自动接手的三条保证（两台机器都检出了同一仓库，Bot 在其中一台上）：
// 1. 规划指令只投递到 Bot 自己的机器：没有同机检出、固定在别的主机、推送远端不匹配 → 跳过；只是离线 → 排队到自己的机器。
// 2. 任务多维表格的新建 / 更新接口带回接手结果；任务动态写明未接手的原因，且不含 Bot 名称与 id。
// 3. 未绑仓库的项目：主机失管 / 节点停用同样只跳过，任务写入照常成功。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  assertNoLeak,
  botMarkers,
  callRoute,
  createUser,
  enableOrcaAndPms,
  markNodeOffline,
  mustCreateTask,
  mustSucceed,
  RealtimeCapture,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  taskDetailOf,
  updateTaskAs,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { dispatchTaskToOrca } from "@/lib/orca/task-loop";
import { POST as createRowRoute } from "@/app/api/base/[app]/[table]/rows/route";
import { PATCH as updateRowRoute } from "@/app/api/base/[app]/[table]/rows/[rowId]/route";

type Outcome = { status: string; reason?: string; hint?: string; hostOffline?: boolean };
type RowBody = { row: { id: string; orcaTakeover?: unknown }; orcaTakeover?: Outcome[] };

let realtime: RealtimeCapture;
let owner: V5User;
let member: V5User;
let admin: V5User;
/** Bot 所在机器 */
let botNode: OwnerNode;
/** 另一台在线、同样检出了该仓库的机器 */
let otherNode: OwnerNode;
let bound: SeededProject;
let unbound: SeededProject;

const mimo = () => botNode.bots.mimo;
const instanceOf = (node: OwnerNode) => db.orcaInstance.findUniqueOrThrow({ where: { installationId: node.installationId } });
const setupOf = async (node: OwnerNode) => {
  const { id } = await instanceOf(node);
  return db.orcaHostSetup.findFirstOrThrow({ where: { instanceId: id, displayName: "OA" } });
};
const setBinding = (data: Record<string, unknown>) => db.projectOrcaBinding.updateMany({ where: { projectId: bound.id }, data });
const nextTaskNo = async (projectId: string) => ((await db.task.aggregate({ where: { projectId }, _max: { no: true } }))._max.no ?? 0) + 1;
const seedTask = async (projectId: string, extra: Record<string, unknown> = {}) =>
  (await db.task.create({ data: { projectId, no: await nextTaskNo(projectId), title: "同机接手", reporterId: owner.id, status: "TODO", ...extra } })).id;
const commandsOf = (taskId: string) => db.orcaCommand.findMany({ where: { taskId } });
const isCollaborator = async (taskId: string) => (await db.taskCollaborator.count({ where: { taskId, userId: mimo().virtualUserId } })) === 1;

async function addMimo(taskId: string): Promise<Outcome> {
  const res = await updateTaskAs(owner, taskId, { collaboratorIds: [mimo().virtualUserId] });
  assert.ok(res.ok, res.ok ? "" : res.error);
  const [outcome] = (res.data as { orcaTakeover: Outcome[] }).orcaTakeover;
  assert.ok(outcome, "应带回接手结果");
  return outcome;
}

async function assertSkipped(taskId: string, outcome: Outcome | undefined, reason: string) {
  assert.equal(outcome?.status, "skipped");
  assert.equal(outcome?.reason, reason);
  assert.ok(await isCollaborator(taskId), "协作人写入照常保留");
  assert.deepEqual(await commandsOf(taskId), [], "不得向任何机器投递指令");
  assert.equal(await db.taskOrcaRun.count({ where: { taskId } }), 0);
  assert.equal(await db.auditLog.count({ where: { entityId: taskId, action: "takeover_skipped" } }), 1);
  assert.equal(await db.auditLog.count({ where: { entityType: "task", entityId: taskId, detail: { startsWith: "自动接手未启动：" } } }), 1);
}

const postRow = (projectId: string, properties: Record<string, unknown>) =>
  callRoute<RowBody>(owner, createRowRoute, {
    url: "/api/base/pms/task/rows", method: "POST", params: { app: "pms", table: "task" },
    body: { title: "表格任务", properties, scope: { projectId } },
  });
const patchRow = (rowId: string, body: Record<string, unknown>) =>
  callRoute<RowBody>(owner, updateRowRoute, {
    url: `/api/base/pms/task/rows/${rowId}`, method: "PATCH", params: { app: "pms", table: "task", rowId }, body,
  });

before(async () => {
  realtime = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  member = await createUser("普通成员");
  admin = await createUser("超管", { superAdmin: true });
  botNode = await registerOwnerNode(owner);
  otherNode = await registerOwnerNode(owner);
  const members = [{ user: owner, role: "owner" as const }, { user: member, role: "member" as const }];
  bound = await seedProject(owner, members);
  unbound = await seedProject(owner, members);
  await seedProjectBinding(bound, botNode);
  for (const p of [bound, unbound]) mustSucceed(await addBotMember(owner, p.id, mimo().id), "把 Bot 拉进项目");
  assert.equal((await setupOf(botNode)).projectId, (await setupOf(otherNode)).projectId, "两台机器检出的是同一逻辑项目");
  assert.notEqual((await setupOf(botNode)).instanceId, (await setupOf(otherNode)).instanceId);
});

afterEach(async () => {
  const setup = await setupOf(botNode);
  await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: null } });
  await setBinding({ hostPolicy: "PINNED", defaultHostSetupId: setup.id, pushRemoteName: null, triggerStatus: "MANUAL" });
  const { id, nodeId } = await instanceOf(botNode);
  await db.orcaInstance.update({ where: { id }, data: { lastHeartbeatAt: new Date() } });
  await db.orcaBridgeNode.update({ where: { id: nodeId! }, data: { enabled: true, lastHeartbeatAt: new Date(), lastSyncedAt: new Date() } });
});

after(async () => {
  await realtime.close();
  await db.$disconnect();
});

const removeBotCheckout = async () => {
  await db.orcaHostSetup.update({ where: { id: (await setupOf(botNode)).id }, data: { removedAt: new Date() } });
  await setBinding({ hostPolicy: "AUTO", defaultHostSetupId: null });
};
const useAuto = () => setBinding({ hostPolicy: "AUTO", defaultHostSetupId: null });

describe("规划指令只投递到 Bot 自己的机器", () => {
  it("Bot 所在机器没有检出、另一台在线 → 跳过，不改派", async () => {
    await removeBotCheckout();
    const taskId = await seedTask(bound.id);
    const outcome = await addMimo(taskId);
    await assertSkipped(taskId, outcome, "bot_host_no_checkout");
    assert.doesNotMatch(outcome.hint ?? "", /手动派发/, "手动派发可能选中别的机器，提示不得引导");
  });

  it("项目固定在另一台主机 → 跳过", async () => {
    await setBinding({ hostPolicy: "PINNED", defaultHostSetupId: (await setupOf(otherNode)).id });
    const taskId = await seedTask(bound.id);
    await assertSkipped(taskId, await addMimo(taskId), "bot_host_no_checkout");
  });

  it("配置的推送远端只有另一台主机具备 → 跳过", async () => {
    const other = await setupOf(otherNode);
    await db.orcaHostSetup.update({ where: { id: other.id }, data: { remotesJson: JSON.stringify([{ name: "release", url: "https://github.com/acme/release-fork.git" }]) } });
    try {
      await useAuto();
      await setBinding({ pushRemoteName: "release" });
      const taskId = await seedTask(bound.id);
      await assertSkipped(taskId, await addMimo(taskId), "bot_host_no_checkout");
    } finally {
      await db.orcaHostSetup.update({ where: { id: other.id }, data: { remotesJson: other.remotesJson } });
    }
  });

  it("Bot 所在机器离线、另一台在线 → 排队到 Bot 自己的机器", async () => {
    await useAuto();
    await markNodeOffline(botNode);
    const taskId = await seedTask(bound.id);
    const outcome = await addMimo(taskId);
    assert.equal(outcome.status, "dispatched");
    assert.equal(outcome.hostOffline, true);
    const commands = await commandsOf(taskId);
    assert.deepEqual(commands.map((c) => [c.commandType, c.nodeId]), [["task.plan_requested", (await instanceOf(botNode)).nodeId]]);
  });

  it("新建任务即加 Bot：没有同机检出时任务照常创建", async () => {
    await removeBotCheckout();
    const { id, takeover } = await mustCreateTask(owner, bound.id, { title: "新建即协作", collaboratorIds: [mimo().virtualUserId] });
    await assertSkipped(id, takeover[0], "bot_host_no_checkout");
  });

  it("改为待办的自动触发同样不改派到另一台机器", async () => {
    await removeBotCheckout();
    await setBinding({ triggerStatus: "ON_TODO" });
    const taskId = await seedTask(bound.id, { status: "IN_PROGRESS", assigneeId: mimo().virtualUserId });
    const res = await updateTaskAs(owner, taskId, { status: "TODO" });
    assert.equal(res.ok, true);
    assert.deepEqual(await commandsOf(taskId), []);
  });

  it("手动指定另一台主机派 Worker 不受影响", async () => {
    const taskId = await seedTask(bound.id);
    await dispatchTaskToOrca(db, await actorOf(owner), {
      taskId, assignedBotId: mimo().id, executionMode: "DIRECT_DEVELOP", workMode: "WORKER_DIRECT", hostSetupId: (await setupOf(otherNode)).id, startNow: true,
    });
    const commands = await commandsOf(taskId);
    assert.deepEqual(commands.map((c) => [c.commandType, c.nodeId]), [["task.direct_develop", (await instanceOf(otherNode)).nodeId]]);
  });
});

describe("任务多维表格带回接手结果", () => {
  const withMimo = () => ({ sys_collaborators: [mimo().virtualUserId] });

  it("新建与更新：已派发时响应带 orcaTakeover，且不含 Bot id", async () => {
    const created = await postRow(bound.id, withMimo());
    assert.equal(created.status, 201, created.text);
    const taskId = await seedTask(bound.id);
    const updated = await patchRow(taskId, { properties: withMimo() });
    assert.equal(updated.status, 200, updated.text);
    for (const res of [created, updated]) {
      assert.deepEqual(res.body.orcaTakeover?.map((o) => o.status), ["dispatched"]);
      assert.equal(res.body.row.orcaTakeover, undefined, "结果与行分开返回");
      assertNoLeak(res.body.orcaTakeover, [mimo().id, mimo().virtualUserId, mimo().orcaBotId], "接手结果");
    }
  });

  it("新建与更新：跳过时响应带原因", async () => {
    await removeBotCheckout();
    const created = await postRow(bound.id, withMimo());
    assert.equal(created.status, 201, created.text);
    await assertSkipped(created.body.row.id, created.body.orcaTakeover?.[0], "bot_host_no_checkout");
    const taskId = await seedTask(bound.id);
    const updated = await patchRow(taskId, { properties: withMimo() });
    assert.equal(updated.status, 200, updated.text);
    await assertSkipped(taskId, updated.body.orcaTakeover?.[0], "bot_host_no_checkout");
  });

  it("没有触发接手的写入保持原响应形状", async () => {
    const taskId = await seedTask(bound.id);
    assert.deepEqual(Object.keys((await patchRow(taskId, { title: "只改标题" })).body), ["row"]);
    assert.deepEqual(Object.keys((await postRow(bound.id, {})).body), ["row"]);
  });
});

describe("未绑仓库的项目：主机不可用只跳过", () => {
  const cases: [string, () => Promise<() => Promise<unknown>>][] = [
    ["节点停用", async () => {
      const { nodeId } = await instanceOf(botNode);
      await db.orcaBridgeNode.update({ where: { id: nodeId! }, data: { enabled: false } });
      return async () => db.orcaBridgeNode.update({ where: { id: nodeId! }, data: { enabled: true } });
    }],
    ["主机失管", async () => {
      const { id, nodeId } = await instanceOf(botNode);
      await db.orcaInstance.update({ where: { id }, data: { nodeId: null } });
      return async () => db.orcaInstance.update({ where: { id }, data: { nodeId } });
    }],
  ];
  for (const [label, breakHost] of cases) {
    it(`${label}：更新、表格更新与新建都成功，记 takeover_skipped`, async () => {
      const restore = await breakHost();
      try {
        const viaDrawer = await seedTask(unbound.id);
        const outcome = await addMimo(viaDrawer);
        await assertSkipped(viaDrawer, outcome, "no_ready_host");
        assert.match(outcome.hint ?? "", /失管或同步节点已停用/);

        const viaTable = await seedTask(unbound.id);
        const patched = await patchRow(viaTable, { properties: { sys_collaborators: [mimo().virtualUserId] } });
        assert.equal(patched.status, 200, patched.text);
        await assertSkipped(viaTable, patched.body.orcaTakeover?.[0], "no_ready_host");

        const { id, takeover } = await mustCreateTask(owner, unbound.id, { title: "未绑新建", collaboratorIds: [mimo().virtualUserId] });
        await assertSkipped(id, takeover[0], "no_ready_host");
      } finally {
        await restore();
      }
    });
  }
});

describe("任务动态的隐私", () => {
  it("无权查看该 Bot 的成员与超管看得到原因，看不到 Bot 名称与 id", async () => {
    await removeBotCheckout();
    const taskId = await seedTask(bound.id);
    await addMimo(taskId);
    for (const viewer of [member, admin]) {
      const detail = await taskDetailOf(viewer, taskId);
      assert.ok(detail);
      const json = JSON.stringify(detail);
      assert.match(json, /自动接手未启动：Bot 所在机器暂无该仓库可用检出/);
      assertNoLeak(json, botMarkers(mimo()), `${viewer.name} 的任务详情`);
    }
    const rows = await db.auditLog.findMany({ where: { entityType: "task", entityId: taskId } });
    assertNoLeak(rows.filter((r) => r.detail?.startsWith("自动接手未启动")), botMarkers(mimo()), "动态原文");
  });
});
