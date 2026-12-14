// OA × Orca v5 Phase 1 QA round-16：重派清空跨轮拍板回答、BOT_LED 同步绝不重新激活终态、拍板事务内复查任务权限、工作树 / 项目 / 总览会话投影过滤私有 Bot 会话。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX, BOT_LED_SYNC_ACTIVE_STATUSES, syncBotLedRuns } from "@/lib/orca/v3/bot-led";
import { currentRoundAnswers, dispatchTaskToOrca, getTaskOrcaRun } from "@/lib/orca/task-loop";
import { submitBotItemDecision } from "@/lib/orca/session-chat";
import { getProjectOrcaSummary } from "@/lib/orca/service";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { syncActorRole } from "./actor-role";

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

const ids: Record<string, string> = {};
const ITEM_UID = "item-r16-secret-uid";
const ITEM_TITLE = "R16 私有事项标题";
const SECRET = "R16拍板原文";
const PRIVATE_SESSION_ORCA_ID = "r16-private-bot-session-orca-id";
const PRIVATE_SESSION_TITLE = "R16 私有 Bot 会话标题";
const PRIVATE_SESSION_SAID = "R16 私有 Bot 会话最近摘要";
const PRIVATE_SESSION_TOOL = "r16_private_tool";
const HOST_SESSION_ORCA_ID = "r16-host-session-orca-id";
const HOST_SESSION_SAID = "R16 主机普通会话摘要";
let taskNo = 1;

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const memberActor = () => actorOf("member", ["pms:view", "orca:view"], "SELF");
const granteeActor = () => actorOf("grantee", ["pms:view", "orca:view"], "SELF");
const wakeOk = async () => new Response(null);

async function expectPluginError(promise: Promise<unknown>, status: number, code: string): Promise<OrcaPluginError> {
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

function questionJson(eventId = "ev-r16-item") {
  return JSON.stringify({
    eventId,
    context: `${SECRET} 上下文`,
    decisions: [{ question: `${SECRET} 问题`, replies: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }] }],
  });
}
function legacyQuestionsJson() {
  return JSON.stringify([{ id: "q-r16", question: `${SECRET} 问题`, options: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }], multi: false }]);
}
function answersJson(submittedAt: Date) {
  return JSON.stringify({
    answers: [{ questionId: "q-r16", selected: [`${SECRET} 选项`], note: `${SECRET} 备注` }],
    extraFeedback: `${SECRET} 补充意见`,
    submittedById: ids.owner,
    submittedByName: "owner",
    submittedAt: submittedAt.toISOString(),
  });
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
      name: "R16OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r16-alpha",
      orcaProjectId: "github:acme/r16-alpha",
      displayName: "r16-alpha",
      kind: "git",
      localPath: "/private/r16-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r16-alpha.git" }],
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
    bots: [{
      orcaBotId: "bot-r16-alpha",
      name: "R16AlphaBot",
      agent: "codex",
      specialty: "全栈研发",
      paused: false,
      chatCount: 1,
      tools: [],
      itemCounts: { needs_you: 1 },
      items: [{
        uid: ITEM_UID,
        number: 16,
        title: ITEM_TITLE,
        status: "needs_you",
        question: JSON.parse(questionJson()),
        version: 1,
        chat: { id: "home-r16-alpha", title: "主会话" },
        links: [],
      }],
    }],
    automations: [],
    runs: [],
    workers: [],
    sessions: [{
      orcaSessionId: "home-r16-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r16-alpha",
      title: "主会话",
      state: "waiting",
      isHomeChat: true,
      messageCount: 0,
      entries: [],
    }],
    usage: [],
    ports: [],
  } as never;
}

async function createTask(reporterId = ids.owner) {
  return db.task.create({
    data: { projectId: ids.project, no: taskNo++, title: `R16 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(
  taskId: string,
  workMode: "BOT_LED" | "WORKER_DIRECT",
  assignedBotId: string,
  executionMode?: "PLAN_FIRST" | "DIRECT_DEVELOP",
) {
  return dispatchTaskToOrca(db, ownerActor(), { taskId, workMode, assignedBotId, ...(executionMode ? { executionMode } : {}), startNow: false }, { wakeFetch: wakeOk });
}

async function syncEventCount(runId: string) {
  return db.taskOrcaEvent.count({ where: { runId, title: { startsWith: BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } } });
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r16-${suffix}`, name: "qa-r16", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "member", "userB", "grantee"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r16-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());
  await syncActorRole(db, granteeActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R16OwnerNode", tokenHash: `qa-r16-a-${suffix}`, tokenPrefix: `oa_qa_r16_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r16-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r16-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r16-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });
  await db.orcaBotItem.update({
    where: { botId_uid: { botId: ids.botA, uid: ITEM_UID } },
    data: { questionJson: questionJson(), version: 7, status: "needs_you", title: ITEM_TITLE, description: ITEM_TITLE },
  });

  // Bot B：与 A 同主机 / 同实例，但由 userB 独占（节点所有者 owner 没有任何授权）
  const botB = await db.orcaBot.create({
    data: {
      botKey: `r16-beta-key-${suffix}`,
      hostId: ids.hostA,
      orcaBotId: "r16-beta-orca-id",
      name: "R16BetaBot",
      agent: "codex",
      specialty: "另一所有者",
      instanceId: botA.instanceId,
      roleTag: "coordinator",
      ownerUserId: ids.userB,
    },
  });
  ids.botB = botB.id;

  const project = await db.project.create({
    data: {
      code: `QAR16${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round16 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "owner" }, { userId: ids.grantee, role: "owner" }] },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repoA,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalA,
      defaultHostSetupId: ids.setupA,
      hostPolicy: "PINNED",
      defaultWorkMode: "BOT_LED",
      leadBotId: ids.botA,
      createdById: ids.owner,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botB, isPrimary: false, createdById: ids.owner } });
});

describe("R16-1 重派清空跨轮拍板回答，读取端只认本轮回答", () => {
  it("currentRoundAnswers：早于本轮起点 / 无法判定提交时间的回答不透出；无派单事件的历史运行保持原样", () => {
    const start = new Date("2026-06-01T00:00:00Z");
    assert.equal(currentRoundAnswers(answersJson(new Date(start.getTime() - 1)), start), null);
    assert.equal(currentRoundAnswers(JSON.stringify({ answers: [], extraFeedback: "无时间" }), start), null);
    assert.equal(currentRoundAnswers(answersJson(start), start)?.extraFeedback, `${SECRET} 补充意见`);
    assert.equal(currentRoundAnswers(answersJson(new Date(start.getTime() - 1)), null)?.extraFeedback, `${SECRET} 补充意见`);
    assert.equal(currentRoundAnswers(null, start), null);
  });

  it("旧 BOT_LED 轮次写入 answersJson 后中止并重派 WORKER_DIRECT：库中零残留，getTaskOrcaRun 返回 0 旧回答", async () => {
    const task = await createTask();
    const dispatched = await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({
      where: { id: dispatched.runId },
      data: {
        status: "AWAITING_APPROVAL",
        statusUpdatedAt: new Date(),
        currentPlanVersion: 1,
        questionsJson: legacyQuestionsJson(),
        answersJson: answersJson(new Date()),
        approvedAt: new Date(),
        approvedById: ids.owner,
        botItemUid: ITEM_UID,
        botItemNumber: 16,
        botChatOrcaId: "home-r16-alpha",
      },
    });
    // 旧轮次里 Bot 所有者能看到自己的回答；无 Bot 访问权的项目成员看不到
    assert.equal(JSON.stringify((await getTaskOrcaRun(db, ownerActor(), task.id))?.answers).includes(SECRET), true);
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.answers, null);

    await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
    await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP");

    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
    assert.equal(row.workMode, "WORKER_DIRECT");
    assert.equal(row.executionMode, "DIRECT_DEVELOP");
    assert.equal(row.answersJson, null, "answersJson 已清空");
    assert.equal(row.questionsJson, "[]", "questionsJson 已清空");
    assert.equal(row.approvedAt, null);
    assert.equal(row.approvedById, null);
    assert.equal(row.botItemUid, null);
    assert.equal(row.botItemNumber, null);
    assert.equal(row.botChatOrcaId, null);

    for (const actor of [memberActor(), ownerActor()]) {
      const dto = await getTaskOrcaRun(db, actor, task.id);
      assert.ok(dto);
      assert.equal(dto.answers, null, `${actor.name} 拿不到旧回答`);
      assert.deepEqual(dto.questions, []);
      assert.equal(dto.botLed, null);
      assert.equal(JSON.stringify(dto).includes(SECRET), false, `${actor.name} 的 DTO 全文不含旧轮次问答`);
    }

    // 读取端兜底：即便上一轮的回答残留在库里（写入端被绕过 / 历史数据），也绝不透出
    await db.taskOrcaRun.update({ where: { id: row.id }, data: { answersJson: answersJson(new Date(Date.now() - 3600_000)) } });
    for (const actor of [memberActor(), ownerActor()]) {
      const dto = await getTaskOrcaRun(db, actor, task.id);
      assert.equal(dto?.answers, null, `${actor.name} 读取端过滤上一轮残留回答`);
      assert.equal(JSON.stringify(dto).includes(SECRET), false);
    }

    // 本轮新提交的回答正常可见
    await db.taskOrcaRun.update({ where: { id: row.id }, data: { answersJson: answersJson(new Date(Date.now() + 1000)) } });
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.answers?.extraFeedback, `${SECRET} 补充意见`);
  });

  it("换 Bot 重派（BOT_LED A → WORKER_DIRECT B，PLAN_FIRST）同样清空回答与事项关联", async () => {
    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
    try {
      const task = await createTask();
      const dispatched = await dispatchFresh(task.id, "BOT_LED", ids.botA);
      await db.taskOrcaRun.update({
        where: { id: dispatched.runId },
        data: { status: "FAILED", answersJson: answersJson(new Date()), questionsJson: legacyQuestionsJson(), botItemUid: ITEM_UID, botItemNumber: 16 },
      });
      await dispatchFresh(task.id, "WORKER_DIRECT", ids.botB, "PLAN_FIRST");
      const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
      assert.equal(row.assignedBotId, ids.botB);
      assert.equal(row.answersJson, null);
      assert.equal(row.questionsJson, "[]");
      assert.equal(row.botItemUid, null);
      assert.equal(row.botItemNumber, null);
      assert.equal(JSON.stringify(await getTaskOrcaRun(db, ownerActor(), task.id)).includes(SECRET), false);
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }
  });
});

describe("R16-2 syncBotLedRuns 绝不重新激活已中止 / 终态运行", () => {
  async function createPlanningRun() {
    const task = await createTask();
    const dispatched = await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({
      where: { id: dispatched.runId },
      data: { status: "PLANNING", statusText: "规划中", botItemUid: ITEM_UID, questionsJson: "[]", statusUpdatedAt: new Date() },
    });
    return { task, runId: dispatched.runId };
  }

  /** 候选查询返回之后、逐条复读之前把运行中止：模拟陈旧同步与用户中止的竞态。 */
  function clientAbortingAfterCandidateScan(runId: string, status: "CANCELED" | "FAILED") {
    let fired = false;
    const bind = (target: object, value: unknown) => (typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value);
    const client = new Proxy(db, {
      get(target, prop) {
        if (prop !== "taskOrcaRun") return bind(target, Reflect.get(target, prop));
        const model = target.taskOrcaRun;
        return new Proxy(model, {
          get(m, key) {
            if (key !== "findMany") return bind(m, Reflect.get(m, key));
            return async (args: never) => {
              const rows = await m.findMany(args);
              if (!fired) {
                fired = true;
                await db.taskOrcaRun.update({ where: { id: runId }, data: { status, statusText: "已中止", statusUpdatedAt: new Date() } });
              }
              return rows;
            };
          },
        });
      },
    });
    return { client, fired: () => fired };
  }

  it("白名单只含活跃非终态", () => {
    for (const s of ["CANCELED", "FAILED", "COMPLETED", "MERGED", "DONE", "DRAFT"]) {
      assert.equal((BOT_LED_SYNC_ACTIVE_STATUSES as readonly string[]).includes(s), false, `${s} 不可被同步写回`);
    }
  });

  for (const terminal of ["CANCELED", "FAILED"] as const) {
    it(`候选扫描后运行被置为 ${terminal}：同步不采纳终态、不写回、不产生事件`, async () => {
      const { runId } = await createPlanningRun();
      const racing = clientAbortingAfterCandidateScan(runId, terminal);
      await syncBotLedRuns(racing.client as typeof db);
      assert.equal(racing.fired(), true);
      const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(row.status, terminal, "终态保持不变");
      assert.equal(row.statusText, "已中止");
      assert.equal(row.questionsJson, "[]", "事项拍板原文未写回");
      assert.equal(await syncEventCount(runId), 0);
      // 之后的常规同步同样不会碰终态运行
      await syncBotLedRuns(db);
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } })).status, terminal);
      assert.equal(await syncEventCount(runId), 0);
    });

    it(`写回前（复读之后）运行被置为 ${terminal}：条件写回命中 0 行`, async () => {
      const { runId } = await createPlanningRun();
      let hookRan = false;
      await syncBotLedRuns(db, {
        beforeWriteBack: async (run) => {
          if (run.id !== runId || hookRan) return;
          hookRan = true;
          await db.taskOrcaRun.update({ where: { id: runId }, data: { status: terminal, statusUpdatedAt: new Date() } });
        },
      });
      assert.equal(hookRan, true);
      const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(row.status, terminal);
      assert.equal(row.questionsJson, "[]");
      assert.equal(await syncEventCount(runId), 0);
    });
  }

  it("同一状态下开启新一轮（roundToken 变化）：陈旧写回被轮次守卫拦截", async () => {
    const { runId } = await createPlanningRun();
    let hookRan = false;
    await syncBotLedRuns(db, {
      beforeWriteBack: async (run) => {
        if (run.id !== runId || hookRan) return;
        hookRan = true;
        // 绕过 @updatedAt：只换 roundToken，状态 / updatedAt 都不变
        await db.$executeRaw`UPDATE "TaskOrcaRun" SET "checkpointJson" = ${JSON.stringify({ roundToken: "r16-new-round" })} WHERE "id" = ${runId}`;
      },
    });
    assert.equal(hookRan, true);
    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
    assert.equal(row.status, "PLANNING");
    assert.equal(await syncEventCount(runId), 0);
  });

  it("尚未触发的 DRAFT 运行不会被旧事项激活；活跃运行正向同步", async () => {
    const draftTask = await createTask();
    const draft = await dispatchFresh(draftTask.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { id: draft.runId }, data: { botItemUid: ITEM_UID } });
    const { runId } = await createPlanningRun();
    const result = await syncBotLedRuns(db);
    assert.ok(result.updated >= 1);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: draft.runId } })).status, "DRAFT");
    assert.equal(await syncEventCount(draft.runId), 0);
    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
    assert.equal(row.status, "AWAITING_APPROVAL");
    assert.equal(row.questionsJson.includes(SECRET), true);
    assert.equal(await syncEventCount(runId), 1);
  });
});

describe("R16-3 submitBotItemDecision 事务内复查任务拍板权限", () => {
  it("提交前被移出项目管理员（非创建人 / 负责人）：403、0 指令、拒绝审计；恢复后正向入队", async () => {
    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.grantee, grantedById: ids.userB } });
    const item = await db.orcaBotItem.create({
      data: { botId: ids.botB, uid: "r16-decision-item", number: 1601, title: "R16 拍板事项", status: "needs_you", questionJson: questionJson("ev-r16-decision"), version: 1 },
    });
    // 任务创建人是 owner：grantee 的拍板权只来自项目管理员角色
    const task = await createTask(ids.owner);
    await db.taskOrcaRun.create({
      data: { taskId: task.id, projectId: ids.project, targetRepoId: ids.repoA, assignedBotId: ids.botB, baseBranch: "main", workMode: "BOT_LED", status: "AWAITING_APPROVAL", botItemUid: item.uid },
    });
    const input = { botId: ids.botB, itemUid: item.uid, version: 1, picks: {}, note: "提交拍板", via: { kind: "task" as const, taskId: task.id } };
    const memberKey = { projectId_userId: { projectId: ids.project, userId: ids.grantee } };
    const commandCount = () => db.orcaCommand.count({ where: { commandType: "bot_item.reply" } });
    const taskDenials = () => db.auditLog.count({ where: { entityType: "orca_task_run", entityId: task.id, action: "denied", userId: ids.grantee } });
    const before = await commandCount();
    const denialsBefore = await taskDenials();

    await expectPluginError(
      submitBotItemDecision(db, granteeActor(), input, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await db.projectMember.update({ where: memberKey, data: { role: "member" } });
        },
      }),
      403,
      "forbidden",
    );
    assert.equal(await commandCount(), before, "任务权限撤回竞态零指令");
    assert.equal(await taskDenials(), denialsBefore + 1, "事务回滚后仍留下任务拒绝审计");
    assert.equal(await db.auditLog.count({ where: { entityId: task.id, action: "reply_item", userId: ids.grantee } }), 0, "无成功审计");
    assert.equal(await db.orcaBotItem.count({ where: { botId: ids.botB, uid: item.uid, status: "needs_you", version: 1 } }), 1, "事项未被改动");

    // Bot 授权仍在：拒绝只来自任务拍板权
    assert.equal(await db.orcaBotGrant.count({ where: { botId: ids.botB, granteeUserId: ids.grantee } }), 1);

    await db.projectMember.update({ where: memberKey, data: { role: "owner" } });
    const positive = await submitBotItemDecision(db, granteeActor(), input, { wakeFetch: wakeOk });
    assert.ok(positive.commandId);
    assert.equal(await commandCount(), before + 1, "权限完整时恰好入队一条");
    await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.grantee } });
  });
});

describe("R16-4 工作树 / 项目 / 总览会话投影过滤他人私有 Bot 会话", () => {
  it("节点所有者 A 与项目成员看不到同主机他人独占 Bot B 的会话标识、标题与最近摘要；授权后恢复", async () => {
    const privateSession = await db.orcaSession.create({
      data: {
        sessionKey: `r16-private-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: PRIVATE_SESSION_ORCA_ID,
        sessionKind: "bot_chat",
        hostId: ids.hostA,
        instanceId: ids.instanceA,
        botId: ids.botB,
        title: PRIVATE_SESSION_TITLE,
        state: "working",
        lastSaid: PRIVATE_SESSION_SAID,
      },
    });
    const hostSession = await db.orcaSession.create({
      data: {
        sessionKey: `r16-host-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: HOST_SESSION_ORCA_ID,
        sessionKind: "workspace_agent",
        hostId: ids.hostA,
        instanceId: ids.instanceA,
        botId: null,
        title: "R16 主机普通会话",
        state: "working",
        lastSaid: HOST_SESSION_SAID,
        sharedProjectId: ids.project,
        sharedAt: new Date(),
        sharedById: ids.owner,
      },
    });
    await db.orcaWorktree.create({
      data: {
        instanceId: ids.instanceA,
        hostSetupId: ids.setupA,
        workspaceKey: "wt-r16-shared",
        kind: "worktree",
        name: "r16-shared-worktree",
        branch: "feature/r16",
        isMain: false,
        isArchived: false,
        lastActivityAt: new Date(),
        lastSeenAt: new Date(),
        agentsJson: JSON.stringify([
          { orcaSessionId: PRIVATE_SESSION_ORCA_ID, agentType: "codex", state: "working", taskTitle: PRIVATE_SESSION_TITLE, toolName: PRIVATE_SESSION_TOOL, lastAssistantMessage: PRIVATE_SESSION_SAID },
          { orcaSessionId: HOST_SESSION_ORCA_ID, agentType: "claude", state: "working", taskTitle: "R16 主机普通会话", toolName: "bash", lastAssistantMessage: HOST_SESSION_SAID },
        ]),
      },
    });
    await db.orcaWorker.create({
      data: {
        dispatchId: "r16-private-worker-dispatch",
        originInstanceId: ids.instanceA,
        executorInstanceId: ids.instanceA,
        hostSetupId: ids.setupA,
        title: PRIVATE_SESSION_TITLE,
        agent: "codex",
        state: "working",
        activity: PRIVATE_SESSION_SAID,
        orcaSessionId: PRIVATE_SESSION_ORCA_ID,
        lastSaid: PRIVATE_SESSION_SAID,
        startedAt: new Date(),
      },
    });
    const leaks = [PRIVATE_SESSION_ORCA_ID, privateSession.id, PRIVATE_SESSION_TITLE, PRIVATE_SESSION_SAID, PRIVATE_SESSION_TOOL];
    const assertNoLeak = (label: string, value: unknown) => {
      const json = JSON.stringify(value);
      for (const leaked of leaks) assert.equal(json.includes(leaked), false, `${label} 不得出现 ${leaked}`);
      return json;
    };

    // 节点所有者 A：总览、逻辑项目详情 / 列表、任务项目面板
    const ownerOverview = await loadOrcaOverview(db, ownerActor());
    const ownerOverviewJson = assertNoLeak("owner 总览", ownerOverview);
    assert.equal(ownerOverviewJson.includes(HOST_SESSION_SAID), true, "无 Bot 主机会话仍在总览里");
    assert.equal(ownerOverviewJson.includes(hostSession.id), true, "无 Bot 主机会话保留深链");
    const ownerDetail = await getLogicalProject(db, ownerActor(), ids.logicalA);
    const ownerDetailJson = assertNoLeak("owner 项目 / 工作树视图", ownerDetail);
    assert.equal(ownerDetailJson.includes(HOST_SESSION_ORCA_ID), true, "所有者仍见自己主机会话的原始标识");
    assert.equal(ownerDetailJson.includes(HOST_SESSION_SAID), true);
    const ownerList = await listLogicalProjects(db, ownerActor());
    assertNoLeak("owner 项目列表", ownerList);
    assert.equal(ownerList.find((p) => p.id === ids.logicalA)?.activeAgentCount, 1, "活跃 agent 计数不含私有 Bot 会话");
    assertNoLeak("owner 项目内嵌面板", await getProjectOrcaSummary(db, ownerActor(), ids.project));

    // 项目成员（成员投影）：同样拿不到私有 Bot 会话的状态与摘要
    assertNoLeak("member 总览", await loadOrcaOverview(db, memberActor()));
    const memberDetailJson = assertNoLeak("member 项目 / 工作树视图", await getLogicalProject(db, memberActor(), ids.logicalA));
    assert.equal(memberDetailJson.includes(HOST_SESSION_SAID), true, "成员投影保留普通工作树 agent");
    assertNoLeak("member 项目列表", await listLogicalProjects(db, memberActor()));
    assertNoLeak("member 项目内嵌面板", await getProjectOrcaSummary(db, memberActor(), ids.project));

    // 获得 Bot B 授权后恢复可见
    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
    try {
      const grantedOverviewJson = JSON.stringify(await loadOrcaOverview(db, ownerActor()));
      assert.equal(grantedOverviewJson.includes(PRIVATE_SESSION_SAID), true, "授权后总览可见");
      const grantedDetailJson = JSON.stringify(await getLogicalProject(db, ownerActor(), ids.logicalA));
      assert.equal(grantedDetailJson.includes(PRIVATE_SESSION_ORCA_ID), true, "授权后工作树视图可见");
      assert.equal(grantedDetailJson.includes(privateSession.id), true, "授权后有会话深链");
      assert.equal((await listLogicalProjects(db, ownerActor())).find((p) => p.id === ids.logicalA)?.activeAgentCount, 2);
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }

    // 经合法项目共享开放的 Bot 会话：成员可见项目内的会话对该项目成员恢复可见
    await db.orcaSession.update({ where: { id: privateSession.id }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.userB } });
    const sharedDetailJson = JSON.stringify(await getLogicalProject(db, ownerActor(), ids.logicalA));
    assert.equal(sharedDetailJson.includes(PRIVATE_SESSION_SAID), true, "项目共享后工作树 agent 恢复可见");
  });
});
