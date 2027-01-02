// 收件箱「待我处理」：审批单、工作流卡片与 AI 卡片汇成一份列表，同一件事只计一次。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { actOnApproval, startApproval } from "@/lib/services/approval";
import { loadPendingInbox } from "@/lib/ai/studio/center";
import { countInbox, filterPending, loadPendingItems } from "@/lib/inbox/pending";
import { parsePendingFilter, WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let f: Fixture;
const user = (key: string, permissions = ["oa:view", "ai:use", "crm:view", "crm:write"]) => ({ id: f.ids[key], permissions });
/** 角标只查数量，列表逐条加载：两边的规则必须一致 */
async function summary(key: string, permissions?: string[]) {
  const [s, items] = await Promise.all([countInbox(db, user(key, permissions)), loadPendingItems(db, user(key, permissions))]);
  assert.equal(s.pending, items.length, "角标与列表件数一致");
  return s;
}
const count = async (key: string) => (await summary(key)).total;

before(async () => {
  const perms = ["oa:view", "ai:use", "crm:view", "crm:write", "pms:view"];
  f = await setupGateway(["alice", "bob", "carol"].map((key) => ({ key, perms })));
  // alice 与 bob 都是这一步的审批人，任意一人处理即可
  const pair = await db.role.create({ data: { key: "pair", name: "审批组", permissions: "[]", permVersion: 2 } });
  for (const key of ["alice", "bob"]) await db.userRole.create({ data: { userId: f.ids[key], roleId: pair.id } });
  await db.approvalFlow.create({ data: { key: "inbox_flow", name: "通用审批", formSchema: "[]", steps: JSON.stringify([{ name: "会签", approverType: "role", roleKey: "pair" }]) } });
});
after(() => f.close());
beforeEach(async () => {
  await db.notification.deleteMany();
  await db.aiActionDraft.deleteMany();
  await db.aiActionPlan.deleteMany();
  await db.approvalInstance.deleteMany();
});

const submit = () => db.$transaction((tx) => startApproval(tx, { flowKey: "inbox_flow", title: "采购打印机", applicantId: f.ids.carol }));
const suggest = async (key: string, instanceId: string) => {
  const r = await f.call(await f.ctx(key), "oa_decide_approval", { instanceId, decision: "approve", comment: "金额合理" });
  assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
  await db.notification.deleteMany({ where: { NOT: { type: "approval" } } });
  return r.result.draftId as string;
};
const draft = (key: string, over: Record<string, unknown> = {}) =>
  db.aiActionDraft.create({
    data: { kind: "crm_create_followup", actionName: "crm_create_followup", userId: f.ids[key], payload: "{}", diffJson: JSON.stringify({ title: "跟进" }), source: "workflow", ...over },
  });
const notice = (key: string, link: string | null) => db.notification.create({ data: { userId: f.ids[key], type: "system", title: "通知", link } });

describe("收件箱待办与角标", () => {
  it("一张工作流卡加它的未读通知，只计 1", async () => {
    await draft("alice");
    await notice("alice", WORKFLOW_TODO_HREF);
    assert.deepEqual(await summary("alice"), { pending: 1, otherUnread: 0, total: 1 });
  });

  it("一张审批单加它的通知计 1，再加 AI 对它的建议仍计 1，建议并入审批单", async () => {
    const a = await submit();
    assert.equal(await db.notification.count({ where: { userId: f.ids.alice, read: false } }), 1);
    assert.equal(await count("alice"), 1);
    const draftId = await suggest("alice", a.id);
    assert.equal(await count("alice"), 1);
    const [item, ...rest] = await loadPendingItems(db, user("alice"));
    assert.equal(rest.length, 0);
    assert.ok(item.kind === "approval");
    assert.deepEqual([item.id, item.approval.stepName, item.approval.applicant.name], [a.id, "会签", "carol"]);
    assert.equal(item.suggestion?.id, draftId);
    assert.deepEqual(item.suggestion?.approval, { id: a.id, decision: "approve", comment: "金额合理" });
  });

  it("另一位审批人处理后，本人看不到审批单，也看不到 AI 的建议", async () => {
    const a = await submit();
    await suggest("alice", a.id);
    const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: a.id, approverId: f.ids.bob } });
    await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: f.ids.bob, action: "APPROVE" }));
    assert.deepEqual(await loadPendingItems(db, user("alice")), []);
    // 审批单不再待本人处理，原来的通知按普通未读计数
    assert.deepEqual(await summary("alice"), { pending: 0, otherUnread: 1, total: 1 });
  });

  it("工作流产生的审批建议在审批单处理后仍列出：流程还在等结果", async () => {
    const a = await submit();
    await draft("alice", { kind: "oa_decide_approval", actionName: "oa_decide_approval", contextEntityType: "approval", contextEntityId: a.id });
    assert.equal((await loadPendingItems(db, user("alice"))).length, 1);
    const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: a.id, approverId: f.ids.bob } });
    await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: f.ids.bob, action: "APPROVE" }));
    assert.deepEqual((await loadPendingItems(db, user("alice"))).map((i) => i.kind), ["ai"]);
    assert.equal((await summary("alice")).pending, 1);
  });

  it("普通未读通知照常计数，没有链接的也算；已读的不算", async () => {
    await notice("alice", "/pms/tasks");
    await notice("alice", null);
    await db.notification.create({ data: { userId: f.ids.alice, type: "system", title: "旧", read: true } });
    assert.deepEqual(await summary("alice"), { pending: 0, otherUnread: 2, total: 2 });
  });

  it("各来源的卡片、旧版草稿与复合计划都能列出，并可按大类、具体来源与模块筛选", async () => {
    for (const source of ["im", "studio", "schedule", "mcp", "api", "workflow"]) await draft("alice", { source });
    await draft("alice", { kind: "create_task", actionName: null, source: "im", payload: JSON.stringify({ title: "旧版草稿" }) });
    await db.aiActionPlan.create({ data: { title: "计划", userId: f.ids.alice, steps: "[]", source: "im" } });
    await submit();
    const items = await loadPendingItems(db, user("alice"));
    assert.equal(items.length, 9);
    assert.equal((await summary("alice")).pending, 9);
    const n = (source: string, module?: string) => filterPending(items, parsePendingFilter(source, module)).length;
    assert.deepEqual([n(""), n("approval"), n("workflow"), n("assistant"), n("schedule"), n("im"), n("乱写")], [9, 1, 1, 7, 1, 3, 9]);
    assert.deepEqual([n("", "crm"), n("", "oa"), n("workflow", "crm"), n("approval", "crm")], [6, 1, 1, 0]);
  });

  it("没有 ai:use 也能看到工作流待办；没有 oa:view 或停用 OA 时看不到审批单", async () => {
    await draft("alice");
    await submit();
    const kinds = async (permissions: string[]) => (await loadPendingItems(db, user("alice", permissions))).map((i) => i.kind).sort();
    assert.deepEqual(await kinds(["oa:view"]), ["ai", "approval"]);
    assert.deepEqual(await kinds([]), ["ai"]);
    assert.equal((await summary("alice", [])).pending, 1);
    await db.appSetting.upsert({ where: { key: "oa" }, update: { enabled: false }, create: { key: "oa", enabled: false } });
    try {
      assert.deepEqual(await kinds(["oa:view"]), ["ai"]);
    } finally {
      await db.appSetting.delete({ where: { key: "oa" } });
    }
  });

  it("超级管理员看不到别人的卡片与审批单", async () => {
    await draft("alice");
    await submit();
    assert.deepEqual(await loadPendingItems(db, user("admin", ["admin"])), []);
    assert.equal((await loadPendingInbox(db, f.ids.alice)).items.length, 1);
  });
});
