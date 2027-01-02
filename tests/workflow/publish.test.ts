// PRJ001-31 B6：版本快照、必审版本的送审与回滚、自审控制、送审单逐项列明有副作用的操作
import "./setup-db";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SideEffectList } from "@/components/workflow/side-effect-list";
import { db } from "@/lib/db";
import { auditActionLabel } from "@/lib/audit-labels";
import { canResubmitApproval } from "@/lib/oa/resubmit";
import { actOnApproval, startApproval, withdrawApproval } from "@/lib/services/approval";
import { parseDefinition } from "@/lib/workflow/core/schema";
import { readSideEffectItems, sideEffectLine, type SideEffectItem, type WorkflowDependency } from "@/lib/workflow/publish-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError, getWorkflow, saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import { listWorkflowVersions, previewWorkflowPublish, rollbackWorkflowVersion, submitWorkflowVersion, summarizeVersionSideEffects } from "@/lib/workflow/server/publish";
import { action, def, each, end, raw, set, start, str, type RawNode } from "./core/helpers";
import legacy from "./fixtures/legacy-action.json";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "ai:use"];
const WF = "wf1";
const FLOW = "workflow_publish";
const draftOf = (value: string) => def([start([]), set("a", value), end("nodes.a.v")], ["start>a", "a>end"]);

async function addUser(id: string, perms: readonly string[], extra: { departmentId?: string; roleKey?: string } = {}) {
  await db.role.create({ data: { id: `role-${id}`, key: extra.roleKey ?? `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}`, departmentId: extra.departmentId } });
}

before(async () => {
  await db.department.create({ data: { id: "dept", name: "研发" } });
  await addUser("boss", ["oa:view"]);
  await db.department.update({ where: { id: "dept" }, data: { managerId: "boss" } });
  for (const id of ["owner", "editor", "viewer", "outsider"]) await addUser(id, PERMS, { departmentId: "dept" });
  await addUser("nopublish", ["workflow:view", "workflow:edit"], { departmentId: "dept" });
  await addUser("root", ["admin"], { roleKey: "admin" });
});

beforeEach(async () => {
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  await db.workflow.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.approvalFlow.deleteMany();
  await db.auditLog.deleteMany();
  await addWorkflow(WF);
});

async function addWorkflow(id: string) {
  await db.workflow.create({
    data: {
      id,
      name: "周报汇总",
      ownerId: "owner",
      draftJson: JSON.stringify(draftOf("1")),
      draftRevision: 1,
      members: { create: [{ userId: "viewer", role: "VIEWER" }, { userId: "editor", role: "EDITOR" }, { userId: "nopublish", role: "EDITOR" }, { userId: "root", role: "EDITOR" }] },
    },
  });
}

const workflow = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const version = (id: string) => db.workflowVersion.findUniqueOrThrow({ where: { id } });
const instance = (id: string) => db.approvalInstance.findUniqueOrThrow({ where: { id }, include: { flow: true, tasks: true } });
const submit = async (userId = "editor", input: Record<string, unknown> = {}) => submitWorkflowVersion(db, userId, WF, { baseRevision: (await workflow()).draftRevision, ...input });
const save = async (value: string) => saveWorkflowDraft(db, "editor", WF, { definition: draftOf(value), baseRevision: (await workflow()).draftRevision });
const setSteps = (steps: unknown[]) => db.approvalFlow.upsert({ where: { key: FLOW }, create: { key: FLOW, name: "工作流发布", system: true, steps: JSON.stringify(steps) }, update: { steps: JSON.stringify(steps) } });
const approver = (approverId: string, name = "审批") => ({ name, approverType: "user", approverId });
const actions = async () => (await db.auditLog.findMany({ where: { entityType: "workflow" }, orderBy: { createdAt: "asc" } })).map((a) => `${a.action}:${a.userId}`);

async function act(approvalId: string, userId: string, action: "APPROVE" | "REJECT" = "APPROVE") {
  const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: approvalId, approverId: userId, status: "PENDING" } });
  return db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId, action, comment: action === "REJECT" ? "不行" : undefined }));
}
async function publish(value?: string) {
  if (value) await save(value);
  const v = await submit();
  await act(v.approvalId!, "boss");
  return v;
}
async function code(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    assert.ok(e instanceof WorkflowAccessError || e instanceof WorkflowDefinitionError, String(e));
    return e.code;
  }
}

describe("送审与审批结果", () => {
  it("送审生成快照与审批单，通过后才切换当前版本", async () => {
    const v = await submit("editor", { note: "首次发布" });
    const row = await version(v.id);
    assert.deepEqual([row.version, row.status, row.runAsUserId, row.submittedById, row.approvalInstanceId], [1, "PENDING", "editor", "editor", v.approvalId]);
    assert.deepEqual(JSON.parse(row.definitionJson), draftOf("1"));
    assert.match(row.contentHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(row.dependenciesJson), []);
    const inst = await instance(v.approvalId!);
    assert.deepEqual([inst.bizType, inst.bizId, inst.applicantId, inst.flow.key, inst.flow.system, inst.status], ["workflow_version", v.id, "editor", FLOW, true, "PENDING"]);
    assert.deepEqual(inst.tasks.map((t) => t.approverId), ["boss"]);
    assert.equal((await workflow()).publishedVersionId, null);

    await act(v.approvalId!, "boss");
    assert.equal((await workflow()).publishedVersionId, v.id);
    assert.equal((await version(v.id)).status, "APPROVED");
    assert.deepEqual(await actions(), ["workflow_version_submitted:editor", "workflow_version_published:boss"]);
  });

  it("驳回与撤回都不切换，旧版本继续生效，草稿保留", async () => {
    const first = await publish();
    await save("2");
    const second = await submit();
    await act(second.approvalId!, "boss", "REJECT");
    assert.equal((await version(second.id)).status, "REJECTED");
    const third = await submit();
    await db.$transaction((tx) => withdrawApproval(tx, { instanceId: third.approvalId!, userId: "editor" }));
    assert.equal((await version(third.id)).status, "WITHDRAWN");
    const w = await workflow();
    assert.equal(w.publishedVersionId, first.id);
    assert.deepEqual(JSON.parse(w.draftJson), draftOf("2"));
    assert.deepEqual((await actions()).slice(2), ["workflow_version_submitted:editor", "workflow_version_rejected:boss", "workflow_version_submitted:editor", "workflow_version_withdrawn:editor"]);
  });

  it("客户端传入的 runAsUserId 等字段一律忽略", async () => {
    const v = await submit("editor", { runAsUserId: "root", submittedById: "root", definition: draftOf("999") });
    const row = await version(v.id);
    assert.deepEqual([row.runAsUserId, row.submittedById], ["editor", "editor"]);
    assert.deepEqual(JSON.parse(row.definitionJson), draftOf("1"));
  });

  it("审批中改草稿不影响送审快照", async () => {
    const v = await submit();
    await save("2");
    await act(v.approvalId!, "boss");
    assert.deepEqual(JSON.parse((await version(v.id)).definitionJson), draftOf("1"));
    assert.equal((await workflow()).publishedVersionId, v.id);
  });

  it("快照内容在审批期间被改动时，通过会失败并回滚", async () => {
    const v = await submit();
    await db.workflowVersion.update({ where: { id: v.id }, data: { definitionJson: JSON.stringify(draftOf("666")) } });
    await assert.rejects(() => act(v.approvalId!, "boss"), /内容/);
    assert.equal((await instance(v.approvalId!)).status, "PENDING");
    assert.equal((await workflow()).publishedVersionId, null);
  });

  it("第二个版本同样送审；审批中不能重复送审", async () => {
    await publish();
    await save("2");
    const second = await submit();
    assert.equal(second.version, 2);
    assert.equal(await code(() => submit()), "version_pending");
    assert.equal(await code(() => submit("owner")), "version_pending");
    assert.equal(await db.workflowVersion.count(), 2);
    assert.equal(await db.approvalInstance.count(), 2);
  });
});

describe("必审的流程不能绕过审批", () => {
  it("流程步骤被清空或停用：拒绝送审，什么也不留下", async () => {
    await setSteps([]);
    assert.equal(await code(() => submit()), "approval_unavailable");
    await setSteps([approver("boss")]);
    await db.approvalFlow.update({ where: { key: FLOW }, data: { enabled: false } });
    assert.equal(await code(() => submit()), "approval_unavailable");
    assert.deepEqual([await db.workflowVersion.count(), await db.approvalInstance.count()], [0, 0]);
  });

  it("绕过送审前检查时，回调里再次拦下零步骤自动通过", async () => {
    await setSteps([]);
    await db.workflowVersion.create({ data: { id: "forged", workflowId: WF, version: 1, definitionJson: "{}", contentHash: "h", runAsUserId: "editor", submittedById: "editor" } });
    await assert.rejects(
      () => db.$transaction((tx) => startApproval(tx, { flowKey: FLOW, title: "x", applicantId: "editor", bizType: "workflow_version", bizId: "forged" })),
      /没有经过审批/,
    );
    assert.equal(await db.approvalInstance.count(), 0);
    assert.equal((await version("forged")).status, "PENDING");
    assert.equal((await workflow()).publishedVersionId, null);
  });

  it("普通申请人自审：抛错，版本、审批单、审批任务都不变", async () => {
    await setSteps([approver("editor")]);
    const v = await submit();
    await assert.rejects(() => act(v.approvalId!, "editor"), /不能审批自己/);
    const inst = await instance(v.approvalId!);
    assert.deepEqual([inst.status, inst.tasks.map((t) => t.status)], ["PENDING", ["PENDING"]]);
    assert.equal((await version(v.id)).status, "PENDING");
    assert.equal((await workflow()).publishedVersionId, null);
    assert.deepEqual(await actions(), ["workflow_version_submitted:editor"]);
    assert.equal(await db.auditLog.count({ where: { action: "approve" } }), 0);
  });

  it("多步审批里任何一步是自审都不放行", async () => {
    await setSteps([approver("editor", "一"), approver("boss", "二")]);
    const v = await submit();
    await act(v.approvalId!, "editor");
    await assert.rejects(() => act(v.approvalId!, "boss"), /不能审批自己/);
    assert.equal((await workflow()).publishedVersionId, null);
  });

  it("超级管理员自审：放行并写 self_approved 审计", async () => {
    // 没有主管时引擎交给超级管理员，正好是本人
    const v = await submit("root");
    await act(v.approvalId!, "root");
    assert.equal((await workflow()).publishedVersionId, v.id);
    assert.deepEqual(await actions(), ["workflow_version_submitted:root", "self_approved:root", "workflow_version_published:root"]);
  });
});

describe("回滚", () => {
  it("回滚生成新版本并走完整审批，不改草稿", async () => {
    const first = await publish();
    const second = await publish("2");
    const back = await rollbackWorkflowVersion(db, "owner", WF, { versionId: first.id, note: "新版有问题" });
    assert.equal(back.version, 3);
    assert.equal((await workflow()).publishedVersionId, second.id);
    const [a, b] = [await version(first.id), await version(back.id)];
    assert.deepEqual([b.definitionJson, b.contentHash, b.status, b.runAsUserId], [a.definitionJson, a.contentHash, "PENDING", "owner"]);
    assert.match((await instance(back.approvalId!)).title, /回滚到 v1/);
    assert.equal(await code(() => submit()), "version_pending");

    await act(back.approvalId!, "boss");
    const w = await workflow();
    assert.equal(w.publishedVersionId, back.id);
    assert.deepEqual(JSON.parse(w.draftJson), draftOf("2"));
  });

  it("不能回滚到当前版本、没通过审批的版本或别的流程的版本", async () => {
    const first = await publish();
    await save("2");
    const second = await submit();
    await act(second.approvalId!, "boss", "REJECT");
    await db.workflowVersion.create({ data: { id: "other", workflow: { create: { name: "别的", ownerId: "outsider" } }, version: 1, definitionJson: "{}", contentHash: "h", runAsUserId: "outsider", submittedById: "outsider", status: "APPROVED" } });
    for (const versionId of [first.id, second.id, "other", "nope"]) assert.equal(await code(() => rollbackWorkflowVersion(db, "owner", WF, { versionId })), "invalid_input", versionId);
    assert.equal(await db.approvalInstance.count(), 2);
  });
});

describe("旧库没有 workflow_publish", () => {
  it("同一进程并发首次送审只创建一条流程，默认一步直属主管", async () => {
    await addWorkflow("wf2");
    await Promise.all([WF, "wf2"].map((id) => submitWorkflowVersion(db, "editor", id, { baseRevision: 1 })));
    const flows = await db.approvalFlow.findMany({ where: { key: FLOW } });
    assert.equal(flows.length, 1);
    assert.equal(flows[0].system, true);
    assert.deepEqual((JSON.parse(flows[0].steps) as { approverType: string }[]).map((s) => s.approverType), ["manager"]);
    assert.equal(await db.approvalInstance.count({ where: { flowId: flows[0].id } }), 2);
  });

  it("两个进程同时送审：只有一条流程；同一流程只有一方成功", async () => {
    const other = fork(path.join(__dirname, "publish-process.ts"), { env: process.env });
    const reply = () => once(other, "message").then(([m]) => m as string | null);
    try {
      await reply();
      for (let round = 0; round < 6; round++) {
        await db.approvalInstance.deleteMany();
        await db.approvalFlow.deleteMany();
        await db.workflow.deleteMany();
        await addWorkflow(WF);
        await addWorkflow("wf2");
        const same = round % 2 === 0;
        const theirs = reply();
        other.send(same ? WF : "wf2");
        const mine = await submitWorkflowVersion(db, "editor", WF, { baseRevision: 1 }).then(() => null, String);
        const errors = [mine, await theirs].filter((e) => e !== null);
        assert.equal(errors.length, same ? 1 : 0, errors.join());
        if (same) assert.match(errors[0]!, /审批中/);
        assert.equal(await db.approvalFlow.count({ where: { key: FLOW } }), 1);
      }
    } finally {
      other.kill();
    }
  });
});

describe("权限与前置检查", () => {
  it("要有发布权限且角色够用；范围外与不存在一致", async () => {
    const tries: [string, string][] = [["viewer", "role_insufficient"], ["nopublish", "forbidden"], ["outsider", "not_found"]];
    for (const [userId, expected] of tries) {
      assert.equal(await code(() => submit(userId)), expected);
      assert.equal(await code(() => previewWorkflowPublish(db, userId, WF, { baseRevision: 1 })), expected);
      assert.equal(await code(() => rollbackWorkflowVersion(db, userId, WF, { versionId: "x" })), expected);
    }
    assert.equal(await code(() => listWorkflowVersions(db, "outsider", WF)), "not_found");
  });

  it("草稿没填完、已被别人更新、流程已归档都不能送审", async () => {
    assert.equal(await code(() => submit("editor", { baseRevision: 0 })), "draft_conflict");
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([]), set("a", ""), end()], ["start>a", "a>end"])) } });
    assert.equal(await code(() => submit()), "invalid_definition");
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([]), raw("h", "http", { method: "POST", url: "https://a.test", headers: [], body: "" }), end()], ["start>h", "h>end"])) } });
    assert.equal(await code(() => submit()), "invalid_definition", "执行器还不支持的节点不能发布");
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([]), raw("w", "ai", { agentId: "ghost", prompt: "写", output: { mode: "text" } }), end()], ["start>w", "w>end"])) } });
    assert.equal(await code(() => submit()), "invalid_definition", "运行身份用不了的助手");
    await db.workflow.update({ where: { id: WF }, data: { archivedAt: new Date() } });
    assert.equal(await code(() => submit()), "archived");
    assert.deepEqual([await db.workflowVersion.count(), await db.approvalInstance.count()], [0, 0]);
  });

  it("使用的助手固定在依赖快照里", async () => {
    await db.aiProvider.create({ data: { id: "p1", name: "p1", kind: "OPENAI_COMPATIBLE", baseUrl: "http://127.0.0.1:1", models: '["m1"]', defaultModel: "m1", scope: "SYSTEM" } });
    await db.user.create({ data: { id: "bot-w", email: "bot-w@x.test", name: "周报助手", passwordHash: "h", isBot: true, roleId: "role-owner" } });
    await db.aiAgent.create({ data: { id: "writer", botUserId: "bot-w", providerId: "p1", createdById: "owner", visibility: "ALL" } });
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([]), raw("w", "ai", { agentId: "writer", prompt: "写", output: { mode: "text" } }), end()], ["start>w", "w>end"])) } });
    const v = await submit();
    assert.deepEqual(JSON.parse((await version(v.id)).dependenciesJson), [{ kind: "agent", id: "writer", name: "周报助手", model: "m1" }]);
  });
});

describe("版本历史与预览", () => {
  it("新的在前，标出当前版本、修改说明与回滚来源；审批中的版本可从编辑器看到", async () => {
    const first = await publish();
    await publish("2");
    await rollbackWorkflowVersion(db, "owner", WF, { versionId: first.id, note: "退回" });
    const list = await listWorkflowVersions(db, "viewer", WF);
    assert.deepEqual(list.map((v) => [v.version, v.status, v.current, v.note, v.rollbackFrom, v.canRollback]), [
      [3, "PENDING", false, "退回", 1, false],
      [2, "APPROVED", true, null, null, false],
      [1, "APPROVED", false, null, null, false],
    ]);
    assert.equal((await listWorkflowVersions(db, "owner", WF))[2].canRollback, false, "有审批中的版本时不能回滚");
    const detail = await getWorkflow(db, "viewer", WF);
    assert.deepEqual([detail.publishedVersion, detail.pendingVersion?.version, detail.canPublish], [2, 3, false]);
    await act(detail.pendingVersion!.approvalId!, "boss", "REJECT");
    assert.equal((await listWorkflowVersions(db, "owner", WF))[2].canRollback, true);
  });

  it("预览不写任何数据，内容与送审单一致", async () => {
    const p = await previewWorkflowPublish(db, "editor", WF, { baseRevision: 1 });
    assert.deepEqual([p.currentVersion, p.nextVersion, p.runAs.name, p.sideEffects, p.steps.length], [null, 1, "editor", [], 1]);
    assert.deepEqual([await db.approvalFlow.count(), await db.workflowVersion.count(), await db.auditLog.count()], [0, 0, 0]);
  });
});

// ───────────── 送审单内容 ─────────────

const parsed = (nodes: RawNode[]) => {
  const r = parseDefinition(def(nodes, []));
  assert.ok(r.ok, JSON.stringify(r.issues));
  return r.definition;
};

describe("有副作用的操作逐项列明", () => {
  const DEPS: WorkflowDependency[] = [
    { kind: "skill", id: "s1", name: "风险评级", revision: 3, effect: "write" },
    { kind: "skill", id: "s2", name: "只读查询", revision: 1, effect: "read" },
    { kind: "mcp", serverId: "m1", serverName: "工单系统", toolName: "create_ticket", schemaHash: "h", effect: "write" },
    { kind: "mcp", serverId: "m1", serverName: "工单系统", toolName: "list_tickets", schemaHash: "h", effect: "read" },
  ];
  const http = (id: string, method: string, url: string) => raw(id, "http", { method, url, headers: [{ key: "Authorization", value: "Bearer 机密" }], body: "" });

  it("HTTP 写方法、MCP 写工具、Skill 修订号、OA 动作等级；只读的不列", () => {
    const items = summarizeVersionSideEffects(
      parsed([
        http("h1", "POST", 'https://api.test/{{ nodes.x ? "a" : "b" }}/orders?token=机密'),
        http("h2", "GET", "https://api.test/list"),
        raw("t1", "mcp", { serverId: "m1", toolName: "create_ticket", args: [] }),
        raw("t2", "mcp", { serverId: "m1", toolName: "list_tickets", args: [] }),
        raw("t3", "mcp", { serverId: "m9", toolName: "unknown", args: [] }),
        raw("k1", "skill", { skillId: "s1", args: [] }),
        raw("k2", "skill", { skillId: "s2", args: [] }),
        action("o0", "im_list_conversations"),
        action("o1", "im_update_conversation_pref"),
        action("o2", "im_create_group"),
        action("o3", "oa_decide_approval"),
        action("o4", "docs_create_page"),
      ]),
      DEPS,
    );
    assert.deepEqual(items.map((i) => [i.nodeId, i.kind, i.risks.join("/")]), [
      ["h1", "http", ""],
      ["t1", "mcp", ""],
      ["t3", "mcp", ""],
      ["k1", "skill", ""],
      ["o1", "action", "L1"],
      ["o2", "action", "L2"],
      ["o3", "action", "L3"],
      ["o4", "action", "L1/L2"],
    ]);
    const of = (id: string) => items.find((i) => i.nodeId === id)!;
    assert.equal(of("h1").target, 'POST https://api.test/{{ nodes.x ? "a" : "b" }}/orders?…');
    assert.equal(of("t1").target, "工单系统 · create_ticket");
    assert.match(of("t3").target, /m9 · unknown（未登记）/);
    assert.equal(of("k1").target, "风险评级 · r3");
    assert.match(of("h1").handling, /审批通过即授权/);
    assert.match(of("o1").handling, /自动执行/);
    assert.match(of("o2").handling, /待拍板/);
    assert.match(of("o3").handling, /待拍板/);
    assert.ok(!JSON.stringify(items).includes("机密"), "请求头与查询参数不进审批单");
  });

  const shown = (items: readonly SideEffectItem[]) => renderToStaticMarkup(createElement(SideEffectList, { items })).replace(/<[^>]+>/g, "");

  it("OA 动作写明所属模块；没有 module 的仍写「OA 动作」，子流程里的同样", () => {
    const inner = parsed([raw("a", "action", { module: "crm", actionKey: "crm_record_payment", args: [] }), action("b", "crm_record_payment")]);
    const effects = summarizeVersionSideEffects(inner, []);
    assert.deepEqual(effects.map((i) => i.module), ["crm", undefined]);
    assert.ok(!("module" in effects[1]), "旧节点的审批单数据与以前相同");
    const nested = summarizeVersionSideEffects(parsed([raw("s", "subflow", { workflowId: "w2", args: [] })]), [{ kind: "subflow", id: "w2", name: "收款", versionId: "v", version: 1, effects }]);
    for (const items of [effects, nested]) {
      assert.match(shown([items[0]]), /CRM 客户商机 · 登记回款/);
      assert.match(shown([items[0]]), /L3/);
      assert.match(sideEffectLine(items[0]), /：CRM 客户商机 登记回款（L3）/);
      assert.match(shown([items[1]]), /OA 动作 · 登记回款/);
      assert.match(sideEffectLine(items[1]), /：OA 动作 登记回款（L3）/);
    }
  });

  it("以前存下的审批单照旧逐项显示；module 不认识时写「OA 动作」，不退回文字版", () => {
    const old = readSideEffectItems(legacy)!;
    assert.deepEqual(old, legacy.sideEffectItems);
    assert.equal(old.map((i, n) => `${n + 1}. ${sideEffectLine(i)}`).join("\n"), legacy.sideEffects);
    const html = shown(old);
    for (const text of ["建待办", "OA 动作 · 创建任务", "OA 动作 · 发布公告"]) assert.ok(html.includes(text), text);
    for (const unknown of ["erp", "toString", 1, null]) {
      const items = readSideEffectItems({ sideEffectItems: legacy.sideEffectItems.map((i) => ({ ...i, module: unknown })) });
      assert.equal(items && shown(items), html, String(unknown));
    }
  });

  it("提交人没有权限的动作：带 module 一样拒绝送审，说明相同", async () => {
    const refusal = async (config: object) => {
      const nodes = [start([]), raw("a", "action", { ...config, actionKey: "crm_record_payment", args: [] }), end()];
      await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def(nodes, ["start>a", "a>end"])) } });
      return submit().then(() => null, (e: WorkflowDefinitionError) => ({ code: e.code, message: e.message, issues: e.issues }));
    };
    const [bare, tagged] = [await refusal({}), await refusal({ module: "crm" })];
    assert.equal(bare?.code, "invalid_definition");
    assert.match(JSON.stringify(bare), /没有权限执行/);
    assert.deepEqual(tagged, bare);
    assert.equal(await db.workflowVersion.count(), 0);
  });

  it("循环里的操作注明可能执行多次", () => {
    const items = summarizeVersionSideEffects(parsed([each("l", "[1]"), { ...http("h", "DELETE", "https://a.test/x"), parentId: "l" }]), []);
    assert.deepEqual(items.map((i) => [i.nodeId, i.inLoop]), [["h", true]]);
  });

  it("审批单里写明每一项、运行身份与无人值守规则，标题带数量", async () => {
    const put = http("h", "PUT", "/orders");
    const nodes = [start([{ key: "people", type: { type: "array", items: str } }]), { ...put, config: { ...put.config, connectionId: "c1", headers: [] } }, action("o", "im_create_group", [{ key: "name", value: '"群"' }, { key: "members", value: "nodes.start.people" }]), end()];
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def(nodes, ["start>h", "h>o", "o>end"])) } });
    const preview = () => previewWorkflowPublish(db, "editor", WF, { baseRevision: 1 }, { stage: "B" });
    assert.equal(await code(preview), "invalid_definition", "HTTP 连接没有登记");
    await db.workflowConnection.create({ data: { id: "c1", name: "订单系统", baseUrl: "https://api.test/v1", allowedMethodsJson: '["PUT"]', allowedPathPrefixesJson: '["/orders"]', enabled: false, createdById: "owner" } });
    assert.equal(await code(preview), "invalid_definition", "HTTP 连接已停用");
    await db.workflowConnection.update({ where: { id: "c1" }, data: { enabled: true } });
    const p = await preview();
    assert.deepEqual(p.dependencies, [{ kind: "http", id: "c1", name: "订单系统", baseUrl: "https://api.test/v1" }]);
    const v = await submitWorkflowVersion(db, "editor", WF, { baseRevision: 1, note: "接入订单" }, { stage: "B" });
    const inst = await instance(v.approvalId!);
    const form = JSON.parse(inst.formData) as Record<string, unknown>;
    assert.deepEqual(form.sideEffectItems, p.sideEffects);
    assert.equal(p.sideEffects.length, 2);
    // 审批详情页按逐项数据渲染，数据不完整时退回文字
    const html = renderToStaticMarkup(createElement(SideEffectList, { items: readSideEffectItems(form)! }));
    for (const text of ["PUT 订单系统 https://api.test/v1/orders", "审批通过即授权", "创建群聊", "L2", "待拍板"]) assert.ok(html.includes(text), text);
    assert.equal(readSideEffectItems({ sideEffectItems: [{ kind: "http" }] }), null);
    assert.match(String(form.sideEffects), /PUT 订单系统 https:\/\/api\.test\/v1\/orders[\s\S]*创建群聊[\s\S]*L2/);
    assert.match(String(form.runAs), /editor.*提交发布的人/);
    assert.match(String(form.unattended), /L1[\s\S]*自动执行[\s\S]*L2[\s\S]*L3[\s\S]*待拍板/);
    assert.equal(form.note, "接入订单");
    assert.match(inst.title, /周报汇总.*v1.*2 项/);
    // 其他展示审批单的地方按 formSchema 显示文字，都要能看到
    const names = (JSON.parse(inst.flow.formSchema) as { name: string }[]).map((f) => f.name);
    for (const key of ["version", "runAs", "sideEffects", "unattended", "note"]) assert.ok(names.includes(key), key);
  });
});

it("审批详情：工作流的审批单不能重新发起，审计动作都有中文名", () => {
  const base = { applicantId: "u", status: "REJECTED", flow: { system: false, enabled: true } };
  assert.equal(canResubmitApproval({ ...base, bizType: null }, "u"), true);
  for (const bizType of ["workflow_version", "workflow_node"]) assert.equal(canResubmitApproval({ ...base, bizType }, "u"), false);
  assert.equal(canResubmitApproval({ ...base, bizType: null }, "x"), false);
  assert.equal(canResubmitApproval({ ...base, bizType: null, flow: { system: true, enabled: true } }, "u"), false);
  assert.equal(canResubmitApproval({ ...base, bizType: null, status: "PENDING" }, "u"), false);
  for (const a of ["workflow_version_submitted", "workflow_version_published", "workflow_version_rejected", "workflow_version_withdrawn", "self_approved"]) assert.notEqual(auditActionLabel(a), a);
});
