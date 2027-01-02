// 免审发布与回滚例外：直接生效、留审计、预览与提交不一致时拒绝
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { auditActionLabel } from "@/lib/audit-labels";
import { db } from "@/lib/db";
import { actOnApproval } from "@/lib/services/approval";
import { WorkflowDefinitionError } from "@/lib/workflow/server/definitions";
import { listWorkflowVersions, previewWorkflowPublish, rollbackWorkflowVersion, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { def, end, raw, set, start, type RawNode } from "./core/helpers";

const WF = "wf";
const draft = (...nodes: RawNode[]) => def([start([]), ...nodes, end()], ["start", ...nodes.map((n) => n.id), "end"].slice(1).map((id, i) => `${["start", ...nodes.map((n) => n.id)][i]}>${id}`));
const clean = (value = "1") => draft(set("a", value));
const mcp = () => draft(raw("m", "mcp", { serverId: "s", toolName: "list", args: [] }));
const skill = () => draft(raw("k", "skill", { skillId: "sk", args: [] }));

before(async () => {
  await db.department.create({ data: { id: "dept", name: "研发" } });
  for (const id of ["boss", "owner", "mate"]) {
    await db.role.create({ data: { id: `r-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(["oa:view", "workflow:view", "workflow:edit", "workflow:run", "workflow:publish"]), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `r-${id}`, departmentId: "dept" } });
  }
  await db.department.update({ where: { id: "dept" }, data: { managerId: "boss" } });
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
});

beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.approvalFlow.deleteMany();
  await db.auditLog.deleteMany();
  await db.workflowMcpServer.deleteMany();
  await db.workflowSkill.deleteMany();
  await db.workflow.create({ data: { id: WF, name: "日报", ownerId: "owner", draftJson: JSON.stringify(clean()), draftRevision: 1 } });
  await db.workflowMcpServer.create({ data: { id: "s", name: "工单", url: "https://mcp.test/", createdById: "boss", tools: { create: { name: "list", schemaHash: "h1", enabled: true, effect: "read" } } } });
  await db.workflowSkill.create({ data: { id: "sk", name: "查工单", kind: "mcp", createdById: "boss", revisions: { create: { revision: 1, configJson: JSON.stringify({ serverId: "s", toolName: "list", args: [] }), createdById: "boss" } } } });
});

const workflow = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const setDraft = (d: unknown) => db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(d), draftRevision: { increment: 1 } } });
const submit = async (extra: { note?: string; expectedMode?: "review" | "exempt" | "rollback" } = {}) => submitWorkflowVersion(db, "owner", WF, { baseRevision: (await workflow()).draftRevision, ...extra });
const rollback = (versionId: string, note?: string) => rollbackWorkflowVersion(db, "owner", WF, { versionId, note });
const approve = async (approvalId: string) => {
  const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: approvalId, status: "PENDING" } });
  await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: task.approverId, action: "APPROVE" }));
};
const addMate = () => db.workflowMember.create({ data: { workflowId: WF, userId: "mate", role: "VIEWER" } });
const exemptions = () => db.auditLog.findMany({ where: { entityType: "workflow_version" } });
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: WorkflowDefinitionError) => e.code);
/** 送审并由主管批准，返回版本 */
async function approved(d: unknown) {
  await setDraft(d);
  const v = await submit();
  assert.equal(v.mode, "review");
  await approve(v.approvalId!);
  return v;
}

describe("免审发布", () => {
  it("立即生效，没有审批单，恰好一条免审审计，说明在版本历史里可见", async () => {
    const p = await previewWorkflowPublish(db, "owner", WF, { baseRevision: 1 });
    assert.deepEqual([p.tier.mode, p.steps], ["exempt", []]);
    const v = await submit({ note: "改了措辞", expectedMode: p.tier.mode });
    const row = await db.workflowVersion.findUniqueOrThrow({ where: { id: v.id } });
    assert.deepEqual([v.mode, v.approvalId, row.status, row.approvalInstanceId, row.runAsUserId], ["exempt", null, "APPROVED", null, "owner"]);
    assert.equal(row.contentHash, definitionHash(JSON.parse(row.definitionJson)));
    assert.equal((await workflow()).publishedVersionId, v.id);
    assert.equal(await db.approvalInstance.count(), 0);
    const [audit, ...rest] = await exemptions();
    assert.deepEqual([audit.entityId, audit.action, audit.userId, rest.length], [v.id, "workflow_version_exempt", "owner", 0]);
    assert.equal(auditActionLabel(audit.action), "免审发布");
    const [item] = await listWorkflowVersions(db, "owner", WF);
    assert.equal(item.exemption, audit.detail);
    assert.match(item.exemption!, /免审发布.*改了措辞/);
  });

  it("预览后加了成员：拒绝提交，不留版本也不留审计", async () => {
    await addMate();
    assert.equal(await refusal(submit({ expectedMode: "exempt" })), "publish_mode_changed");
    assert.deepEqual([await db.workflowVersion.count(), (await exemptions()).length, (await workflow()).publishedVersionId], [0, 0, null]);
    assert.equal((await submit({ expectedMode: "review" })).mode, "review");
  });

  it("「工作流发布」停用时免审也不能发布；没有步骤只拦必审", async () => {
    await db.approvalFlow.create({ data: { key: "workflow_publish", name: "工作流发布", system: true, enabled: false, steps: "[]" } });
    assert.equal(await refusal(submit()), "approval_unavailable");
    await db.approvalFlow.updateMany({ data: { enabled: true } });
    assert.equal((await submit()).mode, "exempt");
    await addMate();
    assert.equal(await refusal(submit()), "approval_unavailable");
  });

  it("送审单写明需要审批的原因", async () => {
    await setDraft(mcp());
    const v = await submit();
    const { formData } = await db.approvalInstance.findUniqueOrThrow({ where: { id: v.approvalId! } });
    assert.match((JSON.parse(formData) as { reviewReasons: string }).reviewReasons, /^1\. m：.*MCP/);
  });
});

describe("子流程", () => {
  const sub = async (owner = "owner", d: unknown = clean(), deps: unknown[] = []) => {
    await db.workflow.create({ data: { id: "child", name: "子流程", ownerId: owner, enabled: true, ...(owner === "owner" ? {} : { members: { create: { userId: "owner", role: "RUNNER" } } }) } });
    const v = await db.workflowVersion.create({ data: { workflowId: "child", version: 1, status: "APPROVED", definitionJson: JSON.stringify(d), contentHash: definitionHash(d), dependenciesJson: JSON.stringify(deps), runAsUserId: owner, submittedById: owner } });
    await db.workflow.update({ where: { id: "child" }, data: { publishedVersionId: v.id } });
    await setDraft(draft(raw("call", "subflow", { workflowId: "child", args: [] })));
  };
  const tier = async () => (await previewWorkflowPublish(db, "owner", WF, { baseRevision: 2 })).tier;

  it("本人独占且干净的子流程免审", async () => {
    await sub();
    assert.equal((await tier()).mode, "exempt");
  });

  it("锁定的版本里有只读的 MCP：父流程必审，虽然它不算有副作用", async () => {
    await sub("owner", mcp(), [{ kind: "mcp", serverId: "s", serverName: "工单", toolName: "list", schemaHash: "h1", effect: "read" }]);
    const p = await previewWorkflowPublish(db, "owner", WF, { baseRevision: 2 });
    assert.deepEqual(p.sideEffects, []);
    assert.deepEqual([p.tier.mode, p.tier.reasons.map((r) => r.nodeName)], ["review", ["call › m"]]);
  });

  it("子流程有其他成员：必审", async () => {
    await sub();
    await db.workflowMember.create({ data: { workflowId: "child", userId: "mate", role: "VIEWER" } });
    assert.deepEqual((await tier()).reasons.map((r) => r.rule), ["shared"]);
  });
});

describe("回滚例外", () => {
  it("真人批过、内容能力身份都没变：直接生效并记下来源", async () => {
    const first = await approved(mcp());
    await setDraft(clean("2"));
    await submit();
    const back = await rollback(first.id, "新版有问题");
    assert.deepEqual([back.mode, back.approvalId, (await workflow()).publishedVersionId], ["rollback", null, back.id]);
    const [item] = await listWorkflowVersions(db, "owner", WF);
    assert.match(item.exemption!, /回滚到 v1，免审回滚.*新版有问题/);
  });

  it("来源自己是回滚例外，同内容的版本有真人批过：仍可例外", async () => {
    const first = await approved(mcp());
    await setDraft(clean("2"));
    await submit();
    const back = await rollback(first.id);
    await submit();
    assert.equal((await rollback(back.id)).mode, "rollback");
  });

  it("来源是免审版本、没有人批过：按普通规则，加了成员就必审", async () => {
    const first = await submit();
    await setDraft(clean("2"));
    await submit();
    await addMate();
    const back = await rollback(first.id);
    assert.deepEqual([back.mode, back.approvalId !== null], ["review", true]);
  });

  it("审批单通过但没有人点过同意：不算真人审批", async () => {
    const first = await approved(mcp());
    await db.approvalTask.deleteMany();
    await setDraft(clean("2"));
    await submit();
    assert.equal((await rollback(first.id)).mode, "review");
  });

  it("超级管理员自己批过的算真人审批过", async () => {
    await db.role.update({ where: { id: "r-owner" }, data: { permissions: JSON.stringify(["admin"]), key: "admin" } });
    await db.approvalFlow.create({ data: { key: "workflow_publish", name: "工作流发布", system: true, steps: JSON.stringify([{ name: "审批", approverType: "user", approverId: "owner" }]) } });
    try {
      const first = await approved(mcp());
      await setDraft(clean("2"));
      await submit();
      assert.equal((await rollback(first.id)).mode, "rollback");
    } finally {
      await db.role.update({ where: { id: "r-owner" }, data: { permissions: JSON.stringify(["oa:view", "workflow:view", "workflow:edit", "workflow:run", "workflow:publish"]), key: "k-owner" } });
    }
  });

  it("能力快照变了：不走例外", async () => {
    const first = await approved(skill());
    await setDraft(clean("2"));
    await submit();
    await db.workflowSkill.update({ where: { id: "sk" }, data: { name: "改过名的技能" } });
    assert.equal((await rollback(first.id)).mode, "review");
  });

  it("换了人操作：运行身份不同，不走例外", async () => {
    const first = await approved(mcp());
    await setDraft(clean("2"));
    await submit();
    await db.workflow.update({ where: { id: WF }, data: { ownerId: "mate" } });
    assert.equal((await rollbackWorkflowVersion(db, "mate", WF, { versionId: first.id })).mode, "review");
  });
});
