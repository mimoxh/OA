// Orca Bridge 事项同步的边界回归：未来时间钳制、POST 创建溯源、LIKE 通配 ref、链接越权与普通 PMS 审计兼容性。
import "./setup-db";
import {
  assertNoLeak,
  callRoute,
  createUser,
  enableOrcaAndPms,
  mustCreateTask,
  mustSucceed,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  seedProject,
  updateTaskAs,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { nextClockTick } from "../wait";
import { POST as createBridgeTaskRoute } from "@/app/api/orca/bridge/tasks/route";
import { POST as commentBridgeTaskRoute } from "@/app/api/orca/bridge/tasks/[taskId]/comments/route";
import { POST as syncBridgeItemsRoute } from "@/app/api/orca/bridge/items/sync/route";
import { addTaskComment as addTaskCommentAction } from "@/app/(app)/pms/actions";

type SyncTaskDTO = { id: string; status: string };
type SyncResultDTO = { externalRef: string; result: string; code?: string; task?: SyncTaskDTO };
type SyncBody = { ok?: boolean; results?: SyncResultDTO[] };
type CreateBody = { task?: { id: string; createdAt: string }; created?: boolean };
type CommentBody = { comment?: { content: string } };

let rt: RealtimeCapture;
let owner: V5User;
let viewer: V5User;
let stranger: V5User;
let ownerNode: OwnerNode;
let viewerNode: OwnerNode;
let bot: OwnerBot;
let project: SeededProject;
let hiddenProject: SeededProject;
let visibleTaskId = "";
let hiddenTaskId = "";
let refSeq = 0;

function bearer(token: string): string {
  return `Bearer ${token}`;
}

function nextRef(label: string): string {
  refSeq += 1;
  return `edge-${label}-${refSeq}`;
}

function syncItem(projectId: string | undefined, externalRef: string, extra: Record<string, unknown> = {}) {
  return {
    externalRef,
    title: `边界事项-${externalRef}`,
    status: "Planned",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...(projectId ? { projectId } : {}),
    ...extra,
  };
}

async function callSync(token: string, items: Record<string, unknown>[]) {
  return callRoute<SyncBody>(null, syncBridgeItemsRoute, {
    url: "/api/orca/bridge/items/sync",
    body: { items },
    headers: { Authorization: bearer(token) },
  });
}

async function syncOne(token: string, item: Record<string, unknown>): Promise<SyncResultDTO> {
  const res = await callSync(token, [item]);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.results?.length, 1);
  return res.body.results[0];
}

async function createThroughBridge(token: string, body: Record<string, unknown>) {
  const res = await callRoute<CreateBody>(null, createBridgeTaskRoute, {
    url: "/api/orca/bridge/tasks",
    body,
    headers: { Authorization: bearer(token) },
  });
  assert.equal(res.status, 201, res.text);
  assert.ok(res.body.task, res.text);
  return res.body.task;
}

async function deniedAuditCount(userId: string): Promise<number> {
  return db.auditLog.count({ where: { entityType: "task", action: "denied", userId } });
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("边界所有者");
  viewer = await createUser("边界查看者");
  stranger = await createUser("边界陌生人");
  ownerNode = await registerOwnerNode(owner);
  viewerNode = await registerOwnerNode(viewer);
  bot = ownerNode.bots.mimo;
  project = await seedProject(owner, [{ user: viewer, role: "member" }]);
  await db.projectMember.update({ where: { projectId_userId: { projectId: project.id, userId: viewer.id } }, data: { role: "viewer" } });
  hiddenProject = await seedProject(stranger, []);
  visibleTaskId = (await mustCreateTask(owner, project.id, { title: "边界可见任务" })).id;
  hiddenTaskId = (await mustCreateTask(stranger, hiddenProject.id, { title: "边界不可见任务" })).id;
});

after(async () => {
  await rt.close();
});

describe("bridge items/sync 边界回归", () => {
  it("未来时间只钳到接收时刻：之后的真实时间 Orca 更新不是永久 stale", async () => {
    const ref = nextRef("future-recovery");
    const first = await syncOne(ownerNode.bridge.token, syncItem(project.id, ref, {
      title: "未来恢复初始",
      status: "Planned",
      updatedAt: "2099-01-01T00:00:00.000Z",
    }));
    assert.equal(first.result, "created");
    await nextClockTick();
    const currentIso = new Date(Date.now() + 1).toISOString();
    const later = await syncOne(ownerNode.bridge.token, syncItem(project.id, ref, {
      title: "未来恢复初始",
      status: "Done",
      updatedAt: currentIso,
    }));
    assert.equal(later.result, "updated");
    assert.equal(later.task?.id, first.task?.id);
    assert.equal(later.task?.status, "DONE");
  });

  it("POST /tasks 建立的溯源带有同步基点：早于 POST 的首次 Orca 状态仍可应用", async () => {
    const externalRef = nextRef("post-origin");
    const created = await createThroughBridge(ownerNode.bridge.token, {
      projectId: project.id,
      title: "POST 溯源任务",
      externalRef,
    });
    const beforePost = new Date(Date.parse(created.createdAt) - 60_000).toISOString();
    const row = await syncOne(ownerNode.bridge.token, syncItem(project.id, externalRef, {
      title: "POST 溯源任务",
      status: "In progress",
      updatedAt: beforePost,
    }));
    assert.equal(row.result, "updated");
    assert.equal(row.task?.id, created.id);
    assert.equal(row.task?.status, "IN_PROGRESS");
  });

  it("externalRef 的引号、反斜杠与 LIKE 通配字符都按字面值精确匹配", async () => {
    const exactRef = "a\"b\\c%_'d";
    const wildcardShapeRef = "a\"b\\cXY'd";
    const first = await syncOne(ownerNode.bridge.token, syncItem(project.id, exactRef, { title: "特殊 ref 原任务" }));
    assert.equal(first.result, "created");
    const replay = await syncOne(ownerNode.bridge.token, syncItem(project.id, exactRef, {
      title: "特殊 ref 原任务",
      status: "In progress",
      updatedAt: "2026-12-10T10:01:00.000Z",
    }));
    assert.equal(replay.result, "updated");
    assert.equal(replay.task?.id, first.task?.id);
    assert.equal(await db.task.count({ where: { title: "特殊 ref 原任务" } }), 1);

    const other = await syncOne(ownerNode.bridge.token, syncItem(project.id, wildcardShapeRef, { title: "特殊 ref 通配形状任务" }));
    assert.equal(other.result, "created");
    assert.notEqual(other.task?.id, first.task?.id);
    assert.equal(await db.task.count({ where: { title: "特殊 ref 通配形状任务" } }), 1);

    const replayAfterWildcardLookalike = await syncOne(ownerNode.bridge.token, syncItem(project.id, exactRef, {
      title: "特殊 ref 原任务",
      status: "Done",
      updatedAt: "2026-12-10T10:02:00.000Z",
    }));
    assert.equal(replayAfterWildcardLookalike.task?.id, first.task?.id);
  });

  it("taskId 链接的可见/可写边界：viewer forbidden，隐形项目 not_found，denied 审计各一条", async () => {
    const beforeDenied = await deniedAuditCount(viewer.id);
    const forbiddenRef = nextRef("viewer-link");
    const forbidden = await syncOne(viewerNode.bridge.token, syncItem(undefined, forbiddenRef, { taskId: visibleTaskId }));
    assert.equal(forbidden.result, "failed");
    assert.equal(forbidden.code, "forbidden");
    assert.equal((await deniedAuditCount(viewer.id)) - beforeDenied, 1);

    const invisibleBefore = await deniedAuditCount(viewer.id);
    const invisibleRef = nextRef("invisible-link");
    const invisible = await syncOne(viewerNode.bridge.token, syncItem(undefined, invisibleRef, { taskId: hiddenTaskId }));
    assert.equal(invisible.result, "failed");
    assert.equal(invisible.code, "not_found");
    assert.equal((await deniedAuditCount(viewer.id)) - invisibleBefore, 1);
  });

  it("PMS 原有入口不带 via：创建/状态审计保持旧文案，普通评论不写 commented 审计", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "普通 PMS 审计任务" });
    mustSucceed(await updateTaskAs(owner, task.id, { status: "DONE" }), "PMS 状态更新");
    mustSucceed(await runActionAs(owner, () => addTaskCommentAction(task.id, "普通 PMS 评论")), "PMS 评论");

    const rows = await db.auditLog.findMany({
      where: { entityType: "task", entityId: task.id },
      select: { action: true, detail: true },
    });
    assert.ok(rows.some((row) => row.action === "created" && row.detail === "创建了任务"));
    assert.ok(rows.some((row) => row.action === "updated" && row.detail?.startsWith("将状态从「") ));
    assert.ok(rows.every((row) => !row.detail?.includes("（来源：Orca）")));
    assert.equal(rows.filter((row) => row.action === "commented").length, 0);
  });

  it("评论里的外部 orcaBotId 被替换成通用占位符", async () => {
    const task = await mustCreateTask(owner, project.id, { title: "外部 Bot 标识评论任务" });
    const res = await callRoute<CommentBody>(null, commentBridgeTaskRoute, {
      url: `/api/orca/bridge/tasks/${task.id}/comments`,
      params: { taskId: task.id },
      body: { content: `外部标识 ${bot.orcaBotId} 不应保留` },
      headers: { Authorization: bearer(ownerNode.bridge.token) },
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.comment?.content, "外部标识 Orca Bot 不应保留");
    assertNoLeak(res.body.comment, [bot.orcaBotId], "评论响应");
  });
});
