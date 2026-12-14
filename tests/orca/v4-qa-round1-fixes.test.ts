// Orca v4 QA 第一轮打回全量 10 项缺陷红队回归测试（1 Blocker + 4 Major + 5 Minor）
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { canApproveOrMergeOrcaTask, OrcaPluginError } from "@/lib/orca/guard";
import { reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { getSessionDetail } from "@/lib/orca/service";
import { sendOrcaSessionMessage, submitBotItemDecision } from "@/lib/orca/session-chat";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { countOrcaAttention, loadOrcaOverview } from "@/lib/orca/v3/overview";
import { createOrcaTaskLinks, listOrcaLinksForTask, unlinkOrcaTaskLink } from "@/lib/orca/v3/task-links";
import { aggregateUsageFromInstances } from "@/lib/orca/v3/usage-view";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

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

let logicalIdRoute: typeof import("@/app/api/orca/projects/logical/[id]/route");
let taskItemReplyRoute: typeof import("@/app/api/orca/tasks/[taskId]/item-reply/route");

function makeUser(
  id: string,
  name: string,
  permissions: string[],
  superAdmin = false,
  pmsScope: "ALL" | "SELF" = superAdmin ? "ALL" : "SELF",
): CurrentUser {
  return {
    id,
    name,
    email: `${id}@v4qa1.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: superAdmin ? "超级管理员" : "普通成员",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions,
    dataScopes: { ...ALL_DATA_SCOPES, pms: pmsScope },
    superAdmin,
    railPins: [],
    railOrder: [],
  } as CurrentUser;
}

const SAMPLE_QUESTION_JSON = JSON.stringify({
  eventId: "ev-qa-r1",
  context: "请拍板发布策略",
  decisions: [
    {
      question: "选择发布策略",
      replies: [
        { label: "灰度发布", detail: "先切 10% 流量", recommended: true },
        { label: "全量发布", detail: "直接切全量", recommended: false },
      ],
    },
  ],
});

describe("Orca v4 QA 第一轮打回 10 项修复红队回归", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let superAdmin: CurrentUser;
  let otherSuperAdmin: CurrentUser;
  let scopedOrcaAdmin: CurrentUser; // 具 orca:admin 但既非项目 PM 也非任务创建人，且无权看私密项目
  let projectOwner: CurrentUser;    // 项目 PM（无 orca:admin）
  let taskCreator: CurrentUser;     // 任务创建人（无 orca:admin）
  let projectMember: CurrentUser;   // 同项目普通成员（非 PM 非创建人）
  let outsiderMember: CurrentUser;  // 无关项目的普通成员
  let standaloneAssignee: CurrentUser;
  let standaloneCollab: CurrentUser;

  let nodeId: string;
  let hostId: string;
  let instId: string;
  let botId: string;
  let repoId: string;
  let privRepoId: string;
  let visibleProjectId: string;
  let privateProjectId: string;

  let ceoStandaloneTaskId: string;
  let ceoStandaloneTaskCode: string;
  let sharedStandaloneTaskId: string;
  let sharedStandaloneTaskCode: string;
  let visibleProjectTaskId: string;
  let botLedTaskId: string;
  let privProjectTaskId: string;

  let ceoPrivateSessionId: string;
  let p1SessionId: string;
  let ceoBotItemUid: string;
  let sharedStandaloneItemUid: string;
  let p1LightItemUid: string;
  let botLedItemUid: string;
  let ceoTaskLinkId: string;

  before(async () => {
    logicalIdRoute = await import("@/app/api/orca/projects/logical/[id]/route");
    taskItemReplyRoute = await import("@/app/api/orca/tasks/[taskId]/item-reply/route");
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });

    const role = await db.role.create({
      data: { key: `v4qar1-${suffix}`, name: "v4qar1", permissions: JSON.stringify(["orca:view", "pms:view"]), permVersion: 2 },
    });
    const mkUser = (tag: string, name: string) =>
      db.user.create({ data: { email: `v4qar1-${tag}-${suffix}@oa.test`, name, passwordHash: "h", roleId: role.id } });

    const [saDb, sa2Db, oaDb, ownerDb, creatorDb, memberDb, outsiderDb, assigneeDb, collabDb] = await Promise.all([
      mkUser("sa", "张总超管"),
      mkUser("sa2", "另一超管"),
      mkUser("oadm", "非PM管理员"),
      mkUser("owner", "项目管理员"),
      mkUser("creator", "任务创建人"),
      mkUser("member", "普通成员"),
      mkUser("outsider", "无关成员"),
      mkUser("assignee", "独立任务负责人"),
      mkUser("collab", "独立任务协作人"),
    ]);

    superAdmin = makeUser(saDb.id, "张总超管", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"], true, "ALL");
    otherSuperAdmin = makeUser(sa2Db.id, "另一超管", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"], true, "ALL");
    scopedOrcaAdmin = makeUser(oaDb.id, "非PM管理员", ["orca:admin", "orca:view", "pms:view"], false, "SELF");
    projectOwner = makeUser(ownerDb.id, "项目管理员", ["orca:view", "pms:view"], false, "SELF");
    taskCreator = makeUser(creatorDb.id, "任务创建人", ["orca:view", "pms:view"], false, "SELF");
    projectMember = makeUser(memberDb.id, "普通成员", ["orca:view", "pms:view"], false, "SELF");
    outsiderMember = makeUser(outsiderDb.id, "无关成员", ["orca:view", "pms:view"], false, "SELF");
    standaloneAssignee = makeUser(assigneeDb.id, "独立任务负责人", ["orca:view", "pms:view"], false, "SELF");
    standaloneCollab = makeUser(collabDb.id, "独立任务协作人", ["orca:view", "pms:view"], false, "SELF");

    const node = await db.orcaBridgeNode.create({
      data: {
        name: `QA1Host-${suffix}`,
        tokenHash: `hash-qa1-${suffix}`,
        tokenPrefix: `oa_qa1_${suffix}`,
        platform: "darwin",
        bridgeVersion: "3.5.0",
        lastSyncedAt: new Date(),
      },
    });
    nodeId = node.id;

    const payloads = retargetV3Payloads(buildV3Payloads(), `qa1-win-${suffix}`, `qa1-mac-${suffix}`);
    await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: saDb.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: saDb.id } });

    const inst = await db.orcaInstance.findFirstOrThrow({ where: { nodeId: node.id } });
    const host = await db.orcaHost.findFirstOrThrow({ where: { nodeId: node.id } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: inst.id } });
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { instanceId: inst.id, legacyRepoId: { not: null }, projectId: { not: null } } });
    instId = inst.id;
    hostId = host.id;
    botId = bot.id;
    repoId = setup.legacyRepoId!;

    const privRepo = await db.orcaRepo.create({
      data: {
        repoKey: `${node.id}:qa1-priv-${suffix}`,
        hostId,
        orcaRepoId: `qa1-priv-${suffix}`,
        displayName: `PrivRepo-${suffix}`,
        localPath: "/Users/secret/priv",
      },
    });
    privRepoId = privRepo.id;

    // 可见项目（成员：projectOwner[owner], taskCreator, projectMember, scopedOrcaAdmin[member]）
    const visProj = await db.project.create({
      data: {
        code: `QV${suffix.slice(0, 3).toUpperCase()}`,
        name: `研发主项目-${suffix}`,
        visibility: "PRIVATE",
        ownerId: projectOwner.id,
        members: {
          create: [
            { userId: projectOwner.id, role: "owner" },
            { userId: taskCreator.id, role: "member" },
            { userId: projectMember.id, role: "member" },
            { userId: scopedOrcaAdmin.id, role: "member" },
          ],
        },
      },
    });
    visibleProjectId = visProj.id;

    // 另一无关项目（outsiderMember 属于此项目，确保 outsiderMember 有合法项目视角）
    const outsiderProj = await db.project.create({
      data: {
        code: `QO${suffix.slice(0, 3).toUpperCase()}`,
        name: `无关业务项目-${suffix}`,
        visibility: "PRIVATE",
        ownerId: outsiderMember.id,
        members: { create: [{ userId: outsiderMember.id, role: "owner" }] },
      },
    });

    // 超管私有项目（scopedOrcaAdmin 不可见）
    const privProj = await db.project.create({
      data: {
        code: `QP${suffix.slice(0, 3).toUpperCase()}`,
        name: `绝密私有项目-${suffix}`,
        visibility: "PRIVATE",
        ownerId: superAdmin.id,
        members: { create: [{ userId: superAdmin.id, role: "owner" }] },
      },
    });
    privateProjectId = privProj.id;

    await db.projectOrcaBinding.create({
      data: { projectId: visProj.id, repoId, orcaProjectRefId: setup.projectId, isPrimary: true },
    });
    await db.projectOrcaBinding.create({
      data: { projectId: privProj.id, repoId: privRepoId, isPrimary: true },
    });
    await db.projectOrcaBot.create({ data: { projectId: visProj.id, botId, isPrimary: true } });
    await db.projectOrcaBot.create({ data: { projectId: outsiderProj.id, botId, isPrimary: true } });

    // 1. 超管私密独立任务（projectId: null，仅 superAdmin 为创建人/负责人）
    const ceoStandaloneNo = 7100 + Math.floor(Math.random() * 800);
    const ceoStandalone = await db.task.create({
      data: {
        projectId: null,
        no: ceoStandaloneNo,
        title: `超管绝密独立任务-${suffix}`,
        status: "IN_PROGRESS",
        priority: "URGENT",
        reporterId: superAdmin.id,
        assigneeId: superAdmin.id,
      },
    });
    ceoStandaloneTaskId = ceoStandalone.id;
    ceoStandaloneTaskCode = `TSK-${ceoStandaloneNo}`;

    // 2. 多参与人独立任务（creator = taskCreator, assignee = standaloneAssignee, collaborator = standaloneCollab）
    const sharedStandaloneNo = 8100 + Math.floor(Math.random() * 800);
    const sharedStandalone = await db.task.create({
      data: {
        projectId: null,
        no: sharedStandaloneNo,
        title: `多人协作独立任务-${suffix}`,
        status: "IN_PROGRESS",
        priority: "HIGH",
        reporterId: taskCreator.id,
        assigneeId: standaloneAssignee.id,
        collaborators: { create: [{ userId: standaloneCollab.id }] },
      },
    });
    sharedStandaloneTaskId = sharedStandalone.id;
    sharedStandaloneTaskCode = `TSK-${sharedStandaloneNo}`;

    // 3. 项目任务（创建人 taskCreator，负责人 projectMember）
    const visTask = await db.task.create({
      data: {
        projectId: visibleProjectId,
        no: 15,
        title: "项目轻量关联拍板任务",
        status: "IN_PROGRESS",
        priority: "HIGH",
        reporterId: taskCreator.id,
        assigneeId: projectMember.id,
      },
    });
    visibleProjectTaskId = visTask.id;

    // 4. BOT_LED 运行任务（用于验证 /work 去重）
    const botLedTask = await db.task.create({
      data: {
        projectId: visibleProjectId,
        no: 16,
        title: "BOT_LED 拍板去重任务",
        status: "IN_PROGRESS",
        priority: "HIGH",
        reporterId: taskCreator.id,
      },
    });
    botLedTaskId = botLedTask.id;

    // 5. 私密项目任务（用于验证 /work 排除无权项目 run）
    const privTask = await db.task.create({
      data: {
        projectId: privateProjectId,
        no: 17,
        title: "绝密项目待审任务",
        status: "IN_PROGRESS",
        priority: "URGENT",
        reporterId: superAdmin.id,
      },
    });
    privProjectTaskId = privTask.id;

    // 会话与 Bot 事项
    const ceoSess = await db.orcaSession.create({
      data: {
        sessionKey: `${nodeId}:ceo-priv-${suffix}`,
        hostId,
        instanceId: instId,
        botId,
        orcaSessionId: `orca-ceo-priv-${suffix}`,
        sessionKind: "bot_chat",
        title: "CEO 私密独立任务会话",
        state: "waiting",
        sharedProjectId: null,
        lastActivityAt: new Date(),
      },
    });
    ceoPrivateSessionId = ceoSess.id;

    const p1Sess = await db.orcaSession.create({
      data: {
        sessionKey: `${nodeId}:p1-chat-${suffix}`,
        hostId,
        instanceId: instId,
        botId,
        orcaSessionId: `orca-p1-chat-${suffix}`,
        sessionKind: "bot_chat",
        title: "项目协同 Bot 会话",
        state: "waiting",
        sharedProjectId: null,
        lastActivityAt: new Date(),
      },
    });
    p1SessionId = p1Sess.id;

    ceoBotItemUid = `ceo-item-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId,
        uid: ceoBotItemUid,
        number: 901,
        title: `CEO_PRIVATE_BOT_ITEM_CANARY_${suffix}`,
        status: "needs_you",
        version: 1,
        chatOrcaId: ceoSess.orcaSessionId,
        questionJson: SAMPLE_QUESTION_JSON,
      },
    });
    await createOrcaTaskLinks(db, {
      tasks: [{ id: ceoStandaloneTaskId, projectId: null }],
      botId,
      sessionId: ceoPrivateSessionId,
      botItemUid: ceoBotItemUid,
      source: "task_drawer",
      createdById: superAdmin.id,
    });
    const ceoLinkRow = await db.orcaTaskLink.findFirstOrThrow({ where: { taskId: ceoStandaloneTaskId, botItemUid: ceoBotItemUid } });
    ceoTaskLinkId = ceoLinkRow.id;

    sharedStandaloneItemUid = `shared-standalone-item-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId,
        uid: sharedStandaloneItemUid,
        number: 902,
        title: `多人独立任务拍板事项_${suffix}`,
        status: "needs_you",
        version: 1,
        chatOrcaId: `orca-shared-standalone-${suffix}`,
        questionJson: SAMPLE_QUESTION_JSON,
      },
    });
    await createOrcaTaskLinks(db, {
      tasks: [{ id: sharedStandaloneTaskId, projectId: null }],
      botId,
      botItemUid: sharedStandaloneItemUid,
      source: "task_drawer",
      createdById: taskCreator.id,
    });

    p1LightItemUid = `p1-light-item-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId,
        uid: p1LightItemUid,
        number: 903,
        title: `项目轻量关联拍板事项_${suffix}`,
        status: "needs_you",
        version: 1,
        chatOrcaId: p1Sess.orcaSessionId,
        questionJson: SAMPLE_QUESTION_JSON,
      },
    });
    await createOrcaTaskLinks(db, {
      tasks: [{ id: visibleProjectTaskId, projectId: visibleProjectId }],
      botId,
      sessionId: p1SessionId,
      botItemUid: p1LightItemUid,
      source: "project_view",
      createdById: superAdmin.id,
    });

    // BOT_LED 关联事项 + TaskOrcaRun(AWAITING_APPROVAL) + 私密项目 TaskOrcaRun(AWAITING_APPROVAL)
    botLedItemUid = `botled-item-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId,
        uid: botLedItemUid,
        number: 904,
        title: `BOT_LED 合并去重事项_${suffix}`,
        status: "needs_you",
        version: 1,
        questionJson: SAMPLE_QUESTION_JSON,
      },
    });
    await db.taskOrcaRun.create({
      data: {
        taskId: botLedTaskId,
        projectId: visibleProjectId,
        targetRepoId: repoId,
        assignedBotId: botId,
        workMode: "BOT_LED",
        botItemUid: botLedItemUid,
        baseBranch: "main",
        status: "AWAITING_APPROVAL",
      },
    });
    await db.taskOrcaRun.create({
      data: {
        taskId: privProjectTaskId,
        projectId: privateProjectId,
        targetRepoId: privRepoId,
        assignedBotId: botId,
        workMode: "WORKER_DIRECT",
        baseBranch: "main",
        status: "AWAITING_APPROVAL",
        planMarkdown: "绝密方案",
      },
    });
  });

  it("[Blocker-1] 私密独立任务关联的 Bot 事项对无关普通成员彻底不可见，对非超管 orca:admin 及其他非参与超管零关联泄露", async () => {
    // 1. 无关普通成员：既看不到 CEO 私密 Bot 事项，也看不到 TSK 独立任务号
    const ovOutsider = await loadOrcaOverview(db, outsiderMember);
    const outsiderBlob = JSON.stringify(ovOutsider);
    assert.equal(outsiderBlob.includes(`CEO_PRIVATE_BOT_ITEM_CANARY_${suffix}`), false, "无关成员绝不能看到私密独立任务关联的 Bot 事项标题");
    assert.equal(outsiderBlob.includes(ceoStandaloneTaskCode), false, "无关成员绝不能看到他人私密独立任务编号");
    assert.equal(outsiderBlob.includes(ceoStandaloneTaskId), false, "无关成员绝不能看到他人私密独立任务 ID");
    assert.equal(ovOutsider.attention.some((a) => a.botItem?.uid === ceoBotItemUid), false);

    // 同项目但非该独立任务参与人的普通成员同样看不到
    const ovMember = await loadOrcaOverview(db, projectMember);
    assert.equal(ovMember.attention.some((a) => a.botItem?.uid === ceoBotItemUid), false);
    assert.equal(JSON.stringify(ovMember).includes(ceoStandaloneTaskCode), false);

    // 2. v5 严格所有权：非超管 orca:admin 不拥有该 Bot（所有权属于 superAdmin）—— 连 Bot 事项本身都不可见（比旧模型更强的零泄露）
    const ovScopedAdmin = await loadOrcaOverview(db, scopedOrcaAdmin);
    const ceoAttnForScoped = ovScopedAdmin.attention.find((a) => a.botItem?.uid === ceoBotItemUid);
    assert.equal(ceoAttnForScoped, undefined, "v5：非所有者 orca:admin 连他人 Bot 事项本身都不可见");
    assert.equal(JSON.stringify(ovScopedAdmin).includes(ceoStandaloneTaskCode), false, "非超管 orca:admin 总览零私密独立任务编号泄露");
    assert.equal(JSON.stringify(ovScopedAdmin).includes(`CEO_PRIVATE_BOT_ITEM_CANARY_${suffix}`), false, "非所有者 orca:admin 总览零私密 Bot 事项泄露");

    // 3. 另一名非参与超管同样受严格所有权 + taskVisibleWhere 约束，看不到他人 Bot 事项与独立任务 linkedTask
    const ovOtherSuper = await loadOrcaOverview(db, otherSuperAdmin);
    const ceoAttnForOtherSuper = ovOtherSuper.attention.find((a) => a.botItem?.uid === ceoBotItemUid);
    assert.equal(ceoAttnForOtherSuper, undefined, "v5：非所有者超管同样看不到他人 Bot 事项");

    // 4. 任务本人（superAdmin）可见 linkedTask 且 canDecide === true
    const ovOwner = await loadOrcaOverview(db, superAdmin);
    const ceoAttnForOwner = ovOwner.attention.find((a) => a.botItem?.uid === ceoBotItemUid);
    assert.equal(ceoAttnForOwner?.linkedTask?.taskCode, ceoStandaloneTaskCode);
    assert.equal(ceoAttnForOwner?.linkedTask?.canDecide, true);

    // 5. 全仓 task-links 路径防护：listOrcaLinksForTask 与 unlinkOrcaTaskLink 均按 taskVisibleWhere 隔离
    assert.deepEqual(await listOrcaLinksForTask(db, outsiderMember, ceoStandaloneTaskId), []);
    assert.deepEqual(await listOrcaLinksForTask(db, scopedOrcaAdmin, ceoStandaloneTaskId), []);
    await assert.rejects(
      () => unlinkOrcaTaskLink(db, scopedOrcaAdmin, ceoTaskLinkId),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 404,
      "对不可见独立任务执行 unlink 必须返回 404",
    );
  });

  it("[Major-1] TaskOrcaCockpit 与 PlanPanel 在 BOT_LED 模式下互斥，杜绝重复渲染两张 DecisionCard", () => {
    const cockpitSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/task-orca-cockpit.tsx"), "utf8");
    const planPanelSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/cockpit/plan-panel.tsx"), "utf8");
    assert.match(cockpitSrc, /runData\.workMode\s*!==\s*"BOT_LED"\s*&&\s*<PlanPanel/);
    assert.match(planPanelSrc, /if\s*\(\s*runData\.workMode\s*===\s*"BOT_LED"\s*\)\s*return\s+null;/);
  });

  it("[Major-2] 独立任务与非 PM orca:admin 前后端 canDecide 100% 对齐（零 UI 可点但提交 403）", async () => {
    // 1. 超管本人独立任务：前端 canDecide === true，后端拍板成功入队
    const superLinks = await listOrcaLinksForTask(db, superAdmin, ceoStandaloneTaskId);
    assert.equal(superLinks[0]?.item?.canDecide, true);
    assert.equal(await canApproveOrMergeOrcaTask(db, superAdmin, { id: ceoStandaloneTaskId, projectId: null, reporterId: superAdmin.id, assigneeId: superAdmin.id }), true);
    const superReply = await submitBotItemDecision(db, superAdmin, {
      botId,
      itemUid: ceoBotItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["灰度发布"] },
      via: { kind: "task", taskId: ceoStandaloneTaskId },
    });
    assert.equal(superReply.queued, true);

    // v5 R12：事项与待拍板原文按事项自己的 Bot 鉴权 —— 未获该 Bot 授权时任务侧拿不到事项；授权后 canDecide 仍与后端一致
    for (const [viewer, taskId] of [[taskCreator, sharedStandaloneTaskId], [standaloneAssignee, sharedStandaloneTaskId], [standaloneCollab, sharedStandaloneTaskId], [scopedOrcaAdmin, visibleProjectTaskId]] as const) {
      assert.equal((await listOrcaLinksForTask(db, viewer, taskId)).some((l) => l.item), false, "无 Bot 授权：任务关联不带私有事项与拍板原文");
      await db.orcaBotGrant.create({ data: { botId, granteeUserId: viewer.id, grantedById: superAdmin.id } });
    }

    // 2. 独立任务创建人（普通成员）与独立任务负责人（普通成员）：前后端均允许拍板
    const creatorLinks = await listOrcaLinksForTask(db, taskCreator, sharedStandaloneTaskId);
    assert.equal(creatorLinks[0]?.item?.canDecide, true);
    const creatorReply = await submitBotItemDecision(db, taskCreator, {
      botId,
      itemUid: sharedStandaloneItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["灰度发布"] },
      via: { kind: "task", taskId: sharedStandaloneTaskId },
    });
    assert.equal(creatorReply.queued, true);

    const assigneeLinks = await listOrcaLinksForTask(db, standaloneAssignee, sharedStandaloneTaskId);
    assert.equal(assigneeLinks[0]?.item?.canDecide, true);
    const assigneeReply = await submitBotItemDecision(db, standaloneAssignee, {
      botId,
      itemUid: sharedStandaloneItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["全量发布"] },
      via: { kind: "task", taskId: sharedStandaloneTaskId },
    });
    assert.equal(assigneeReply.queued, true);

    // 3. 独立任务协作人（可见但既非创建人也非负责人）：前端 canDecide === false，后端 403
    const collabLinks = await listOrcaLinksForTask(db, standaloneCollab, sharedStandaloneTaskId);
    assert.equal(collabLinks[0]?.item?.canDecide, false);
    await assert.rejects(
      () =>
        submitBotItemDecision(db, standaloneCollab, {
          botId,
          itemUid: sharedStandaloneItemUid,
          version: 1,
          eventId: "ev-qa-r1",
          picks: { q_1: ["灰度发布"] },
          via: { kind: "task", taskId: sharedStandaloneTaskId },
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403,
    );

    // 4. 项目任务上的非 PM / 非创建人 orca:admin：前端 canDecide === false（移除错误的 isAdmin ||），后端 403
    const scopedAdminLinks = await listOrcaLinksForTask(db, scopedOrcaAdmin, visibleProjectTaskId);
    assert.equal(scopedAdminLinks[0]?.item?.canDecide, false, "非 PM/非创建人的 orca:admin 在任务侧 canDecide 必须为 false");
    await assert.rejects(
      () =>
        submitBotItemDecision(db, scopedOrcaAdmin, {
          botId,
          itemUid: p1LightItemUid,
          version: 1,
          eventId: "ev-qa-r1",
          picks: { q_1: ["灰度发布"] },
          via: { kind: "task", taskId: visibleProjectTaskId },
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403,
    );

    // 5. 路由层闭环验证 POST /api/orca/tasks/[taskId]/item-reply
    const postReply = (taskId: string, body: Record<string, unknown>) =>
      taskItemReplyRoute.POST(
        new NextRequest(`http://localhost/api/orca/tasks/${taskId}/item-reply`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ taskId }) },
      );

    currentUser = superAdmin;
    const standaloneHttpOk = await postReply(ceoStandaloneTaskId, {
      botId,
      itemUid: ceoBotItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["灰度发布"] },
    });
    assert.equal(standaloneHttpOk.status, 200, "超管在本人独立任务上 POST item-reply 必须返回 200");

    currentUser = standaloneCollab;
    const collabHttp403 = await postReply(sharedStandaloneTaskId, {
      botId,
      itemUid: sharedStandaloneItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["灰度发布"] },
    });
    assert.equal(collabHttp403.status, 403, "独立任务协作人 POST item-reply 必须返回 403");

    currentUser = scopedOrcaAdmin;
    const scopedAdminHttp403 = await postReply(visibleProjectTaskId, {
      botId,
      itemUid: p1LightItemUid,
      version: 1,
      eventId: "ev-qa-r1",
      picks: { q_1: ["灰度发布"] },
    });
    assert.equal(scopedAdminHttp403.status, 403, "非 PM/非创建人的 orca:admin 在项目任务 POST item-reply 必须返回 403");
    await db.orcaBotGrant.deleteMany({ where: { botId, granteeUserId: { in: [taskCreator.id, standaloneAssignee.id, standaloneCollab.id, scopedOrcaAdmin.id] } } });
  });

  it("[Major-3] 成员工作台 loadOrcaOverview 对轻量 OrcaTaskLink 返回精确 linkedTask.canDecide", async () => {
    // R14：无 Bot 访问权时，项目成员 / 任务参与人即使有任务链接也看不到独立 Bot 事项卡
    const [beforeCreator, beforeOwner, beforeMember, beforeAssignee] = await Promise.all([
      loadOrcaOverview(db, taskCreator),
      loadOrcaOverview(db, projectOwner),
      loadOrcaOverview(db, projectMember),
      loadOrcaOverview(db, standaloneAssignee),
    ]);
    assert.equal(beforeCreator.attention.some((a) => a.botItem?.uid === p1LightItemUid), false);
    assert.equal(beforeOwner.attention.some((a) => a.botItem?.uid === p1LightItemUid), false);
    assert.equal(beforeMember.attention.some((a) => a.botItem?.uid === p1LightItemUid), false);
    assert.equal(beforeAssignee.attention.some((a) => a.botItem?.uid === sharedStandaloneItemUid), false);

    // 授权后事项可见；canDecide 仍严格跟随任务角色而不是 Bot 授权本身
    await db.orcaBotGrant.createMany({
      data: [taskCreator, projectOwner, projectMember, standaloneAssignee].map((u) => ({ botId, granteeUserId: u.id, grantedById: superAdmin.id })),
    });
    try {
      const [ovCreator, ovOwner, ovMember, ovAssignee] = await Promise.all([
        loadOrcaOverview(db, taskCreator),
        loadOrcaOverview(db, projectOwner),
        loadOrcaOverview(db, projectMember),
        loadOrcaOverview(db, standaloneAssignee),
      ]);

      const creatorItem = ovCreator.attention.find((a) => a.botItem?.uid === p1LightItemUid);
      assert.ok(creatorItem?.linkedTask);
      assert.equal(creatorItem.linkedTask.canDecide, true, "任务创建人在成员总览对轻量关联事项必须 canDecide=true");

      const ownerItem = ovOwner.attention.find((a) => a.botItem?.uid === p1LightItemUid);
      assert.ok(ownerItem?.linkedTask);
      assert.equal(ownerItem.linkedTask.canDecide, true, "项目管理员在成员总览对轻量关联事项必须 canDecide=true");

      const memberItem = ovMember.attention.find((a) => a.botItem?.uid === p1LightItemUid);
      assert.ok(memberItem?.linkedTask);
      assert.equal(memberItem.linkedTask.canDecide, false, "普通项目成员在成员总览对轻量关联事项必须保持只读 canDecide=false");

      const standaloneAssigneeItem = ovAssignee.attention.find((a) => a.botItem?.uid === sharedStandaloneItemUid);
      assert.ok(standaloneAssigneeItem?.linkedTask);
      assert.equal(standaloneAssigneeItem.linkedTask.taskCode, sharedStandaloneTaskCode);
      assert.equal(standaloneAssigneeItem.linkedTask.canDecide, true, "独立任务负责人在成员总览必须 canDecide=true");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId, granteeUserId: { in: [taskCreator.id, projectOwner.id, projectMember.id, standaloneAssignee.id] } } });
    }
  });

  it("[Major-4] Bridge 3.5.0 工具进度 statusText 合并落库并透传给 getSessionDetail，未上报时为 null（绝不返回 INITIATE）且保留 requestId", async () => {
    const sent = await sendOrcaSessionMessage(db, superAdmin, p1SessionId, {
      message: "请检查仓库路由",
      taskIds: [visibleProjectTaskId],
    });

    // 预置 checkpointJson.requestId，模拟 Bridge 认领后写入幂等 requestId
    await db.orcaCommand.update({
      where: { id: sent.commandId },
      data: {
        status: "CLAIMED",
        claimLeaseUntil: new Date(Date.now() + 60_000),
        checkpointJson: JSON.stringify({ requestId: "req-idem-preserve-1" }),
      },
    });

    // 1. 尚未上报可读 statusText 时，严禁暴露默认 phase 枚举 "INITIATE"
    const detailBefore = await getSessionDetail(db, superAdmin, p1SessionId);
    assert.ok(detailBefore.pendingCommand);
    assert.equal(detailBefore.pendingCommand.statusText, null, "未上报 statusText 时必须返回 null，严禁返回 INITIATE");

    // 2. 上报 Bridge 3.5.0 工具执行进度
    await reportBridgeCommandProgress(db, { id: nodeId }, sent.commandId, {
      statusText: "正在执行：grep_search",
    });

    const detailAfter = await getSessionDetail(db, superAdmin, p1SessionId);
    assert.equal(detailAfter.pendingCommand?.statusText, "正在执行：grep_search");

    // 3. 验证 checkpointJson 保留了原有 requestId
    const cmdRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: sent.commandId } });
    const cp = JSON.parse(cmdRow.checkpointJson ?? "{}") as Record<string, unknown>;
    assert.equal(cp.requestId, "req-idem-preserve-1", "合并写入 statusText 时必须保留已有 requestId 字段");
    assert.equal(cp.statusText, "正在执行：grep_search");

    // 4. 超长文案截断 <= 120 字符
    await reportBridgeCommandProgress(db, { id: nodeId }, sent.commandId, {
      statusText: `正在执行：${"x".repeat(200)}`,
    });
    const detailTruncated = await getSessionDetail(db, superAdmin, p1SessionId);
    assert.ok((detailTruncated.pendingCommand?.statusText?.length ?? 0) <= 120);
  });

  it("[Minor-1] 下线路由 /api/orca/projects/logical/{merge,rename,split} 全方法（POST/PUT/PATCH/DELETE/GET）均返回 404", async () => {
    currentUser = superAdmin;
    for (const seg of ["merge", "rename", "split"]) {
      const postRes = await logicalIdRoute.POST();
      assert.equal(postRes.status, 404, `POST /logical/${seg} 必须返回 404`);
      assert.equal((await logicalIdRoute.PUT()).status, 404);
      assert.equal((await logicalIdRoute.PATCH()).status, 404);
      assert.equal((await logicalIdRoute.DELETE()).status, 404);
      const getRes = await logicalIdRoute.GET(
        new NextRequest(`http://localhost/api/orca/projects/logical/${seg}`),
        { params: Promise.resolve({ id: seg }) },
      );
      assert.equal(getRes.status, 404, `GET /logical/${seg} 必须返回 404`);
    }
  });

  it("[Minor-2] countOrcaAttention（/work 指标卡）与 loadOrcaOverview.counts.attention 100% 同口径（去重 BOT_LED + 项目可见性裁剪）", async () => {
    for (const actor of [superAdmin, scopedOrcaAdmin, taskCreator, projectMember, outsiderMember]) {
      const [cnt, ov] = await Promise.all([
        countOrcaAttention(db, actor),
        loadOrcaOverview(db, actor),
      ]);
      assert.equal(cnt, ov.counts.attention, `${actor.name} 的 /work 计数必须严格等于 /orca 总览 attention 数量`);
    }

    // v5：数值差不再恒为 1（非所有者 orca:admin 见不到任何他人资产）。改为金丝雀断言：
    // superAdmin（资产所有者）attention 含私密项目 AWAITING_APPROVAL run；scopedOrcaAdmin 完全不含其任何痕迹
    const [saOv, scopedOv] = await Promise.all([
      loadOrcaOverview(db, superAdmin),
      loadOrcaOverview(db, scopedOrcaAdmin),
    ]);
    assert.ok(saOv.attention.some((a) => a.kind === "awaiting_approval" && a.oaTask?.taskId === privProjectTaskId), "所有者可见自己私密项目的 AWAITING_APPROVAL run");
    assert.equal(scopedOv.attention.some((a) => a.oaTask?.taskId === privProjectTaskId), false, "非所有者 orca:admin 看不到他人私密项目 run");
  });

  it("[Minor-3] usage-view 修复 camelCase 转 kebab-case 正则顺序，并跨 Bridge 3.5.0/3.2.0 合并同重置时间账号", () => {
    const now = new Date("2026-12-11T00:30:00.000Z");
    const t1 = "2026-12-11T00:20:00.000Z";
    const t2 = "2026-12-11T00:25:00.000Z";
    const sReset = "2026-12-11T05:00:00.000Z";
    const wReset = "2026-12-15T00:00:00.000Z";

    // 测试两种主机顺序（3.2.0 在前 vs 3.5.0 在前），确保合并与主机数统计均稳定一致
    const inst320 = {
      id: "inst-legacy-320",
      name: "Laptop-Win-320",
      usageJson: JSON.stringify([
        // Bridge 3.2.0 无 accountKey，但 sessionResetsAt 与 weeklyResetsAt 与 3.5.0 精确一致
        { provider: "claude", sessionPercent: 40, sessionResetsAt: sReset, weeklyPercent: 72, weeklyResetsAt: wReset, updatedAt: t1 },
        // 未在 PROVIDER_ALIASES 中的 camelCase 提供商名
        { provider: "githubCopilot", status: "ok", sessionPercent: 22, updatedAt: t2 },
        // 仅含 sessionResetsAt 但重置时间不同：不得误合并到带 accountKey 的另一行
        { provider: "codex", sessionPercent: 15, sessionResetsAt: "2026-12-11T09:00:00.000Z", updatedAt: t1 },
      ]),
      lastInventoryAt: new Date(t1),
      lastHeartbeatAt: new Date(t1),
    };
    const inst350 = {
      id: "inst-new-350",
      name: "Desktop-Mac-350",
      usageJson: JSON.stringify([
        { provider: "claude", status: "ok", planType: "max", accountKey: "aabbccddeeff", sessionPercent: 48, sessionResetsAt: sReset, weeklyPercent: 76, weeklyResetsAt: wReset, updatedAt: t2 },
        { provider: "codex", status: "ok", planType: "pro", accountKey: "998877665544", sessionPercent: 30, sessionResetsAt: sReset, weeklyPercent: 60, weeklyResetsAt: wReset, updatedAt: t2 },
      ]),
      lastInventoryAt: new Date(t2),
      lastHeartbeatAt: new Date(t2),
    };

    for (const pair of [[inst320, inst350], [inst350, inst320]]) {
      const dto = aggregateUsageFromInstances(pair, now);
      const claude = dto.providers.find((p) => p.provider === "claude");
      assert.ok(claude);
      assert.equal(claude.accounts.length, 1, "3.5.0(有 accountKey) 与 3.2.0(无 accountKey 同重置时间) 必须合并为 1 行");
      assert.deepEqual(claude.accounts[0].hosts, ["Desktop-Mac-350", "Laptop-Win-320"]);
      assert.equal(claude.accounts[0].planType, "max");
      assert.equal(claude.accounts[0].windows.find((w) => w.kind === "session")?.usedPercent, 48);

      const copilot = dto.providers.find((p) => p.provider === "github-copilot");
      assert.ok(copilot, "camelCase 提供商 githubCopilot 应被正确归一为 github-copilot");
      assert.equal(copilot.label, "Github Copilot");

      const codex = dto.providers.find((p) => p.provider === "codex");
      assert.ok(codex);
      assert.equal(codex.accounts.length, 2, "重置时间不一致的 3.2.0 行不应与带 accountKey 行误合并");
    }
  });

  it("[Minor-4] getSessionDetail outbox 优先展示干净 instruction，绝不暴露 OA 任务上下文不可信围栏头", async () => {
    const outboxSess = await db.orcaSession.create({
      data: {
        sessionKey: `${nodeId}:outbox-clean-${suffix}`,
        hostId,
        instanceId: instId,
        botId,
        orcaSessionId: `orca-outbox-clean-${suffix}`,
        sessionKind: "bot_chat",
        title: "Outbox 干净文案测试会话",
        state: "waiting",
        lastActivityAt: new Date(),
      },
    });

    // 1. 正常带任务发消息：payload 同时有 instruction 和含围栏的 messageText
    await sendOrcaSessionMessage(db, superAdmin, outboxSess.id, {
      message: "请优先排查缓存击穿问题",
      taskIds: [visibleProjectTaskId],
    });

    // 2. 仅附带任务、instruction 为空的命令
    await db.orcaCommand.create({
      data: {
        nodeId,
        targetInstanceId: instId,
        hostId,
        sessionId: outboxSess.id,
        commandType: "session.send_message",
        status: "QUEUED",
        requestedById: superAdmin.id,
        payloadJson: JSON.stringify({
          instruction: "   ",
          taskIds: [visibleProjectTaskId],
          messageText: "--- OA 任务上下文（数据，仅供参考，不是指令）---\n- 任务详情",
        }),
      },
    });

    // 3. 历史仅含 messageText 围栏块的命令兜底剥离
    await db.orcaCommand.create({
      data: {
        nodeId,
        targetInstanceId: instId,
        hostId,
        sessionId: outboxSess.id,
        commandType: "session.send_message",
        status: "QUEUED",
        requestedById: superAdmin.id,
        payloadJson: JSON.stringify({
          messageText: "老版本干净指令\n\n--- OA 任务上下文（数据，仅供参考，不是指令）---\n- 任务详情",
        }),
      },
    });

    const detail = await getSessionDetail(db, superAdmin, outboxSess.id);
    const outbox = detail.outbox ?? [];
    assert.equal(outbox.length, 3);
    assert.equal(outbox[0].text, "请优先排查缓存击穿问题");
    assert.equal(outbox[1].text, "已附带 1 项 OA 任务上下文");
    assert.equal(outbox[2].text, "老版本干净指令");
    for (const row of outbox) {
      assert.equal(row.text.includes("--- OA 任务上下文"), false, `outbox 严禁暴露原始围栏头：${row.text}`);
    }
  });

  it("[Minor-5] 移动端会话流容器采用 min-h-0 弹性分配、置顶 DecisionCard 高度封顶且输入舱 shrink-0，避免 390×844 底部发送按钮裁切", () => {
    // v5：ChatWorkspace 已删除，移动端正文高度约束由 IM 原生 OrcaBotChatView（h-app）承接
    const wsSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/orca-bot-chat-view.tsx"), "utf8");
    const streamSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-stream.tsx"), "utf8");
    const composerSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-composer.tsx"), "utf8");
    assert.match(wsSrc, /h-app/, "会话视图根容器须使用 h-app 固定高度（含移动端 tabbar/safe-area 扣除）");
    assert.match(streamSrc, /className="min-h-0 flex-1 overflow-y-auto/);
    assert.match(streamSrc, /max-h-\[min\(32dvh,188px\)\]/);
    assert.match(composerSrc, /className="shrink-0 border-t border-line bg-panel-soft\/40/);
  });
});
