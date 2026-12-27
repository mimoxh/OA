// Orca Bridge 任务读写与事项同步验收（Phase A，红测）：只经 HTTP 路由、页面加载器与 Server Action 观察行为；
// db 仅用于种子、审计留痕与任务计数。新路由在运行期动态加载，缺失时让每个用例各自变红而不是整文件失载。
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
  taskDetailOf,
  updateTaskAs,
  actorOf,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { nextClockTick } from "../wait";
import { GET as bridgeTasksGET } from "@/app/api/orca/bridge/tasks/route";
import { buildBridgeTaskContext } from "@/lib/orca/task-loop";
import { resolveRowSource, type BaseContext } from "@/lib/base/server/source";
import type { EntityRowSource } from "@/lib/base/server/sources/entity";

const DETAIL_TITLE = "桥接详情任务";
const DETAIL_DESCRIPTION = "第一行描述\n第二行描述";
const BOT_TASK_TITLE = "桥接详情-Bot执行";
const STANDALONE_TITLE = "桥接详情-独立任务";
const STRANGER_TITLE = "桥接详情-陌生人任务";
const PUBLIC_BASE = "http://127.0.0.1:3000";
const SECRET_TOKEN = `ghp_${"a1B2c3D4".repeat(4)}e5F6`;
const HOST_PATH = "/Users/x/secret";

type Json = Record<string, unknown>;
type RouteParams = Record<string, string>;
type RouteHandler = { bivarianceHack(req: NextRequest, ctx: { params: Promise<RouteParams> }): Promise<Response> }["bivarianceHack"];
type RouteResult<T> = { status: number; body: T; text: string };
type RawRouteResult<T> = RouteResult<T> & { headers: Headers };

type CommentDTO = { id: string; authorName: string; aiAssisted: boolean; content: string; createdAt: string };
type TaskDetailDTO = {
  id: string;
  code: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeName: string | null;
  aiAssisted: boolean;
  reporterName: string;
  projectId: string | null;
  projectCode: string | null;
  projectName: string | null;
  startDate: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  attachmentCount: number;
  commentCount: number;
  comments: CommentDTO[];
  source: "Orca" | null;
  externalRef: string | null;
  canEdit: boolean;
  href: string;
  url: string;
};
type DetailBody = { task?: TaskDetailDTO; error?: string; code?: string };
type CreateBody = { task?: TaskDetailDTO; created?: boolean; error?: string; code?: string };
type StatusBody = { task?: TaskDetailDTO; changed?: boolean; error?: string; code?: string };
type CommentBody = { comment?: { id: string; authorName: string; content: string; createdAt: string; source: string }; error?: string; code?: string };
type SyncTaskDTO = { id: string; code: string; title: string; status: string; orcaStatus: string; updatedAt: string; projectId: string | null; href: string; source: "Orca" };
type SyncResultDTO = { externalRef: string; result: string; reason?: string; code?: string; error?: string; task?: SyncTaskDTO };
type SyncBody = { ok?: boolean; results?: SyncResultDTO[]; error?: string; code?: string };
type ListBody = { projects?: unknown[]; tasks?: { id: string; title: string; status: string }[]; error?: string; code?: string };

type EndpointKind = "create" | "detail" | "status" | "comments" | "sync";

let rt: RealtimeCapture;
let owner: V5User;
let member: V5User;
let viewer: V5User;
let outsider: V5User;
let introducer: V5User;
let otherUser: V5User;
let stranger: V5User;
let ownerNode: OwnerNode;
let memberNode: OwnerNode;
let viewerNode: OwnerNode;
let outsiderNode: OwnerNode;
let otherNode: OwnerNode;
let bot: OwnerBot;
let project: SeededProject;
let viewerProject: SeededProject;
let otherProject: SeededProject;
let hiddenProject: SeededProject;
let detailTaskId = "";
const detailCommentIds: string[] = [];
let hiddenBotTaskId = "";
let standaloneTaskId = "";
let strangerTaskId = "";
let refSeq = 0;

function bearer(token: string): string {
  return `Bearer ${token}`;
}

function nextRef(label: string): string {
  refSeq += 1;
  return `ref-${label}-${refSeq}`;
}

function endpointPath(kind: EndpointKind): string {
  const join = (parts: readonly string[]) => parts.join("/");
  switch (kind) {
    case "create":
      return join(["../../src/app/api/orca/bridge/tasks", "route"]);
    case "detail":
      return join(["../../src/app/api/orca/bridge/tasks/[taskId]", "route"]);
    case "status":
      return join(["../../src/app/api/orca/bridge/tasks/[taskId]/status", "route"]);
    case "comments":
      return join(["../../src/app/api/orca/bridge/tasks/[taskId]/comments", "route"]);
    case "sync":
      return join(["../../src/app/api/orca/bridge/items", "sync", "route"]);
  }
}

async function endpointHandler(kind: EndpointKind, method: "GET" | "POST" | "PATCH"): Promise<RouteHandler> {
  const mod = (await import(endpointPath(kind))) as Record<string, unknown>;
  const handler = mod[method];
  assert.equal(typeof handler, "function", `${kind} 路由应导出 ${method}`);
  return handler as RouteHandler;
}

async function callEndpoint<T extends Json>(
  kind: EndpointKind,
  method: "GET" | "POST" | "PATCH",
  token: string | null,
  opts: { taskId?: string; body?: unknown; url?: string } = {},
): Promise<RouteResult<T>> {
  const handler = await endpointHandler(kind, method);
  const taskPath = opts.taskId ? `/${opts.taskId}` : "";
  const suffix = kind === "status" ? "/status" : kind === "comments" ? "/comments" : "";
  const url = opts.url ?? (kind === "sync" ? "/api/orca/bridge/items/sync" : `/api/orca/bridge/tasks${taskPath}${suffix}`);
  return callRoute<T>(null, handler, {
    url,
    method,
    params: opts.taskId ? { taskId: opts.taskId } : {},
    ...(opts.body === undefined ? {} : { body: opts.body }),
    headers: token ? { Authorization: bearer(token) } : {},
  });
}

async function callEndpointRaw<T extends Json>(
  kind: EndpointKind,
  method: "POST" | "PATCH",
  token: string,
  rawBody: string,
  opts: { taskId?: string; bytes?: number } = {},
): Promise<RawRouteResult<T>> {
  const handler = await endpointHandler(kind, method);
  const path = kind === "sync" ? "/api/orca/bridge/items/sync" : `/api/orca/bridge/tasks${opts.taskId ? `/${opts.taskId}` : ""}${kind === "status" ? "/status" : kind === "comments" ? "/comments" : ""}`;
  const req = new NextRequest(new URL(path, "http://127.0.0.1"), {
    method,
    headers: { Authorization: bearer(token), "Content-Type": "application/json" },
    body: rawBody,
  });
  const params: RouteParams = opts.taskId ? { taskId: opts.taskId } : {};
  const res = await handler(req, { params: Promise.resolve(params) });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body: body as T, text, headers: res.headers };
}

async function rawTasks(authorization: string | null, query: Record<string, string> = {}) {
  return callRoute<ListBody>(null, bridgeTasksGET, {
    url: `/api/orca/bridge/tasks?${new URLSearchParams(query)}`,
    headers: authorization ? { Authorization: authorization } : {},
  });
}

function taskList(token: string, query: Record<string, string> = {}) {
  return rawTasks(bearer(token), query);
}

function rowsOf(body: ListBody): { id: string; title: string; status: string }[] {
  assert.ok(Array.isArray(body.tasks), `应返回 tasks：${JSON.stringify(body)}`);
  return body.tasks;
}

async function deniedAuditCount(userId: string): Promise<number> {
  return db.auditLog.count({ where: { entityType: "task", action: "denied", userId } });
}

async function taskCountWhereTitle(title: string): Promise<number> {
  return db.task.count({ where: { title } });
}

function assertError(res: { status: number; body: { code?: string }; text: string }, status: number, code: string): void {
  assert.equal(res.status, status, res.text);
  assert.equal(res.body.code, code, res.text);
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

function validCreateBody(projectId: string, title = "桥接新建任务") {
  return { projectId, title };
}

function validSyncItem(projectId: string, label: string, extra: Record<string, unknown> = {}) {
  return { externalRef: nextRef(label), title: `同步事项-${label}`, status: "Planned", updatedAt: "2026-12-10T10:00:00.000Z", projectId, ...extra };
}

async function callCreate(token: string, body: unknown) {
  return callEndpoint<CreateBody>("create", "POST", token, { body });
}

async function callDetail(token: string, taskId: string) {
  return callEndpoint<DetailBody>("detail", "GET", token, { taskId });
}

async function bridgeTask(token: string, taskId: string): Promise<TaskDetailDTO> {
  const res = await callDetail(token, taskId);
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body.task, res.text);
  return res.body.task;
}

async function callDetailRaw(token: string, taskId: string): Promise<RawRouteResult<DetailBody>> {
  const handler = await endpointHandler("detail", "GET");
  const req = new NextRequest(new URL(`/api/orca/bridge/tasks/${taskId}`, "http://127.0.0.1"), {
    method: "GET",
    headers: { Authorization: bearer(token) },
  });
  const res = await handler(req, { params: Promise.resolve({ taskId }) });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body: body as DetailBody, text, headers: res.headers };
}

async function callStatus(token: string, taskId: string, body: unknown) {
  return callEndpoint<StatusBody>("status", "PATCH", token, { taskId, body });
}

async function callComment(token: string, taskId: string, body: unknown) {
  return callEndpoint<CommentBody>("comments", "POST", token, { taskId, body });
}

async function callSync(token: string, body: unknown) {
  return callEndpoint<SyncBody>("sync", "POST", token, { body });
}

async function syncOne(token: string, item: Record<string, unknown>): Promise<SyncResultDTO> {
  const res = await callSync(token, { items: [item] });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.results?.length, 1);
  return res.body.results[0];
}

async function seedLinkedItem(token: string, projectId: string, label: string, itemExtra: Record<string, unknown> = {}) {
  const item = validSyncItem(projectId, label, itemExtra);
  const first = await syncOne(token, item);
  assert.equal(first.result, "created", JSON.stringify(first));
  assert.ok(first.task);
  return { item, first, taskId: first.task.id };
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("桥所有者");
  member = await createUser("桥成员");
  viewer = await createUser("桥查看者");
  outsider = await createUser("桥外人");
  introducer = await createUser("桥引入人");
  otherUser = await createUser("桥另一用户");
  stranger = await createUser("桥陌生人");

  ownerNode = await registerOwnerNode(owner);
  memberNode = await registerOwnerNode(member);
  viewerNode = await registerOwnerNode(viewer);
  outsiderNode = await registerOwnerNode(outsider);
  otherNode = await registerOwnerNode(otherUser);
  bot = ownerNode.bots.mimo;

  project = await seedProject(owner, [
    { user: member, role: "member" },
    { user: viewer, role: "member" },
    { user: introducer, role: "owner" },
  ]);
  await db.projectMember.update({ where: { projectId_userId: { projectId: project.id, userId: viewer.id } }, data: { role: "viewer" } });
  viewerProject = await seedProject(owner, [{ user: member, role: "member" }]);
  await db.projectMember.update({ where: { projectId_userId: { projectId: viewerProject.id, userId: member.id } }, data: { role: "viewer" } });
  otherProject = await seedProject(otherUser, []);
  hiddenProject = await seedProject(stranger, []);

  const detail = await mustCreateTask(owner, project.id, {
    title: DETAIL_TITLE,
    description: DETAIL_DESCRIPTION,
    status: "TODO",
    priority: "HIGH",
    assigneeId: owner.id,
    startDate: "2026-01-02",
    dueDate: "2026-01-09",
  });
  detailTaskId = detail.id;
  await db.task.update({
    where: { id: detailTaskId },
    data: { createdAt: new Date("2026-01-01T08:00:00.000Z"), updatedAt: new Date("2026-01-10T08:00:00.000Z") },
  });
  for (const [index, scope] of ["ATTACHMENT", "ATTACHMENT", "INLINE"].entries()) {
    await db.taskAttachment.create({
      data: {
        taskId: detailTaskId,
        kind: "UPLOAD",
        scope,
        fileName: `detail-${index + 1}.txt`,
        storagePath: `task-files/00000000-0000-4000-8000-00000000000${index + 1}`,
        createdById: owner.id,
      },
    });
  }
  for (let i = 1; i <= 7; i += 1) {
    const row = await db.comment.create({
      data: {
        targetType: "task",
        targetId: detailTaskId,
        authorId: i % 2 ? owner.id : member.id,
        content: i === 7 ? `第七条${"长".repeat(600)}` : `第${i}条评论`,
        createdAt: new Date(Date.UTC(2026, 0, 3, i)),
      },
    });
    detailCommentIds.push(row.id);
  }

  await grantAs(owner, bot.id, introducer, "USE");
  mustSucceed(await addBotMember(introducer, project.id, bot.id), "引入人把 Bot 拉进项目");
  const botTask = await mustCreateTask(introducer, project.id, { title: BOT_TASK_TITLE, assigneeId: bot.virtualUserId });
  hiddenBotTaskId = botTask.id;
  await db.comment.create({
    data: {
      targetType: "task",
      targetId: hiddenBotTaskId,
      authorId: bot.virtualUserId,
      content: `我是${bot.name}，这里有一句内部备注`,
      createdAt: new Date("2026-01-04T00:00:00.000Z"),
    },
  });

  const standalone = await createTaskAs(owner, null, { title: STANDALONE_TITLE });
  assert.ok(standalone.ok, standalone.ok ? "" : standalone.error);
  standaloneTaskId = standalone.data.id;
  const hidden = await createTaskAs(stranger, null, { title: STRANGER_TITLE });
  assert.ok(hidden.ok, hidden.ok ? "" : hidden.error);
  strangerTaskId = hidden.data.id;
});

after(async () => {
  await rt.close();
});

describe("bridge/tasks OPEN 状态过滤", () => {
  const KEYWORD = "桥接状态集合";
  const titlesFor = async (status: string) => {
    const res = await taskList(ownerNode.bridge.token, { keyword: KEYWORD, status });
    assert.equal(res.status, 200, res.text);
    return rowsOf(res.body).map((t) => t.title).sort();
  };

  it("status=OPEN 只含 TODO / IN_PROGRESS / REVIEW；可与 DONE 组合；与 TODO 重叠不重复", async () => {
    // 列表只列绑定了 Orca 的项目
    const bound = await seedProject(owner, []);
    await seedProjectBinding(bound, ownerNode);
    for (const status of ["TODO", "IN_PROGRESS", "REVIEW", "DONE"] as const) {
      await mustCreateTask(owner, bound.id, { title: `${KEYWORD}-${status}`, status });
    }
    const open = [`${KEYWORD}-IN_PROGRESS`, `${KEYWORD}-REVIEW`, `${KEYWORD}-TODO`];
    assert.deepEqual(await titlesFor("OPEN"), open);
    assert.deepEqual(await titlesFor("TODO,OPEN"), open);
    assert.deepEqual(await titlesFor("OPEN,DONE"), [`${KEYWORD}-DONE`, ...open]);
  });

  it("小写 open 仍是 400 invalid_payload", async () => {
    const res = await taskList(ownerNode.bridge.token, { status: "open" });
    assertError(res, 400, "invalid_payload");
  });
});

describe("五个新端点共享鉴权", () => {
  const endpoints = (): { kind: EndpointKind; method: "GET" | "POST" | "PATCH"; body?: unknown }[] => [
    { kind: "create", method: "POST", body: validCreateBody(project.id, "鉴权新建") },
    { kind: "detail", method: "GET" },
    { kind: "status", method: "PATCH", body: { status: "DONE" } },
    { kind: "comments", method: "POST", body: { content: "鉴权评论" } },
    { kind: "sync", method: "POST", body: { items: [validSyncItem(project.id, "auth")] } },
  ];

  it("无 Token / 错误 Token 一律 401，且优先于请求体校验", async () => {
    for (const ep of endpoints()) {
      for (const token of [null, "wrong-token"]) {
        const res = await callEndpoint(ep.kind, ep.method, token, { taskId: detailTaskId, body: ep.body });
        assert.equal(res.status, 401, `${ep.kind}/${token ?? "none"}: ${res.text}`);
      }
      const badBody = ep.kind === "sync" ? { items: [] } : { unknown: true };
      const authFirst = await callEndpoint(ep.kind, ep.method, "wrong-token", {
        taskId: ep.kind === "detail" ? "bad task id" : detailTaskId,
        ...(ep.kind === "detail" ? {} : { body: badBody }),
      });
      assert.equal(authFirst.status, 401, `${ep.kind} 鉴权应先于参数/请求体: ${authFirst.text}`);
    }
  });

  it("插件停用 403 plugin_disabled；节点停用 401；接入人停用或为空 403", async () => {
    for (const ep of endpoints()) {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
      try {
        const off = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assertError(off as { status: number; body: { code?: string }; text: string }, 403, "plugin_disabled");
      } finally {
        await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
      }
    }

    const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: ownerNode.installationId }, select: { id: true, createdById: true } });
    await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } });
    try {
      for (const ep of endpoints()) {
        const res = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assert.equal(res.status, 401, `${ep.kind}: ${res.text}`);
      }
    } finally {
      await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: true } });
    }

    await db.user.update({ where: { id: owner.id }, data: { active: false } });
    try {
      for (const ep of endpoints()) {
        const res = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assertError(res as { status: number; body: { code?: string }; text: string }, 403, "forbidden");
      }
    } finally {
      await db.user.update({ where: { id: owner.id }, data: { active: true } });
    }
    await db.orcaBridgeNode.update({ where: { id: node.id }, data: { createdById: null } });
    try {
      for (const ep of endpoints()) {
        const res = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assertError(res as { status: number; body: { code?: string }; text: string }, 403, "forbidden");
      }
    } finally {
      await db.orcaBridgeNode.update({ where: { id: node.id }, data: { createdById: node.createdById } });
    }
  });

  it("PMS 停用或缺少 pms:view：五个新端点 403 forbidden", async () => {
    for (const ep of endpoints()) {
      await db.appSetting.update({ where: { key: "pms" }, data: { enabled: false } });
      try {
        const res = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assertError(res as { status: number; body: { code?: string }; text: string }, 403, "forbidden");
      } finally {
        await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
      }
      await withRolePermissions(owner, ["pms:view"], async () => {
        const res = await callEndpoint(ep.kind, ep.method, ownerNode.bridge.token, { taskId: detailTaskId, body: ep.body });
        assertError(res as { status: number; body: { code?: string }; text: string }, 403, "forbidden");
      });
    }
  });

  it("四个写端点请求体超过 1 MiB：413 payload_too_large", async () => {
    const pad = "x".repeat(1024 * 1024);
    const cases: [EndpointKind, "POST" | "PATCH", string][] = [
      ["create", "POST", JSON.stringify({ projectId: project.id, title: "过大", pad })],
      ["status", "PATCH", JSON.stringify({ status: "DONE", pad })],
      ["comments", "POST", JSON.stringify({ content: "评论", pad })],
      ["sync", "POST", JSON.stringify({ items: [validSyncItem(project.id, "too-large")], pad })],
    ];
    for (const [kind, method, raw] of cases) {
      const res = await callEndpointRaw(kind, method, ownerNode.bridge.token, raw, { taskId: detailTaskId });
      assertError(res, 413, "payload_too_large");
    }
  });

  it("五个新端点的成功响应均为 Cache-Control: no-store", async () => {
    const created = await callEndpointRaw<CreateBody>("create", "POST", ownerNode.bridge.token, JSON.stringify(validCreateBody(project.id, "桥接缓存新建")));
    assert.equal(created.status, 201, created.text);
    assert.equal(created.headers.get("Cache-Control"), "no-store");

    const detail = await callDetailRaw(ownerNode.bridge.token, detailTaskId);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.headers.get("Cache-Control"), "no-store");

    const statusTask = await mustCreateTask(owner, project.id, { title: "桥接缓存状态" });
    const status = await callEndpointRaw<StatusBody>("status", "PATCH", ownerNode.bridge.token, JSON.stringify({ status: "IN_PROGRESS" }), { taskId: statusTask.id });
    assert.equal(status.status, 200, status.text);
    assert.equal(status.headers.get("Cache-Control"), "no-store");

    const commentTask = await mustCreateTask(owner, project.id, { title: "桥接缓存评论" });
    const comment = await callEndpointRaw<CommentBody>("comments", "POST", ownerNode.bridge.token, JSON.stringify({ content: "缓存响应评论" }), { taskId: commentTask.id });
    assert.equal(comment.status, 201, comment.text);
    assert.equal(comment.headers.get("Cache-Control"), "no-store");

    const sync = await callEndpointRaw<SyncBody>("sync", "POST", ownerNode.bridge.token, JSON.stringify({ items: [validSyncItem(project.id, "cache", { status: "Blocked" })] }));
    assert.equal(sync.status, 200, sync.text);
    assert.equal(sync.headers.get("Cache-Control"), "no-store");
  });
});

describe("GET bridge/tasks/[taskId] 任务详情", () => {
  it("普通项目任务返回完整 DTO（键值、计数、最新五条正序、链接）", async () => {
    const res = await callDetail(ownerNode.bridge.token, detailTaskId);
    assert.equal(res.status, 200, res.text);
    const href = `/pms/projects/${project.id}?task=${detailTaskId}`;
    assert.deepEqual(res.body.task, {
      id: detailTaskId,
      code: `${project.code}-1`,
      title: DETAIL_TITLE,
      description: DETAIL_DESCRIPTION,
      status: "TODO",
      priority: "HIGH",
      assigneeName: owner.name,
      aiAssisted: false,
      reporterName: owner.name,
      projectId: project.id,
      projectCode: project.code,
      projectName: project.name,
      startDate: "2026-01-02",
      dueDate: "2026-01-09",
      createdAt: "2026-01-01T08:00:00.000Z",
      updatedAt: "2026-01-10T08:00:00.000Z",
      completedAt: null,
      attachmentCount: 2,
      commentCount: 7,
      comments: [
        { id: detailCommentIds[2], authorName: owner.name, aiAssisted: false, content: "第3条评论", createdAt: "2026-01-03T03:00:00.000Z" },
        { id: detailCommentIds[3], authorName: member.name, aiAssisted: false, content: "第4条评论", createdAt: "2026-01-03T04:00:00.000Z" },
        { id: detailCommentIds[4], authorName: owner.name, aiAssisted: false, content: "第5条评论", createdAt: "2026-01-03T05:00:00.000Z" },
        { id: detailCommentIds[5], authorName: member.name, aiAssisted: false, content: "第6条评论", createdAt: "2026-01-03T06:00:00.000Z" },
        { id: detailCommentIds[6], authorName: owner.name, aiAssisted: false, content: `第七条${"长".repeat(497)}`, createdAt: "2026-01-03T07:00:00.000Z" },
      ],
      source: null,
      externalRef: null,
      canEdit: true,
      href,
      url: `${PUBLIC_BASE}${href}`,
    });
  });

  it("自己的独立任务可见：项目字段为空，href 指向独立任务页", async () => {
    const res = await callDetail(ownerNode.bridge.token, standaloneTaskId);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.task?.title, STANDALONE_TITLE);
    assert.equal(res.body.task?.projectId, null);
    assert.equal(res.body.task?.projectCode, null);
    assert.equal(res.body.task?.projectName, null);
    assert.equal(res.body.task?.href, `/pms/tasks/${standaloneTaskId}`);
  });

  it("陌生人任务与不存在的 id 返回逐字节相同的 404 body", async () => {
    const missing = await callDetail(ownerNode.bridge.token, "missing-task-id");
    const invisible = await callDetail(ownerNode.bridge.token, strangerTaskId);
    assert.equal(missing.status, 404, missing.text);
    assert.equal(invisible.status, 404, invisible.text);
    assert.equal(invisible.text, missing.text);
    assert.equal(missing.body.code, "not_found");
    assert.equal(await deniedAuditCount(owner.id), 0, "读 detail 不写 denied 审计");
  });

  it("viewer 能看但 canEdit=false；member 可编辑", async () => {
    const asViewer = await callDetail(viewerNode.bridge.token, detailTaskId);
    assert.equal(asViewer.status, 200, asViewer.text);
    assert.equal(asViewer.body.task?.canEdit, false);
    const asMember = await callDetail(memberNode.bridge.token, detailTaskId);
    assert.equal(asMember.status, 200, asMember.text);
    assert.equal(asMember.body.task?.canEdit, true);
  });

  it("隐藏 Bot 负责人与评论作者投影为引入人；成员零泄露，所有者看到 Bot", async () => {
    const asMember = await callDetail(memberNode.bridge.token, hiddenBotTaskId);
    assert.equal(asMember.status, 200, asMember.text);
    assert.equal(asMember.body.task?.assigneeName, introducer.name);
    assert.equal(asMember.body.task?.aiAssisted, true);
    assert.equal(asMember.body.task?.comments[0]?.authorName, introducer.name);
    assert.equal(asMember.body.task?.comments[0]?.aiAssisted, true);
    assert.ok(asMember.body.task?.comments[0]?.content.includes("Orca Bot"));
    assertNoLeak(asMember.text, botMarkers(bot), "成员任务详情");

    const asOwner = await callDetail(ownerNode.bridge.token, hiddenBotTaskId);
    assert.equal(asOwner.status, 200, asOwner.text);
    assert.ok(asOwner.body.task?.assigneeName?.includes(bot.name), asOwner.text);
    assert.equal(asOwner.body.task?.aiAssisted, false);
  });

  it("已链接任务：创建者看到 externalRef，其他成员只看到 source=Orca", async () => {
    const ref = nextRef("detail-privacy");
    const created = await syncOne(ownerNode.bridge.token, validSyncItem(project.id, "detail-privacy", { externalRef: ref }));
    assert.ok(created.task);
    const own = await callDetail(ownerNode.bridge.token, created.task.id);
    assert.equal(own.status, 200, own.text);
    assert.equal(own.body.task?.source, "Orca");
    assert.equal(own.body.task?.externalRef, ref);
    const other = await callDetail(memberNode.bridge.token, created.task.id);
    assert.equal(other.status, 200, other.text);
    assert.equal(other.body.task?.source, "Orca");
    assert.equal(other.body.task?.externalRef, null);
    assert.ok(!other.text.includes(ref), "其他成员响应不应携带 externalRef");
  });
});

describe("PATCH bridge/tasks/[taskId]/status", () => {
  it("四个状态都能迁移；DONE 写 completedAt，回退清空；审计进入任务动态", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接状态迁移" });
    for (const [status, fromLabel, toLabel] of [
      ["IN_PROGRESS", "待办", "进行中"],
      ["REVIEW", "进行中", "待验收"],
      ["DONE", "待验收", "已完成"],
      ["TODO", "已完成", "待办"],
    ] as const) {
      const res = await callStatus(ownerNode.bridge.token, task.id, { status });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.changed, true);
      assert.equal(res.body.task?.status, status);
      if (status === "DONE") assert.ok(res.body.task.completedAt, "DONE 应有 completedAt");
      if (status === "TODO") assert.equal(res.body.task.completedAt, null);
      const detail = await taskDetailOf(owner, task.id);
      const auditText = `将状态从「${fromLabel}」改为「${toLabel}」（来源：Orca）`;
      assert.ok(detail?.task.activity.some((a) => a.detail === auditText));
      assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: task.id, action: "updated", detail: auditText, userId: owner.id }, select: { id: true } }));
    }
  });

  it("同状态 changed=false，且不新增审计", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接状态无操作" });
    const before = await db.auditLog.count({ where: { entityType: "task", entityId: task.id } });
    const res = await callStatus(ownerNode.bridge.token, task.id, { status: "TODO" });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.changed, false);
    assert.equal(await db.auditLog.count({ where: { entityType: "task", entityId: task.id } }), before);
  });

  it("缺 status、非法 status、未知键与坏 JSON：400；错误 Token + 坏 body：401", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接状态参数" });
    for (const body of [{}, { status: "BACKLOG" }, { status: "DONE", extra: 1 }, { status: null }]) {
      const res = await callStatus(ownerNode.bridge.token, task.id, body);
      assertError(res, 400, "invalid_payload");
    }
    const badJson = await callEndpointRaw<StatusBody>("status", "PATCH", ownerNode.bridge.token, "{bad", { taskId: task.id });
    assertError(badJson, 400, "invalid_json");
    const authFirst = await callEndpointRaw<StatusBody>("status", "PATCH", "wrong-token", "{bad", { taskId: task.id });
    assert.equal(authFirst.status, 401, authFirst.text);
  });

  it("viewer 403、 outsider 404：各留一条 denied 审计，任务状态不变", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接状态越权" });
    for (const [label, node, status] of [
      ["viewer", viewerNode, 403],
      ["outsider", outsiderNode, 404],
    ] as const) {
      const before = await deniedAuditCount(node.owner.id);
      const res = await callStatus(node.bridge.token, task.id, { status: "DONE" });
      assert.equal(res.status, status, `${label}: ${res.text}`);
      assert.equal((await deniedAuditCount(node.owner.id)) - before, 1);
      const row = await bridgeTask(ownerNode.bridge.token, task.id);
      assert.equal(row.status, "TODO");
    }
  });

  it("状态变化实时事件送达项目成员", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接状态实时" });
    rt.drain();
    const res = await callStatus(ownerNode.bridge.token, task.id, { status: "IN_PROGRESS" });
    assert.equal(res.status, 200, res.text);
    await rt.settle();
    const pushes = rt.drain();
    assert.ok(pushes.some((p) => p.userIds.includes(member.id) && JSON.stringify(p.event).includes(task.id)), "项目成员应收到该任务的实时事件");
  });
});

describe("POST bridge/tasks 新建", () => {
  it("按项目 id 与 code 都能创建；默认 status/priority，reporter 为接入人，source=Orca", async () => {
    for (const [label, projectId] of [["id", project.id], ["code", project.code]] as const) {
      const res = await callCreate(ownerNode.bridge.token, validCreateBody(projectId, `桥接新建-${label}`));
      assert.equal(res.status, 201, res.text);
      assert.equal(res.body.created, true);
      assert.equal(res.body.task?.projectId, project.id);
      assert.equal(res.body.task?.status, "TODO");
      assert.equal(res.body.task?.priority, "MEDIUM");
      assert.equal(res.body.task?.reporterName, owner.name);
      assert.equal(res.body.task?.source, "Orca");
      const detail = await taskDetailOf(owner, res.body.task!.id);
      assert.ok(detail?.task.activity.some((a) => a.detail === "创建了任务（来源：Orca）"));
      assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: res.body.task!.id, action: "created", detail: "创建了任务（来源：Orca）", userId: owner.id }, select: { id: true } }));
    }
  });

  it("显式状态、优先级、日期与描述入库；标题超过 200 由 schema 拒绝", async () => {
    const res = await callCreate(ownerNode.bridge.token, {
      projectId: project.id,
      title: "桥接新建完整字段",
      description: "完整描述",
      status: "REVIEW",
      priority: "URGENT",
      startDate: "2026-02-01",
      dueDate: "2026-02-03",
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.task?.status, "REVIEW");
    assert.equal(res.body.task?.priority, "URGENT");
    assert.equal(res.body.task?.startDate, "2026-02-01");
    assert.equal(res.body.task?.dueDate, "2026-02-03");
    const tooLong = await callCreate(ownerNode.bridge.token, validCreateBody(project.id, "长".repeat(201)));
    assertError(tooLong, 400, "invalid_payload");
  });

  it("externalRef 顺序幂等：第二次 200 created=false，不产生第二任务也不改内容", async () => {
    const ref = nextRef("create-seq");
    const title = "桥接幂等顺序";
    const body = { ...validCreateBody(project.id, title), externalRef: ref, description: "第一版" };
    const first = await callCreate(ownerNode.bridge.token, body);
    assert.equal(first.status, 201, first.text);
    const before = await taskCountWhereTitle(title);
    const second = await callCreate(ownerNode.bridge.token, { ...body, description: "第二版" });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.body.created, false);
    assert.equal(second.body.task?.id, first.body.task?.id);
    assert.equal(second.body.task?.description, "第一版");
    assert.equal(await taskCountWhereTitle(title), before);
  });

  it("externalRef 并发幂等：Promise.all 两路只落一个任务", async () => {
    const ref = nextRef("create-concurrent");
    const title = "桥接幂等并发";
    const before = await taskCountWhereTitle(title);
    const [a, b] = await Promise.all([
      callCreate(ownerNode.bridge.token, { ...validCreateBody(project.id, title), externalRef: ref }),
      callCreate(ownerNode.bridge.token, { ...validCreateBody(project.id, title), externalRef: ref }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal((await taskCountWhereTitle(title)) - before, 1);
    if (a.body.task && b.body.task) assert.equal(a.body.task.id, b.body.task.id);
  });

  it("参数严格：缺 projectId、未知键、坏日期、start>due、ref 含空格均为 400", async () => {
    for (const [, body] of [
      ["缺 projectId", { title: "x" }],
      ["未知 assigneeId", { ...validCreateBody(project.id), assigneeId: owner.id }],
      ["坏 startDate", { ...validCreateBody(project.id), startDate: "not-a-date" }],
      ["坏 dueDate", { ...validCreateBody(project.id), dueDate: "2026-99-99" }],
      ["start>due", { ...validCreateBody(project.id), startDate: "2026-02-04", dueDate: "2026-02-03" }],
      ["ref 空格", { ...validCreateBody(project.id), externalRef: "has space" }],
      ["ref 空", { ...validCreateBody(project.id), externalRef: "" }],
      ["ref 非 ASCII", { ...validCreateBody(project.id), externalRef: "中文ref" }],
    ] as const) {
      const res = await callCreate(ownerNode.bridge.token, body);
      assertError(res, 400, "invalid_payload");
    }
    const badJson = await callEndpointRaw<CreateBody>("create", "POST", ownerNode.bridge.token, "{");
    assertError(badJson, 400, "invalid_json");
  });

  it("不可见项目 404；viewer 403 + denied 审计；两者不创建任务", async () => {
    const ownerDeniedBefore = await deniedAuditCount(owner.id);
    const invisible = await callCreate(ownerNode.bridge.token, validCreateBody(hiddenProject.id, "桥接不可见项目"));
    assertError(invisible, 404, "not_found");
    assert.equal((await deniedAuditCount(owner.id)) - ownerDeniedBefore, 1);

    const before = await deniedAuditCount(member.id);
    const countBefore = await db.task.count();
    const forbidden = await callCreate(memberNode.bridge.token, validCreateBody(viewerProject.id, "桥接viewer项目"));
    assertError(forbidden, 403, "forbidden");
    assert.equal((await deniedAuditCount(member.id)) - before, 1);
    assert.equal(await db.task.count(), countBefore);
  });
});

describe("POST bridge/tasks/[taskId]/comments", () => {
  it("创建评论：作者为接入人，source=Orca，成员在任务详情看到，审计文案正确", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接评论成功" });
    const res = await callComment(ownerNode.bridge.token, task.id, { content: "来自 Orca 的评论" });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual({ authorName: res.body.comment?.authorName, content: res.body.comment?.content, source: res.body.comment?.source }, {
      authorName: owner.name,
      content: "来自 Orca 的评论",
      source: "Orca",
    });
    assert.ok(res.body.comment?.id);
    assert.ok(res.body.comment?.createdAt.endsWith("Z"));
    const detail = await taskDetailOf(member, task.id);
    assert.ok(detail?.task.comments.some((c) => c.content === "来自 Orca 的评论" && c.author?.name === owner.name));
    assert.ok(detail?.task.activity.some((a) => a.detail === "添加了评论（来源：Orca）"));
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: task.id, action: "commented", detail: "添加了评论（来源：Orca）", userId: owner.id }, select: { id: true } }));
  });

  it("空评论、未知键、坏 JSON 400", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接评论参数" });
    for (const body of [{ content: "" }, { content: "   " }, {}, { content: "x", extra: true }]) {
      const res = await callComment(ownerNode.bridge.token, task.id, body);
      assertError(res, 400, "invalid_payload");
    }
    const badJson = await callEndpointRaw<CommentBody>("comments", "POST", ownerNode.bridge.token, "{bad", { taskId: task.id });
    assertError(badJson, 400, "invalid_json");
  });

  it("viewer 403、outsider 404：各一条 denied 审计且不写评论", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "桥接评论越权" });
    for (const [node, expected] of [[viewerNode, 403], [outsiderNode, 404]] as const) {
      const beforeAudit = await deniedAuditCount(node.owner.id);
      const beforeComments = (await bridgeTask(ownerNode.bridge.token, task.id)).commentCount;
      const res = await callComment(node.bridge.token, task.id, { content: "越权评论" });
      assert.equal(res.status, expected, res.text);
      assert.equal((await deniedAuditCount(node.owner.id)) - beforeAudit, 1);
      assert.equal((await bridgeTask(ownerNode.bridge.token, task.id)).commentCount, beforeComments);
    }
  });
});

describe("POST bridge/items/sync 状态映射与批参数", () => {
  it("五种状态映射；大小写与空格/中划线/下划线等价；Waiting 回显保持 Waiting", async () => {
    const specs = [
      ["planned", "Planned", "TODO", "Planned"],
      ["in-progress-space", "In progress", "IN_PROGRESS", "In progress"],
      ["in-progress-dash", "in-progress", "IN_PROGRESS", "In progress"],
      ["waiting", "Waiting", "IN_PROGRESS", "Waiting"],
      ["needs-you", "needs_you", "REVIEW", "Needs you"],
      ["done", "DONE", "DONE", "Done"],
    ] as const;
    const items = specs.map(([label, status]) => validSyncItem(project.id, `map-${label}`, { status, updatedAt: "2026-12-11T10:00:00.000Z" }));
    const res = await callSync(ownerNode.bridge.token, { items });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.results?.length, specs.length);
    for (const [index, [label, , oaStatus, orcaStatus]] of specs.entries()) {
      const row: SyncResultDTO | undefined = res.body.results?.[index];
      assert.equal(row?.result, "created", `${label}: ${JSON.stringify(row)}`);
      assert.equal(row?.task?.status, oaStatus, label);
      assert.equal(row?.task?.orcaStatus, orcaStatus, label);
      assert.equal(row?.task?.source, "Orca");
    }
  });

  it("projectId 也接受项目 code，返回任务落在对应项目", async () => {
    const row = await syncOne(ownerNode.bridge.token, validSyncItem(project.code, "project-code"));
    assert.equal(row.result, "created");
    assert.equal(row.task?.projectId, project.id);
  });

  it("不支持的状态 skipped/unsupported_status，且不写任务", async () => {
    const title = "同步不支持状态";
    const before = await taskCountWhereTitle(title);
    const row = await syncOne(ownerNode.bridge.token, validSyncItem(project.id, "unsupported", { title, status: "Blocked" }));
    assert.equal(row.result, "skipped");
    assert.equal(row.reason, "unsupported_status");
    assert.equal(await taskCountWhereTitle(title), before);
  });

  it("items 0 / 101、坏 updatedAt、未知键、坏 JSON 均 400", async () => {
    const valid = validSyncItem(project.id, "batch-shape");
    for (const [, body] of [
      ["0 条", { items: [] }],
      ["101 条", { items: Array.from({ length: 101 }, (_, i) => ({ ...valid, externalRef: `batch-${i}` })) }],
      ["坏 updatedAt", { items: [{ ...valid, updatedAt: "not-a-date" }] }],
      ["缺 updatedAt", { items: [{ externalRef: valid.externalRef, title: valid.title, status: valid.status, projectId: project.id }] }],
      ["未知键", { items: [valid], extra: true }],
      ["条目未知键", { items: [{ ...valid, assigneeId: owner.id }] }],
    ] as const) {
      const res = await callSync(ownerNode.bridge.token, body);
      assertError(res, 400, "invalid_payload");
    }
    const badJson = await callEndpointRaw<SyncBody>("sync", "POST", ownerNode.bridge.token, "{bad");
    assertError(badJson, 400, "invalid_json");
  });

  it("同一批次同一 externalRef 第二次按已存在处理，不创建两任务", async () => {
    const ref = nextRef("same-batch");
    const title = "同步同批同ref";
    const before = await taskCountWhereTitle(title);
    const item = { ...validSyncItem(project.id, "same-batch", { title }), externalRef: ref };
    const res = await callSync(ownerNode.bridge.token, { items: [item, item] });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.results?.map((r) => r.result), ["created", "unchanged"]);
    assert.equal(res.body.results?.[0]?.task?.id, res.body.results?.[1]?.task?.id);
    assert.equal((await taskCountWhereTitle(title)) - before, 1);
  });

  it("完全未绑定：skipped/unbound，任务计数不变", async () => {
    const title = "同步未绑定";
    const before = await taskCountWhereTitle(title);
    const row = await syncOne(ownerNode.bridge.token, {
      externalRef: nextRef("unbound"),
      title,
      status: "Planned",
      updatedAt: "2026-12-11T10:00:00.000Z",
    });
    assert.equal(row.result, "skipped");
    assert.equal(row.reason, "unbound");
    assert.equal(await taskCountWhereTitle(title), before);
  });
});

describe("POST bridge/items/sync 链接、幂等与冲突", () => {
  it("精确重放：unchanged，不写审计也不 bump task.updatedAt", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "replay");
    const beforeRow = await bridgeTask(ownerNode.bridge.token, taskId);
    const beforeAudits = await db.auditLog.count({ where: { entityType: "task", entityId: taskId } });
    await nextClockTick();
    const replay = await syncOne(ownerNode.bridge.token, item);
    assert.equal(replay.result, "unchanged");
    const afterRow = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.equal(afterRow.updatedAt, beforeRow.updatedAt);
    assert.equal(await db.auditLog.count({ where: { entityType: "task", entityId: taskId } }), beforeAudits);
  });

  it("taskId 链接既有 OA 任务：保留 OA 标题/描述，只接管更新的状态", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "OA 原始标题", description: "OA 原始描述", status: "TODO" });
    await db.task.update({ where: { id: task.id }, data: { updatedAt: new Date("2026-12-01T00:00:00.000Z") } });
    const ref = nextRef("link-task");
    const row = await syncOne(ownerNode.bridge.token, {
      externalRef: ref,
      title: "Orca 不应覆盖标题",
      description: "Orca 不应覆盖描述",
      status: "Done",
      updatedAt: "2026-12-12T10:00:00.000Z",
      taskId: task.id,
    });
    assert.equal(row.result, "linked");
    assert.equal(row.task?.id, task.id);
    assert.equal(row.task?.title, "OA 原始标题");
    assert.equal(row.task?.status, "DONE");
    const fresh = await bridgeTask(ownerNode.bridge.token, task.id);
    assert.equal(fresh.title, "OA 原始标题");
    assert.equal(fresh.description, "OA 原始描述");
  });

  it("link_conflict 双向：任务已有其他 ref；ref 已在其他任务", async () => {
    const firstTask = await mustCreateTask(owner, project.id, { title: "链接冲突甲" });
    const secondTask = await mustCreateTask(owner, project.id, { title: "链接冲突乙" });
    const refA = nextRef("conflict-a");
    const linked = await syncOne(ownerNode.bridge.token, {
      externalRef: refA,
      title: "链接冲突甲",
      status: "Planned",
      updatedAt: "2026-12-12T10:00:00.000Z",
      taskId: firstTask.id,
    });
    assert.equal(linked.result, "linked");

    const otherRef = await syncOne(ownerNode.bridge.token, {
      externalRef: nextRef("conflict-b"),
      title: "试图换ref",
      status: "Planned",
      updatedAt: "2026-12-12T11:00:00.000Z",
      taskId: firstTask.id,
    });
    assert.equal(otherRef.result, "failed");
    assert.equal(otherRef.code, "link_conflict");

    const refReuse = await syncOne(ownerNode.bridge.token, {
      externalRef: refA,
      title: "试图换任务",
      status: "Planned",
      updatedAt: "2026-12-12T12:00:00.000Z",
      taskId: secondTask.id,
    });
    assert.equal(refReuse.result, "failed");
    assert.equal(refReuse.code, "link_conflict");
  });

  it("OA 更新近：item 更旧时 oa_newer，OA 内容不动且只写一次 sync_conflict", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "oa-newer", {
      title: "初始标题",
      status: "Planned",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    mustSucceed(await updateTaskAs(owner, taskId, { title: "OA 新标题", status: "REVIEW" }), "OA 编辑");
    const auditsBefore = await db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "sync_conflict" } });
    const stale = await syncOne(ownerNode.bridge.token, { ...item, title: "Orca 旧标题", status: "Done", updatedAt: "2026-12-11T10:00:00.000Z" });
    assert.equal(stale.result, "oa_newer");
    assert.equal(stale.task?.title, "OA 新标题");
    assert.equal(stale.task?.status, "REVIEW");
    const row = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.deepEqual({ title: row.title, status: row.status }, { title: "OA 新标题", status: "REVIEW" });
    assert.equal((await db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "sync_conflict" } })) - auditsBefore, 1);
    const detail = await taskDetailOf(owner, taskId);
    assert.ok(detail?.task.activity.some((a) => a.detail === "Orca 事项的改动早于 OA，已保留 OA 的内容（来源：Orca）"));
    const replay = await syncOne(ownerNode.bridge.token, { ...item, title: "Orca 旧标题", status: "Done", updatedAt: "2026-12-11T10:00:00.000Z" });
    assert.equal(replay.result, "oa_newer");
    assert.equal((await db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "sync_conflict" } })) - auditsBefore, 1, "重放不得重复写冲突审计");
  });

  it("OA 未碰过：即使服务器 task.updatedAt 晚于 item.updatedAt，Orca 改动仍应用", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "untouched", {
      title: "服务端未碰标题",
      status: "Planned",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    const applied = await syncOne(ownerNode.bridge.token, {
      ...item,
      title: "服务端未碰后的新标题",
      status: "In progress",
      updatedAt: "2026-12-10T10:00:01.000Z",
    });
    assert.equal(applied.result, "updated");
    const row = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.deepEqual({ title: row.title, status: row.status }, { title: "服务端未碰后的新标题", status: "IN_PROGRESS" });
  });

});

describe("POST bridge/items/sync 字段级合并、顺序与隔离", () => {
  it("OA 只改标题后，Orca 更新的纯状态变化接管状态且保留 OA 标题", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "mixed-fields", {
      title: "Orca 初始标题",
      status: "Planned",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    mustSucceed(await updateTaskAs(owner, taskId, { title: "OA 人工标题" }), "OA 标题编辑");
    await db.task.update({ where: { id: taskId }, data: { updatedAt: new Date("2026-12-12T09:00:00.000Z") } });
    const row = await syncOne(ownerNode.bridge.token, {
      ...item,
      title: "Orca 初始标题",
      status: "Done",
      updatedAt: "2026-12-12T10:00:00.000Z",
    });
    assert.equal(row.result, "updated");
    const fresh = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.deepEqual({ title: fresh.title, status: fresh.status }, { title: "OA 人工标题", status: "DONE" });
  });

  it("乱序旧 item：不覆盖较新同步结果，oa_newer 且不再写 sync_conflict", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "out-of-order", {
      title: "顺序标题一",
      status: "Planned",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    const newer = await syncOne(ownerNode.bridge.token, { ...item, title: "顺序标题二", status: "In progress", updatedAt: "2026-12-10T12:00:00.000Z" });
    assert.equal(newer.result, "updated");
    const auditsBefore = await db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "sync_conflict" } });
    const stale = await syncOne(ownerNode.bridge.token, { ...item, title: "顺序标题一", status: "Done", updatedAt: "2026-12-10T11:00:00.000Z" });
    assert.equal(stale.result, "oa_newer");
    assert.equal(stale.task?.title, "顺序标题二");
    assert.equal(stale.task?.status, "IN_PROGRESS");
    const fresh = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.deepEqual({ title: fresh.title, status: fresh.status }, { title: "顺序标题二", status: "IN_PROGRESS" });
    assert.equal(await db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "sync_conflict" } }), auditsBefore);
  });

  it("未来 updatedAt 被钳到当前：之后的 OA 编辑不会被未来时间永久压制", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "future-clamp", {
      title: "未来钳制初始",
      status: "Planned",
      updatedAt: "2099-01-01T00:00:00.000Z",
    });
    await nextClockTick();
    mustSucceed(await updateTaskAs(owner, taskId, { title: "未来钳制 OA 标题" }), "OA 后续编辑");
    const replay = await syncOne(ownerNode.bridge.token, { ...item, title: "未来钳制 Orca 标题", status: "Done", updatedAt: "2099-01-01T00:00:00.000Z" });
    assert.equal(replay.result, "oa_newer");
    assert.equal(replay.task?.title, "未来钳制 OA 标题");
    const fresh = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.equal(fresh.title, "未来钳制 OA 标题");
  });

  it("已链接任务留在原项目：随后 projectId 不同也不迁移", async () => {
    const otherVisible = await seedProject(owner, []);
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "stay-project", { updatedAt: "2026-12-10T10:00:00.000Z" });
    const row = await syncOne(ownerNode.bridge.token, { ...item, projectId: otherVisible.id, status: "In progress", updatedAt: "2026-12-10T11:00:00.000Z" });
    assert.equal(row.result, "updated");
    assert.equal(row.task?.projectId, project.id);
    const fresh = await bridgeTask(ownerNode.bridge.token, taskId);
    assert.equal(fresh.projectId, project.id);
  });

  it("标题超过 200 字在创建与更新中都截断到 200", async () => {
    const longTitle = `长${"题".repeat(220)}`;
    const { item, first } = await seedLinkedItem(ownerNode.bridge.token, project.id, "long-title", { title: longTitle });
    assert.equal(first.result, "created");
    assert.equal(first.task?.title.length, 200);
    const longerTitle = `新${"题".repeat(230)}`;
    const row = await syncOne(ownerNode.bridge.token, { ...item, title: longerTitle, updatedAt: "2026-12-10T11:00:00.000Z" });
    assert.equal(row.result, "updated");
    assert.equal(row.task?.title.length, 200);
  });

  it("projectId 不可见 failed/not_found；viewer 项目 failed/forbidden，且各自只留一条 denied 审计", async () => {
    const ownerDeniedBefore = await deniedAuditCount(owner.id);
    const invisible = await syncOne(ownerNode.bridge.token, validSyncItem(hiddenProject.id, "sync-invisible"));
    assert.equal(invisible.result, "failed");
    assert.equal(invisible.code, "not_found");
    assert.equal((await deniedAuditCount(owner.id)) - ownerDeniedBefore, 1);

    const before = await deniedAuditCount(member.id);
    const forbidden = await syncOne(memberNode.bridge.token, validSyncItem(viewerProject.id, "sync-forbidden"));
    assert.equal(forbidden.result, "failed");
    assert.equal(forbidden.code, "forbidden");
    assert.equal((await deniedAuditCount(member.id)) - before, 1);
  });

  it("单条失败不影响其他条目：好、forbidden、好按原顺序返回且两条好任务落库", async () => {
    const goodA = validSyncItem(project.id, "partial-a", { title: "部分失败好甲" });
    const bad = validSyncItem(viewerProject.id, "partial-bad", { title: "部分失败禁止" });
    const goodB = validSyncItem(project.id, "partial-c", { title: "部分失败好乙" });
    const before = await deniedAuditCount(member.id);
    const res = await callSync(memberNode.bridge.token, { items: [goodA, bad, goodB] });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.results?.map((r) => [r.externalRef, r.result]), [
      [goodA.externalRef, "created"],
      [bad.externalRef, "failed"],
      [goodB.externalRef, "created"],
    ]);
    assert.equal(res.body.results?.[1]?.code, "forbidden");
    assert.equal(await taskCountWhereTitle("部分失败好甲"), 1);
    assert.equal(await taskCountWhereTitle("部分失败好乙"), 1);
    assert.equal(await db.task.count({ where: { title: "部分失败禁止" } }), 0);
    assert.equal((await deniedAuditCount(member.id)) - before, 1);
  });

  it("用户隔离：别人项目里同 externalRef 的链接不捕获当前用户的未绑定 item", async () => {
    const ref = nextRef("cross-user");
    const planted = await syncOne(otherNode.bridge.token, {
      externalRef: ref,
      title: "别人已链接事项",
      status: "Planned",
      updatedAt: "2026-12-10T10:00:00.000Z",
      projectId: otherProject.id,
    });
    assert.equal(planted.result, "created");
    const title = "当前用户未绑定事项";
    const before = await taskCountWhereTitle(title);
    const row = await syncOne(ownerNode.bridge.token, {
      externalRef: ref,
      title,
      status: "Done",
      updatedAt: "2026-12-10T11:00:00.000Z",
    });
    assert.equal(row.result, "skipped");
    assert.equal(row.reason, "unbound");
    assert.equal(await taskCountWhereTitle(title), before);
  });
});

describe("POST bridge/items/sync 双方都改与预埋 ref", () => {
  it("双方都改了状态且 item 较新：以 Orca 为准", async () => {
    const { item, taskId } = await seedLinkedItem(ownerNode.bridge.token, project.id, "item-newer");
    mustSucceed(await updateTaskAs(owner, taskId, { status: "REVIEW" }), "OA 改状态");
    await db.task.update({ where: { id: taskId }, data: { updatedAt: new Date("2026-12-12T09:00:00.000Z") } });
    const row = await syncOne(ownerNode.bridge.token, { ...item, status: "Done", updatedAt: "2026-12-12T09:00:01.000Z" });
    assert.equal(row.result, "updated");
    assert.equal(row.task?.status, "DONE");
  });

  it("别人在我可见的另一个项目里预埋同一 externalRef：不会接走我的事项", async () => {
    const shared = await seedProject(otherUser, [{ user: owner, role: "member" }]);
    const ref = nextRef("planted-visible");
    const planted = await syncOne(otherNode.bridge.token, validSyncItem(shared.id, "planted", { externalRef: ref, title: "预埋任务" }));
    assert.equal(planted.result, "created");
    const mine = validSyncItem(project.id, "planted-mine", { externalRef: ref, title: "我的事项" });
    const unbound = await syncOne(ownerNode.bridge.token, { externalRef: ref, title: mine.title, status: mine.status, updatedAt: mine.updatedAt });
    assert.equal(unbound.reason, "unbound");
    const row = await syncOne(ownerNode.bridge.token, mine);
    assert.equal(row.result, "created");
    assert.equal(row.task?.projectId, project.id);
    assert.equal((await bridgeTask(otherNode.bridge.token, planted.task!.id)).title, "预埋任务");
  });

  it("同一项目里别人已同步过的 externalRef：归到同一个任务，不重复创建", async () => {
    const ref = nextRef("same-project");
    const first = await syncOne(ownerNode.bridge.token, validSyncItem(project.id, "same-project", { externalRef: ref }));
    const second = await syncOne(memberNode.bridge.token, validSyncItem(project.id, "same-project", { externalRef: ref, updatedAt: "2026-12-10T11:00:00.000Z" }));
    assert.equal(first.result, "created");
    assert.equal(second.result, "unchanged");
    assert.equal(second.task?.id, first.task?.id);
  });

  it("同步事项的标题与描述同样脱敏", async () => {
    const row = await syncOne(ownerNode.bridge.token, validSyncItem(project.id, "sanitize", { title: `交给${bot.name} ${HOST_PATH}`, description: `${bot.name} ${SECRET_TOKEN}` }));
    assert.equal(row.result, "created");
    const text = JSON.stringify(await taskDetailOf(member, row.task!.id));
    assertNoLeak(text, [...botMarkers(bot), SECRET_TOKEN, HOST_PATH], "同步事项文本");
  });
});

describe("Bridge 文本净化、ext 并存与 Base 行零泄露", () => {
  it("标题、描述、评论中的私有 Bot 名、Token 与宿主机路径不向项目成员泄露", async () => {
    const title = `请${bot.name}处理 ${SECRET_TOKEN} ${HOST_PATH}`;
    const description = `描述提到${bot.name}\n${SECRET_TOKEN}\n${HOST_PATH}`;
    const created = await callCreate(ownerNode.bridge.token, { projectId: project.id, title, description });
    assert.equal(created.status, 201, created.text);
    assert.ok(created.body.task);
    const commented = await callComment(ownerNode.bridge.token, created.body.task.id, { content: `评论提到${bot.name} ${SECRET_TOKEN} ${HOST_PATH}` });
    assert.equal(commented.status, 201, commented.text);

    const detail = await taskDetailOf(member, created.body.task.id);
    assert.ok(detail, "成员应能看到项目任务");
    const serialized = JSON.stringify(detail);
    assertNoLeak(serialized, botMarkers(bot), "成员任务详情文本");
    assert.ok(!serialized.includes(SECRET_TOKEN), "Token 不得泄露");
    assert.ok(!serialized.includes(HOST_PATH), "宿主机路径不得泄露");
    assert.ok(serialized.includes("Orca Bot"), "私有 Bot 名应替换为通用占位");
    assert.ok(serialized.includes("[REDACTED]"), "Token 应替换为脱敏占位");
    assert.ok(serialized.includes("[HOST_PATH]"), "宿主机路径应替换为路径占位");
  });

  it("OA 自定义字段合并更新后 externalRef 仍幂等；pms.task Base properties 不含 ref 或保留键", async () => {
    const ref = nextRef("ext-survives");
    const first = await callCreate(ownerNode.bridge.token, { ...validCreateBody(project.id, "扩展字段并存任务"), externalRef: ref });
    assert.equal(first.status, 201, first.text);
    assert.ok(first.body.task);
    mustSucceed(await updateTaskAs(owner, first.body.task.id, { ext: { fld_x: "1" } }), "OA 自定义字段编辑");
    const second = await callCreate(ownerNode.bridge.token, { ...validCreateBody(project.id, "扩展字段并存任务"), externalRef: ref });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.body.created, false);
    assert.equal(second.body.task?.id, first.body.task.id);

    const source = await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" });
    assert.ok(source, "pms.task 行源应存在");
    const actor = await actorOf(owner);
    const [row] = await (source as EntityRowSource).getRows({ client: db, user: actor } as BaseContext, "pms.task", [first.body.task.id]);
    assert.ok(row, "Base 行应能读出");
    const properties = JSON.stringify(row.properties ?? {});
    assert.ok(!properties.includes(ref), "Base properties 不得出现 externalRef 值");
    for (const key of Object.keys(row.properties ?? {})) assert.ok(key.startsWith("sys_"), `Base properties 不得出现 Orca 保留键 ${key}`);
  });
});

describe("buildBridgeTaskContext 回归", () => {
  it("items/sync 改过描述后，最小权限文档检查仍计入这次编辑者", async () => {
    const docSpace = await db.space.create({
      data: {
        name: "桥接回归私密空间",
        visibility: "PRIVATE",
        createdById: owner.id,
        members: { create: [{ userId: owner.id, role: "owner" }] },
      },
    });
    const doc = await db.document.create({
      data: {
        spaceId: docSpace.id,
        title: "桥接回归私密文档",
        kind: "file",
        text: "只允许项目所有者阅读",
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const contextProject = await seedProject(owner, [{ user: member, role: "member" }]);
    await seedProjectBinding(contextProject, memberNode);
    const memberBot = memberNode.bots.mimo;
    await grantAs(member, memberBot.id, owner, "USE");
    mustSucceed(await addBotMember(owner, contextProject.id, memberBot.id), "所有者把成员 Bot 拉进项目");
    const task = await mustCreateTask(owner, contextProject.id, { title: "桥接上下文回归任务", assigneeId: memberBot.virtualUserId });
    const command = await memberNode.bridge.nextTaskCommand(task.id, "task.plan_requested");

    const item = { externalRef: nextRef("context-regression"), title: "桥接上下文回归任务", status: "In progress", updatedAt: "2026-12-20T10:00:00.000Z" };
    const linked = await syncOne(memberNode.bridge.token, { ...item, taskId: task.id });
    assert.equal(linked.result, "linked");
    await db.task.update({ where: { id: task.id }, data: { updatedAt: new Date("2026-12-20T11:00:00.000Z") } });
    const edited = await syncOne(memberNode.bridge.token, { ...item, description: `请阅读 /docs/${doc.id}`, updatedAt: "2026-12-20T12:00:00.000Z" });
    assert.equal(edited.result, "updated");

    const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: memberNode.installationId }, select: { id: true } });
    const context = await buildBridgeTaskContext(db, node, task.id, command.id);
    assert.deepEqual(context.docs, [{ docId: doc.id, skipped: "no_access" }], "sync 的描述编辑者无文档权限时不得导出该文档");
  });
});
