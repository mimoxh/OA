// OA × Orca v5 #2「统一 Bot 能力判定 + 隐私矩阵」：身份 × 入口表驱动。
// 行：所有者、使用级 / 管理级被授权人、项目管理者、普通成员、超管、被收回授权的人、已停用账号；
// 列：通讯录、消息会话列表与话题、全局搜索、Bot 列表与详情、项目派发选项、项目 Bot 成员、任务详情、审计列表、Bot 单聊消息接口、模型接口、授权接口，
// 外加 IM 选人器（建群 / 拉人候选）。
// 非所有者且无授权者（含超管、项目管理者）在所有列表 / 搜索 / 选择器里看不到 Bot 的名称与 ID，直取得到 404 / 403，
// 越权写之后所有者视角数据不变、所有者能在审计列表看到拒绝记录；Bot 相关（Orca 侧）实时推送的接收人恰好是所有者与有权的被授权人。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  addGroupMembersAs,
  assertNoLeak,
  botChats,
  botMarkers,
  callRoute,
  conversationOf,
  conversationsOf,
  createGroupAs,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  homeSessionId,
  listGrants,
  messageDoc,
  messagesOf,
  mustCreateTask,
  postGrant,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  runActionAs,
  seedProject,
  seedProjectBinding,
  sendImMessage,
  sessionOf,
  V5_ROLE_LABEL,
  V5_ROLES,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5Role,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import { GET as conversationsRoute } from "@/app/api/im/conversations/route";
import { GET as conversationRoute } from "@/app/api/im/conversations/[id]/route";
import { GET as conversationMessagesRoute } from "@/app/api/im/conversations/[id]/messages/route";
import { GET as searchRoute } from "@/app/api/search/route";
import { GET as groupSearchRoute } from "@/app/api/im/conversations/[id]/search/route";
import { markConversationRead } from "@/app/(app)/messages/actions";
import { GET as botsListRoute } from "@/app/api/orca/bots/route";
import { GET as botDetailRoute } from "@/app/api/orca/bots/[id]/route";
import { GET as modelGetRoute, POST as modelPostRoute } from "@/app/api/orca/bots/[id]/model/route";
import { POST as topicsRoute } from "@/app/api/orca/bots/[id]/topics/route";
import { POST as itemsReplyRoute } from "@/app/api/orca/bots/items/reply/route";
import { POST as sessionReplyRoute } from "@/app/api/orca/sessions/[id]/reply/route";
import { GET as dispatchOptionsRoute } from "@/app/api/orca/projects/[projectId]/dispatch-options/route";
import { DELETE as botMembersDeleteRoute, GET as botMembersRoute, POST as botMembersPostRoute } from "@/app/api/orca/projects/[projectId]/bot-members/route";
import { getMemberOptions } from "@/lib/oa/server";

const VISIBLE: ReadonlySet<V5Role> = new Set(["owner", "useGrantee", "manageGrantee"]);
const HIDDEN: ReadonlySet<V5Role> = new Set(["projectManager", "member", "superAdmin", "revokedGrantee"]);

const cast = {} as Record<V5Role, V5User>;
let rt: RealtimeCapture;
let node: OwnerNode;
let bot: OwnerBot;
let project: SeededProject;
let taskId = "";
let homeId = "";
let planCommandId = "";
const dmConversationId: Partial<Record<V5Role, string>> = {};

const label = (role: V5Role) => V5_ROLE_LABEL[role];

async function ownerDeniedCount(actor: V5User): Promise<number> {
  const list = await loadAuditListForViewer(db, await actorOf(cast.owner), { action: "denied", operator: actor.id, page: 1, pageSize: 200 });
  return list.total;
}

async function ownerGrantIds(): Promise<string[]> {
  const res = await listGrants(cast.owner, bot.id);
  assert.equal(res.status, 200, res.text);
  return res.body.grants.map((g) => g.userId).sort();
}

async function ownerModelState() {
  const res = await callRoute<{ current: { agent: string | null; model: string | null; effort: string | null }; pending: unknown }>(cast.owner, modelGetRoute, {
    url: `/api/orca/bots/${bot.id}/model`,
    params: { id: bot.id },
  });
  assert.equal(res.status, 200, res.text);
  return { current: res.body.current, pending: res.body.pending };
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  for (const role of V5_ROLES) cast[role] = await createUser(label(role), { superAdmin: role === "superAdmin" });

  node = await registerOwnerNode(cast.owner);
  bot = node.bots.mimo;
  await grantAs(cast.owner, bot.id, cast.useGrantee, "USE");
  await grantAs(cast.owner, bot.id, cast.manageGrantee, "MANAGE");
  await grantAs(cast.owner, bot.id, cast.revokedGrantee, "USE");
  await grantAs(cast.owner, bot.id, cast.deactivated, "USE");

  // 有权者经 /messages?orcaBot= 打开单聊（被收回授权者与停用账号在失权前也打开过，成员行仍在）
  for (const role of ["owner", "useGrantee", "manageGrantee", "revokedGrantee", "deactivated"] as const) {
    const resolved = await resolveMessagesRedirect(db, await actorOf(cast[role]), { orcaBot: bot.id });
    assert.ok(resolved, `${label(role)} 应能打开 Bot 单聊`);
    dmConversationId[role] = resolved.conversationId;
  }
  const revoked = await deleteGrant(cast.owner, bot.id, cast.revokedGrantee.id);
  assert.equal(revoked.status, 200, revoked.text);

  project = await seedProject(cast.projectManager, [
    { user: cast.owner, role: "owner" },
    ...(["useGrantee", "manageGrantee", "member", "revokedGrantee", "deactivated"] as const).map((role) => ({ user: cast[role], role: "member" as const })),
  ]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(cast.owner, project.id, bot.id);
  assert.equal(added.status, 200, added.text);
  const task = await mustCreateTask(cast.owner, project.id, { title: "隐私矩阵任务", assigneeId: bot.virtualUserId });
  taskId = task.id;
  assert.equal(task.takeover[0]?.status, "dispatched", "所有者把自己的 Bot 设为负责人应自动接手");
  homeId = await homeSessionId(cast.owner, bot.id);

  // 种子：账号停用（直接写库，停用流程本身由 #10 覆盖）
  await db.user.update({ where: { id: cast.deactivated.id }, data: { active: false } });
  const claimed = await node.bridge.claim();
  planCommandId = claimed.find((c) => c.taskId === taskId && c.commandType === "task.plan_requested")?.id ?? "";
  assert.ok(planCommandId, "Bridge 应领取到 Bot 接手任务的规划指令");
  rt.drain();
});

after(async () => {
  await rt.close();
});

describe("#2 隐私矩阵 · 通讯录（Orca Bot 分组数据加载）", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：${VISIBLE.has(role) ? "看到该 Bot" : role === "deactivated" ? "无法登录" : "看不到该 Bot 的名称与 ID"}`, async () => {
      const session = await sessionOf(cast[role]);
      if (role === "deactivated") {
        assert.equal(session, null, "停用账号不能建立会话");
        return;
      }
      assert.ok(session);
      const rows = await loadContactsOrcaBots(db, session);
      if (VISIBLE.has(role)) {
        assert.ok(rows.some((r) => r.botId === bot.id && r.botName === bot.name), "通讯录 Orca Bot 分组应列出该 Bot");
      } else {
        assert.equal(rows.some((r) => r.botId === bot.id), false);
        assertNoLeak(rows, botMarkers(bot), `${label(role)} 的通讯录`);
      }
    });
  }
});

describe("#2 隐私矩阵 · 消息会话列表与话题", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：会话列表${VISIBLE.has(role) ? "有" : "没有"} Bot 单聊，话题接口 ${VISIBLE.has(role) ? "200" : role === "deactivated" ? "401" : "404"}`, async () => {
      const list = await callRoute<{ conversations: { id: string; orca?: { botId: string } }[] }>(cast[role], conversationsRoute, { url: "/api/im/conversations" });
      const topics = await botChats(cast[role], bot.id);
      if (role === "deactivated") {
        assert.equal(list.status, 401);
        assert.equal(topics.status, 401);
        return;
      }
      assert.equal(list.status, 200, list.text);
      if (VISIBLE.has(role)) {
        assert.ok(list.body.conversations.some((c) => c.orca?.botId === bot.id), "会话列表应有该 Bot 的单聊");
        assert.equal(topics.status, 200, topics.text);
        assert.equal(topics.body.home[0]?.sessionId, homeId);
      } else {
        assert.equal(list.body.conversations.some((c) => c.orca?.botId === bot.id), false);
        assertNoLeak(list.body, botMarkers(bot), `${label(role)} 的会话列表`);
        assert.equal(topics.status, 404, topics.text);
        assertNoLeak(topics.body, botMarkers(bot), `${label(role)} 的话题接口响应`);
      }
    });
  }

  it("被收回授权的人：失权前打开过的 Bot 单聊直取会话与消息一律 404", async () => {
    const id = dmConversationId.revokedGrantee!;
    for (const handler of [conversationRoute, conversationMessagesRoute]) {
      const res = await callRoute(cast.revokedGrantee, handler, { url: `/api/im/conversations/${id}`, params: { id } });
      assert.equal(res.status, 404, res.text);
      assertNoLeak(res.body, botMarkers(bot), "被收回授权者的单聊直取");
    }
  });

  it("无授权者直取所有者的 Bot 单聊会话 404；所有者 200 且带 Bot 标识", async () => {
    const id = dmConversationId.owner!;
    const ownerView = await callRoute<{ conversation: { orca?: { botId: string } } }>(cast.owner, conversationRoute, { url: `/api/im/conversations/${id}`, params: { id } });
    assert.equal(ownerView.status, 200, ownerView.text);
    assert.equal(ownerView.body.conversation.orca?.botId, bot.id);
    for (const role of HIDDEN) {
      const res = await callRoute(cast[role], conversationRoute, { url: `/api/im/conversations/${id}`, params: { id } });
      assert.equal(res.status, 404, `${label(role)}：${res.text}`);
    }
  });
});

describe("#2 隐私矩阵 · 全局搜索 /api/search", () => {
  const searchAs = (user: V5User, q: string) => callRoute<{ results: { id: string; type: string; title: string; subtitle?: string }[] }>(user, searchRoute, { url: `/api/search?q=${encodeURIComponent(q)}` });

  for (const role of V5_ROLES) {
    it(`${label(role)}：按 Bot 名称与其会话标题搜索${VISIBLE.has(role) ? "能命中 Bot 会话" : role === "deactivated" ? "未登录 401" : "零命中、零泄露"}`, async () => {
      const byName = await searchAs(cast[role], bot.name);
      const byTitle = await searchAs(cast[role], "合成 0 home chat");
      if (role === "deactivated") {
        assert.equal(byName.status, 401);
        assert.equal(byTitle.status, 401);
        return;
      }
      assert.equal(byTitle.status, 200, byTitle.text);
      if (VISIBLE.has(role)) {
        const hit = byTitle.body.results.find((r) => r.id === homeId);
        assert.ok(hit, "应命中该 Bot 的主会话");
        assert.ok((hit.subtitle ?? "").includes(bot.name), "命中项副标题带 Bot 名称");
      } else {
        assert.equal(byTitle.body.results.some((r) => r.id === homeId), false, "不得命中该 Bot 的会话");
        assertNoLeak(byName.body, botMarkers(bot), `${label(role)} 按名称搜索`);
        assertNoLeak(byTitle.body, botMarkers(bot), `${label(role)} 按会话标题搜索`);
      }
    });
  }
});

describe("#2 隐私矩阵 · Bot 列表 /api/orca/bots 与详情 /api/orca/bots/[id]", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：列表${VISIBLE.has(role) ? "含" : "不含"}该 Bot，详情 ${VISIBLE.has(role) ? "200" : role === "deactivated" ? "401" : "404"}`, async () => {
      const list = await callRoute<{ bots: { id: string }[] }>(cast[role], botsListRoute, { url: "/api/orca/bots" });
      const detail = await callRoute(cast[role], botDetailRoute, { url: `/api/orca/bots/${bot.id}`, params: { id: bot.id } });
      if (role === "deactivated") {
        assert.equal(list.status, 401);
        assert.equal(detail.status, 401);
        return;
      }
      assert.equal(list.status, 200, list.text);
      if (VISIBLE.has(role)) {
        assert.ok(list.body.bots.some((b) => b.id === bot.id));
        assert.equal(detail.status, 200, detail.text);
        assert.ok(detail.text.includes(bot.name));
      } else {
        assertNoLeak(list.body, botMarkers(bot), `${label(role)} 的 Bot 列表`);
        assert.equal(detail.status, 404, detail.text);
        assertNoLeak(detail.body, botMarkers(bot), `${label(role)} 的 Bot 详情响应`);
      }
    });
  }
});

describe("#2 隐私矩阵 · 项目派发选项 dispatch-options", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：派发候选${VISIBLE.has(role) ? "含" : "不含"}该 Bot`, async () => {
      const res = await callRoute<{ bots: { id: string }[] }>(cast[role], dispatchOptionsRoute, {
        url: `/api/orca/projects/${project.id}/dispatch-options`,
        params: { projectId: project.id },
      });
      if (role === "deactivated") {
        assert.equal(res.status, 401);
        return;
      }
      assert.equal(res.status, 200, res.text);
      if (VISIBLE.has(role)) assert.ok(res.body.bots.some((b) => b.id === bot.id), "派发候选应含该 Bot");
      else assertNoLeak(res.body, botMarkers(bot), `${label(role)} 的派发选项`);
    });
  }
});

describe("#2 隐私矩阵 · 项目 Bot 成员", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：项目 Bot 成员${VISIBLE.has(role) ? "含" : "不含"}该 Bot`, async () => {
      const res = await callRoute<{ members: { botId: string }[] }>(cast[role], botMembersRoute, {
        url: `/api/orca/projects/${project.id}/bot-members`,
        params: { projectId: project.id },
      });
      if (role === "deactivated") {
        assert.equal(res.status, 401);
        return;
      }
      assert.equal(res.status, 200, res.text);
      if (VISIBLE.has(role)) assert.ok(res.body.members.some((m) => m.botId === bot.id));
      else assertNoLeak(res.body, botMarkers(bot), `${label(role)} 的项目 Bot 成员`);
    });
  }

  for (const role of HIDDEN) {
    it(`${label(role)}：经接口把该 Bot 拉进 / 移出项目被拒（403 / 404），所有者视角项目 Bot 成员不变`, async () => {
      const ownerMembers = async () =>
        (await callRoute<{ members: { botId: string }[] }>(cast.owner, botMembersRoute, { url: `/api/orca/projects/${project.id}/bot-members`, params: { projectId: project.id } })).body.members
          .map((m) => m.botId)
          .sort();
      const before = await ownerMembers();
      const other = await seedProject(cast[role], []);
      const add = await callRoute(cast[role], botMembersPostRoute, { url: `/api/orca/projects/${other.id}/bot-members`, params: { projectId: other.id }, body: { botId: bot.id } });
      const remove = await callRoute(cast[role], botMembersDeleteRoute, { url: `/api/orca/projects/${project.id}/bot-members`, method: "DELETE", params: { projectId: project.id }, body: { botId: bot.id } });
      for (const res of [add, remove]) {
        assert.ok([403, 404].includes(res.status), `${label(role)}：${res.status} ${res.text}`);
        assertNoLeak(res.body, botMarkers(bot), `${label(role)} 的拒绝响应`);
      }
      assert.deepEqual(await ownerMembers(), before);
      const theirs = await callRoute<{ members: { botId: string }[] }>(cast[role], botMembersRoute, { url: `/api/orca/projects/${other.id}/bot-members`, params: { projectId: other.id } });
      assert.equal(theirs.body.members.some((m) => m.botId === bot.id), false, "未被拉进对方自己的项目");
    });
  }
});

describe("#2 隐私矩阵 · IM 选人器（建群 / 拉人候选）", () => {
  for (const role of V5_ROLES.filter((r) => r !== "deactivated")) {
    it(`${label(role)}：候选里没有${VISIBLE.has(role) ? "（Orca Bot 不进群聊候选）" : "他人私有"} Bot 的名称与 ID`, async () => {
      const session = await sessionOf(cast[role]);
      assert.ok(session);
      assertNoLeak(await getMemberOptions({ botViewer: session }), botMarkers(bot), `${label(role)} 的选人器`);
    });
  }
});

describe("#2 隐私矩阵 · 任务详情加载（负责人是该 Bot）", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：${VISIBLE.has(role) ? "负责人是 Bot 本身" : role === "deactivated" ? "无法登录" : "返回体任何位置都没有 Bot 的 id / 名称"}`, async () => {
      const session = await sessionOf(cast[role]);
      if (role === "deactivated") {
        assert.equal(session, null);
        return;
      }
      assert.ok(session);
      const detail = await loadTaskDetail(session, taskId);
      assert.ok(detail, `${label(role)} 能看到该项目任务`);
      if (VISIBLE.has(role)) {
        assert.equal(detail.task.assigneeId, bot.virtualUserId);
      } else {
        assert.notEqual(detail.task.assigneeId, bot.virtualUserId);
        assertNoLeak(detail, botMarkers(bot), `${label(role)} 的任务详情`);
      }
    });
  }
});

describe("#2 隐私矩阵 · 审计列表", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：${VISIBLE.has(role) ? "能看到带 Bot 名称的记录" : role === "deactivated" ? "无法登录" : "审计列表里没有 Bot 的名称与 ID"}`, async () => {
      const session = await sessionOf(cast[role]);
      if (role === "deactivated") {
        assert.equal(session, null);
        return;
      }
      assert.ok(session);
      const list = await loadAuditListForViewer(db, session, { page: 1, pageSize: 500 });
      if (VISIBLE.has(role)) assert.ok(list.rows.some((r) => (r.detail ?? "").includes(bot.name)), "应能看到涉及该 Bot 的完整记录");
      else assertNoLeak(list, botMarkers(bot), `${label(role)} 的审计列表`);
    });
  }
});

describe("#2 隐私矩阵 · Bot 单聊消息接口（发消息 / 开话题）", () => {
  for (const role of V5_ROLES) {
    it(`${label(role)}：${VISIBLE.has(role) ? "可以发消息与开话题，Bridge 领取到指令" : role === "deactivated" ? "未登录 401" : "404，零写入，所有者审计可见拒绝记录"}`, async () => {
      const text = `矩阵消息-${role}`;
      const deniedBefore = role === "deactivated" ? 0 : await ownerDeniedCount(cast[role]);
      const reply = await callRoute(cast[role], sessionReplyRoute, { url: `/api/orca/sessions/${homeId}/reply`, params: { id: homeId }, body: { message: text } });
      const topic = await callRoute(cast[role], topicsRoute, { url: `/api/orca/bots/${bot.id}/topics`, params: { id: bot.id }, body: { subject: `矩阵话题-${role}`, body: text } });
      const claimed = await node.bridge.claim();
      if (role === "deactivated") {
        assert.equal(reply.status, 401);
        assert.equal(topic.status, 401);
        assert.equal(claimed.length, 0);
        return;
      }
      if (VISIBLE.has(role)) {
        assert.equal(reply.status, 200, reply.text);
        assert.equal(topic.status, 200, topic.text);
        assert.ok(claimed.some((c) => c.commandType === "session.send_message" && c.payload.instruction === text), "Bridge 应领取到续聊指令");
        assert.ok(claimed.some((c) => c.commandType === "bot.start_topic"), "Bridge 应领取到新话题指令");
      } else {
        assert.equal(reply.status, 404, reply.text);
        assert.equal(topic.status, 404, topic.text);
        assertNoLeak([reply.body, topic.body], botMarkers(bot), `${label(role)} 的拒绝响应`);
        assert.equal(claimed.length, 0, "越权请求不得产生任何指令");
        assert.equal(await ownerDeniedCount(cast[role]), deniedBefore + 2, "所有者的审计列表应各有一条拒绝记录");
      }
    });
  }
});

describe("#2 隐私矩阵 · 模型接口 /api/orca/bots/[id]/model", () => {
  it("所有者：GET 200，返回当前基座", async () => {
    const state = await ownerModelState();
    assert.equal(state.current.agent, "codex");
  });

  for (const role of [...HIDDEN, "deactivated" as const]) {
    it(`${label(role)}：GET / POST ${role === "deactivated" ? "401" : "404"}，所有者视角模型不变`, async () => {
      const before = await ownerModelState();
      const deniedBefore = role === "deactivated" ? 0 : await ownerDeniedCount(cast[role]);
      const get = await callRoute(cast[role], modelGetRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id } });
      const post = await callRoute(cast[role], modelPostRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id }, body: { agent: "codex", model: "gpt-test", effort: "high" } });
      const expected = role === "deactivated" ? 401 : 404;
      assert.equal(get.status, expected, get.text);
      assert.equal(post.status, expected, post.text);
      assertNoLeak([get.body, post.body], botMarkers(bot), `${label(role)} 的模型接口响应`);
      assert.deepEqual(await ownerModelState(), before, "所有者视角的当前模型与挂起切换不变");
      assert.equal((await node.bridge.claim()).length, 0, "不得下发模型切换指令");
      if (role !== "deactivated") assert.equal(await ownerDeniedCount(cast[role]), deniedBefore + 2);
    });
  }
});

describe("#3 隐私矩阵 · 授权级别：使用级不能切换模型（manage 反例），管理级可以（manage 正例）", () => {
  const TARGET = { agent: "codex", model: "gpt-test", effort: "high" };

  it("使用级被授权人：GET 不展示切换器（canManage=false、无当前模型与目录）；POST 403，零写入，不下发指令，所有者审计可见拒绝记录", async () => {
    const before = await ownerModelState();
    const deniedBefore = await ownerDeniedCount(cast.useGrantee);
    const get = await callRoute<{ canManage: boolean; current: { agent: string | null }; agents: unknown[] }>(cast.useGrantee, modelGetRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id } });
    assert.equal(get.status, 200, get.text);
    assert.equal(get.body.canManage, false);
    assert.equal(get.body.current.agent, null);
    assert.deepEqual(get.body.agents, []);
    const post = await callRoute(cast.useGrantee, modelPostRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id }, body: TARGET });
    assert.equal(post.status, 403, post.text);
    assert.deepEqual(await ownerModelState(), before, "所有者视角的当前模型与挂起切换不变");
    assert.equal((await node.bridge.claim()).length, 0, "不得下发模型切换指令");
    assert.equal(await ownerDeniedCount(cast.useGrantee), deniedBefore + 1, "所有者的审计列表应有一条拒绝记录");
  });

  it("管理级被授权人：GET 展示切换器；POST 排队，Bridge 领取到 bot.set_model，applied 回执后所有者视角模型更新", async () => {
    const get = await callRoute<{ canManage: boolean; current: { agent: string | null } }>(cast.manageGrantee, modelGetRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id } });
    assert.equal(get.status, 200, get.text);
    assert.equal(get.body.canManage, true);
    assert.equal(get.body.current.agent, "codex");
    const post = await callRoute<{ status: string }>(cast.manageGrantee, modelPostRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id }, body: TARGET });
    assert.equal(post.status, 200, post.text);
    assert.equal(post.body.status, "queued");
    const cmd = (await node.bridge.claim()).find((c) => c.commandType === "bot.set_model" && c.payload.botId === bot.id);
    assert.ok(cmd, "Bridge 应领取到模型切换指令");
    const done = await node.bridge.complete(cmd.id, { status: "applied", verified: true, orcaBotId: bot.orcaBotId, requested: TARGET, observed: TARGET, applied: TARGET });
    assert.equal(done.status, 200, done.text);
    const after = await ownerModelState();
    assert.deepEqual(after.current, TARGET);
    assert.equal(after.pending, null);
  });
});

describe("#2 隐私矩阵 · 授权接口 /api/orca/bots/[id]/grants", () => {
  it("所有者：GET 200，列出现有被授权人（不含已收回者）", async () => {
    const ids = await ownerGrantIds();
    assert.ok(ids.includes(cast.useGrantee.id) && ids.includes(cast.manageGrantee.id));
    assert.equal(ids.includes(cast.revokedGrantee.id), false);
  });

  for (const role of V5_ROLES.filter((r) => r !== "owner")) {
    const expected = role === "deactivated" ? "401" : VISIBLE.has(role) ? "403" : "404 / 403";
    it(`${label(role)}：GET / POST / DELETE ${expected}，所有者视角授权列表不变`, async () => {
      const before = await ownerGrantIds();
      const deniedBefore = role === "deactivated" ? 0 : await ownerDeniedCount(cast[role]);
      const outsider = cast.member.id === cast[role].id ? cast.projectManager : cast.member;
      const get = await listGrants(cast[role], bot.id);
      const post = await postGrant(cast[role], bot.id, outsider.id);
      const del = await deleteGrant(cast[role], bot.id, cast.useGrantee.id);
      if (role !== "deactivated") assert.equal(await ownerDeniedCount(cast[role]), deniedBefore + 3, "所有者的审计列表应各有一条拒绝记录");
      for (const res of [get, post, del]) {
        if (role === "deactivated") assert.equal(res.status, 401, res.text);
        else if (VISIBLE.has(role)) assert.equal(res.status, 403, res.text);
        else assert.ok([403, 404].includes(res.status), `${label(role)}：${res.status} ${res.text}`);
      }
      if (!VISIBLE.has(role)) assertNoLeak([get.body, post.body, del.body], botMarkers(bot), `${label(role)} 的授权接口响应`);
      assert.deepEqual(await ownerGrantIds(), before, "授权列表不变（不能转授、不能收回他人）");
    });
  }
});

describe("#2 实时推送出口：Bot 相关推送只投给所有者与有权的被授权人", () => {
  const authorized = () => new Set([cast.owner.id, cast.useGrantee.id, cast.manageGrantee.id]);
  const unauthorized = () => [...HIDDEN, "deactivated" as const].map((role) => cast[role].id);

  it("所有者给自己的 Bot 发消息：推送接收人只有所有者与被授权人", async () => {
    rt.drain();
    const res = await callRoute(cast.owner, sessionReplyRoute, { url: `/api/orca/sessions/${homeId}/reply`, params: { id: homeId }, body: { message: "推送检查：你好" } });
    assert.equal(res.status, 200, res.text);
    await rt.settle();
    const items = rt.drain();
    assert.ok(items.some((i) => i.event.type === "orca.session.updated" && i.event.sessionId === homeId), "应推送会话更新");
    for (const id of recipientsOf(items)) assert.ok(authorized().has(id), `推送接收人 ${id} 无权看到该 Bot`);
  });

  it("Bot 回报进度（Bridge 进度回执）：推送接收人只有所有者与被授权人", async () => {
    const [cmd] = (await node.bridge.claim()).filter((c) => c.commandType === "session.send_message");
    assert.ok(cmd, "Bridge 应领取到上一条消息的指令");
    rt.drain();
    const progress = await node.bridge.progress(cmd.id, {
      statusText: "正在执行：read_file",
      session: { orcaSessionId: "sess-bot-home-0", state: "working", entries: [{ seq: 10, kind: "message", role: "assistant", content: "进度：正在读取仓库" }] },
    });
    assert.equal(progress.status, 200, progress.text);
    const done = await node.bridge.complete(cmd.id, { replyText: "已完成", session: { orcaSessionId: "sess-bot-home-0", state: "waiting" } });
    assert.equal(done.status, 200, done.text);
    await rt.settle();
    const items = rt.drain();
    assert.ok(items.length > 0, "进度与完成应产生推送");
    for (const id of recipientsOf(items)) assert.ok(authorized().has(id), `推送接收人 ${id} 无权看到该 Bot`);
  });

  it("拍板卡（提交拍板 + Bridge 回执）与待拍板数更新：推送接收人只有所有者与被授权人", async () => {
    type DecisionItem = { uid: string; version: number; decision: { eventId: string | null; questions: { id: string; options: { label: string }[] }[] } | null };
    const detail = await callRoute<{ itemsByStatus: Record<string, DecisionItem[]> }>(cast.owner, botDetailRoute, { url: `/api/orca/bots/${bot.id}`, params: { id: bot.id } });
    assert.equal(detail.status, 200, detail.text);
    const item = (detail.body.itemsByStatus.needs_you ?? []).find((i) => i.uid === "item-needs-you");
    assert.ok(item?.decision?.questions[0], "所有者应看到同步来的待拍板事项");
    const question = item.decision.questions[0];
    rt.drain();
    const submit = await callRoute<{ commandId: string }>(cast.owner, itemsReplyRoute, {
      url: "/api/orca/bots/items/reply",
      body: { botId: bot.id, itemUid: item.uid, version: item.version, eventId: item.decision.eventId, picks: { [question.id]: [question.options[0].label] } },
    });
    assert.equal(submit.status, 200, submit.text);
    const [cmd] = (await node.bridge.claim()).filter((c) => c.id === submit.body.commandId);
    assert.ok(cmd, "Bridge 应领取到拍板回复指令");
    const done = await node.bridge.complete(cmd.id, { ok: true });
    assert.equal(done.status, 200, done.text);
    await rt.settle();
    const items = rt.drain();
    assert.ok(items.length > 0, "拍板应产生推送");
    for (const id of recipientsOf(items)) assert.ok(authorized().has(id), `推送接收人 ${id} 无权看到该 Bot`);
  });

  it("任务进度（Bot 负责的任务回执）：Orca 侧事件的接收人恰好是所有者与有权的被授权人，推给其他人的事件里没有 Bot 的 id / 名称", async () => {
    rt.drain();
    const progress = await node.bridge.progress(planCommandId, { phaseStatus: "PLANNING", statusText: "正在规划" });
    assert.equal(progress.status, 200, progress.text);
    await rt.settle();
    const items = rt.drain();
    const orcaItems = items.filter((i) => String(i.event.type).startsWith("orca."));
    assert.ok(orcaItems.some((i) => i.event.type === "orca.run.updated"), "应推送任务运行进度");
    assert.deepEqual([...recipientsOf(orcaItems)].sort(), [...authorized()].sort(), "Orca 侧事件只推给所有者与有权的被授权人");
    for (const id of unauthorized()) for (const json of eventsFor(items, id)) assertNoLeak(json, botMarkers(bot), "推给无权者的任务事件");
  });

  it("把 Bot 设为负责人（自动接手）：Orca 侧事件的接收人恰好是所有者与有权的被授权人；任务事件照常推给项目成员且不含 Bot 身份", async () => {
    rt.drain();
    const task = await mustCreateTask(cast.owner, project.id, { title: "隐私矩阵推送任务", assigneeId: bot.virtualUserId });
    assert.equal(task.takeover[0]?.status, "dispatched");
    await rt.settle();
    const items = rt.drain();
    const orcaItems = items.filter((i) => String(i.event.type).startsWith("orca."));
    assert.ok(orcaItems.some((i) => i.event.type === "orca.run.updated" && i.event.taskId === task.id), "应推送接手状态");
    assert.deepEqual([...recipientsOf(orcaItems)].sort(), [...authorized()].sort(), "Orca 侧事件只推给所有者与有权的被授权人");
    const pmsItems = items.filter((i) => !String(i.event.type).startsWith("orca."));
    assert.ok(recipientsOf(pmsItems).has(cast.member.id), "普通任务事件照常推给项目成员");
    for (const id of unauthorized()) for (const json of eventsFor(items, id)) assertNoLeak(json, botMarkers(bot), "推给无权者的任务事件");
  });
});

describe("#12 隐私矩阵 · Orca 原生群聊（会话列表、会话详情、消息）", () => {
  const GROUP_NAME = "开发组";
  let groupNode: OwnerNode;
  let groupId = "";

  before(async () => {
    groupNode = await registerOwnerNode(cast.owner, { botGroupChats: true });
    // 被授权人对群成员 Bot 有使用 / 管理授权：授权不覆盖所有者的原生群聊
    await grantAs(cast.owner, groupNode.bots.mimo.id, cast.useGrantee, "USE");
    await grantAs(cast.owner, groupNode.bots.mimo.id, cast.manageGrantee, "MANAGE");
    const list = await conversationsOf(cast.owner);
    assert.equal(list.status, 200, list.text);
    const group = list.body.conversations.find((c) => c.type === "GROUP" && c.name === GROUP_NAME);
    assert.ok(group, "所有者应有该 Orca 原生群聊");
    groupId = group.id;
  });

  for (const role of V5_ROLES) {
    it(`${label(role)}：${role === "owner" ? "会话列表、详情、消息与群组行均可见" : role === "deactivated" ? "未登录 401" : "会话列表没有、详情与消息 404 / 403"}`, async () => {
      const list = await conversationsOf(cast[role]);
      const detail = await conversationOf(cast[role], groupId);
      const messages = await messagesOf(cast[role], groupId);
      if (role === "deactivated") {
        for (const res of [list, detail, messages]) assert.equal(res.status, 401, res.text);
        return;
      }
      assert.equal(list.status, 200, list.text);
      if (role === "owner") {
        assert.ok(list.body.conversations.some((c) => c.id === groupId && c.orcaGroup), "所有者的会话列表应有该原生群聊");
        assert.equal(detail.status, 200, detail.text);
        assert.equal(messages.status, 200, messages.text);
        const chats = await botChats(cast.owner, groupNode.bots.mimo.id);
        assert.ok(chats.body.groups.length >= 1, "所有者在 Bot 话题里能看到群组行");
        return;
      }
      assert.equal(list.body.conversations.some((c) => c.id === groupId || c.name === GROUP_NAME), false, `${label(role)} 的会话列表`);
      for (const res of [detail, messages]) {
        assert.ok([403, 404].includes(res.status), `${label(role)}：${res.status} ${res.text}`);
        assertNoLeak(res.body, [groupId, GROUP_NAME], `${label(role)} 的直取响应`);
      }
      // Bot 话题列表沿用 Phase 1 的 Bot 级授权：被授权人看得到成员 Bot 的群会话行（授权不覆盖 OA 原生群聊本身）；其余人 404
      const chats = await botChats(cast[role], groupNode.bots.mimo.id);
      if (role === "useGrantee" || role === "manageGrantee") assert.equal(chats.status, 200, chats.text);
      else assert.equal(chats.status, 404, chats.text);
    });
  }

  // #13：在原生群聊里 @ 成员 Bot 发消息（真实 sendMessage 动作）
  for (const role of V5_ROLES) {
    it(`#13 ${label(role)}：${role === "owner" ? "发送成功，推送只给所有者" : "发送被拒绝，零写入、零推送"}`, async () => {
      const bot = groupNode.bots.mimo;
      const text = `#13 矩阵群消息-${role}`;
      const before = (await messagesOf(cast.owner, groupId)).body.messages.length;
      rt.drain();
      const sent = await sendImMessage(cast[role], groupId, messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]));
      await rt.settle();
      const recipients = recipientsOf(rt.drain());
      if (role === "owner") {
        assert.ok(sent.ok, sent.ok ? "" : sent.error);
        assert.ok((await messagesOf(cast.owner, groupId)).body.messages.some((m) => m.text.includes(text)));
        for (const id of recipients) assert.equal(id, cast.owner.id, "推送只给所有者");
        return;
      }
      assert.equal(sent.ok, false, `${label(role)} 应被拒绝`);
      assert.equal((await messagesOf(cast.owner, groupId)).body.messages.length, before, "所有者视角零写入");
      assert.equal(recipients.size, 0, "零推送");
    });
  }
});

describe("#14 隐私矩阵 · 普通群里的私有 Bot 成员（成员列表 / @ 候选、成员数、搜索、拉人）", () => {
  const GROUP_NAME = "#14 矩阵普通群";
  const humans: V5Role[] = ["owner", "useGrantee", "manageGrantee", "projectManager", "member", "superAdmin", "revokedGrantee"];
  let groupId = "";

  before(async () => {
    // 群主是项目管理者；被收回授权者仍在群里；停用账号不能入群
    const group = await createGroupAs(
      cast.projectManager,
      GROUP_NAME,
      humans.filter((r) => r !== "projectManager").map((r) => cast[r]),
    );
    assert.ok(group.ok, group.ok ? "" : group.error);
    groupId = group.data.conversationId;
    const added = await addGroupMembersAs(cast.owner, groupId, [bot.virtualUserId]);
    assert.ok(added.ok, added.ok ? "" : added.error);
  });

  for (const role of V5_ROLES) {
    const visible = VISIBLE.has(role);
    it(`${label(role)}：${role === "deactivated" ? "未登录 401" : visible ? "成员列表里有 Bot（带私有标记）" : "成员列表、成员数、会话响应与搜索里都没有 Bot"}`, async () => {
      const detail = await conversationOf(cast[role], groupId);
      if (role === "deactivated") {
        assert.equal(detail.status, 401, detail.text);
        return;
      }
      assert.equal(detail.status, 200, detail.text);
      const members = (detail.body.members ?? []) as { id: string; orcaBot?: { botId: string } }[];
      const list = await conversationsOf(cast[role]);
      const row = list.body.conversations.find((c) => c.id === groupId);
      assert.ok(row, `${label(role)} 的会话列表应有该群`);
      if (visible) {
        const botRow = members.find((m) => m.id === bot.virtualUserId);
        assert.ok(botRow, `${label(role)} 应在成员列表看到 Bot`);
        assert.equal(botRow.orcaBot?.botId, bot.id);
        assert.equal(row.memberCount, humans.length + 1, "成员数含 Bot");
        return;
      }
      assert.deepEqual(members.map((m) => m.id).sort(), humans.map((r) => cast[r].id).sort(), `${label(role)} 只看到真人成员`);
      assert.equal(detail.body.conversation.memberCount, humans.length, "会话详情成员数不含 Bot");
      assert.equal(row.memberCount, humans.length, "会话列表成员数不含 Bot");
      assertNoLeak(detail.body, botMarkers(bot), `${label(role)} 的群会话响应`);
      const search = await callRoute(cast[role], searchRoute, { url: `/api/search?q=${encodeURIComponent(bot.name)}` });
      assertNoLeak(search.body, botMarkers(bot), `${label(role)} 的搜索`);
    });
  }

  describe("#15 隐私矩阵 · 普通群私密支线（消息、未读数、搜索、推送接收人）", () => {
    const BRANCH_TEXT = "#15 矩阵支线消息-预算细节";
    const REPLY_TEXT = "#15 矩阵支线回复-预算可控";
    const unreadBefore: Partial<Record<V5Role, number>> = {};
    let branchRecipients = new Set<string>();
    let replyRecipients = new Set<string>();

    const unreadOf = async (role: V5Role) => (await conversationsOf(cast[role])).body.conversations.find((c) => c.id === groupId)?.unread ?? 0;
    const textsOf = async (role: V5Role) => (await messagesOf(cast[role], groupId)).body.messages.map((m) => m.text);

    before(async () => {
      // 先把所有人都读到最新，再由所有者发一条 @Bot 的支线消息、Bridge 回复一条
      for (const role of humans) {
        const list = await messagesOf(cast[role], groupId);
        const last = list.body.messages.at(-1);
        if (last) await runActionAs(cast[role], () => markConversationRead({ conversationId: groupId, seq: last.seq }));
        unreadBefore[role] = await unreadOf(role);
      }
      rt.drain();
      const sent = await sendImMessage(cast.owner, groupId, messageDoc(BRANCH_TEXT, [{ id: bot.virtualUserId, label: bot.name }]));
      assert.ok(sent.ok, sent.ok ? "" : sent.error);
      await rt.settle();
      branchRecipients = recipientsOf(rt.drain());
      const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes(BRANCH_TEXT));
      assert.ok(cmd, "Bridge 应领取到发往支线 Bot 的指令");
      const done = await node.bridge.complete(cmd.id, { replyText: REPLY_TEXT });
      assert.equal(done.status, 200, done.text);
      await rt.settle();
      replyRecipients = recipientsOf(rt.drain());
    });

    for (const role of V5_ROLES) {
      const visible = VISIBLE.has(role);
      it(`${label(role)}：${role === "deactivated" ? "未登录 401、不是推送接收人" : visible ? "消息列表有支线消息与回复，是推送接收人" : "消息列表、未读数、群内与全局搜索都没有支线消息，不是推送接收人"}`, async () => {
        assert.equal(branchRecipients.has(cast[role].id), visible, `${label(role)} 是否为支线消息的推送接收人`);
        assert.equal(replyRecipients.has(cast[role].id), visible, `${label(role)} 是否为支线回复的推送接收人`);
        if (role === "deactivated") {
          assert.equal((await messagesOf(cast[role], groupId)).status, 401);
          return;
        }
        const texts = await textsOf(role);
        for (const t of [BRANCH_TEXT, REPLY_TEXT]) assert.equal(texts.some((x) => x.includes(t)), visible, `${label(role)} 的消息列表：${t}`);
        if (visible) return;
        assert.equal(await unreadOf(role), unreadBefore[role], `${label(role)} 的未读数不受支线影响`);
        const list = (await conversationsOf(cast[role])).body.conversations.find((c) => c.id === groupId);
        assertNoLeak(list, [BRANCH_TEXT, REPLY_TEXT, bot.virtualUserId], `${label(role)} 的会话摘要`);
        for (const q of [BRANCH_TEXT, REPLY_TEXT]) {
          const inGroup: { status: number; text: string; body: { items: unknown[] } } = await callRoute<{ items: unknown[] }>(cast[role], groupSearchRoute, {
            url: `/api/im/conversations/${groupId}/search?q=${encodeURIComponent(q)}`,
            params: { id: groupId },
          });
          assert.equal(inGroup.status, 200, inGroup.text);
          assert.deepEqual(inGroup.body.items, [], `${label(role)} 的群内搜索`);
          const globalHits = await callRoute(cast[role], searchRoute, { url: `/api/search?q=${encodeURIComponent(q)}` });
          assertNoLeak(globalHits.body, [q], `${label(role)} 的全局搜索`);
        }
      });
    }

    for (const role of V5_ROLES.filter((r) => !VISIBLE.has(r))) {
      it(`${label(role)}：直接调接口 @ 该 Bot 发消息 → 拒绝、零写入、零推送`, async () => {
        const text = `#15 越权支线-${role}`;
        rt.drain();
        const sent = await sendImMessage(cast[role], groupId, messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]));
        await rt.settle();
        assert.equal(sent.ok, false, `${label(role)} 应被拒绝`);
        assert.equal((await textsOf("owner")).some((t) => t.includes(text)), false, "所有者视角零写入");
        assert.deepEqual(rt.drain(), [], "零推送");
      });
    }
  });

  for (const role of V5_ROLES.filter((r) => r !== "owner")) {
    it(`${label(role)}：经加群接口拉入所有者另一个私有 Bot → 拒绝、零写入${role === "deactivated" ? "" : "、所有者审计可见"}`, async () => {
      const target = node.bots.release;
      const before = role === "deactivated" ? 0 : await ownerDeniedCount(cast[role]);
      const res = await addGroupMembersAs(cast[role], groupId, [target.virtualUserId]);
      assert.equal(res.ok, false, `${label(role)} 应被拒绝`);
      const ownerView = await conversationOf(cast.owner, groupId);
      assert.equal((ownerView.body.members ?? []).some((m) => m.id === target.virtualUserId), false, "所有者视角零写入");
      if (role !== "deactivated") assert.equal(await ownerDeniedCount(cast[role]), before + 1, "所有者审计列表多一条拒绝记录");
    });
  }
});