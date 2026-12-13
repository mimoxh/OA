// Orca v5 Phase 2 · 模块 4：把 Orca Bot 设为任务负责人 / 新增为协作人 → Bot 自动接手（PLAN_FIRST 派单）。
// 双校验（PMS ACL × Bot 授权）、幂等（进行中 run 静默跳过）、严格隐私（无权查看者零泄露）。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { PmsForbiddenError } from "@/lib/pms/access";
import * as pms from "@/lib/pms/service";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover, type OrcaTakeoverOutcome } from "@/lib/orca/task-takeover";
import { cancelOrcaRun, getTaskOrcaRun, retryOrcaRun, approvePlanAndDevelop } from "@/lib/orca/task-loop";
import { claimOrcaCommands, encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { completeBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import { queryRows } from "@/lib/base/server/service";
import type { BaseContext } from "@/lib/base/server/source";
import { syncActorRole } from "./actor-role";

// dal 打桩（load-task-detail 等服务端装载器走 getCurrentUser 之外的 DbClient 直读，这里保持与既有测试一致的桩）
const currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

// ---- 实时事件捕获 ----
type CapturedEvent = { userIds: string[]; event: Record<string, unknown> };
const captured: CapturedEvent[] = [];
let rtServer: Server;
function drainEvents(): CapturedEvent[] {
  return captured.splice(0, captured.length);
}

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
let taskNo = 1;
const wakeCalls: string[] = [];
const wakeFetch = (async () => {
  wakeCalls.push("wake");
  return new Response(null);
}) as typeof fetch;

const BASE_PERMS = ["pms:view", "orca:view", "orca:dispatch"];
function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1", BASE_PERMS);
const u2 = () => actorOf("U2", BASE_PERMS);
const u3 = () => actorOf("U3", BASE_PERMS);
const u4 = () => actorOf("U4", ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage"]);
const u5 = () => actorOf("U5", BASE_PERMS);
const u6 = () => actorOf("U6", BASE_PERMS);
const u7 = () => actorOf("U7", BASE_PERMS);

function viewerOf(key: string, permissions: string[]): CurrentUser {
  return {
    id: ids[key], name: key, email: `${key}@takeover.test`, avatarColor: "#334155", title: null,
    roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
    permissions, dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: false, railPins: [], railOrder: [],
  } as CurrentUser;
}

function inventoryPayload(installationId: string) {
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: "TkOwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-tk-alpha",
      orcaProjectId: "github:acme/tk-alpha",
      displayName: "tk-alpha",
      kind: "git",
      localPath: "/private/tk-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/tk-alpha.git" }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "1111111111111111111111111111111111111111",
      branches: [{ name: "main", head: "1111111111111111111111111111111111111111", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [
      { orcaBotId: "bot-tk-alpha", name: "TkAlphaBot", agent: "codex", specialty: "全栈研发", paused: false, chatCount: 1, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-tk-beta", name: "TkBetaBot", agent: "codex", specialty: "后端研发", paused: false, chatCount: 1, tools: [], itemCounts: {}, items: [] },
    ],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

let B1: string, B2: string, VU1: string, VU2: string;

async function createTaskIn(projectId: string, reporterId: string, extra: Record<string, unknown> = {}) {
  return db.task.create({
    data: { projectId, no: taskNo++, title: `TK 任务 ${taskNo}`, reporterId, status: "TODO", ...extra },
  });
}

/** 规格指定的驱动方式：runTaskWriteWithOrcaTakeover 包裹调用方既有事务 */
async function writeTask<T>(actor: OrcaActor, fn: (tx: never) => Promise<T>, opts: { beforeCommit?: () => Promise<void>; beforeTakeover?: () => Promise<void> } = {}) {
  return runTaskWriteWithOrcaTakeover(db, actor, () => db.$transaction((tx) => fn(tx as never)), { wakeFetch, ...opts });
}
const updateTask = (actor: OrcaActor, taskId: string, input: pms.TaskInput, opts: { beforeCommit?: () => Promise<void>; beforeTakeover?: () => Promise<void> } = {}) =>
  writeTask(actor, (tx) => pms.updateTask(tx, actor as never, taskId, input), opts);
const createTaskW = async (actor: OrcaActor, projectId: string, input: pms.TaskInput) => {
  const res = await runTaskCreateWithOrcaTakeover(db, actor, (tx) => pms.createTask(tx, actor as never, projectId, input), { wakeFetch });
  return { value: res.value, orcaTakeover: res.takeover };
};

const commandCount = (taskId: string, commandType?: string) =>
  db.orcaCommand.count({ where: { taskId, ...(commandType ? { commandType } : {}) } });
const runOf = (taskId: string) => db.taskOrcaRun.findUnique({ where: { taskId } });
const collabRows = (taskId: string) => db.taskCollaborator.findMany({ where: { taskId } });
const deniedCount = (userKey: string) => db.auditLog.count({ where: { action: "denied", userId: ids[userKey] } });
const vuCount = () => db.orcaBotVirtualUser.count();

/** 「什么都没发生」：负责人未变、无协作人行、0 run、0 指令、0 新虚拟用户 */
async function assertNothingHappened(taskId: string, beforeAssignee: string | null, vuBaseline: number) {
  const t = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  assert.equal(t.assigneeId, beforeAssignee, "负责人不得变化");
  assert.equal(await db.taskOrcaRun.count({ where: { taskId } }), 0, "不得产生 run");
  assert.equal(await commandCount(taskId), 0, "不得产生指令");
  assert.equal(await vuCount(), vuBaseline, "不得新创建虚拟用户");
}

async function expectPms403(promise: Promise<unknown>, message: string) {
  try {
    await promise;
    assert.fail(`expected PmsForbiddenError ${message}`);
  } catch (err) {
    assert.ok(err instanceof PmsForbiddenError, `expected PmsForbiddenError, got ${String(err)}`);
    assert.equal((err as PmsForbiddenError).status, 403);
    assert.equal(err.message, message);
  }
}

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
    assert.fail(`expected ${status}/${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  throw new Error("unreachable");
}

before(async () => {
  rtServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { batch?: { userIds: string[]; event: Record<string, unknown> }[] };
        for (const item of parsed.batch ?? []) captured.push({ userIds: item.userIds, event: item.event });
      } catch { /* ignore */ }
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((r) => rtServer.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;

  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });

  const perms: Record<string, string[]> = {
    U1: BASE_PERMS, U2: BASE_PERMS, U3: BASE_PERMS,
    U4: ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage"],
    U5: BASE_PERMS, U6: BASE_PERMS, U7: BASE_PERMS,
  };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `tk-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `tk-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }

  // 桥节点 + ingest：主机检出 / 仓库 / 实例（新鲜心跳）/ 两个 Bot
  const node = await db.orcaBridgeNode.create({
    data: { name: "TkNode", tokenHash: `tk-a-${suffix}`, tokenPrefix: `oa_tk_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.U1, wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/tk-wake") },
  });
  ids.node = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-tk-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-tk-alpha" } });
  ids.setup = setup.id;
  ids.instance = setup.instanceId;
  ids.logical = setup.projectId!;
  ids.repo = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-tk-alpha" } });
  const botB = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-tk-beta" } });
  B1 = botA.id;
  B2 = botB.id;
  ids.host = botA.hostId;
  await db.orcaBot.update({ where: { id: B1 }, data: { roleTag: "coordinator", ownerUserId: ids.U1 } });
  await db.orcaBot.update({ where: { id: B2 }, data: { roleTag: "general", ownerUserId: ids.U1 } });

  // 项目 P：U1 负责人；U2 / U3 = owner 成员（项目管理者）；U5 / U6 / U7 = member
  const project = await db.project.create({
    data: {
      code: `TKP${suffix}`.toUpperCase().slice(0, 20),
      name: "Takeover 项目",
      ownerId: ids.U1,
      status: "ACTIVE",
      members: {
        create: [
          { userId: ids.U1, role: "owner" },
          { userId: ids.U2, role: "owner" },
          { userId: ids.U3, role: "owner" },
          { userId: ids.U5, role: "member" },
          { userId: ids.U6, role: "member" },
          { userId: ids.U7, role: "member" },
        ],
      },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repo,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logical,
      defaultHostSetupId: ids.setup,
      hostPolicy: "PINNED",
      defaultWorkMode: "WORKER_DIRECT",
      leadBotId: B1,
      createdById: ids.U1,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B1, isPrimary: true, createdById: ids.U1 } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B2, isPrimary: false, createdById: ids.U1 } });

  // 授权：U2 / U5 / U7 持有 B1 授权
  for (const key of ["U2", "U5", "U7"]) {
    await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids[key], grantedById: ids.U1 } });
  }

  // 虚拟执行者（指派 / 协作输入引用的是虚拟用户 id）
  VU1 = (await ensureOrcaBotVirtualUser(db, { id: B1, name: "TkAlphaBot", roleTag: "coordinator" })).userId;
  VU2 = (await ensureOrcaBotVirtualUser(db, { id: B2, name: "TkBetaBot", roleTag: "general" })).userId;
});

after(async () => {
  rtServer?.close();
  await db.$disconnect();
});

describe("ACL：负责人 / 协作人写入的双校验", () => {
  it("1. U1 设负责人 = B1 → dispatched，PLAN_FIRST / WORKER_DIRECT / takeoverRole=assignee，恰一条 plan 指令", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    wakeCalls.length = 0;
    const { orcaTakeover } = await updateTask(u1(), task.id, { assigneeId: VU1 });
    assert.equal(orcaTakeover.length, 1);
    const out = orcaTakeover[0];
    assert.equal(out.status, "dispatched");
    assert.equal(out.botId, B1);
    assert.equal(out.role, "assignee");
    assert.ok(out.runId);
    const run = await runOf(task.id);
    assert.ok(run);
    assert.equal(run!.status, "QUEUED");
    assert.equal(run!.assignedBotId, B1);
    assert.equal(run!.executionMode, "PLAN_FIRST");
    assert.equal(run!.workMode, "WORKER_DIRECT");
    assert.equal(run!.takeoverRole, "assignee");
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, VU1);
    assert.ok(wakeCalls.length >= 1, "提交后应触发唤醒");
  });

  it("2. U2（被授权 + 项目管理者）同样可指派并启动", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    const { orcaTakeover } = await updateTask(u2(), task.id, { assigneeId: VU1 });
    assert.equal(orcaTakeover[0]?.status, "dispatched");
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
  });

  it("3. U3 / U4（无 Bot 授权）设负责人 = B1 → 403 负责人不存在或已停用，恰一条 denied，什么都没发生", async () => {
    for (const [key, actor] of [["U3", u3()], ["U4", u4()]] as const) {
      const task = await createTaskIn(ids.project, ids.U1);
      const deniedBefore = await deniedCount(key);
      const vuBefore = await vuCount();
      await expectPms403(updateTask(actor, task.id, { assigneeId: VU1 }), "负责人不存在或已停用");
      assert.equal(await deniedCount(key), deniedBefore + 1, "恰好一条 denied 审计");
      await assertNothingHappened(task.id, null, vuBefore);
    }
  });

  it("4. U5（有授权非管理者）设负责人 → 403 仅项目管理者可安排任务负责人", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    const vuBefore = await vuCount();
    await expectPms403(updateTask(u5(), task.id, { assigneeId: VU1 }), "仅项目管理者可安排任务负责人");
    await assertNothingHappened(task.id, null, vuBefore);
  });

  it("5. U5（T2 负责人 + 授权）加 B1 为协作人 → dispatched，takeoverRole=collaborator，负责人仍是人类", async () => {
    const task = await createTaskIn(ids.project, ids.U1, { assigneeId: ids.U5 });
    const { orcaTakeover } = await updateTask(u5(), task.id, { collaboratorIds: [VU1] });
    assert.equal(orcaTakeover.length, 1);
    assert.equal(orcaTakeover[0].status, "dispatched");
    assert.equal(orcaTakeover[0].role, "collaborator");
    const collabs = await collabRows(task.id);
    assert.deepEqual(collabs.map((c) => c.userId), [VU1]);
    const run = await runOf(task.id);
    assert.equal(run!.takeoverRole, "collaborator");
    assert.equal(run!.assignedBotId, B1);
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, ids.U5, "人类负责人保留");
  });

  it("6. U6（T3 负责人无授权）/ U3 / U4 加 B1 为协作人 → 403 + 恰一条 denied，什么都没发生", async () => {
    for (const [key, actor, assignee] of [["U6", u6(), ids.U6], ["U3", u3(), ids.U5], ["U4", u4(), ids.U5]] as const) {
      const task = await createTaskIn(ids.project, ids.U1, { assigneeId: assignee });
      const deniedBefore = await deniedCount(key);
      const vuBefore = await vuCount();
      await expectPms403(updateTask(actor, task.id, { collaboratorIds: [VU1] }), "有协作人不存在或已停用");
      assert.equal(await deniedCount(key), deniedBefore + 1);
      assert.equal((await collabRows(task.id)).length, 0, "不得产生协作人行");
      await assertNothingHappened(task.id, assignee, vuBefore);
    }
  });

  it("7. U7（有授权，既非负责人也非管理者）加协作人 → 403 仅任务负责人或项目管理者可管理协作者", async () => {
    const task = await createTaskIn(ids.project, ids.U1, { assigneeId: ids.U5 });
    const vuBefore = await vuCount();
    await expectPms403(updateTask(u7(), task.id, { collaboratorIds: [VU1] }), "仅任务负责人或项目管理者可管理协作者");
    assert.equal((await collabRows(task.id)).length, 0);
    await assertNothingHappened(task.id, ids.U5, vuBefore);
  });

  it("8. Webhook / AI 机器人与未知 id 作为协作人 → 有协作人不存在或已停用", async () => {
    const hookRole = await db.role.create({ data: { key: `tk-hook-${suffix}`, name: "hook", permissions: "[]", permVersion: 1 } });
    const hookBot = await db.user.create({ data: { email: `tk-hook-${suffix}@oa.test`, name: "hookbot", passwordHash: "x", isBot: true, roleId: hookRole.id } });
    const task = await createTaskIn(ids.project, ids.U1);
    await assert.rejects(updateTask(u1(), task.id, { collaboratorIds: [hookBot.id] }), /有协作人不存在或已停用/);
    await assert.rejects(updateTask(u1(), task.id, { collaboratorIds: ["no-such-user"] }), /有协作人不存在或已停用/);
    assert.equal((await collabRows(task.id)).length, 0);
  });

  it("9. 未挂载 Bot / 独立任务 / 无 orca:dispatch → 各自拒绝；未绑定项目改为评论交付（v5 #8）", async () => {
    // 未绑定项目（有挂载无绑定）：v5 #8 起照常指派，Bot 以评论交付（0 run，1 条交付指令）
    const unbound = await db.project.create({
      data: { code: `TKU${suffix}`.toUpperCase().slice(0, 20), name: "未绑定项目", ownerId: ids.U1, status: "ACTIVE", members: { create: [{ userId: ids.U1, role: "owner" }] } },
    });
    await db.projectOrcaBot.create({ data: { projectId: unbound.id, botId: B1, isPrimary: true, createdById: ids.U1 } });
    const t1 = await createTaskIn(unbound.id, ids.U1);
    const unboundRes = await updateTask(u1(), t1.id, { assigneeId: VU1 });
    assert.equal(unboundRes.orcaTakeover[0]?.status, "dispatched");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: t1.id } }), 0);
    assert.equal(await commandCount(t1.id, "task.deliver_requested"), 1);

    // Bot 未挂载：建一个有绑定但只挂载 B2 的项目
    const other = await db.project.create({
      data: { code: `TKO${suffix}`.toUpperCase().slice(0, 20), name: "未挂载项目", ownerId: ids.U1, status: "ACTIVE", members: { create: [{ userId: ids.U1, role: "owner" }] } },
    });
    await db.projectOrcaBinding.create({
      data: { projectId: other.id, repoId: ids.repo, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logical, defaultHostSetupId: ids.setup, hostPolicy: "PINNED", defaultWorkMode: "WORKER_DIRECT", leadBotId: B2, createdById: ids.U1 },
    });
    await db.projectOrcaBot.create({ data: { projectId: other.id, botId: B2, isPrimary: true, createdById: ids.U1 } });
    const t2 = await createTaskIn(other.id, ids.U1);
    await expectPluginError(updateTask(u1(), t2.id, { assigneeId: VU1 }), 403, "bot_not_mounted");

    // 独立任务
    const standalone = await db.task.create({ data: { projectId: null, no: 9000 + taskNo++, title: "独立任务", reporterId: ids.U1, status: "TODO" } });
    await expectPluginError(updateTask(u1(), standalone.id, { assigneeId: VU1 }), 400, "standalone_not_allowed");

    // 无 orca:dispatch：U5 剥离 dispatch 后作为项目管理者之外的场景——用 U1 去掉 dispatch 权限的副本
    const noDispatch = { ...u1(), permissions: ["pms:view", "orca:view"] };
    await syncActorRole(db, noDispatch);
    const t3 = await createTaskIn(ids.project, ids.U1);
    await assert.rejects(updateTask(noDispatch, t3.id, { assigneeId: VU1 }), (e: unknown) => e instanceof OrcaPluginError && e.status === 403);
    // 恢复 U1 权限供后续用例
    await syncActorRole(db, u1());
  });
});

describe("幂等：转移才派发，进行中静默跳过", () => {
  it("10. 重复提交同一负责人 / 编辑其它字段 → 无新指令，run 不动，outcome 为空", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1 });
    assert.equal(await commandCount(task.id), 1);
    const again = await updateTask(u1(), task.id, { assigneeId: VU1 });
    assert.equal(again.orcaTakeover.length, 0, "同状态再提交不是转移");
    const edit = await updateTask(u1(), task.id, { title: "改标题", status: "IN_PROGRESS" });
    assert.equal(edit.orcaTakeover.length, 0);
    assert.equal(await commandCount(task.id), 1, "仍只有一条指令");
  });

  it("11. run 处于 QUEUED / PLANNING / AWAITING_APPROVAL / DEVELOPING：再加协作人 → already_active run_active，无 denied 审计；改派 B2 → 原运行立即停止（v5 #8 移出即停），B2 开启新一轮", async () => {
    for (const status of ["QUEUED", "PLANNING", "AWAITING_APPROVAL", "DEVELOPING"]) {
      const task = await createTaskIn(ids.project, ids.U1);
      await updateTask(u1(), task.id, { assigneeId: VU1 });
      await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status, statusUpdatedAt: new Date() } });
      const deniedBefore = await deniedCount("U1");
      const addCollab = await updateTask(u1(), task.id, { collaboratorIds: [VU1] });
      assert.equal(addCollab.orcaTakeover[0]?.status, "already_active");
      assert.equal(addCollab.orcaTakeover[0]?.reason, "run_active");
      assert.equal(await commandCount(task.id, "task.plan_requested"), 1, `${status} 下不得重复派单`);
      const reassign = await updateTask(u1(), task.id, { assigneeId: VU2 });
      assert.equal(reassign.orcaTakeover[0]?.status, "dispatched", "原负责 Bot 的运行已停止，B2 接手");
      assert.equal(await commandCount(task.id, "task.cancel_requested"), 1, `${status}：原运行收到停止指令`);
      assert.equal(await deniedCount("U1"), deniedBefore, "run_active 静默跳过不写 denied 审计");
    }
  });

  it("12. 中止后 负责人→人类→B1 开启新一轮；协作任务移除再重新加入也开启新一轮", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1 });
    const first = (await runOf(task.id))!;
    await cancelOrcaRun(db, u1(), task.id, { wakeFetch });
    assert.equal((await runOf(task.id))!.status, "CANCELED");
    await updateTask(u1(), task.id, { assigneeId: ids.U5 });
    const again = await updateTask(u1(), task.id, { assigneeId: VU1 });
    assert.equal(again.orcaTakeover[0]?.status, "dispatched", "中止后的再次转移应开新轮");
    const second = (await runOf(task.id))!;
    const cp1 = JSON.parse(first.checkpointJson ?? "{}") as { roundToken?: string };
    const cp2 = JSON.parse(second.checkpointJson ?? "{}") as { roundToken?: string };
    assert.notEqual(cp1.roundToken, cp2.roundToken, "新一轮 roundToken 不同");

    // 协作角色：取消后移除再重新加入
    const task2 = await createTaskIn(ids.project, ids.U1, { assigneeId: ids.U5 });
    await updateTask(u5(), task2.id, { collaboratorIds: [VU1] });
    await cancelOrcaRun(db, u1(), task2.id, { wakeFetch });
    await updateTask(u5(), task2.id, { collaboratorIds: [] });
    assert.equal((await collabRows(task2.id)).length, 0);
    const reAdd = await updateTask(u5(), task2.id, { collaboratorIds: [VU1] });
    assert.equal(reAdd.orcaTakeover[0]?.status, "dispatched");
    assert.equal((await runOf(task2.id))!.takeoverRole, "collaborator");
  });

  it("13. retryOrcaRun 于已取消的协作轮：run 重启、负责人仍是人类、takeoverRole 仍是 collaborator", async () => {
    const task = await createTaskIn(ids.project, ids.U1, { assigneeId: ids.U5 });
    await updateTask(u5(), task.id, { collaboratorIds: [VU1] });
    await cancelOrcaRun(db, u1(), task.id, { wakeFetch });
    await retryOrcaRun(db, u1(), task.id, { wakeFetch });
    const run = (await runOf(task.id))!;
    assert.equal(run.takeoverRole, "collaborator");
    assert.notEqual(run.status, "CANCELED");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, ids.U5, "重试不得把负责人改写为 Bot");
  });

  it("14. 并发两次写入加同一 Bot → 恰好一个活跃 run 与一条 plan 指令", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await Promise.all([
      updateTask(u1(), task.id, { assigneeId: VU1 }).catch(() => null),
      updateTask(u1(), task.id, { assigneeId: VU1 }).catch(() => null),
    ]);
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 1);
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
  });

  it("15. 一次写入同时设负责人 B1 + 协作人 B2 → 负责人 dispatched，协作人 already_active run_active", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    const { orcaTakeover } = await updateTask(u1(), task.id, { assigneeId: VU1, collaboratorIds: [VU2] });
    assert.equal(orcaTakeover.length, 2);
    const assigneeOut = orcaTakeover.find((o) => o.role === "assignee");
    const collabOut = orcaTakeover.find((o) => o.role === "collaborator");
    assert.equal(assigneeOut?.status, "dispatched");
    assert.equal(collabOut?.status, "already_active");
    assert.equal(collabOut?.reason, "run_active");
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
  });
});

describe("闭环：规划 → 拍板 → 开发", () => {
  it("16. plan 指令完成后 AWAITING_APPROVAL，approvePlanAndDevelop 后 DEVELOPING；协作轮负责人不变", async () => {
    const node = { id: ids.node };
    // 负责人角色的完整闭环
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1 });
    const claim = await claimOrcaCommands(db, node, { limit: 20 });
    const planCmd = claim.find((c) => c.taskId === task.id && c.commandType === "task.plan_requested");
    assert.ok(planCmd);
    await completeBridgeCommand(db, node, planCmd!.id, {
      refinedSpecMarkdown: "### 完善需求",
      planMarkdown: "### 实施方案\n- 步骤一",
      questions: [{ id: "q1", question: "确认合并策略？", options: [{ label: "Squash", recommended: true }], multi: false }],
    }, { wakeFetch });
    const awaiting = await getTaskOrcaRun(db, u1(), task.id);
    assert.equal(awaiting?.status, "AWAITING_APPROVAL");
    assert.ok((awaiting?.questions ?? []).length >= 1, "DecisionCard 所需的问题应暴露");
    const approved = await approvePlanAndDevelop(db, u1(), task.id, { answers: [{ questionId: "q1", selected: ["Squash"] }] }, { wakeFetch });
    assert.ok(approved.commandId);
    assert.equal(await commandCount(task.id, "task.develop_approved"), 1);
    // 拍板后运行先回 QUEUED 等 Bridge 领取开发指令（round17 钉死的既有语义），Bridge 领取并回报进度后进入 DEVELOPING
    assert.equal((await getTaskOrcaRun(db, u1(), task.id))?.status, "QUEUED");
    await claimOrcaCommands(db, node, { limit: 20 });
    await reportBridgeCommandProgress(db, node, approved.commandId, { phaseStatus: "DEVELOPING", statusText: "Worker 开发中" });
    assert.equal((await getTaskOrcaRun(db, u1(), task.id))?.status, "DEVELOPING");

    // 协作角色闭环：拍板后负责人仍是人类
    const task2 = await createTaskIn(ids.project, ids.U1, { assigneeId: ids.U5 });
    await updateTask(u5(), task2.id, { collaboratorIds: [VU1] });
    const claim2 = await claimOrcaCommands(db, node, { limit: 20 });
    const planCmd2 = claim2.find((c) => c.taskId === task2.id && c.commandType === "task.plan_requested");
    assert.ok(planCmd2);
    await completeBridgeCommand(db, node, planCmd2!.id, { refinedSpecMarkdown: "x", planMarkdown: "y", questions: [] }, { wakeFetch });
    const approved2 = await approvePlanAndDevelop(db, u1(), task2.id, {}, { wakeFetch });
    await claimOrcaCommands(db, node, { limit: 20 });
    await reportBridgeCommandProgress(db, node, approved2.commandId, { phaseStatus: "DEVELOPING", statusText: "Worker 开发中" });
    assert.equal((await getTaskOrcaRun(db, u1(), task2.id))?.status, "DEVELOPING");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task2.id } })).assigneeId, ids.U5, "协作轮任何阶段都不得改写人类负责人");
  });
});

describe("环境：不阻塞合法指派", () => {
  it("17. 无就绪主机 → 写入照常提交 + skipped no_ready_host + takeover_skipped 审计；主机离线 → 接手请求排队（v5 #9）", async () => {
    // 无就绪主机：软移除唯一检出
    await db.orcaHostSetup.update({ where: { id: ids.setup }, data: { removedAt: new Date() } });
    try {
      const task = await createTaskIn(ids.project, ids.U1);
      const { orcaTakeover } = await updateTask(u1(), task.id, { assigneeId: VU1 });
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, VU1, "环境问题不得阻塞指派提交");
      assert.equal(orcaTakeover[0]?.status, "skipped");
      assert.equal(orcaTakeover[0]?.reason, "no_ready_host");
      assert.match(orcaTakeover[0]?.hint ?? "", /主机恢复后可在任务的 Orca 面板手动派发/);
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
      assert.equal(await commandCount(task.id), 0);
      const skipAudits = await db.auditLog.count({ where: { action: "takeover_skipped", entityId: task.id } });
      assert.equal(skipAudits, 1, "恰一条 takeover_skipped 审计");
    } finally {
      // 恢复检出
      await db.orcaHostSetup.update({ where: { id: ids.setup }, data: { removedAt: null } });
    }

    // 主机离线（心跳过期、节点启用）：v5 #9 起接手请求照常入队（hostOffline），节点上线后由 Bridge 领取；不记 takeover_skipped
    await db.orcaInstance.update({ where: { id: ids.instance }, data: { lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) } });
    try {
      const task2 = await createTaskIn(ids.project, ids.U1);
      const res2 = await updateTask(u1(), task2.id, { assigneeId: VU1 });
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task2.id } })).assigneeId, VU1, "离线同样不得阻塞指派提交");
      assert.equal(res2.orcaTakeover[0]?.status, "dispatched");
      assert.equal(res2.orcaTakeover[0]?.hostOffline, true, "离线主机：指令排队");
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task2.id } }), 1);
      assert.equal(await commandCount(task2.id), 1);
      assert.equal(await db.auditLog.count({ where: { action: "takeover_skipped", entityId: task2.id } }), 0);
    } finally {
      await db.orcaInstance.update({ where: { id: ids.instance }, data: { lastHeartbeatAt: new Date() } });
    }
  });
});

describe("竞态：写锁内复查，撤回即拒绝", () => {
  it("18. 过期操作者 / beforeCommit 撤授权、卸挂载 → 拒绝且什么都没发生；删绑定 → 改为评论交付（v5 #8）", async () => {
    // 数据库角色被剥离 orca:dispatch（内存操作者仍有）
    const stripped = u1();
    await syncActorRole(db, { ...stripped, permissions: ["pms:view", "orca:view"] });
    const t1 = await createTaskIn(ids.project, ids.U1);
    const vuBefore = await vuCount();
    await assert.rejects(updateTask(stripped, t1.id, { assigneeId: VU1 }));
    await assertNothingHappened(t1.id, null, vuBefore);
    await syncActorRole(db, u1());

    // 数据库角色降级 + 剥离 pms 管理权（U3 是 owner 成员，把成员角色改为 member 并去除 pms:manage 效果：直接对 U2 用 member 级数据范围）
    // 用 beforeCommit 把 U2 的项目成员角色降级为 member
    const t2 = await createTaskIn(ids.project, ids.U1);
    await assert.rejects(
      updateTask(u2(), t2.id, { assigneeId: VU1 }, {
        beforeCommit: async () => {
          await db.projectMember.update({ where: { projectId_userId: { projectId: ids.project, userId: ids.U2 } }, data: { role: "member" } });
        },
      }),
      /仅项目管理者可安排任务负责人/,
    );
    await db.projectMember.update({ where: { projectId_userId: { projectId: ids.project, userId: ids.U2 } }, data: { role: "owner" } });

    // 操作者停用
    const t3 = await createTaskIn(ids.project, ids.U1);
    await assert.rejects(
      updateTask(u1(), t3.id, { assigneeId: VU1 }, {
        beforeCommit: async () => { await db.user.update({ where: { id: ids.U1 }, data: { active: false } }); },
      }),
    );
    await db.user.update({ where: { id: ids.U1 }, data: { active: true } });

    // beforeCommit 撤销授权 → 403 + denied 审计在回滚后仍持久化
    const t4 = await createTaskIn(ids.project, ids.U1);
    const deniedBefore = await deniedCount("U2");
    await assert.rejects(
      updateTask(u2(), t4.id, { assigneeId: VU1 }, {
        beforeCommit: async () => { await db.orcaBotGrant.deleteMany({ where: { botId: B1, granteeUserId: ids.U2 } }); },
      }),
      /负责人不存在或已停用/,
    );
    assert.equal(await deniedCount("U2"), deniedBefore + 1, "denied 审计必须在回滚后仍然持久化");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: t4.id } }), 0);
    await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });

    // beforeCommit 卸载 Bot
    const t5 = await createTaskIn(ids.project, ids.U1);
    await assert.rejects(
      updateTask(u1(), t5.id, { assigneeId: VU1 }, {
        beforeCommit: async () => { await db.projectOrcaBot.deleteMany({ where: { projectId: ids.project, botId: B1 } }); },
      }),
    );
    await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: B1, isPrimary: true, createdById: ids.U1 } });

    // beforeCommit 删除绑定：v5 #8 起未绑定项目照常可指派，Bot 改以评论交付（0 run，1 条交付指令）
    const t6 = await createTaskIn(ids.project, ids.U1);
    const unbound = await updateTask(u1(), t6.id, { assigneeId: VU1 }, {
      beforeCommit: async () => { await db.projectOrcaBinding.deleteMany({ where: { projectId: ids.project } }); },
    });
    assert.equal(unbound.orcaTakeover[0]?.status, "dispatched");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: t6.id } }), 0);
    assert.equal(await commandCount(t6.id, "task.deliver_requested"), 1);
    await db.projectOrcaBinding.create({
      data: { projectId: ids.project, repoId: ids.repo, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logical, defaultHostSetupId: ids.setup, hostPolicy: "PINNED", defaultWorkMode: "WORKER_DIRECT", leadBotId: B1, createdById: ids.U1 },
    });
  });

  it("19. beforeTakeover 撤销授权（写入已提交）→ 指派保留，outcome denied，0 run 0 指令，恰一条 denied", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    const deniedBefore = await deniedCount("U2");
    let orcaTakeover: OrcaTakeoverOutcome[] = [];
    try {
      ({ orcaTakeover } = await updateTask(u2(), task.id, { assigneeId: VU1 }, {
        beforeTakeover: async () => { await db.orcaBotGrant.deleteMany({ where: { botId: B1, granteeUserId: ids.U2 } }); },
      }));
    } finally {
      await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } }).catch(() => {});
    }
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, VU1, "指派已提交不回滚");
    assert.equal(orcaTakeover[0]?.status, "denied");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.equal(await deniedCount("U2"), deniedBefore + 1);
    // 清理：取消负责人，避免影响后续隐私用例的计数（本用例任务独立，无影响）
  });
});

describe("隐私：无权查看者零泄露", () => {
  it("20. Bot 负责人 + Bot 协作人的任务：U3 / U4 / U6 看到引入人投影（v5 #6），序列化零泄露；U1 / U2 看到真实", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    // 负责人 B1（VU1），协作人 B2（VU2）——B2 只有 U1 可见
    await updateTask(u1(), task.id, { assigneeId: VU1, collaboratorIds: [VU2] });
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const bot2Row = await db.orcaBot.findUniqueOrThrow({ where: { id: B2 } });
    for (const [key, perms] of [["U3", BASE_PERMS], ["U4", ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage"]], ["U6", BASE_PERMS]] as const) {
      const detail = await loadTaskDetail(viewerOf(key, [...perms]), task.id);
      assert.ok(detail, `${key} 应能看到任务`);
      assert.equal(detail!.task.assigneeId, ids.U1, `${key} 的负责人应投影为引入人（v5 #6）`);
      assert.equal(detail!.task.assignee?.aiAssisted, true);
      assert.equal(detail!.task.collaboratorIds.includes(VU2), false, `${key} 不应看到 Bot 协作人 id`);
      assert.equal(detail!.task.collaboratorIds.includes(VU1), false);
      assert.equal((detail!.members ?? []).some((m) => m.orcaBot), false, `${key} 的成员候选无 Bot 条目`);
      const json = JSON.stringify(detail);
      assert.ok(!json.includes(botRow.name), `${key} 不得泄露 B1 名称`);
      assert.ok(!json.includes(bot2Row.name), `${key} 不得泄露 B2 名称`);
      assert.ok(!json.includes(`Orca · ${botRow.name}`));
      assert.ok(!json.includes(B1) && !json.includes(B2), `${key} 不得泄露 botId`);
      assert.ok(!json.includes(VU1) && !json.includes(VU2), `${key} 不得泄露虚拟用户 id`);
    }
    for (const key of ["U1", "U2"] as const) {
      const detail = await loadTaskDetail(viewerOf(key, BASE_PERMS), task.id);
      assert.equal(detail!.task.assigneeId, VU1, `${key} 看到真实负责人`);
      // U1 拥有 B2，U2 只有 B1 授权——B2 协作人对 U2 也隐藏
    }
    const d1 = await loadTaskDetail(viewerOf("U1", BASE_PERMS), task.id);
    assert.ok(d1!.task.collaboratorIds.includes(VU2), "U1 看到真实协作人");
    const d2 = await loadTaskDetail(viewerOf("U2", BASE_PERMS), task.id);
    assert.ok(!d2!.task.collaboratorIds.includes(VU2), "U2 无 B2 授权，协作人对其隐藏");

    // B1 被移出项目成员但仍是该任务负责人：可见者的 members 仍须带 B1 条目（chip 有名字），无权查看者依旧零条目
    const mount = await db.projectOrcaBot.findFirstOrThrow({ where: { projectId: ids.project, botId: B1 } });
    await db.projectOrcaBot.delete({ where: { id: mount.id } });
    try {
      const dUnmounted = await loadTaskDetail(viewerOf("U1", BASE_PERMS), task.id);
      const entry = (dUnmounted!.members ?? []).find((m) => m.id === VU1);
      assert.ok(entry?.orcaBot, "卸载后 U1 的 members 仍须含 B1 虚拟用户条目");
      const dUnmountedU3 = await loadTaskDetail(viewerOf("U3", BASE_PERMS), task.id);
      assert.equal((dUnmountedU3!.members ?? []).some((m) => m.orcaBot), false, "卸载后 U3 的 members 依旧无 Bot 条目");
    } finally {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: B1, isPrimary: mount.isPrimary, createdById: ids.U1 } });
    }
  });

  it("21. Base 行：U3 的 sys_collaborators 无虚拟 id；隐藏 id 过滤恒不命中，U1 可命中", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1, collaboratorIds: [VU2] });
    const ctxOf = (key: string, perms: string[]): BaseContext => ({
      client: db,
      user: { id: ids[key], name: key, departmentId: null, permissions: perms, dataScopes: { ...ALL_DATA_SCOPES } },
    });
    const pageU3 = await queryRows(ctxOf("U3", BASE_PERMS), "pms", "task", { filters: [{ propertyId: "sys_title", operator: "equals", value: task.title }], scope: { projectId: ids.project } });
    const rowU3 = pageU3.rows.find((r) => r.id === task.id);
    assert.ok(rowU3);
    const collabU3 = (rowU3!.properties.sys_collaborators ?? []) as string[];
    assert.ok(!collabU3.includes(VU2), "U3 的 sys_collaborators 不得含隐藏虚拟 id");

    const filterCollab = { filters: [{ propertyId: "sys_collaborators", operator: "contains", value: VU2 }], scope: { projectId: ids.project } } as never;
    const hiddenHitU3 = await queryRows(ctxOf("U3", BASE_PERMS), "pms", "task", filterCollab);
    assert.equal(hiddenHitU3.rows.length, 0, "隐藏协作人过滤对 U3 恒不命中");
    const filterAssignee = { filters: [{ propertyId: "sys_assignee", operator: "equals", value: VU1 }], scope: { projectId: ids.project } } as never;
    const assigneeHitU3 = await queryRows(ctxOf("U3", BASE_PERMS), "pms", "task", filterAssignee);
    assert.equal(assigneeHitU3.rows.length, 0, "隐藏负责人过滤对 U3 恒不命中");
    const assigneeHitU1 = await queryRows(ctxOf("U1", BASE_PERMS), "pms", "task", filterAssignee);
    assert.ok(assigneeHitU1.rows.some((r) => r.id === task.id), "U1 可按 B1 过滤命中");

    // 负向算子同样不得作为探针：对 U3 隐藏 id 等价于不存在的 id——负向过滤结果与无过滤完全一致（含带隐藏 Bot 的任务）；
    // 对 U1（可见）负向过滤则正常排除该任务
    const unfilteredScope = { scope: { projectId: ids.project } } as never;
    const allU3 = await queryRows(ctxOf("U3", BASE_PERMS), "pms", "task", unfilteredScope);
    const allU3Ids = allU3.rows.map((r) => r.id).sort();
    const negFilters = [
      { propertyId: "sys_collaborators", operator: "not_contains", value: VU2 },
      { propertyId: "sys_assignee", operator: "not_equals", value: VU1 },
      { propertyId: "sys_assignee", operator: "not_contains", value: VU1 },
    ];
    for (const nf of negFilters) {
      const negU3 = await queryRows(ctxOf("U3", BASE_PERMS), "pms", "task", { filters: [nf], scope: { projectId: ids.project } } as never);
      assert.deepEqual(negU3.rows.map((r) => r.id).sort(), allU3Ids, `U3 的 ${nf.propertyId} ${nf.operator} 隐藏 id 必须与无过滤同集（含带隐藏 Bot 的任务）`);
      assert.ok(negU3.rows.some((r) => r.id === task.id), `U3 的负向过滤不得排除带隐藏 Bot 的任务`);
      const negU1 = await queryRows(ctxOf("U1", BASE_PERMS), "pms", "task", { filters: [nf], scope: { projectId: ids.project } } as never);
      assert.ok(!negU1.rows.some((r) => r.id === task.id), `U1 可见，${nf.operator} 正常排除该任务`);
    }
  });

  it("22. U3 按所见保存协作人 + 加一名人类 → 人类加入、隐藏 Bot 协作人保留、零接管零 denied；显式提交隐藏 id → 403", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { collaboratorIds: [VU2] });
    await cancelOrcaRun(db, u1(), task.id, { wakeFetch }).catch(() => {});
    const deniedBefore = await deniedCount("U3");
    // U3 看不到 VU2，他提交「只有 U6」
    const res = await updateTask(u3(), task.id, { collaboratorIds: [ids.U6] });
    const collabs = (await collabRows(task.id)).map((c) => c.userId);
    assert.ok(collabs.includes(ids.U6), "人类协作人加入");
    assert.ok(collabs.includes(VU2), "隐藏 Bot 协作人必须保留");
    assert.equal(res.orcaTakeover.length, 0, "无新转移");
    assert.equal(await deniedCount("U3"), deniedBefore, "无 denied 审计");

    // U3 显式提交隐藏 id 到它还不是协作人的任务 → 403
    const task2 = await createTaskIn(ids.project, ids.U1);
    await expectPms403(updateTask(u3(), task2.id, { collaboratorIds: [VU2] }), "有协作人不存在或已停用");
  });

  it("23. 实时事件：投向 U3 / U4 / U6 的事件绝不包含 Bot 名 / botId / 虚拟用户 id", async () => {
    drainEvents();
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1, collaboratorIds: [VU2] });
    await new Promise((r) => setTimeout(r, 300));
    const events = drainEvents();
    const restricted = new Set([ids.U3, ids.U4, ids.U6]);
    for (const item of events) {
      const targets = item.userIds.filter((id) => restricted.has(id));
      if (!targets.length) continue;
      const json = JSON.stringify(item.event);
      assert.ok(!json.includes(botRow.name), `事件不得向无权查看者泄露 Bot 名: ${json.slice(0, 200)}`);
      assert.ok(!json.includes(B1) && !json.includes(B2), "事件不得包含 botId");
      assert.ok(!json.includes(VU1) && !json.includes(VU2), "事件不得包含虚拟用户 id");
    }
  });

  it("24. 审计整条过滤（v5 #4）：U4 的审计列表里没有涉及该 Bot 的记录，U1 可见原文", async () => {
    const task = await createTaskIn(ids.project, ids.U1);
    await updateTask(u1(), task.id, { assigneeId: VU1 });
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const rows = await db.auditLog.findMany({
      where: { entityType: { in: ["orca_task_run", "orca_bot", "task"] }, entityId: { in: [task.id, B1] } },
    });
    assert.ok(rows.length > 0);
    const rowIds = new Set(rows.map((r) => r.id));
    const listed = async (userId: string) => (await loadAuditListForViewer(db, { id: userId }, { page: 1, pageSize: 1000 })).rows.filter((r) => rowIds.has(r.id));
    for (const r of await listed(ids.U4)) {
      assert.ok(!(r.detail ?? "").includes(botRow.name), `U4 审计不得含 Bot 名: ${r.detail}`);
    }
    assert.ok((await listed(ids.U1)).some((r) => (r.detail ?? "").includes(botRow.name)), "U1 应看到 Bot 名");
  });
});

describe("创建路径原子接管", () => {
  it("25. createTask 即指派 B1 → 同一事务内 dispatched，恰一条 plan 指令", async () => {
    const created = await createTaskW(u1(), ids.project, { title: "创建即指派", assigneeId: VU1 });
    assert.equal(created.orcaTakeover[0]?.status, "dispatched");
    assert.equal(await commandCount(created.value.id, "task.plan_requested"), 1);
    assert.equal((await runOf(created.value.id))?.status, "QUEUED");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: created.value.id } })).assigneeId, VU1, "指派照常提交");
  });
});
