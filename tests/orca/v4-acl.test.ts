// v4 全量权限与安全隔离回归（P1~P6 + D14 + T6）
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError } from "@/lib/orca/guard";
import { getProjectOrcaSummary, getSessionDetail, listAccessibleBoundProjects, listBridgeNodesAndHosts } from "@/lib/orca/service";
import { replyOrcaBotItem, sendOrcaSessionMessage, submitBotItemDecision } from "@/lib/orca/session-chat";
import { RESTRICTED_OA_PROJECT } from "@/lib/orca/v3/access";
import { getV3Bot, listV3Bots } from "@/lib/orca/v3/bots-view";
import { listBotChats } from "@/lib/orca/v3/chats-view";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";
import { resolveTaskMentions } from "@/lib/orca/v3/task-mentions";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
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

let getBotsRoute: typeof import("@/app/api/orca/bots/route").GET;
let getBotDetailRoute: typeof import("@/app/api/orca/bots/[id]/route").GET;
let getBotChatsRoute: typeof import("@/app/api/orca/bots/[id]/chats/route").GET;
let getUsageRoute: typeof import("@/app/api/orca/usage/route").GET;
let getNodesRoute: typeof import("@/app/api/orca/nodes/route").GET;
let getTaskPickerRoute: typeof import("@/app/api/orca/task-picker/route").GET;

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
    email: `${id}@v4acl.test`,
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

describe("v4 权限与安全隔离回归（P1~P6, D14, T6）", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let superAdmin: CurrentUser;
  let scopedOrcaAdmin: CurrentUser; // 具 orca:admin 但无权查看私密 OA 项目
  let projectOwner: CurrentUser;    // 项目管理员（无 orca:admin）
  let taskReporter: CurrentUser;    // 任务创建人（无 orca:admin）
  let ordinaryMember: CurrentUser;  // 普通项目成员（既非项目管理员也非任务创建人）

  let botId: string;
  let logicalProjectId: string;
  let privateLogicalProjectId: string;
  let visibleProjectId: string;
  let privateProjectId: string;
  let visibleTaskId: string;
  let privateTaskCode: string;
  let privateTaskTitle: string;
  let privateSessionId: string;
  let sharedSessionId: string;
  let linkedItemUid: string;

  before(async () => {
    ({ GET: getBotsRoute } = await import("@/app/api/orca/bots/route"));
    ({ GET: getBotDetailRoute } = await import("@/app/api/orca/bots/[id]/route"));
    ({ GET: getBotChatsRoute } = await import("@/app/api/orca/bots/[id]/chats/route"));
    ({ GET: getUsageRoute } = await import("@/app/api/orca/usage/route"));
    ({ GET: getNodesRoute } = await import("@/app/api/orca/nodes/route"));
    ({ GET: getTaskPickerRoute } = await import("@/app/api/orca/task-picker/route"));

    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });

    const role = await db.role.create({
      data: { key: `v4acl-${suffix}`, name: "v4acl", permissions: JSON.stringify(["orca:view", "pms:view"]), permVersion: 2 },
    });
    const mkDbUser = (tag: string, name: string) =>
      db.user.create({ data: { email: `v4acl-${tag}-${suffix}@oa.test`, name, passwordHash: "h", roleId: role.id } });

    const [saDb, orcaAdminDb, ownerDb, reporterDb, memberDb] = await Promise.all([
      mkDbUser("sa", "超管"),
      mkDbUser("oadmin", "受限Orca管理员"),
      mkDbUser("owner", "项目负责人"),
      mkDbUser("reporter", "任务创建人"),
      mkDbUser("member", "普通成员"),
    ]);

    superAdmin = makeUser(saDb.id, "超管", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"], true, "ALL");
    scopedOrcaAdmin = makeUser(orcaAdminDb.id, "受限Orca管理员", ["orca:admin", "orca:view", "pms:view"], false, "SELF");
    projectOwner = makeUser(ownerDb.id, "项目负责人", ["orca:view", "pms:view"], false, "SELF");
    taskReporter = makeUser(reporterDb.id, "任务创建人", ["orca:view", "pms:view"], false, "SELF");
    ordinaryMember = makeUser(memberDb.id, "普通成员", ["orca:view", "pms:view"], false, "SELF");

    // 准备带宿主机路径与内网地址的 Bridge 3.5.0 节点数据
    const node = await db.orcaBridgeNode.create({
      data: {
        name: `AclHost-${suffix}`,
        tokenHash: `hash-v4acl-${suffix}`,
        tokenPrefix: `oa_acl_${suffix}`,
        platform: "darwin",
        bridgeVersion: "3.5.0",
        lastSyncedAt: new Date(),
      },
    });
    const payloads = retargetV3Payloads(buildV3Payloads(), `acl-win-${suffix}`, `acl-mac-${suffix}`);
    await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: saDb.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: saDb.id } });


    const inst = await db.orcaInstance.findFirstOrThrow({ where: { nodeId: node.id } });
    const host = await db.orcaHost.findFirstOrThrow({ where: { nodeId: node.id } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: inst.id } });
    botId = bot.id;

    // 给 hostSetup 注入真实的宿主机路径与内网远端地址，用于验证 P2 脱敏
    const setups = await db.orcaHostSetup.findMany({ where: { instanceId: inst.id, removedAt: null, projectId: { not: null } }, take: 2 });
    assert.ok(setups.length >= 1 && setups[0].projectId);
    logicalProjectId = setups[0].projectId!;
    await db.orcaHostSetup.update({
      where: { id: setups[0].id },
      data: {
        localPath: "/Users/secret-dev/private-workspace/oa-app",
        remotesJson: JSON.stringify([{ name: "origin", url: "http://192.168.88.12:3000/org/secret-repo.git" }]),
      },
    });
    if (setups[0].legacyRepoId) {
      await db.orcaRepo.update({
        where: { id: setups[0].legacyRepoId },
        data: {
          localPath: "/Users/secret-dev/private-workspace/oa-app",
          remotesJson: JSON.stringify([{ name: "origin", url: "http://192.168.88.12:3000/org/secret-repo.git" }]),
        },
      });
    }

    // 创建一个独立逻辑项目供私密 OA 项目绑定（对 scopedOrcaAdmin 不可见）
    const privLp = await db.orcaProject.create({
      data: { projectKey: `acl-priv-lp-${suffix}`, kind: "git", displayName: `PrivRepo-${suffix}` },
    });
    privateLogicalProjectId = privLp.id;
    const privRepo = await db.orcaRepo.create({
      data: {
        repoKey: `${node.id}:priv-repo-${suffix}`,
        hostId: host.id,
        orcaRepoId: `priv-repo-${suffix}`,
        displayName: `PrivRepo-${suffix}`,
        localPath: "/Users/secret-dev/top-secret-repo",
      },
    });
    await db.orcaHostSetup.create({
      data: {
        instanceId: inst.id,
        projectId: privLp.id,
        orcaRepoId: `priv-repo-${suffix}`,
        legacyRepoId: privRepo.id,
        displayName: `PrivRepo-${suffix}`,
        kind: "git",
        localPath: "/Users/secret-dev/top-secret-repo",
      },
    });

    // 1. 可见 OA 项目（成员：projectOwner, taskReporter, ordinaryMember, scopedOrcaAdmin）
    const visProj = await db.project.create({
      data: {
        code: `AV${suffix.slice(0, 3).toUpperCase()}`,
        name: `公开协同项目-${suffix}`,
        visibility: "PRIVATE",
        ownerId: projectOwner.id,
        members: {
          create: [
            { userId: projectOwner.id, role: "owner" },
            { userId: taskReporter.id, role: "member" },
            { userId: ordinaryMember.id, role: "member" },
            { userId: scopedOrcaAdmin.id, role: "member" },
          ],
        },
      },
    });
    visibleProjectId = visProj.id;

    // 2. 私密 OA 项目（仅超管可见；scopedOrcaAdmin 与 ordinaryMember 均不可见）
    const privCode = `AP${suffix.slice(0, 3).toUpperCase()}`;
    const privProj = await db.project.create({
      data: {
        code: privCode,
        name: `绝密并购项目-${suffix}`,
        visibility: "PRIVATE",
        ownerId: superAdmin.id,
        members: { create: [{ userId: superAdmin.id, role: "owner" }] },
      },
    });
    privateProjectId = privProj.id;

    // 绑定逻辑项目 ↔ OA 项目 + 挂载 Bot
    if (setups[0].legacyRepoId) {
      await db.projectOrcaBinding.create({
        data: { projectId: visProj.id, repoId: setups[0].legacyRepoId, orcaProjectRefId: logicalProjectId, isPrimary: true },
      });
    }
    await db.projectOrcaBinding.create({
      data: { projectId: privProj.id, repoId: privRepo.id, orcaProjectRefId: privateLogicalProjectId, isPrimary: true },
    });
    // v5 适配：受限占位场景要求同一逻辑项目同时挂在「可见 + 不可见」两个 OA 项目上
    // （新模型下不再存在 orca:admin 全量可见逻辑项目，仅绑定不可见项目时整个逻辑项目即不可见）
    await db.projectOrcaBinding.create({
      data: { projectId: visProj.id, repoId: privRepo.id, orcaProjectRefId: privateLogicalProjectId, isPrimary: false },
    });
    await db.projectOrcaBot.create({ data: { projectId: visProj.id, botId, isPrimary: true } });
    await db.projectOrcaBot.create({ data: { projectId: privProj.id, botId, isPrimary: true } });

    // 任务：可见项目任务（创建人为 taskReporter）+ 私密项目任务（仅超管可见）
    const visTask = await db.task.create({
      data: {
        projectId: visProj.id,
        no: 7,
        title: "可见协同任务",
        status: "IN_PROGRESS",
        priority: "HIGH",
        reporterId: taskReporter.id,
        assigneeId: ordinaryMember.id,
      },
    });
    visibleTaskId = visTask.id;

    privateTaskTitle = `绝密并购核心条款-${suffix}`;
    const privTask = await db.task.create({
      data: {
        projectId: privProj.id,
        no: 99,
        title: privateTaskTitle,
        status: "TODO",
        priority: "URGENT",
        reporterId: superAdmin.id,
      },
    });
    privateTaskCode = `${privCode}-99`;

    // 创建私密未共享会话 + 共享给可见项目的会话
    const privSess = await db.orcaSession.create({
      data: {
        sessionKey: `${node.id}:priv-sess-${suffix}`,
        hostId: host.id,
        instanceId: inst.id,
        botId,
        orcaSessionId: `orca-priv-sess-${suffix}`,
        sessionKind: "bot_chat",
        title: `管理员私人机密话题-${suffix}`,
        state: "waiting",
        sharedProjectId: null,
        orcaProjectRefId: privateLogicalProjectId,
        lastActivityAt: new Date(),
      },
    });
    privateSessionId = privSess.id;

    const sharedSess = await db.orcaSession.create({
      data: {
        sessionKey: `${node.id}:shared-sess-${suffix}`,
        hostId: host.id,
        instanceId: inst.id,
        botId,
        orcaSessionId: `orca-shared-sess-${suffix}`,
        sessionKind: "bot_chat",
        title: `项目共享评审话题-${suffix}`,
        state: "waiting",
        sharedProjectId: visProj.id,
        orcaProjectRefId: logicalProjectId,
        lastActivityAt: new Date(),
      },
    });
    sharedSessionId = sharedSess.id;

    // 写入一条关联到私密会话的待拍板事项 + OrcaTaskLink（关联到 visibleTaskId）
    linkedItemUid = `acl-item-${suffix}`;
    await db.orcaBotItem.create({
      data: {
        botId,
        uid: linkedItemUid,
        number: 701,
        title: "权限拍板事项",
        status: "needs_you",
        version: 1,
        chatOrcaId: privSess.orcaSessionId,
        questionJson: JSON.stringify({
          eventId: `ev-acl-${suffix}`,
          context: "请拍板权限策略",
          decisions: [
            {
              question: "选择发布节奏",
              replies: [
                { label: "灰度发布", detail: "先放 10% 流量", recommended: true },
                { label: "全量发布", detail: "直接切换", recommended: false },
              ],
            },
          ],
        }),
      },
    });

    await db.orcaTaskLink.create({
      data: {
        taskId: visibleTaskId,
        projectId: visProj.id,
        botId,
        sessionId: privateSessionId,
        botItemUid: linkedItemUid,
        source: "task_drawer",
        createdById: superAdmin.id,
      },
    });

    // 为私密项目任务加一条 AWAITING_APPROVAL run，验证 scopedOrcaAdmin 在总览里看不到它
    await db.taskOrcaRun.create({
      data: {
        taskId: privTask.id,
        projectId: privProj.id,
        targetRepoId: privRepo.id,
        assignedBotId: botId,
        baseBranch: "main",
        status: "AWAITING_APPROVAL",
        planMarkdown: "绝密方案内容",
      },
    });
  });

  it("P1：v5 严格所有权 —— 非所有者读面为空或 404，越权写一律 404 + denied 审计，绝不泄露他人资产", async () => {
    currentUser = ordinaryMember;

    // 读路由：普通成员（orca:view，无节点无授权）—— 列表 200 但为空 / 仅成员投影；他人资产 404
    const botsRes = await getBotsRoute(new NextRequest("http://localhost/api/orca/bots"));
    assert.equal(botsRes.status, 200, `GET /api/orca/bots 实际 ${botsRes.status}`);
    assert.deepEqual((await botsRes.json()).bots ?? [], [], "非所有者 bot 列表必须为空（项目挂载面走 getProjectOrcaSummary，不进管理列表）");

    for (const [label, p, expect] of [
      ["GET /api/orca/bots/[id]", getBotDetailRoute(new NextRequest(`http://localhost/api/orca/bots/${botId}`), { params: Promise.resolve({ id: botId }) }), 404],
      ["GET /api/orca/bots/[id]/chats", getBotChatsRoute(new NextRequest(`http://localhost/api/orca/bots/${botId}/chats`), { params: Promise.resolve({ id: botId }) }), 404],
      ["GET /api/orca/usage", getUsageRoute(), 200],
      ["GET /api/orca/nodes", getNodesRoute(), 200],
    ] as [string, Promise<Response>, number][]) {
      const res = await p;
      assert.equal(res.status, expect, `${label} 对普通成员应 ${expect}，实际 ${res.status}`);
    }
    const usageBody = await (await getUsageRoute()).json();
    assert.deepEqual(usageBody.providers ?? [], [], "无 owned instance → usage 为空 DTO");
    const nodesBody = await (await getNodesRoute()).json();
    assert.equal(JSON.stringify(nodesBody).includes(`AclHost-${suffix}`), false, "nodes 不得泄露他人节点");

    // 服务层读：空 / 404，绝不 200 出他人数据
    assert.deepEqual(await listV3Bots(db, ordinaryMember), [], "listV3Bots 非所有者 → []");
    for (const [label, fn] of [
      ["getV3Bot", () => getV3Bot(db, ordinaryMember, botId)],
      ["listBotChats", () => listBotChats(db, ordinaryMember, botId)],
    ] as [string, () => Promise<unknown>][]) {
      await assert.rejects(fn, (err: unknown) => err instanceof OrcaPluginError && err.status === 404, `${label} 非所有者必须 404`);
    }
    const nodes = await listBridgeNodesAndHosts(db, ordinaryMember);
    assert.equal(JSON.stringify(nodes).includes(`AclHost-${suffix}`), false, "listBridgeNodesAndHosts 不得含他人节点");

    // 写操作：他人资产一律 404 not_found + denied 审计
    const deniedBefore = await db.auditLog.count({ where: { action: "denied", userId: ordinaryMember.id } });
    for (const [label, fn] of [
      ["enqueueBotTopic", () => enqueueBotTopic(db, ordinaryMember, botId, { subject: "x", body: "y" })],
      ["sendOrcaSessionMessage", () => sendOrcaSessionMessage(db, ordinaryMember, sharedSessionId, { message: "hi" })],
      ["replyOrcaBotItem", () => replyOrcaBotItem(db, ordinaryMember, { botId, itemUid: linkedItemUid, version: 1, note: "hi" })],
    ] as [string, () => Promise<unknown>][]) {
      await assert.rejects(
        fn,
        (err: unknown) => err instanceof OrcaPluginError && err.status === 404,
        `${label} 对他人资产必须 404（即便会话已共享到成员可见项目，写权限仍属所有者/被授权人）`,
      );
    }
    assert.ok(await db.auditLog.count({ where: { action: "denied", userId: ordinaryMember.id } }) > deniedBefore, "越权写必须留下 denied 审计");
  });

  it("P2：成员视角全部响应零宿主机磁盘路径、零内网地址、零 /orca?tab= 管理深链", async () => {
    const [ov, projSummary, sharedDetail, sessions, boundCards] = await Promise.all([
      loadOrcaOverview(db, ordinaryMember),
      getProjectOrcaSummary(db, ordinaryMember, visibleProjectId),
      getSessionDetail(db, ordinaryMember, sharedSessionId),
      listV3Sessions(db, ordinaryMember, {}),
      listAccessibleBoundProjects(db, ordinaryMember),
    ]);
    const serialized = JSON.stringify({ ov, projSummary, sharedDetail, sessions, boundCards });
    const forbidden = [
      "/Users/secret-dev",
      "private-workspace",
      "192.168.88.12",
      "C:\\",
      "/orca?tab=",
    ];
    for (const needle of forbidden) {
      assert.equal(serialized.includes(needle), false, `成员响应泄露敏感信息：${needle}`);
    }
  });

  it("P3：orca:admin 看不到的私有 OA 项目在所有接口显示受限占位，且绝不泄露私密项目名或任务标题", async () => {
    const [logicalList, privLogicalDetail, privLogicalTasks, botsList, overview, mentions] =
      await Promise.all([
        listLogicalProjects(db, scopedOrcaAdmin),
        getLogicalProject(db, scopedOrcaAdmin, privateLogicalProjectId),
        loadLogicalProjectTasks(db, scopedOrcaAdmin, privateLogicalProjectId),
        listV3Bots(db, scopedOrcaAdmin),
        loadOrcaOverview(db, scopedOrcaAdmin),
        resolveTaskMentions(db, scopedOrcaAdmin, `探测 ${privateTaskCode}`),
      ]);
    // v5：未共享的私人会话对非所有者直接 404（连存在性都不泄露），不再返回任何受限占位详情
    await assert.rejects(
      () => getSessionDetail(db, scopedOrcaAdmin, privateSessionId),
      (err: unknown) => err instanceof OrcaPluginError && err.status === 404,
      "私密会话对非所有者必须 404",
    );
    const privSessDetail = null;

    const lpRow = logicalList.find((p) => p.id === privateLogicalProjectId);
    assert.ok(lpRow);
    // v5：同一逻辑项目同时挂在可见 + 不可见 OA 项目上 —— 不可见的一条必须以受限占位出现，可见的一条正常展示
    const lpRestricted = lpRow.boundProjects.filter((b) => b.restricted);
    assert.ok(lpRestricted.length >= 1, "受限绑定必须存在");
    assert.equal(lpRestricted[0]?.name, RESTRICTED_OA_PROJECT.name);
    assert.ok(lpRow.boundProjects.some((b) => !b.restricted && b.projectId === visibleProjectId), "可见绑定正常展示");

    const detailRestricted = privLogicalDetail.boundProjects.filter((b) => b.restricted);
    assert.ok(detailRestricted.length >= 1, "详情里受限绑定必须占位");
    assert.equal(detailRestricted[0]?.name, RESTRICTED_OA_PROJECT.name);
    assert.equal(privLogicalTasks.bound, true);
    assert.equal(privLogicalTasks.restricted, false, "存在可见绑定 → 整体非 restricted");
    assert.ok(privLogicalTasks.tasks.every((t) => !t.title.includes("绝密")), "任务列表绝不出现私密项目任务");
    assert.deepEqual(mentions, []);

    const blob = JSON.stringify({ logicalList, privLogicalDetail, privLogicalTasks, botsList, overview, privSessDetail });
    assert.equal(blob.includes(`绝密并购项目-${suffix}`), false, "不得泄露受限 OA 项目名称");
    assert.equal(blob.includes(privateTaskTitle), false, "不得泄露受限 OA 任务标题");
    assert.equal(blob.includes(privateProjectId), false, "不得泄露受限 OA 项目 ID");
  });

  it("P4：未共享会话成员 403；任务关联对无权成员同时隐藏 Bot 身份、未共享会话标题与链接", async () => {
    await assert.rejects(
      () => getSessionDetail(db, ordinaryMember, privateSessionId),
      (err: unknown) => err instanceof OrcaPluginError && err.status === 404,
      "v5：未共享会话对非所有者 404（不泄露存在性）",
    );

    const memberLinks = await listOrcaLinksForTask(db, ordinaryMember, visibleTaskId);
    // v5 R12：事项与待拍板原文属于它自己的 Bot，无 Bot 所有权 / 授权的成员拿不到（与没有事项同形）
    assert.equal(memberLinks.some((l) => l.item), false);
    assert.equal(JSON.stringify(memberLinks).includes(linkedItemUid), false);
    const privLink = memberLinks[0];
    assert.ok(privLink);
    assert.equal(privLink.botId, null, "Round 2：无 Bot 所有权/授权时不得泄露 botId");
    assert.equal(privLink.botName, null, "Round 2：无 Bot 所有权/授权时不得泄露 Bot 名称");
    assert.equal(privLink.sessionShared, false);
    assert.equal(privLink.sessionId, null);
    assert.equal(privLink.sessionTitle, null);
    assert.equal(privLink.sessionHref, null);

    // 关联到已共享会话时，成员拿到的 sessionHref 指向 /pms/projects/... 而非 /orca?tab=...
    const sharedLinkRow = await db.orcaTaskLink.create({
      data: {
        taskId: visibleTaskId,
        projectId: visibleProjectId,
        botId,
        sessionId: sharedSessionId,
        source: "composer",
        createdById: superAdmin.id,
      },
    });
    const memberLinksAfter = await listOrcaLinksForTask(db, ordinaryMember, visibleTaskId);
    const sLink = memberLinksAfter.find((l) => l.id === sharedLinkRow.id);
    assert.ok(sLink);
    assert.equal(sLink.sessionShared, true);
    assert.equal(sLink.sessionHref, `/pms/projects/${visibleProjectId}?view=orca&session=${sharedSessionId}`);
    assert.equal(sLink.sessionHref?.startsWith("/orca"), false);
  });

  it("P5 / D14 / T6：任务入口拍板仅项目管理员或任务创建人可提交，普通项目成员被 403 拦截", async () => {
    // 1. 普通项目成员（非创建人、非项目管理员）→ 403
    await assert.rejects(
      () =>
        submitBotItemDecision(db, ordinaryMember, {
          botId,
          itemUid: linkedItemUid,
          version: 1,
          eventId: `ev-acl-${suffix}`,
          picks: { q_1: ["灰度发布"] },
          via: { kind: "task", taskId: visibleTaskId },
        }),
      (err: unknown) => err instanceof OrcaPluginError && err.status === 403,
      "普通项目成员无权通过任务入口拍板",
    );

    // 任务侧拍板还要求事项所属 Bot 的访问权：给创建人与项目管理员授权
    for (const u of [taskReporter, projectOwner]) {
      await db.orcaBotGrant.create({ data: { botId, granteeUserId: u.id, grantedById: superAdmin.id } });
    }

    // 2. 任务创建人 → 成功入队
    const repRes = await submitBotItemDecision(db, taskReporter, {
      botId,
      itemUid: linkedItemUid,
      version: 1,
      eventId: `ev-acl-${suffix}`,
      picks: { q_1: ["灰度发布"] },
      note: "创建人拍板灰度发布",
      via: { kind: "task", taskId: visibleTaskId },
    });
    assert.equal(repRes.queued, true);
    assert.ok(repRes.commandId);

    // 3. 项目管理员 → 成功入队
    const ownerRes = await submitBotItemDecision(db, projectOwner, {
      botId,
      itemUid: linkedItemUid,
      version: 1,
      eventId: `ev-acl-${suffix}`,
      picks: { q_1: ["全量发布"] },
      via: { kind: "task", taskId: visibleTaskId },
    });
    assert.equal(ownerRes.queued, true);
    assert.ok(ownerRes.commandId);
  });

  it("P6：任务选择器按编号查询，不存在与无权返回完全相同响应（零探测信号）", async () => {
    currentUser = ordinaryMember;
    const nonexistentRes = await getTaskPickerRoute(
      new NextRequest("http://localhost/api/orca/task-picker?codes=NOPE-99999"),
    );
    const unauthorizedRes = await getTaskPickerRoute(
      new NextRequest(`http://localhost/api/orca/task-picker?codes=${encodeURIComponent(privateTaskCode)}`),
    );

    assert.equal(nonexistentRes.status, 200);
    assert.equal(unauthorizedRes.status, 200);
    const t1 = await nonexistentRes.text();
    const t2 = await unauthorizedRes.text();
    assert.equal(t1, t2, "不存在任务编号与无权私密任务编号的响应必须逐字一致");
    assert.deepEqual(JSON.parse(t1), { tasks: [] });
  });
});
