// v4 任务-会话轻量关联（OrcaTaskLink）、项目任务联动、任务选择器、被动编号识别、会话详情扩展与 Bot 分页/分组（T1~T4）
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError } from "@/lib/orca/guard";
import { completeBridgeCommand } from "@/lib/orca/bridge-commands";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { getSessionDetail } from "@/lib/orca/service";
import { sendOrcaSessionMessage } from "@/lib/orca/session-chat";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { listBotChats } from "@/lib/orca/v3/chats-view";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import { listOrcaLinksForTask, unlinkOrcaTaskLink } from "@/lib/orca/v3/task-links";
import { extractTaskCodeCandidates, resolveTaskMentions } from "@/lib/orca/v3/task-mentions";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import {
  composeTrustedInstructionAndContext,
  PROMPT_FENCE_END,
  PROMPT_FENCE_START,
} from "../../scripts/orca/oa-orca-bridge.mjs";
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

let getLogicalProjectTasksRoute: typeof import("@/app/api/orca/projects/logical/[id]/tasks/route").GET;
let getTaskPickerRoute: typeof import("@/app/api/orca/task-picker/route").GET;
let getBotChatsRoute: typeof import("@/app/api/orca/bots/[id]/chats/route").GET;
let getBotDetailRoute: typeof import("@/app/api/orca/bots/[id]/route").GET;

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
    email: `${id}@v4tl.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: superAdmin ? "超级管理员" : "成员",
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

before(async () => {
  ({ GET: getLogicalProjectTasksRoute } = await import("@/app/api/orca/projects/logical/[id]/tasks/route"));
  ({ GET: getTaskPickerRoute } = await import("@/app/api/orca/task-picker/route"));
  ({ GET: getBotChatsRoute } = await import("@/app/api/orca/bots/[id]/chats/route"));
  ({ GET: getBotDetailRoute } = await import("@/app/api/orca/bots/[id]/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
});

async function bootEnv() {
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v4tl-${suffix}`, name: "v4tl", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const superAdminDb = await db.user.create({ data: { email: `v4tl-sa-${suffix}@oa.test`, name: "超级管理员", passwordHash: "h", roleId: role.id } });
  const orcaOnlyAdminDb = await db.user.create({ data: { email: `v4tl-oa-${suffix}@oa.test`, name: "仅Orca管理员", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v4tl-m-${suffix}@oa.test`, name: "项目成员", passwordHash: "h", roleId: role.id } });
  const outsiderDb = await db.user.create({ data: { email: `v4tl-o-${suffix}@oa.test`, name: "外部成员", passwordHash: "h", roleId: role.id } });

  const winNode = await db.orcaBridgeNode.create({ data: { name: `WinTL-${suffix}`, tokenHash: `h-tlw-${suffix}`, tokenPrefix: `oa_tlw_${suffix}`, platform: "win32", bridgeVersion: "3.5.0", lastSyncedAt: new Date() } });
  const macNode = await db.orcaBridgeNode.create({ data: { name: `MacTL-${suffix}`, tokenHash: `h-tlm-${suffix}`, tokenPrefix: `oa_tlm_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date() } });
  // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
  await db.orcaBridgeNode.updateMany({ data: { createdById: superAdminDb.id } });
  await db.orcaBot.updateMany({ data: { ownerUserId: superAdminDb.id } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `tl-win-${suffix}`, `tl-mac-${suffix}`);
  await ingestBridgeSyncV3(db, winNode, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, macNode, payloads.mac, new Date());

  const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `tl-win-${suffix}` } });
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: inst.id, name: "Mimo" } });
  const setups = await db.orcaHostSetup.findMany({ where: { instanceId: inst.id, legacyRepoId: { not: null }, projectId: { not: null } }, take: 3 });
  assert.ok(setups.length >= 2);
  const boundSetup = setups[0];
  const unboundSetup = setups[1];

  const pubCode = `P${suffix.toUpperCase()}`.slice(0, 10);
  const privCode = `S${suffix.toUpperCase()}`.slice(0, 10);

  const visibleProject = await db.project.create({
    data: {
      code: pubCode,
      name: "公开研发项目",
      visibility: "PRIVATE",
      ownerId: superAdminDb.id,
      members: { create: [{ userId: memberDb.id, role: "member" }, { userId: orcaOnlyAdminDb.id, role: "member" }] },
    },
  });
  await db.projectOrcaBinding.create({ data: { projectId: visibleProject.id, repoId: boundSetup.legacyRepoId!, orcaProjectRefId: boundSetup.projectId } });
  await db.projectOrcaBot.create({ data: { projectId: visibleProject.id, botId: bot.id, isPrimary: true } });

  const secretProject = await db.project.create({
    data: {
      code: privCode,
      name: "绝密私有项目",
      visibility: "PRIVATE",
      ownerId: superAdminDb.id,
    },
  });
  const secretSetup = setups[2] ?? unboundSetup;
  if (secretSetup.id !== unboundSetup.id) {
    await db.projectOrcaBinding.create({ data: { projectId: secretProject.id, repoId: secretSetup.legacyRepoId!, orcaProjectRefId: secretSetup.projectId } });
  }

  const task1 = await db.task.create({ data: { projectId: visibleProject.id, reporterId: superAdminDb.id, title: "实现拍板组件", status: "TODO", priority: "HIGH", no: 11 } });
  const task2 = await db.task.create({ data: { projectId: visibleProject.id, reporterId: superAdminDb.id, title: "优化用量聚合", status: "IN_PROGRESS", priority: "MEDIUM", no: 12 } });
  const taskDone = await db.task.create({ data: { projectId: visibleProject.id, reporterId: superAdminDb.id, title: "已完成旧任务", status: "DONE", priority: "LOW", no: 13 } });
  const secretTask = await db.task.create({ data: { projectId: secretProject.id, reporterId: superAdminDb.id, title: "TOP_SECRET_TASK_ALPHA", status: "TODO", priority: "URGENT", no: 77 } });
  const standaloneNo = 9000 + Math.floor(Math.random() * 900);
  const standaloneTask = await db.task.create({ data: { projectId: null, reporterId: memberDb.id, assigneeId: memberDb.id, title: "独立个人事项", status: "TODO", priority: "MEDIUM", no: standaloneNo } });

  return {
    suffix,
    superAdmin: makeUser(superAdminDb.id, "超级管理员", ["admin", "orca:admin", "orca:view", "pms:view"], true, "ALL"),
    orcaOnlyAdmin: makeUser(orcaOnlyAdminDb.id, "仅Orca管理员", ["orca:admin", "orca:view", "pms:view"], false, "SELF"),
    member: makeUser(memberDb.id, "项目成员", ["orca:view", "pms:view"], false, "SELF"),
    outsider: makeUser(outsiderDb.id, "外部成员", ["orca:view", "pms:view"], false, "SELF"),
    winNode,
    inst,
    bot,
    boundSetup,
    unboundSetup,
    secretSetup,
    visibleProject,
    secretProject,
    pubCode,
    privCode,
    task1,
    task2,
    taskDone,
    secretTask,
    standaloneTask,
    standaloneNo,
  };
}

describe("v4 项目任务联动、轻量关联、任务选择器、被动识别与会话分组（T1 ~ T4）", () => {
  it("T1：逻辑项目任务列表区分已绑定 / 未绑定 / 无权私有项目，屏蔽 DONE 且外部人 404 / 项目成员 200 成员投影", async () => {
    const ctx = await bootEnv();

    // v5：logical tasks 不再有 orca:admin 读门 —— 项目成员按成员规则 200（成员投影），毫无权限的外部人 404
    currentUser = ctx.member;
    const memberRes = await getLogicalProjectTasksRoute(
      new NextRequest(`http://x/api/orca/projects/logical/${ctx.boundSetup.projectId}/tasks`),
      { params: Promise.resolve({ id: ctx.boundSetup.projectId! }) },
    );
    assert.equal(memberRes.status, 200, "项目成员对可见逻辑项目任务列表 200");
    const memberDto = await memberRes.json();
    assert.equal(JSON.stringify(memberDto).includes("TOP_SECRET"), false, "成员投影零泄露");
    currentUser = ctx.outsider;
    const denied = await getLogicalProjectTasksRoute(
      new NextRequest(`http://x/api/orca/projects/logical/${ctx.boundSetup.projectId}/tasks`),
      { params: Promise.resolve({ id: ctx.boundSetup.projectId! }) },
    );
    assert.equal(denied.status, 404, "外部成员（非项目成员、非所有者）必须 404");

    // 未绑定逻辑项目 -> bound: false
    currentUser = ctx.superAdmin;
    const unbound = await loadLogicalProjectTasks(db, ctx.superAdmin, ctx.unboundSetup.projectId!);
    assert.equal(unbound.bound, false);
    assert.deepEqual(unbound.tasks, []);

    // 已绑定项目 -> 返回 TODO / IN_PROGRESS / REVIEW，排除 DONE
    const boundRes = await getLogicalProjectTasksRoute(
      new NextRequest(`http://x/api/orca/projects/logical/${ctx.boundSetup.projectId}/tasks`),
      { params: Promise.resolve({ id: ctx.boundSetup.projectId! }) },
    );
    assert.equal(boundRes.status, 200);
    const bound = await boundRes.json();
    assert.equal(bound.bound, true);
    assert.equal(bound.restricted, false);
    assert.equal(bound.counts.TODO, 1);
    assert.equal(bound.counts.IN_PROGRESS, 1);
    assert.deepEqual(bound.tasks.map((t: { id: string }) => t.id).sort(), [ctx.task1.id, ctx.task2.id].sort());
    assert.equal(bound.tasks.some((t: { id: string }) => t.id === ctx.taskDone.id), false, "已完成任务不进入进行中列表");

    // v5：仅持有 orca:admin 但无权访问 secretProject 且不拥有任何资产的管理员 —— 该逻辑项目整体不可见 → 404（比受限占位更强，连存在性都不泄露）
    if (ctx.secretSetup.id !== ctx.unboundSetup.id) {
      await assert.rejects(
        () => loadLogicalProjectTasks(db, ctx.orcaOnlyAdmin, ctx.secretSetup.projectId!),
        (e: unknown) => {
          assert.ok(e instanceof OrcaPluginError && e.status === 404, "应 404");
          assert.equal(JSON.stringify({ m: (e as Error).message }).includes("TOP_SECRET_TASK_ALPHA"), false);
          assert.equal(JSON.stringify({ m: (e as Error).message }).includes("绝密私有项目"), false);
          return true;
        },
      );
    }
  });

  it("T2：发起新话题批量附带任务 -> 指令与上下文围栏分离 -> 完成后自动建会话并回填 OrcaTaskLink -> 任务侧权限隔离展示", async () => {
    const ctx = await bootEnv();
    // 批量携带 2 个任务发起话题（验证 @@unique([commandId, taskId]) 允许同一指令多任务）
    const enq = await enqueueBotTopic(db, ctx.superAdmin, ctx.bot.id, {
      subject: "并行推进 v4 两项需求",
      body: "请先梳理影响面再开始实现",
      taskIds: [ctx.task1.id, ctx.task2.id],
      oaProjectId: ctx.visibleProject.id,
      source: "project_view",
    });
    assert.equal(enq.queued, true);
    assert.deepEqual((enq.linkedTaskIds ?? []).sort(), [ctx.task1.id, ctx.task2.id].sort());

    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: enq.commandId } });
    const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.instruction, "请先梳理影响面再开始实现");
    assert.ok(String(payload.contextBlock).includes(`OA-TASK: ${ctx.pubCode}-11 (${ctx.task1.id})`));
    assert.ok(String(payload.contextBlock).includes(`OA-TASK: ${ctx.pubCode}-12 (${ctx.task2.id})`));

    // Bridge 拼接规则：主人指令在围栏之外，任务上下文数据在不可信围栏之内
    const composed = composeTrustedInstructionAndContext(payload);
    const fenceIdx = composed.indexOf(PROMPT_FENCE_START);
    assert.ok(fenceIdx > 0, "主人指令必须位于围栏之前");
    assert.ok(composed.slice(0, fenceIdx).includes("请先梳理影响面再开始实现"));
    assert.ok(composed.slice(fenceIdx).includes(`OA-TASK: ${ctx.pubCode}-11 (${ctx.task1.id})`));
    assert.ok(composed.endsWith(PROMPT_FENCE_END));

    // 真实 Bridge 认领并完成回调（带新 orcaSessionId）-> 自动创建 OrcaSession 并回填 2 条 OrcaTaskLink.sessionId
    const newOrcaSessionId = `sess-topic-new-${ctx.suffix}`;
    await claimOrcaCommands(db, { id: ctx.winNode.id });
    await completeBridgeCommand(db, { id: ctx.winNode.id }, cmd.id, {
      orcaSessionId: newOrcaSessionId,
      replyText: `已收到 ${ctx.pubCode}-11 与 ${ctx.pubCode}-12 两项任务，开始梳理。`,
    });

    const createdSession = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: newOrcaSessionId } });
    const links = await db.orcaTaskLink.findMany({ where: { commandId: cmd.id } });
    assert.equal(links.length, 2);
    assert.ok(links.every((l) => l.sessionId === createdSession.id), "bot.start_topic 完成后必须回填全部 OrcaTaskLink.sessionId");

    // 管理员从任务侧可见完整 sessionId / sessionHref；无授权成员看不到未共享 sessionId/标题//orca深链，且 Round 2 起也看不到 Bot 身份
    const adminLinks = await listOrcaLinksForTask(db, ctx.superAdmin, ctx.task1.id);
    assert.equal(adminLinks.length, 1);
    assert.equal(adminLinks[0].sessionId, createdSession.id);
    assert.ok(adminLinks[0].sessionHref?.includes(`/messages?orcaBot=`), `v5 起深链指向 IM 原生会话：${adminLinks[0].sessionHref}`);

    const memberLinks = await listOrcaLinksForTask(db, ctx.member, ctx.task1.id);
    assert.equal(memberLinks.length, 1);
    assert.equal(memberLinks[0].sessionId, null, "未共享会话不得向普通成员泄露 sessionId");
    assert.equal(memberLinks[0].sessionTitle, null, "未共享会话不得向普通成员泄露会话标题");
    assert.equal(memberLinks[0].sessionHref, null, "未共享会话不得向普通成员泄露 /orca 深链");
    assert.equal(memberLinks[0].botId, null, "Round 2：无授权成员不得看到 botId");
    assert.equal(memberLinks[0].botName, null, "Round 2：无授权成员不得看到 Bot 名称");

    // loadTaskDetail 同时带出 orcaLinks（项目任务与独立任务均支持）
    const detail = await loadTaskDetail(ctx.superAdmin, ctx.task1.id);
    assert.ok(detail);
    assert.equal(detail.orcaLinks?.length, 1);
    assert.equal(detail.orcaLinks?.[0]?.sessionId, createdSession.id);

    const standaloneDetail = await loadTaskDetail(ctx.member, ctx.standaloneTask.id);
    assert.ok(standaloneDetail);
    assert.ok(Array.isArray(standaloneDetail.orcaLinks));

    // getSessionDetail 返回 linkedTasks[]、items[]、project、taskRefs（仅含可见任务、过滤噪音）、hostOnline
    await db.orcaSessionEntry.create({
      data: {
        sessionId: createdSession.id,
        seq: 1,
        kind: "message",
        role: "assistant",
        content: `已开始处理 ${ctx.pubCode}-11（UTF-8 编码），并检查了 ${ctx.privCode}-77`,
        fingerprint: `fp-t2-${ctx.suffix}`,
      },
    });
    // v5 适配：未共享会话对非所有者 404 —— 先共享到 visibleProject，orca:admin 项目成员经成员规则可读详情
    await db.orcaSession.update({ where: { id: createdSession.id }, data: { sharedProjectId: ctx.visibleProject.id, sharedAt: new Date() } });
    const sessDetail = await getSessionDetail(db, ctx.orcaOnlyAdmin, createdSession.id);
    // v5 R11：主机在线态 / 主机信息只给节点接入人，共享项目成员（含 orca:admin）拿不到
    assert.equal("hostOnline" in sessDetail, false);
    assert.equal(sessDetail.hostId, null);
    assert.equal(sessDetail.hostName, null);
    assert.equal(typeof (await getSessionDetail(db, ctx.superAdmin, createdSession.id)).hostOnline, "boolean");
    assert.ok(Array.isArray(sessDetail.items));
    assert.deepEqual((sessDetail.linkedTasks ?? []).map((t) => t.id).sort(), [ctx.task1.id, ctx.task2.id].sort());
    assert.deepEqual((sessDetail.taskRefs ?? []).map((r) => r.code), [`${ctx.pubCode}-11`], "taskRefs 仅命中当前用户可见的真实任务，过滤 UTF-8 与无权私有任务");

    // 普通成员不可取消关联，管理员可取消关联
    const linkId = links.find((l) => l.taskId === ctx.task2.id)!.id;
    await assert.rejects(
      () => unlinkOrcaTaskLink(db, ctx.member, linkId),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403,
    );
    await unlinkOrcaTaskLink(db, ctx.superAdmin, linkId);
    assert.equal(await db.orcaTaskLink.findUnique({ where: { id: linkId } }), null);
  });

  it("T3：GET /api/orca/task-picker 受 taskVisibleWhere 严格裁剪，无权私有任务与不存在任务返回一致空结果", async () => {
    const ctx = await bootEnv();

    currentUser = ctx.orcaOnlyAdmin;
    const okRes = await getTaskPickerRoute(new NextRequest(`http://x/api/orca/task-picker?q=${encodeURIComponent(ctx.pubCode + "-11")}`));
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.tasks.length, 1);
    assert.equal(okJson.tasks[0].id, ctx.task1.id);

    // 查无权私有任务 vs 查完全不存在的编码 -> 结果完全一致为空（零探测泄露）
    const secretRes = await getTaskPickerRoute(new NextRequest(`http://x/api/orca/task-picker?q=${encodeURIComponent(ctx.privCode + "-77")}`));
    const missingRes = await getTaskPickerRoute(new NextRequest(`http://x/api/orca/task-picker?q=${encodeURIComponent("NOPE-999")}`));
    assert.deepEqual(await secretRes.json(), { tasks: [] });
    assert.deepEqual(await missingRes.json(), { tasks: [] });

    // 按逻辑项目筛选
    const byLogical = await getTaskPickerRoute(new NextRequest(`http://x/api/orca/task-picker?logicalProjectId=${encodeURIComponent(ctx.boundSetup.projectId!)}`));
    const byLogicalJson = await byLogical.json();
    assert.ok(byLogicalJson.tasks.some((t: { id: string }) => t.id === ctx.task1.id));
  });

  it("T4：resolveTaskMentions 精确识别项目任务与独立任务，排除 UTF-8/GPT-4/SHA-256 误判，且无权与不存在返回完全一致", async () => {
    const ctx = await bootEnv();

    // 候选提取包含噪音词，但 resolveTaskMentions 查库只命中真实存在的可见任务
    const text = `请核对 ${ctx.pubCode}-11、TSK-${ctx.standaloneNo} 以及 ${ctx.privCode}-77；编码是 UTF-8，模型是 GPT-4，摘要算法 SHA-256，协议 HTTP-2。`;
    const candidates = extractTaskCodeCandidates(text);
    assert.ok(candidates.some((c) => c.code === "UTF-8"));

    // member 可看到 visibleProject 的 pubCode-11 和自己的 standaloneTask，绝看不到 secretProject 的 privCode-77 与误判词
    const memberHits = await resolveTaskMentions(db, ctx.member, text);
    assert.deepEqual(memberHits.map((h) => h.code).sort(), [`${ctx.pubCode}-11`, `TSK-${ctx.standaloneNo}`].sort());

    // outsider 查无权任务与不存在任务返回完全相同空数组
    const unauthorizedRes = await resolveTaskMentions(db, ctx.outsider, `看看 ${ctx.privCode}-77`);
    const nonExistentRes = await resolveTaskMentions(db, ctx.outsider, `看看 ZZZZ-999`);
    assert.deepEqual(unauthorizedRes, []);
    assert.deepEqual(nonExistentRes, []);

    // 会话续聊文本里提到真实任务编号时被动写入 source="text_detect" 关联
    const homeSession = await db.orcaSession.findFirstOrThrow({ where: { botId: ctx.bot.id, isHomeChat: true } });
    await sendOrcaSessionMessage(db, ctx.superAdmin, homeSession.id, {
      message: `请顺手跟进 ${ctx.pubCode}-12 的性能回归`,
    });
    const autoLink = await db.orcaTaskLink.findFirst({
      where: { taskId: ctx.task2.id, sessionId: homeSession.id, source: "text_detect" },
    });
    assert.ok(autoLink, "会话发送提到真实任务编号时应被动落库 text_detect 关联");
  });

  it("Bot 三栏会话分组（GET /api/orca/bots/[id]/chats）与 Bot 详情分页（默认仅未关闭事项，载荷 < 30KB）", async () => {
    const ctx = await bootEnv();

    // 写入 40 条已关闭历史事项 + 2 条已关闭会话
    for (let i = 0; i < 40; i++) {
      await db.orcaBotItem.create({
        data: {
          botId: ctx.bot.id,
          uid: `closed-item-${ctx.suffix}-${i}`,
          number: 500 + i,
          title: `历史已完成事项 ${i}：${"详细说明".repeat(25)}`,
          status: i % 2 === 0 ? "done" : "canceled",
          version: 1,
          closedAt: new Date(Date.now() - i * 60_000),
        },
      });
    }
    await db.orcaSession.create({
      data: {
        sessionKey: `closed-topic-${ctx.suffix}`,
        orcaSessionId: `os-closed-topic-${ctx.suffix}`,
        hostId: ctx.bot.hostId,
        instanceId: ctx.inst.id,
        botId: ctx.bot.id,
        sessionKind: "bot_chat",
        title: "已归档话题",
        state: "closed",
        lastActivityAt: new Date(Date.now() - 3600_000),
      },
    });

    // 默认 GET /api/orca/bots/[id] 仅返回未关闭事项，体积可控 (< 30KB)
    currentUser = ctx.superAdmin;
    const defaultRes = await getBotDetailRoute(
      new NextRequest(`http://x/api/orca/bots/${ctx.bot.id}`),
      { params: Promise.resolve({ id: ctx.bot.id }) },
    );
    assert.equal(defaultRes.status, 200);
    const defaultRaw = await defaultRes.text();
    assert.ok(Buffer.byteLength(defaultRaw, "utf8") < 30_000, `默认 Bot 详情响应应 < 30KB，实际 ${Buffer.byteLength(defaultRaw, "utf8")}B`);
    const defaultDetail = JSON.parse(defaultRaw);
    assert.equal((defaultDetail.itemsByStatus.done ?? []).length, 0, "默认不拉取已关闭事项");
    assert.ok(defaultDetail.closedItemCount >= 40);

    // 显式 ?items=closed&limit=10 分页拉取已关闭事项
    const closedPage1 = await getV3Bot(db, ctx.superAdmin, ctx.bot.id, { items: "closed", limit: 10 });
    const closedTotalPage1 = (closedPage1.itemsByStatus.done?.length ?? 0) + (closedPage1.itemsByStatus.canceled?.length ?? 0);
    assert.equal(closedTotalPage1, 10);
    assert.ok(closedPage1.nextItemsCursor, "40 条历史事项分页第一页应有 nextItemsCursor");

    // GET /api/orca/bots/[id]/chats：返回 { home, topics, groups }，默认不含已关闭，state=all 懒加载已关闭
    const chatsActiveRes = await getBotChatsRoute(
      new NextRequest(`http://x/api/orca/bots/${ctx.bot.id}/chats`),
      { params: Promise.resolve({ id: ctx.bot.id }) },
    );
    assert.equal(chatsActiveRes.status, 200);
    const chatsActive = await chatsActiveRes.json();
    assert.ok(chatsActive.home.length >= 1, "应返回 Bot 主会话");
    assert.ok(chatsActive.closedTopicCount >= 1);
    assert.equal(chatsActive.topics.some((t: { title: string }) => t.title === "已归档话题"), false);

    const chatsAll = await listBotChats(db, ctx.superAdmin, ctx.bot.id, { state: "all", limit: 50 });
    assert.equal(chatsAll.topics.some((t) => t.title === "已归档话题"), true);
  });
});
