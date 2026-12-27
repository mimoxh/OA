// GET /api/orca/bridge/tasks：桥节点以接入人的 OA/PMS 可见性读取「已绑定 Orca」的项目与任务；
// 成员只看到成员安全身份，内网远端与 Bot 身份一律不外泄。
import "./setup-db";
import {
  addBotMember,
  assertNoLeak,
  botMarkers,
  callRoute,
  createTaskAs,
  createUser,
  enableOrcaAndPms,
  grantAs,
  mustCreateTask,
  mustSucceed,
  RealtimeCapture,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { GET } from "@/app/api/orca/bridge/tasks/route";
import type { BridgeTaskListDTO } from "@/lib/orca/bridge-tasks";

const OWNER_OA = "owner-oa-checkout";
const OWNER_NBASE = "owner-nbase-checkout";
const TEAMMATE_OA = "teammate-oa-checkout";
const NBASE_NATIVE = "git:192.168.124.220/mimox/NBase";
const NBASE_REMOTE = "http://192.168.124.220:3000/mimox/NBase.git";
const INTERNAL_OA_KEY = "git:192.168.124.220/mimox/oa";
const V2_REPO = "pure-v2-repo-checkout";
const V2_PROJECT = "github:mimoxh/pure-v2-repo";

const FIRST_TITLE = "桥接任务-负责人与截止日期";
const PLAIN_TITLE = "桥接任务-只有标题";
const BOT_TASK_TITLE = "桥接任务-Bot负责人";
const UNBOUND_TITLE = "桥接任务-未绑定项目绝不返回";
const HIDDEN_TITLE = "桥接任务-私有项目绝不返回";
const STANDALONE_TITLE = "桥接任务-独立任务绝不返回";

type ProjectDTO = BridgeTaskListDTO["projects"][number];
type TaskDTO = BridgeTaskListDTO["tasks"][number];
type TasksBody = { projects?: ProjectDTO[]; tasks?: TaskDTO[]; error?: string; code?: string };
type Query = Record<string, string>;

let rt: RealtimeCapture;
let owner: V5User;
let introducer: V5User;
let member: V5User;
let teammate: V5User;
let outsider: V5User;
let superAdmin: V5User;
let stranger: V5User;
let ownerNode: OwnerNode;
let teammateNode: OwnerNode;
let memberNode: OwnerNode;
let outsiderNode: OwnerNode;
let superAdminNode: OwnerNode;
let bot: OwnerBot;
let oa: SeededProject;
let nbase: SeededProject;
let unbound: SeededProject;
let hidden: SeededProject;
let oaBinding: { repoId: string; orcaProjectRefId: string | null };
let firstTaskId = "";

function bearer(token: string): string {
  return `Bearer ${token}`;
}

async function rawTasks(authorization: string | null, query: Query = {}) {
  return callRoute<TasksBody>(null, GET, {
    url: `/api/orca/bridge/tasks?${new URLSearchParams(query)}`,
    headers: authorization ? { Authorization: authorization } : {},
  });
}

async function tasksOf(token: string, query: Query = {}) {
  return rawTasks(bearer(token), query);
}

function projectsOf(body: TasksBody): ProjectDTO[] {
  assert.ok(Array.isArray(body.projects), `应返回 projects：${JSON.stringify(body)}`);
  return body.projects;
}

function taskRowsOf(body: TasksBody): TaskDTO[] {
  assert.ok(Array.isArray(body.tasks), `应返回 tasks：${JSON.stringify(body)}`);
  return body.tasks;
}

function projectIds(res: { body: TasksBody }): string[] {
  return projectsOf(res.body).map((p) => p.id).sort();
}

function assertOnlyProject(res: { body: TasksBody }, project: SeededProject): void {
  assert.deepEqual(projectIds(res), [project.id]);
  for (const task of taskRowsOf(res.body)) assert.equal(task.projectId, project.id);
}

function assertEmpty(res: { status: number; body: TasksBody; text: string }): void {
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { projects: [], tasks: [] });
}

async function bindProject(project: SeededProject, orcaRepoId: string) {
  const setup = await db.orcaHostSetup.findFirstOrThrow({
    where: { orcaRepoId, removedAt: null },
    select: { projectId: true, legacyRepoId: true },
  });
  if (!setup.legacyRepoId) throw new Error(`${orcaRepoId} 缺少 legacyRepoId`);
  return db.projectOrcaBinding.create({
    data: { projectId: project.id, repoId: setup.legacyRepoId, orcaProjectRefId: setup.projectId, isPrimary: true },
    select: { repoId: true, orcaProjectRefId: true },
  });
}

async function withRolePermissions<T>(user: V5User, removed: readonly string[], fn: () => Promise<T>): Promise<T> {
  const row = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { role: { select: { id: true, permissions: true } } } });
  const original = row.role.permissions;
  const permissions = JSON.parse(original) as string[];
  await db.role.update({ where: { id: row.role.id }, data: { permissions: JSON.stringify(permissions.filter((p) => !removed.includes(p))) } });
  try {
    return await fn();
  } finally {
    await db.role.update({ where: { id: row.role.id }, data: { permissions: original } });
  }
}

function rewriteOaCheckout(payload: OwnerNode["payload"], orcaRepoId: string, githubOnly: boolean): void {
  payload.worktrees = [];
  const setup = payload.setups.find((s) => s.displayName === "OA");
  assert.ok(setup, "夹具应有 OA 检出");
  setup.orcaRepoId = orcaRepoId;
  if (githubOnly) setup.remotes = setup.remotes.filter((r) => r.url.includes("github.com"));
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  introducer = await createUser("引入人");
  member = await createUser("普通成员");
  teammate = await createUser("同项目队友");
  outsider = await createUser("外部成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  stranger = await createUser("陌生人");

  ownerNode = await registerOwnerNode(owner, {
    transformPayload(payload) {
      rewriteOaCheckout(payload, OWNER_OA, false);
      const source = payload.setups.find((s) => s.displayName === "OA");
      assert.ok(source);
      payload.setups.push({
        ...source,
        displayName: "NBase",
        orcaRepoId: OWNER_NBASE,
        orcaProjectId: NBASE_NATIVE,
        remotes: [{ name: "origin", url: NBASE_REMOTE }],
        upstreamUrl: null,
      });
    },
  });
  teammateNode = await registerOwnerNode(teammate, {
    transformPayload(payload) {
      rewriteOaCheckout(payload, TEAMMATE_OA, true);
    },
  });
  const emptyNode = (user: V5User) => registerOwnerNode(user, {
    transformPayload(payload) {
      payload.setups = [];
      payload.worktrees = [];
    },
  });
  memberNode = await emptyNode(member);
  outsiderNode = await emptyNode(outsider);
  superAdminNode = await emptyNode(superAdmin);
  bot = ownerNode.bots.mimo;

  // 项目全部在节点同步完成后创建，避免绑定对账受同步时序影响。
  oa = await seedProject(owner, [
    { user: introducer, role: "owner" },
    { user: member, role: "member" },
    { user: teammate, role: "member" },
  ]);
  nbase = await seedProject(owner, [{ user: member, role: "member" }]);
  unbound = await seedProject(owner, []);
  hidden = await seedProject(stranger, []);
  await seedProjectBinding(oa, ownerNode);
  oaBinding = await db.projectOrcaBinding.findFirstOrThrow({
    where: { projectId: oa.id },
    select: { repoId: true, orcaProjectRefId: true },
  });
  await bindProject(nbase, OWNER_NBASE);
  await bindProject(hidden, OWNER_OA);

  const first = await mustCreateTask(owner, oa.id, { title: FIRST_TITLE, priority: "HIGH", assigneeId: owner.id, dueDate: "2026-12-30" });
  firstTaskId = first.id;
  await mustCreateTask(owner, oa.id, { title: PLAIN_TITLE });
  await grantAs(owner, bot.id, introducer, "USE");
  mustSucceed(await addBotMember(introducer, oa.id, bot.id), "引入人把 Bot 拉进项目");
  const botTask = await mustCreateTask(introducer, oa.id, { title: BOT_TASK_TITLE, assigneeId: bot.virtualUserId });
  assert.equal(botTask.takeover[0]?.status, "dispatched", "Bot 接手应已派发");
  const specs = [
    ["TODO", "导入历史数据", "2026-12-01T00:00:00.000Z"],
    ["IN_PROGRESS", "拆分同步接口", "2026-12-02T00:00:00.000Z"],
    ["REVIEW", "复核同步接口", "2026-12-03T00:00:00.000Z"],
    ["DONE", "清理旧表", "2026-12-04T00:00:00.000Z"],
  ] as const;
  for (const [status, title, updatedAt] of specs) {
    const row = await mustCreateTask(owner, nbase.id, { title, status });
    await db.task.update({ where: { id: row.id }, data: { updatedAt: new Date(updatedAt) } });
  }
  await mustCreateTask(owner, unbound.id, { title: UNBOUND_TITLE });
  await mustCreateTask(stranger, hidden.id, { title: HIDDEN_TITLE });
  const standalone = await createTaskAs(owner, null, { title: STANDALONE_TITLE });
  assert.ok(standalone.ok, standalone.ok ? "" : standalone.error);
});

after(async () => {
  await rt.close();
});

describe("bridge/tasks 鉴权", () => {
  it("Orca 插件停用：有效 Token 也返回 403 plugin_disabled", async () => {
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      const res = await tasksOf(ownerNode.bridge.token);
      assert.equal(res.status, 403, res.text);
      assert.equal(res.body.code, "plugin_disabled");
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
  });

  it("无 Authorization、Basic 与错误 Bearer 一律 401；节点停用也是 401", async () => {
    for (const [label, authorization] of [
      ["无 Authorization", null],
      ["Basic", "Basic x"],
      ["错误 Bearer", "Bearer wrong-token"],
    ] as const) {
      const res = await rawTasks(authorization);
      assert.equal(res.status, 401, `${label}: ${res.text}`);
    }
    const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: ownerNode.installationId }, select: { id: true } });
    await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } });
    try {
      const res = await tasksOf(ownerNode.bridge.token);
      assert.equal(res.status, 401, res.text);
    } finally {
      await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: true } });
    }
  });

  it("接入人已停用或 createdById 为空：403 forbidden", async () => {
    const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: ownerNode.installationId }, select: { id: true, createdById: true } });
    await db.user.update({ where: { id: owner.id }, data: { active: false } });
    try {
      const res = await tasksOf(ownerNode.bridge.token);
      assert.equal(res.status, 403, res.text);
      assert.equal(res.body.code, "forbidden");
    } finally {
      await db.user.update({ where: { id: owner.id }, data: { active: true } });
    }
    await db.orcaBridgeNode.update({ where: { id: node.id }, data: { createdById: null } });
    try {
      const res = await tasksOf(ownerNode.bridge.token);
      assert.equal(res.status, 403, res.text);
      assert.equal(res.body.code, "forbidden");
    } finally {
      await db.orcaBridgeNode.update({ where: { id: node.id }, data: { createdById: node.createdById } });
    }
  });

  it("错误 Token 与非法 limit 同时出现：先鉴权，返回 401 而不是 400", async () => {
    const res = await tasksOf("wrong-token", { limit: "abc" });
    assert.equal(res.status, 401, res.text);
  });
});

describe("bridge/tasks 参数", () => {
  const invalid: [string, Query][] = [
    ["status=FOO", { status: "FOO" }],
    ["status=todo", { status: "todo" }],
    ["status=TODO,FOO", { status: "TODO,FOO" }],
    ["status=TODO,", { status: "TODO," }],
    ["scope=all", { scope: "all" }],
    ["scope=unbound", { scope: "unbound" }],
    ["limit=0", { limit: "0" }],
    ["limit=101", { limit: "101" }],
    ["limit=abc", { limit: "abc" }],
    ["limit=1.5", { limit: "1.5" }],
    ["limit=-1", { limit: "-1" }],
    ["keyword 121 字", { keyword: "长".repeat(121) }],
    ["remoteKey 501 字", { remoteKey: "r".repeat(501) }],
  ];
  for (const [label, query] of invalid) {
    it(`${label} -> 400 invalid_payload`, async () => {
      const res = await tasksOf(ownerNode.bridge.token, query);
      assert.equal(res.status, 400, res.text);
      assert.equal(res.body.code, "invalid_payload");
    });
  }

  it("scope=bound、limit=1、limit=100 合法；全部参数留白与完全无参数返回同一 body", async () => {
    const validQueries: Query[] = [{ scope: "bound" }, { limit: "1" }, { limit: "100" }];
    for (const query of validQueries) {
      const res = await tasksOf(ownerNode.bridge.token, query);
      assert.equal(res.status, 200, res.text);
    }
    const blank = {
      orcaProjectId: " ",
      orcaRepoId: "\t",
      remoteKey: " ",
      status: " ",
      scope: " ",
      keyword: " ",
      limit: " ",
    };
    const [noParams, blankParams] = [await tasksOf(ownerNode.bridge.token), await tasksOf(ownerNode.bridge.token, blank)];
    assert.equal(blankParams.status, 200, blankParams.text);
    assert.deepEqual(blankParams.body, noParams.body);
  });
});

describe("bridge/tasks 返回契约", () => {
  it("所有者无参数：顶层键、nbase 项目 DTO、首个 oa 任务 12 个字段与默认值完整", async () => {
    const res = await tasksOf(ownerNode.bridge.token);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.body), ["projects", "tasks"]);
    const nbaseRow = projectsOf(res.body).find((p) => p.id === nbase.id);
    assert.deepEqual(nbaseRow, {
      id: nbase.id,
      code: nbase.code,
      name: nbase.name,
      href: `/pms/projects/${nbase.id}`,
      orcaRepoIds: [OWNER_NBASE],
      orcaProjectIds: [NBASE_NATIVE],
    });
    const first = taskRowsOf(res.body).find((t) => t.id === firstTaskId);
    assert.ok(first);
    assert.deepEqual(first, {
      id: firstTaskId,
      code: `${oa.code}-1`,
      title: FIRST_TITLE,
      status: "TODO",
      priority: "HIGH",
      assigneeName: owner.name,
      aiAssisted: false,
      projectId: oa.id,
      projectCode: oa.code,
      projectName: oa.name,
      dueDate: "2026-12-30",
      href: `/pms/projects/${oa.id}?task=${firstTaskId}`,
    });
    const plain = taskRowsOf(res.body).find((t) => t.title === PLAIN_TITLE);
    assert.ok(plain);
    assert.equal(plain.assigneeName, null);
    assert.equal(plain.dueDate, null);
    assert.equal(plain.priority, "MEDIUM");

    const direct = await GET(new NextRequest(`http://127.0.0.1/api/orca/bridge/tasks?orcaRepoId=${OWNER_OA}`, {
      headers: { Authorization: `Bearer ${ownerNode.bridge.token}` },
    }));
    assert.equal(direct.headers.get("Cache-Control"), "no-store");
  });
});

describe("bridge/tasks 可见范围", () => {
  it("所有者无参数：只看得到 oa 与 nbase；未绑定、他人私有与独立任务零泄露", async () => {
    const res = await tasksOf(ownerNode.bridge.token);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(projectIds(res), [oa.id, nbase.id].sort());
    const oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    assert.ok(oaRow);
    assert.deepEqual(new Set(oaRow.orcaRepoIds), new Set([OWNER_OA, TEAMMATE_OA]));
    for (const marker of [unbound.id, hidden.id, unbound.code, hidden.code, UNBOUND_TITLE, HIDDEN_TITLE, STANDALONE_TITLE]) {
      assert.ok(!res.text.includes(marker), `不应出现 ${marker}`);
    }
  });

  it("外部成员：200 但 projects/tasks 全空", async () => {
    assertEmpty(await tasksOf(outsiderNode.bridge.token));
  });

  it("PMS 应用停用或接入人缺少 pms:view：所有者也只得到空 body", async () => {
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: false } });
    try {
      assertEmpty(await tasksOf(ownerNode.bridge.token));
    } finally {
      await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
    }
    await withRolePermissions(owner, ["pms:view"], async () => {
      assertEmpty(await tasksOf(ownerNode.bridge.token));
    });
  });

  it("缺少 orca:view：无自有检出的成员为空；检出所有者仍看得到绑定在自己检出上的项目", async () => {
    await withRolePermissions(member, ["orca:view", "orca:dispatch", "orca:admin"], async () => {
      assertEmpty(await tasksOf(memberNode.bridge.token));
    });
    await withRolePermissions(owner, ["orca:view", "orca:dispatch", "orca:admin"], async () => {
      const res = await tasksOf(ownerNode.bridge.token);
      assert.deepEqual(projectIds(res), [oa.id, nbase.id].sort());
      const oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
      assert.ok(oaRow);
      assert.deepEqual(oaRow.orcaRepoIds, [OWNER_OA]);
    });
  });

  it("超管能看到 oa、nbase 与 hidden，但成员投影绝不带内网 IP", async () => {
    const res = await tasksOf(superAdminNode.bridge.token);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(projectIds(res), [oa.id, nbase.id, hidden.id].sort());
    assert.ok(!res.text.includes("192.168.124.220"));
  });
});

describe("bridge/tasks 负责人脱敏", () => {
  it("普通成员看到引入人投影与 aiAssisted；所有者看到 Bot 本身", async () => {
    const memberRes = await tasksOf(memberNode.bridge.token, { orcaRepoId: OWNER_OA });
    const memberBotTask = taskRowsOf(memberRes.body).find((t) => t.title === BOT_TASK_TITLE);
    assert.ok(memberBotTask);
    assert.equal(memberBotTask.assigneeName, introducer.name);
    assert.equal(memberBotTask.aiAssisted, true);
    assertNoLeak(memberRes.text, botMarkers(bot), "普通成员响应");

    const ownerRes = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_OA });
    const ownerBotTask = taskRowsOf(ownerRes.body).find((t) => t.title === BOT_TASK_TITLE);
    assert.ok(ownerBotTask);
    assert.ok(ownerBotTask.assigneeName?.includes(bot.name), ownerBotTask.assigneeName ?? "null");
    assert.equal(ownerBotTask.aiAssisted, false);
  });
});

describe("bridge/tasks 过滤", () => {
  it("orcaRepoId：native id 与绑定 repoId 都只命中 oa；未知 id 为空", async () => {
    assertOnlyProject(await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_OA }), oa);
    assertOnlyProject(await tasksOf(ownerNode.bridge.token, { orcaRepoId: oaBinding.repoId }), oa);
    assertEmpty(await tasksOf(ownerNode.bridge.token, { orcaRepoId: "unknown-repo" }));
  });

  it("orcaProjectId：native id、逻辑项目 id 与所有者查询内网 native id；未知 id 为空", async () => {
    assertOnlyProject(await tasksOf(ownerNode.bridge.token, { orcaProjectId: "github:mimoxh/oa" }), oa);
    assert.ok(oaBinding.orcaProjectRefId);
    assertOnlyProject(await tasksOf(ownerNode.bridge.token, { orcaProjectId: oaBinding.orcaProjectRefId }), oa);
    assertOnlyProject(await tasksOf(ownerNode.bridge.token, { orcaProjectId: NBASE_NATIVE }), nbase);
    assertEmpty(await tasksOf(ownerNode.bridge.token, { orcaProjectId: "unknown-project" }));
  });

  const matchingRemoteKeys = [
    "github:mimoxh/oa",
    "github:mimoxh/OA",
    "https://github.com/mimoxh/OA.git",
    "git@github.com:mimoxh/OA.git",
    "ssh://git@github.com/mimoxh/OA.git",
    "http://192.168.124.220:3000/mimox/OA.git",
    INTERNAL_OA_KEY,
  ];
  for (const remoteKey of matchingRemoteKeys) {
    it(`remoteKey ${remoteKey}：所有者只命中 oa`, async () => {
      assertOnlyProject(await tasksOf(ownerNode.bridge.token, { remoteKey }), oa);
    });
  }

  const emptyRemoteKeys = ["github:mimoxh/oa-bridge", "github:mimoxh/o", "mimoxh/oa", "/Users/x/OA", "%"];
  for (const remoteKey of emptyRemoteKeys) {
    it(`remoteKey ${remoteKey}：不命中任何项目`, async () => {
      assertEmpty(await tasksOf(ownerNode.bridge.token, { remoteKey }));
    });
  }

  it("多个条件必须落在同一条绑定上：OWNER_OA + NBase remoteKey 为空", async () => {
    assertEmpty(await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_OA, remoteKey: NBASE_REMOTE }));
  });

  it("status：单状态、逗号多状态与不传分别过滤 nbase 任务", async () => {
    const one = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, status: "TODO" });
    assert.deepEqual(taskRowsOf(one.body).map((t) => t.title), ["导入历史数据"]);
    const two = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, status: "TODO,DONE" });
    assert.deepEqual(new Set(taskRowsOf(two.body).map((t) => t.title)), new Set(["导入历史数据", "清理旧表"]));
    assert.equal(taskRowsOf(two.body).length, 2);
    const all = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE });
    assert.equal(taskRowsOf(all.body).length, 4);
  });

  it("keyword：标题、任务编号精确命中；无命中时 tasks 空但项目仍列出", async () => {
    const byTitle = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, keyword: "同步接口" });
    assert.deepEqual(new Set(taskRowsOf(byTitle.body).map((t) => t.title)), new Set(["拆分同步接口", "复核同步接口"]));
    const code = `${nbase.code}-1`;
    const byCode = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, keyword: code });
    assert.deepEqual(taskRowsOf(byCode.body).map((t) => t.code), [code]);
    const none = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, keyword: "不存在的关键字" });
    assert.deepEqual(taskRowsOf(none.body), []);
    assert.deepEqual(projectIds(none), [nbase.id]);
  });

  it("limit=2：按 updatedAt 倒序返回 nbase 最新两条", async () => {
    const res = await tasksOf(ownerNode.bridge.token, { orcaRepoId: OWNER_NBASE, limit: "2" });
    assert.deepEqual(taskRowsOf(res.body).map((t) => t.title), ["清理旧表", "复核同步接口"]);
  });

  it("limit 边界：默认返回 50 条，limit=100 返回 100 条", async () => {
    const prefix = "桥接限流任务";
    await db.task.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        projectId: nbase.id,
        no: 1001 + i,
        title: `${prefix}-${String(i + 1).padStart(3, "0")}`,
        reporterId: owner.id,
        updatedAt: new Date("2026-11-01T00:00:00.000Z"),
      })),
    });
    try {
      const byKeyword = { orcaRepoId: OWNER_NBASE, keyword: prefix };
      const implicit = await tasksOf(ownerNode.bridge.token, byKeyword);
      assert.equal(implicit.status, 200, implicit.text);
      assert.equal(taskRowsOf(implicit.body).length, 50);
      const hundred = await tasksOf(ownerNode.bridge.token, { ...byKeyword, limit: "100" });
      assert.equal(hundred.status, 200, hundred.text);
      assert.equal(taskRowsOf(hundred.body).length, 100);
      assert.ok(taskRowsOf(hundred.body).every((t) => t.title.startsWith(prefix)));
    } finally {
      await db.task.deleteMany({ where: { projectId: nbase.id, no: { gte: 1001 }, title: { startsWith: prefix } } });
    }
  });
});

describe("bridge/tasks 检出归属", () => {
  it("普通成员按成员规则看到全部有效检出；内网 id 与远端既不返回也不参与匹配", async () => {
    const res = await tasksOf(memberNode.bridge.token);
    const oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    const nbaseRow = projectsOf(res.body).find((p) => p.id === nbase.id);
    assert.ok(oaRow);
    assert.ok(nbaseRow);
    assert.deepEqual(new Set(oaRow.orcaRepoIds), new Set([OWNER_OA, TEAMMATE_OA]));
    assert.deepEqual(oaRow.orcaProjectIds, ["github:mimoxh/oa"]);
    assert.deepEqual(nbaseRow.orcaRepoIds, [OWNER_NBASE]);
    assert.deepEqual(nbaseRow.orcaProjectIds, []);
    assert.ok(!res.text.includes("192.168.124.220"));
    assertEmpty(await tasksOf(memberNode.bridge.token, { remoteKey: NBASE_REMOTE }));
    assertEmpty(await tasksOf(memberNode.bridge.token, { orcaProjectId: NBASE_NATIVE }));
    assertOnlyProject(await tasksOf(memberNode.bridge.token, { remoteKey: "github:mimoxh/oa" }), oa);
  });

  it("同逻辑项目里的队友也看到成员安全检出：OWNER_OA 可匹配，内网远端仍不可匹配", async () => {
    const res = await tasksOf(teammateNode.bridge.token);
    const oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    assert.ok(oaRow);
    assert.deepEqual(new Set(oaRow.orcaRepoIds), new Set([OWNER_OA, TEAMMATE_OA]));
    assertOnlyProject(await tasksOf(teammateNode.bridge.token, { orcaRepoId: OWNER_OA }), oa);
    assertEmpty(await tasksOf(teammateNode.bridge.token, { remoteKey: INTERNAL_OA_KEY }));
  });

  it("逻辑项目行的 primaryRemoteKey 与 remoteKeysJson 独立参与匹配，内网 key 仍受归属限制", async () => {
    const nbaseBinding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: nbase.id }, select: { orcaProjectRefId: true } });
    assert.ok(oaBinding.orcaProjectRefId);
    assert.ok(nbaseBinding.orcaProjectRefId);
    const ids = [oaBinding.orcaProjectRefId, nbaseBinding.orcaProjectRefId];
    const originals = await db.orcaProject.findMany({
      where: { id: { in: ids } },
      select: { id: true, primaryRemoteKey: true, remoteKeysJson: true },
    });
    const originalById = new Map(originals.map((row) => [row.id, row]));
    const mergeKeys = (row: { remoteKeysJson: string }, extras: readonly string[]) => {
      const parsed = JSON.parse(row.remoteKeysJson) as unknown;
      const existing = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      return JSON.stringify([...new Set([...existing, ...extras])]);
    };
    const nbaseRow = originalById.get(nbaseBinding.orcaProjectRefId);
    const oaRow = originalById.get(oaBinding.orcaProjectRefId);
    assert.ok(nbaseRow);
    assert.ok(oaRow);
    await db.orcaProject.update({
      where: { id: nbaseRow.id },
      data: {
        primaryRemoteKey: "github:primary/nbase",
        remoteKeysJson: mergeKeys(nbaseRow, ["git:10.0.0.9/mirror/nbase", "github:mirror/nbase"]),
      },
    });
    await db.orcaProject.update({
      where: { id: oaRow.id },
      data: { remoteKeysJson: mergeKeys(oaRow, ["git:10.0.0.9/mirror/oa", "github:mirror/oa"]) },
    });
    try {
      for (const remoteKey of ["github:primary/nbase", "git:10.0.0.9/mirror/nbase", "github:mirror/nbase"]) {
        assertOnlyProject(await tasksOf(ownerNode.bridge.token, { remoteKey }), nbase);
      }
      assertOnlyProject(await tasksOf(ownerNode.bridge.token, { remoteKey: "github:mirror/oa" }), oa);
      assertEmpty(await tasksOf(ownerNode.bridge.token, { remoteKey: "git:10.0.0.9/mirror/oa" }));
      assertOnlyProject(await tasksOf(memberNode.bridge.token, { remoteKey: "github:primary/nbase" }), nbase);
      assertOnlyProject(await tasksOf(memberNode.bridge.token, { remoteKey: "github:mirror/nbase" }), nbase);
      assertEmpty(await tasksOf(memberNode.bridge.token, { remoteKey: "git:10.0.0.9/mirror/nbase" }));

      const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: OWNER_NBASE }, select: { id: true, removedAt: true } });
      await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: new Date("2026-12-05T00:00:00.000Z") } });
      try {
        assertEmpty(await tasksOf(ownerNode.bridge.token, { remoteKey: "git:10.0.0.9/mirror/nbase" }));
        assertEmpty(await tasksOf(memberNode.bridge.token, { remoteKey: "git:10.0.0.9/mirror/nbase" }));
      } finally {
        await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: setup.removedAt } });
      }
    } finally {
      for (const row of originals) {
        await db.orcaProject.update({ where: { id: row.id }, data: { primaryRemoteKey: row.primaryRemoteKey, remoteKeysJson: row.remoteKeysJson } });
      }
    }
  });

  it("纯 v2 绑定（没有 OrcaHostSetup）：按 OrcaRepo 自身作为一份检出列出并可过滤", async () => {
    const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: ownerNode.installationId }, select: { id: true } });
    const host = await db.orcaHost.create({
      data: { hostKey: `pure-v2-host-${node.id}`, nodeId: node.id, orcaHostId: `pure-v2-host-${node.id}`, name: "纯 v2 宿主机" },
    });
    const repo = await db.orcaRepo.create({
      data: { repoKey: `pure-v2-repo-${node.id}`, hostId: host.id, orcaRepoId: V2_REPO, orcaProjectId: V2_PROJECT, displayName: "纯 v2 OA" },
    });
    const legacyProject = await seedProject(owner, []);
    await db.projectOrcaBinding.create({ data: { projectId: legacyProject.id, repoId: repo.id, orcaProjectRefId: null, isPrimary: true } });
    const res = await tasksOf(ownerNode.bridge.token, { orcaRepoId: V2_REPO });
    assert.equal(res.status, 200, res.text);
    const row = projectsOf(res.body).find((p) => p.id === legacyProject.id);
    assert.ok(row);
    assert.deepEqual(row.orcaRepoIds, [V2_REPO]);
    assert.deepEqual(row.orcaProjectIds, [V2_PROJECT]);
  });

  it("软移除与实例墓碑都会让队友检出退出成员投影", async () => {
    const originalPayload = structuredClone(teammateNode.payload);
    const emptyPayload = structuredClone(teammateNode.payload);
    emptyPayload.setups = [];
    emptyPayload.worktrees = [];
    const removed = await teammateNode.bridge.sync(emptyPayload);
    assert.equal(removed.status, 200, removed.text);
    let res = await tasksOf(memberNode.bridge.token);
    let oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    assert.ok(oaRow);
    assert.ok(!oaRow.orcaRepoIds.includes(TEAMMATE_OA));

    const restored = await teammateNode.bridge.sync(originalPayload);
    assert.equal(restored.status, 200, restored.text);
    res = await tasksOf(memberNode.bridge.token);
    oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    assert.ok(oaRow);
    assert.ok(oaRow.orcaRepoIds.includes(TEAMMATE_OA), "恢复同步后队友检出应先重新列出，后续断言才不是空转");
    await db.orcaInstance.update({
      where: { installationId: teammateNode.installationId },
      data: { nodeId: null, legacyHostId: null, authority: "removed" },
    });
    res = await tasksOf(memberNode.bridge.token);
    oaRow = projectsOf(res.body).find((p) => p.id === oa.id);
    assert.ok(oaRow);
    assert.ok(!oaRow.orcaRepoIds.includes(TEAMMATE_OA), "实例墓碑后即使 setup.removedAt 为空也不得列出");
  });
});
