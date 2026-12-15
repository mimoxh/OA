import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
// OA × Orca v5 Phase 1 QA round-14：BOT_LED 私有事项内容边界、拍板原子防护、Bot 归属与 URL 脱敏回归。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { syncActorRole } from "./actor-role";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  BOT_LED_HANDOFF_EVENT_TITLE,
  BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX,
  bindBotItemToTask,
  enqueueBotItemReply,
} from "@/lib/orca/v3/bot-led";
import { approvePlanAndDevelop, getTaskOrcaRun, submitPlanFeedback } from "@/lib/orca/task-loop";
import { buildTaskRunEventBatch } from "@/lib/orca/task-run-events";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { grantOrcaBot } from "@/lib/orca/ownership";
import { assertOwnedBotRows as assertOwnedBotRowsService, listRawBots } from "@/lib/orca/service";
import { getV3Bot, listV3Bots } from "@/lib/orca/v3/bots-view";
import { HIDDEN_ORCA_BOT_NAME, redactBotIdentityText } from "@/lib/orca/bot-identity";

let currentUser: CurrentUser | null = null;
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
const ITEM_UID = "item-r14-secret-uid";
const ITEM_TITLE = "R14 私有事项标题";
const SECRET = "R14拍板原文";
const BOT_B_NAME = "R14ZetaSecretBot";
const BOT_B_KEY = "r14-zeta-secret-key";
const BOT_B_ORCA_ID = "r14-zeta-orca-id";
let getOverviewRoute: typeof import("@/app/api/orca/overview/route").GET;
let taskNo = 1;

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}

function routeUserOf(key: string, permissions: string[], superAdmin = false, scope: "ALL" | "SELF" = "ALL"): CurrentUser {
  return {
    id: ids[key], name: key, email: `${key}@qa-r14.test`, avatarColor: "#334155", title: null,
    roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
    permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope }, superAdmin, railPins: [], railOrder: [],
  } as CurrentUser;
}

const memberActor = () => actorOf("member", ["pms:view", "orca:view"], "SELF");
const orcaAdminActor = () => actorOf("adminUser", ["pms:view", "orca:view", "orca:admin"], "ALL");
const superActor = () => actorOf("superadmin", ["admin", "pms:view", "orca:view"], "ALL");
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const otherActor = () => actorOf("other", ["pms:view", "orca:view", "orca:admin"], "ALL");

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

function inventoryPayload(installationId: string, opts: {
  machine: string;
  repoKey: string;
  projectKey: string;
  localPath: string;
  botKey: string;
  botName: string;
}) {
  const question = {
    eventId: `ev-${opts.botKey}`,
    context: "需要拍板",
    decisions: [{ question: "是否继续？", replies: [{ label: "继续", detail: null, recommended: true }] }],
  };
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: opts.machine,
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: opts.repoKey,
      orcaProjectId: opts.projectKey,
      displayName: opts.projectKey.split("/").pop(),
      kind: "git",
      localPath: opts.localPath,
      dirExists: true,
      remotes: [{ name: "origin", url: `https://github.com/${opts.projectKey.replace(/^github:/, "")}.git` }],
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
      orcaBotId: opts.botKey,
      name: opts.botName,
      agent: "codex",
      specialty: "全栈研发",
      paused: false,
      chatCount: 1,
      tools: [],
      itemCounts: { needs_you: 1 },
      items: [{
        uid: `item-${opts.botKey}`,
        number: 1,
        title: "请拍板",
        status: "needs_you",
        question,
        version: 1,
        chat: { id: `home-${opts.botKey}`, title: "主会话" },
        links: [],
      }],
    }],
    automations: [],
    runs: [],
    workers: [],
    sessions: [{
      orcaSessionId: `home-${opts.botKey}`,
      sessionKind: "bot_chat",
      orcaBotId: opts.botKey,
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

function secretDecisionJson() {
  return JSON.stringify({
    eventId: "ev-r14-secret",
    context: `${SECRET} 上下文`,
    decisions: [{
      question: `${SECRET} 问题`,
      replies: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }],
    }],
  });
}

function legacyQuestionsJson() {
  return JSON.stringify([{ id: "q-r14", question: `${SECRET} 问题`, options: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }], multi: false }]);
}

async function createSecretRun(withEvents = true) {
  const task = await db.task.create({
    data: { projectId: ids.project, no: taskNo++, title: `R14 任务 ${taskNo}`, reporterId: ids.owner, status: "TODO" },
  });
  const answersJson = JSON.stringify({
    answers: [{ questionId: "q-r14", selected: [`${SECRET} 已选`], note: `${SECRET} 回答备注` }],
    extraFeedback: `${SECRET} 反馈`,
    submittedById: ids.owner,
    submittedByName: "owner",
    submittedAt: new Date().toISOString(),
  });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id,
      projectId: ids.project,
      targetRepoId: ids.repoA,
      assignedBotId: ids.botA,
      baseBranch: "main",
      workMode: "BOT_LED",
      status: "AWAITING_APPROVAL",
      statusText: "等待拍板",
      statusUpdatedAt: new Date(),
      currentPlanVersion: 1,
      questionsJson: legacyQuestionsJson(),
      answersJson,
      lastError: `${SECRET} 失败详情`,
      botItemUid: ITEM_UID,
      botItemNumber: 9714,
    },
  });
  if (withEvents) await db.taskOrcaEvent.createMany({
    data: [
      {
        runId: run.id,
        kind: "status_note",
        title: BOT_LED_HANDOFF_EVENT_TITLE,
        bodyMarkdown: `Bot 工作项：${ITEM_UID}`,
        actorBotId: ids.botA,
        actorBotName: "AlphaBot",
      },
      {
        runId: run.id,
        kind: "status_note",
        title: `${BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX}AWAITING_APPROVAL`,
        bodyMarkdown: ITEM_TITLE,
        actorBotId: ids.botA,
        actorBotName: "AlphaBot",
      },
      {
        runId: run.id,
        kind: "plan_feedback",
        planVersion: 1,
        title: "负责人提交方案反馈（针对 v1）",
        bodyMarkdown: `${SECRET} 事件正文`,
        payloadJson: JSON.stringify({ answers: [{ questionId: "q-r14", selected: [`${SECRET} 事件答案`] }], itemBotId: ids.botA }),
        actorUserId: ids.owner,
      },
      {
        runId: run.id,
        kind: "plan_approved",
        planVersion: 1,
        title: "已拍板确认方案 v1，派发 Worker 开发",
        bodyMarkdown: `${SECRET} 批准正文`,
        payloadJson: JSON.stringify({ answers: [{ questionId: "q-r14", selected: [`${SECRET} 批准答案`] }], itemBotId: ids.botA }),
        actorUserId: ids.owner,
      },
    ],
  });
  return { task, run };
}

async function resetRunForDecision(runId: string, taskId: string) {
  await db.taskOrcaRun.update({
    where: { id: runId },
    data: {
      assignedBotId: ids.botA,
      status: "AWAITING_APPROVAL",
      answersJson: JSON.stringify({ answers: [], extraFeedback: "原答案" }),
      statusText: "原状态",
      statusUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
      botItemUid: ITEM_UID,
      approvedAt: null,
      approvedById: null,
      lastError: null,
    },
  });
  await db.task.update({ where: { id: taskId }, data: { status: "TODO" } });
}

function racingClientFor(runId: string) {
  let swapped = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "orcaBot") {
        return new Proxy(target.orcaBot, {
          get(botTarget, botProp) {
            const value = Reflect.get(botTarget, botProp) as unknown;
            if (botProp === "findUnique") {
              return async (args: unknown) => {
                const result = await (value as (a: unknown) => Promise<unknown>).call(botTarget, args);
                const select = (args as { select?: { grants?: unknown } } | undefined)?.select;
                if (!swapped && select && "grants" in select) {
                  swapped = true;
                  await db.taskOrcaRun.update({ where: { id: runId }, data: { assignedBotId: ids.botB } });
                }
                return result;
              };
            }
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(botTarget) : value;
          },
        });
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as unknown as typeof db;
}

before(async () => {
  ({ GET: getOverviewRoute } = await import("@/app/api/orca/overview/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r14-${suffix}`, name: "qa-r14", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "member", "adminUser", "superadmin", "other"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r14-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }

  await syncActorRole(db, memberActor());
  await syncActorRole(db, orcaAdminActor());
  await syncActorRole(db, superActor());
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, otherActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R14OwnerNode", tokenHash: `qa-r14-a-${suffix}`, tokenPrefix: `oa_qa_r14_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r14-${suffix}`, {
    machine: "R14OwnerNode",
    repoKey: "repo-r14-alpha",
    projectKey: "github:acme/r14-alpha",
    localPath: "/private/r14-alpha",
    botKey: "bot-r14-alpha",
    botName: "AlphaBot",
  }), new Date());

  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r14-alpha" } });
  ids.setupA = setup.id;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r14-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator" } });

  const botB = await db.orcaBot.create({
    data: {
      botKey: BOT_B_KEY,
      hostId: ids.hostA,
      orcaBotId: BOT_B_ORCA_ID,
      name: BOT_B_NAME,
      agent: "codex",
      specialty: "另一所有者",
      instanceId: botA.instanceId,
      roleTag: "coordinator",
      ownerUserId: ids.other,
    },
  });
  ids.botB = botB.id;

  await db.orcaBotItem.update({
    where: { botId_uid: { botId: ids.botA, uid: "item-bot-r14-alpha" } },
    data: {
      uid: ITEM_UID,
      number: 9714,
      title: ITEM_TITLE,
      description: ITEM_TITLE,
      status: "needs_you",
      questionJson: secretDecisionJson(),
      waitNote: `${ITEM_TITLE} ${SECRET} 等待说明`,
      version: 7,
    },
  });

  const project = await db.project.create({
    data: {
      code: `QAR14${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round14 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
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
});

describe("R14-1 私有 BOT_LED 事项内容不抵达无 Bot 访问权用户", () => {
  it("任务 DTO / 总览 / 总览路由三重出口零泄露，授权与所有者可见；实时事件只推给负责 Bot 的可见者", async () => {
    const { task } = await createSecretRun();
    const viewers: [string, OrcaActor][] = [
      ["项目成员", memberActor()],
      ["orca:admin", orcaAdminActor()],
      ["超级管理员", superActor()],
    ];
    for (const [label, actor] of viewers) {
      const dto = await getTaskOrcaRun(db, actor, task.id);
      assert.ok(dto, `${label} 仍能看到任务运行态`);
      const json = JSON.stringify(dto);
      for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) {
        assert.equal(json.includes(leaked), false, `${label} DTO 不含 ${leaked}`);
      }
      assert.equal(JSON.stringify(dto.events).includes("9714"), false, `${label} 事件里不可推导事项编号`);
      assert.deepEqual(dto.questions, [], `${label} questions 永远为空`);
      assert.equal(dto.answers, null, `${label} answers 为空`);
      assert.equal(dto.lastError, "执行失败（详情仅事项所属 Bot 的所有者与被授权人可见）");
      assert.ok(dto.events.some((e) => e.kind === "plan_feedback" && e.bodyMarkdown === "（内容仅事项所属 Bot 的所有者与被授权人可见）" && e.payload === null));
      assert.ok(dto.events.some((e) => e.title === BOT_LED_HANDOFF_EVENT_TITLE && e.bodyMarkdown === null && e.payload === null));

      const overview = await loadOrcaOverview(db, actor);
      const attentionJson = JSON.stringify(overview.attention);
      for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) {
        assert.equal(attentionJson.includes(leaked), false, `${label} overview attention 不含 ${leaked}`);
      }
      assert.equal(overview.attention.some((x) => x.botItem?.uid === ITEM_UID || x.oaTask?.botItem?.uid === ITEM_UID), false, `${label} overview 无该事项卡`);

      currentUser = routeUserOf(actor.id === ids.member ? "member" : actor.id === ids.adminUser ? "adminUser" : "superadmin", [...actor.permissions], actor.id === ids.superadmin, actor.dataScopes.pms === "SELF" ? "SELF" : "ALL");
      const routeBody = await (await getOverviewRoute()).json();
      const routeJson = JSON.stringify(routeBody);
      for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) {
        assert.equal(routeJson.includes(leaked), false, `${label} overview 路由不含 ${leaked}`);
      }
    }

    const noEvent = await createSecretRun(false);
    const noEventDto = await getTaskOrcaRun(db, memberActor(), noEvent.task.id);
    assert.ok(noEventDto);
    assert.deepEqual(noEventDto.questions, [], "无事件时隐藏 viewer 的 questions 仍为空");
    assert.equal(noEventDto.answers, null);
    assert.equal(noEventDto.lastError, "执行失败（详情仅事项所属 Bot 的所有者与被授权人可见）");
    for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) {
      assert.equal(JSON.stringify(noEventDto).includes(leaked), false, `无事件运行 DTO 不含 ${leaked}`);
    }

    const batch = await buildTaskRunEventBatch(db, task.id, ids.project, "AWAITING_APPROVAL", `拍板送达失败：${SECRET}`, { privateBotId: ids.botA, neutralText: "拍板送达失败" });
    const ownerEvent = batch.find((b) => b.userIds.includes(ids.owner))?.event as { statusText?: string | null } | undefined;
    const memberEvent = batch.find((b) => b.userIds.includes(ids.member))?.event as { statusText?: string | null } | undefined;
    assert.equal(ownerEvent?.statusText, `拍板送达失败：${SECRET}`);
    assert.equal(memberEvent, undefined, "无权看到负责 Bot 的项目成员不在运行事件接收人里（v5 负责人决定 A）");

    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    try {
      const grantedDto = await getTaskOrcaRun(db, memberActor(), task.id);
      const grantedJson = JSON.stringify(grantedDto);
      assert.equal(grantedJson.includes(ITEM_UID), true, "授权后 DTO 可见 uid");
      assert.equal(grantedJson.includes(ITEM_TITLE), true, "授权后 DTO 可见标题");
      assert.equal(grantedJson.includes(SECRET), true, "授权后 DTO 可见拍板原文");
      const grantedOverview = await loadOrcaOverview(db, memberActor());
      const grantedAttention = JSON.stringify(grantedOverview.attention);
      assert.equal(grantedAttention.includes(ITEM_UID), true, "授权后 overview 可见 uid");
      assert.equal(grantedAttention.includes(ITEM_TITLE), true, "授权后 overview 可见标题");
      assert.equal(grantedAttention.includes(SECRET), true, "授权后 overview 可见拍板原文");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.member } });
    }

    const ownerDto = await getTaskOrcaRun(db, ownerActor(), task.id);
    const ownerJson = JSON.stringify(ownerDto);
    assert.equal(ownerJson.includes(ITEM_UID), true);
    assert.equal(ownerJson.includes(ITEM_TITLE), true);
    assert.equal(ownerJson.includes(SECRET), true);
    const ownerOverview = await loadOrcaOverview(db, ownerActor());
    const ownerAttention = JSON.stringify(ownerOverview.attention);
    assert.equal(ownerAttention.includes(ITEM_UID), true);
    assert.equal(ownerAttention.includes(ITEM_TITLE), true);
    assert.equal(ownerAttention.includes(SECRET), true);
  });
});

describe("R14-2 BOT_LED 反馈 / 拍板 / 绑定原子防 stale_bot_assignment", () => {
  it("授权检查后换人：三个入口全部 409 且零写入；直接 reply 也拒绝；正常反馈正向入队", async () => {
    const { task, run } = await createSecretRun();
    const owner = ownerActor();

    const assertRolledBack = async (label: string, before: { status: string; answersJson: string | null; statusText: string | null; botItemUid: string | null; approvedAt: Date | null; taskStatus: string; commands: number; events: number }) => {
      const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(row.assignedBotId, ids.botB, `${label} 竞态确实发生`);
      assert.equal(row.status, before.status, `${label} run.status 未变`);
      assert.equal(row.answersJson, before.answersJson, `${label} answersJson 未变`);
      assert.equal(row.statusText, before.statusText, `${label} statusText 未变`);
      assert.equal(row.botItemUid, before.botItemUid, `${label} botItemUid 未变`);
      assert.equal(row.approvedAt?.getTime() ?? null, before.approvedAt?.getTime() ?? null, `${label} approvedAt 未变`);
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, before.taskStatus, `${label} task.status 未变`);
      assert.equal(await db.orcaCommand.count(), before.commands, `${label} 指令数未变`);
      assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id } }), before.events, `${label} 事件数未变`);
    };

    for (const [label, invoke] of [
      ["submitPlanFeedback", (client: typeof db) => submitPlanFeedback(client, owner, task.id, { answers: [], extraFeedback: "竞态反馈" })],
      ["approvePlanAndDevelop", (client: typeof db) => approvePlanAndDevelop(client, owner, task.id, {})],
      ["bindBotItemToTask", (client: typeof db) => bindBotItemToTask(client, owner, task.id, ITEM_UID)],
    ] as const) {
      await resetRunForDecision(run.id, task.id);
      const commandsBefore = await db.orcaCommand.count();
      const eventsBefore = await db.taskOrcaEvent.count({ where: { runId: run.id } });
      const racing = racingClientFor(run.id);
      const err = await expectPluginError(invoke(racing), 409, "stale_bot_assignment");
      assert.equal(err.message.includes(ids.botB), false, `${label} 错误不含 botB id`);
      assert.equal(err.message.includes(BOT_B_NAME), false, `${label} 错误不含 botB 名称`);
      await assertRolledBack(label, {
        status: "AWAITING_APPROVAL",
        answersJson: JSON.stringify({ answers: [], extraFeedback: "原答案" }),
        statusText: "原状态",
        botItemUid: ITEM_UID,
        approvedAt: null,
        taskStatus: "TODO",
        commands: commandsBefore,
        events: eventsBefore,
      });
    }

    await resetRunForDecision(run.id, task.id);
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { assignedBotId: ids.botB } });
    const commandsBefore = await db.orcaCommand.count();
    await expectPluginError(
      enqueueBotItemReply(db as OrcaWriteTx, { runId: run.id, userId: ids.owner, decision: "feedback", text: "x", authorizedBotId: ids.botA }),
      409,
      "stale_bot_assignment",
    );
    assert.equal(await db.orcaCommand.count(), commandsBefore, "直接 reply 竞态不入队");

    await resetRunForDecision(run.id, task.id);
    const positiveCommandsBefore = await db.orcaCommand.count();
    const positive = await submitPlanFeedback(db, owner, task.id, { answers: [], extraFeedback: "正常反馈" });
    assert.equal(await db.orcaCommand.count(), positiveCommandsBefore + 1, "正常反馈恰好入队 1 条指令");
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: positive.commandId } });
    assert.equal(cmd.commandType, "bot_item.reply");
    const payload = JSON.parse(cmd.payloadJson) as { botId?: string };
    assert.equal(payload.botId, ids.botA);
    const event = await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: run.id, kind: "plan_feedback" }, orderBy: { createdAt: "desc" } });
    assert.equal((JSON.parse(event.payloadJson ?? "{}") as { itemBotId?: string }).itemBotId, ids.botA);
  });
});

describe("R14-3 Bot 可见性绝不跟随节点所有权", () => {
  it("节点所有者看不到 ownerUserId 为另一用户的 Bot；Bot 所有者可见但剥主机内部字段；授权可见不等于所有", async () => {
    const owner = ownerActor();
    const other = otherActor();

    assert.equal((await listRawBots(db, owner)).some((b) => b.id === ids.botB), false, "listRawBots 不含 botB");
    currentUser = routeUserOf("owner", [...owner.permissions], false, "ALL");
    const routeBody = await (await getOverviewRoute()).json();
    assert.equal(routeBody.mode, "admin");
    const routeJson = JSON.stringify(routeBody);
    for (const leaked of [ids.botB, BOT_B_NAME, BOT_B_KEY, BOT_B_ORCA_ID]) {
      assert.equal(routeJson.includes(leaked), false, `overview admin 路由不含 ${leaked}`);
    }
    assert.equal((await listV3Bots(db, owner)).some((b) => b.id === ids.botB), false, "listV3Bots 不含 botB");
    await expectPluginError(getV3Bot(db, owner, ids.botB), 404, "not_found");
    assert.equal(JSON.stringify(await loadOrcaOverview(db, owner)).includes(ids.botB), false, "loadOrcaOverview 不含 botB id");
    assert.equal(JSON.stringify(await loadOrcaOverview(db, owner)).includes(BOT_B_NAME), false, "loadOrcaOverview 不含 botB 名称");
    await expectPluginError(assertOwnedBotRowsService(db, owner, [ids.botB], "r14_check"), 404, "not_found");

    const foreignOwnedRow = (await listV3Bots(db, other)).find((b) => b.id === ids.botB);
    assert.ok(foreignOwnedRow, "ownerUserId 所有者能看到自己的 Bot");
    assert.equal(foreignOwnedRow.name, BOT_B_NAME);
    const foreignRecord = foreignOwnedRow as unknown as Record<string, unknown>;
    assert.equal("botKey" in foreignRecord, false, "非节点接入人的 Bot 所有者不拿 botKey");
    assert.equal("orcaBotId" in foreignRecord, false, "非节点接入人的 Bot 所有者不拿 orcaBotId");

    await grantOrcaBot(db, other, ids.botB, ids.owner);
    try {
      assert.equal((await listRawBots(db, owner)).some((b) => b.id === ids.botB), true, "授权后 listRawBots 可见");
      const grantedRow = (await listV3Bots(db, owner)).find((b) => b.id === ids.botB);
      assert.ok(grantedRow, "授权后 listV3Bots 可见");
      assert.equal(grantedRow.isOwner, false, "授权不是所有权");
      await getV3Bot(db, owner, ids.botB);
      await expectPluginError(assertOwnedBotRowsService(db, owner, [ids.botB], "r14_check_granted"), 404, "not_found");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }
  });
});

describe("R14-4 URL lexer userinfo 与连续逗号", () => {
  it("真实 URL 原样保留，句中逗号后的 Bot 名仍脱敏，非法 userinfo 候选按普通文字处理", () => {
    const hidden = [{ botId: "r14-hidden-bot-row-id", name: "BotName", virtualUserId: null }];
    const red = (text: string) => redactBotIdentityText(text, hidden);
    for (const url of [
      "https://example.com/v1/a,,BotName,b/items",
      "http://alice!team@[2001:db8::1]:8080/BotName/api",
      "http://alice@[2001:db8::1]:8080/BotName/api",
      "https://example.com/v1/a,BotName,b/items",
      "https://example.com/v1/a,b,BotName/c",
      "https://example.com/v1/foo,BotName,bar.json",
      "https://example.com/v1/a,,b,BotName/c",
      "http://alice!team@example.com/BotName/api",
    ]) {
      assert.equal(red(url), url, `URL 原样保留：${url}`);
      assert.equal(new URL(url).href, url, `确实是可解析 URL：${url}`);
    }

    assert.equal(red("https://example.com/a,BotName"), `https://example.com/a,${HIDDEN_ORCA_BOT_NAME}`);
    assert.equal(red("https://example.com/a,b,BotName"), `https://example.com/a,b,${HIDDEN_ORCA_BOT_NAME}`);
    assert.equal(red("https://example.com/a,,BotName"), `https://example.com/a,,${HIDDEN_ORCA_BOT_NAME}`);
    assert.equal(red("'https://example.com/a'BotName"), `'https://example.com/a'${HIDDEN_ORCA_BOT_NAME}`);
    assert.equal(red("你好!BotName 在线").includes("BotName"), false);
    assert.equal(red("https://example.com/a!BotName").includes("BotName"), false);

    const single = [{ botId: "r14-single-x-row-id", name: "X", virtualUserId: null }];
    assert.equal(
      redactBotIdentityText("http://alice!team@[2001:db8::1]:8080/X/api", single, { strict: true }),
      "http://alice!team@[2001:db8::1]:8080/X/api",
    );
  });
});
