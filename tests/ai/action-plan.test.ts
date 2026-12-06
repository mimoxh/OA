/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
// 多步复合执行计划（AiActionPlan / propose_action_plan）：提交预检、$step 引用、勾选过滤、L3 硬门禁、中途失败重试、撤销、审计、Hermes MCP 同源
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getTaskHref } from "@/lib/pms/links";
import { getOrCreateDirect } from "@/lib/im/service";
import type { Card } from "@/lib/im/types";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { handleMcpHttp, issueMcpCredential, issueMcpGrant, type McpToolResult } from "@/lib/ai/mcp";
import { AI_ACTION_NAMES, AI_PLAN_STEP_ACTIONS, aiActionMeta } from "@/lib/ai/actions/catalog";
import { actionParameters, normalizeArgs } from "@/lib/ai/actions/registry";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { approveActionPlan, cancelActionPlan, PlanError, planSteps, retryActionPlan } from "@/lib/ai/actions/plan";
import { mcpToolDefs } from "@/lib/ai/tools";
import { toGeminiSchema } from "@/lib/ai/client";
import { AI_CAPABILITY_NAMES, MCP_SESSION_ARG } from "@/lib/ai/shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const FULL = ["docs:view", "docs:edit", "pms:view", "crm:view", "crm:write", "oa:view", "ai:use"];
const tomorrow = () => {
  const d = new Date(Date.now() + 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: FULL, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "bob", perms: FULL, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
  ]);
  Object.assign(ids, f.ids);
  ids.custA = (await db.customer.create({ data: { code: "CUS-PA", name: "甲科技", ownerId: ids.alice } })).id;
  ids.opp = (await db.opportunity.create({ data: { name: "甲科技一期", customerId: ids.custA, amount: 100000, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } })).id;
  const flow = await db.approvalFlow.create({ data: { key: "expense_p", name: "费用报销", formSchema: JSON.stringify([{ name: "amount", label: "金额", type: "number" }]), steps: "[]" } });
  const mkApproval = async (no: string) =>
    (
      await db.approvalInstance.create({
        data: { no, flowId: flow.id, title: `报销 ${no}`, applicantId: ids.bob, formData: JSON.stringify({ amount: 800 }), tasks: { create: [{ step: 0, stepName: "主管审批", approverId: ids.alice }] } },
      })
    ).id;
  ids.ap1 = await mkApproval("EXP-P1");
  ids.ap2 = await mkApproval("EXP-P2");
});

after(() => f.close());

const propose = async (key: string, input: Record<string, unknown>, enabled?: readonly string[]) => f.call(await f.ctx(key), "propose_action_plan", input, enabled);
const planOf = (id: string) => db.aiActionPlan.findUniqueOrThrow({ where: { id } });
const cardOf = async (id: string) => {
  const p = await planOf(id);
  return JSON.parse((await db.message.findUniqueOrThrow({ where: { id: p.messageId! } })).content) as Card;
};
const todo = (title: string) => ({ action: "pms_create_task", args: { title } });

describe("propose_action_plan：目录、Schema 与 MCP 同源", () => {
  it("计划元动作单独成域、按步骤动态判级；步骤只能是写动作（不含读动作与计划自身）", () => {
    const meta = aiActionMeta("propose_action_plan")!;
    assert.equal(meta.domain, "plan");
    assert.equal(meta.access, "write");
    assert.equal(meta.risk, "dynamic");
    assert.ok(!AI_PLAN_STEP_ACTIONS.includes("propose_action_plan" as never));
    assert.ok(!AI_PLAN_STEP_ACTIONS.includes("docs_search" as never));
    assert.ok(AI_PLAN_STEP_ACTIONS.includes("oa_decide_approval") && AI_PLAN_STEP_ACTIONS.includes("docs_patch_content"));
    const s = actionParameters("propose_action_plan") as any;
    assert.equal(s.additionalProperties, false);
    assert.equal(s.properties.steps.minItems, 2);
    assert.equal(s.properties.steps.maxItems, 8);
    assert.deepEqual([...s.properties.steps.items.properties.action.enum].sort(), [...AI_PLAN_STEP_ACTIONS].sort());
    assert.match(s.properties.steps.description, /pms_create_task: id\/taskId\/projectId\/title\/href/);
    assert.equal(toGeminiSchema(s).type, "OBJECT");
  });

  it("MCP tools/list 同源导出计划工具（必填 oa_session）；Gemini 把 args 传成 JSON 字符串时也能解析", () => {
    const def = mcpToolDefs(["propose_action_plan"], MCP_SESSION_ARG)[0];
    assert.equal(def.name, "propose_action_plan");
    assert.ok((def.inputSchema.required as string[]).includes(MCP_SESSION_ARG));
    assert.ok((def.inputSchema.required as string[]).includes("steps"));
    const n = normalizeArgs("propose_action_plan", { title: "x", steps: '[{"action":"pms_create_task","args":"{\\"title\\":\\"a\\"}"},{"action":"pms_create_task","args":{"title":"b"},"title":null}]' });
    assert.deepEqual(n.steps, [
      { action: "pms_create_task", args: { title: "a" } },
      { action: "pms_create_task", args: { title: "b" } },
    ]);
  });
});

describe("提交复合计划：静态步骤先行 prepare，依赖步骤做 Schema 与动作级预检", () => {
  it("生成计划卡（不执行任何步骤）：步骤风险、预览与审计", async () => {
    const r = await propose("alice", {
      title: "文档要点转待办并约评审",
      summary: "把要点拆成待办，并约评审会",
      steps: [todo("整理接口清单"), { action: "calendar_create_event", args: { title: "方案评审", startAt: `${tomorrow()} 15:00`, durationMinutes: 60 }, title: "约明天下午 3 点评审" }],
    });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "pending_confirmation");
    assert.deepEqual(r.result.steps.map((s: any) => s.risk), ["L1", "L2"]);
    const plan = await planOf(r.result.planId);
    assert.equal(plan.status, "PENDING");
    assert.equal(plan.userId, ids.alice);
    assert.equal(plan.source, "im");
    const card = await cardOf(plan.id);
    assert.equal(card.template, "ai_plan");
    assert.equal(card.plan!.steps.length, 2);
    assert.equal(card.plan!.steps[1].title, "约明天下午 3 点评审");
    assert.equal(card.plan!.steps[1].domainEmoji, "📅");
    assert.ok(card.plan!.steps[1].fields!.some((x) => x.label === "时间"));
    assert.equal(await db.task.count({ where: { title: "整理接口清单" } }), 0, "提交时不执行");
    assert.equal(await db.calendarEvent.count({ where: { title: "方案评审" } }), 0);
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_plan", entityId: plan.id, action: "proposed" } }), 1);
  });

  it("$step 引用前序产出：依赖步骤标为动态、记录依赖，卡片参数以「‹第 N 步·字段›」展示", async () => {
    const r = await propose("alice", { title: "拆子任务", steps: [todo("上线准备"), { action: "pms_create_task", args: { title: "回归测试", parentId: "{{$step.0.taskId}}" } }] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    const steps = planSteps(await planOf(r.result.planId));
    assert.equal(steps[1].prepared, false);
    assert.deepEqual(steps[1].dependsOn, [0]);
    assert.equal(steps[1].risk, null);
    const card = await cardOf(r.result.planId);
    assert.ok(card.plan!.steps[1].args!.some((a) => a.value === "‹第 1 步·taskId›"), JSON.stringify(card.plan!.steps[1].args));
  });

  it("提交校验：步数 2~8、只能是写动作、只能引用前面步骤的已声明产出、必须是已启用动作、静态步骤预检失败带步骤序号；都不落库", async () => {
    const before = await db.aiActionPlan.count();
    const bad = async (input: Record<string, unknown>, re: RegExp, enabled?: readonly string[]) => {
      const r = await propose("alice", input, enabled);
      assert.equal(r.ok, false, JSON.stringify(r.result));
      assert.match(r.result.error, re);
    };
    await bad({ title: "x", steps: [todo("a")] }, /参数不合法/);
    await bad({ title: "x", steps: Array.from({ length: 9 }, (_, i) => todo(`t${i}`)) }, /参数不合法/);
    await bad({ title: "x", steps: [todo("a"), { action: "docs_search", args: { query: "x" } }] }, /参数不合法/);
    await bad({ title: "x", steps: [todo("a"), { action: "propose_action_plan", args: {} }] }, /参数不合法/);
    await bad({ title: "x", steps: [{ action: "pms_create_task", args: { title: "a", parentId: "{{$step.1.taskId}}" } }, todo("b")] }, /只能引用前面步骤/);
    await bad({ title: "x", steps: [todo("a"), { action: "pms_create_task", args: { title: "b", parentId: "{{$step.0.customerId}}" } }] }, /不是第 1 步的产出/);
    await bad({ title: "x", steps: [todo("a"), { action: "pms_update_task", args: { taskId: "no_such_task", status: "DONE" } }] }, /第 2 步（更新任务）：任务不存在或当前用户无权查看/);
    await bad({ title: "x", steps: [todo("a"), todo("b")] }, /该助手没有启用这个动作/, AI_CAPABILITY_NAMES.filter((n) => n !== "pms_create_task" && n !== "draft_todo_task"));
    const outside = await f.call(await f.ctx("alice", { chat: false }), "propose_action_plan", { title: "x", steps: [todo("a"), todo("b")] });
    assert.equal(outside.ok, false);
    assert.equal(await db.aiActionPlan.count(), before);
  });
});

describe("批准并按序执行", () => {
  it("按序执行并把前序产出代入后续步骤；每步落执行记录与审计；计划卡实时显示每步状态", async () => {
    const r = await propose("alice", {
      title: "建父任务与子任务",
      steps: [todo("发布 2.0"), { action: "pms_create_task", args: { title: "写发布说明", parentId: "{{$step.0.taskId}}", description: "父任务：{{$step.0.href}}" } }],
    });
    const plan = await approveActionPlan(db, r.result.planId, ids.alice);
    assert.equal(plan.status, "COMPLETED");
    assert.ok(plan.finishedAt);
    const parent = await db.task.findFirstOrThrow({ where: { title: "发布 2.0" } });
    const child = await db.task.findFirstOrThrow({ where: { title: "写发布说明" } });
    assert.equal(child.parentId, parent.id, "子任务的 parentId 来自第 1 步的产出");
    assert.ok(child.description?.includes(`父任务：${getTaskHref(parent)}`), `父任务链接应为 ${getTaskHref(parent)}，实际：${child.description}`);
    const drafts = await db.aiActionDraft.findMany({ where: { planId: plan.id }, orderBy: { planStep: "asc" } });
    assert.deepEqual(drafts.map((d) => [d.planStep, d.status, d.riskLevel, d.executionMode]), [
      [0, "CONFIRMED", "L1", "direct"],
      [1, "CONFIRMED", "L1", "direct"],
    ]);
    const actions = (await db.auditLog.findMany({ where: { entityType: "ai_plan", entityId: plan.id }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    assert.deepEqual(actions, ["proposed", "approved", "completed"]);
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_draft", entityId: { in: drafts.map((d) => d.id) }, action: "executed" } }), 2);
    const card = await cardOf(plan.id);
    assert.equal(card.status!.label, "已完成");
    assert.deepEqual(card.plan!.steps.map((s) => s.status), ["succeeded", "succeeded"]);
    assert.ok(card.plan!.steps.every((s) => s.undoUntil && s.result?.href));
    await assert.rejects(approveActionPlan(db, plan.id, ids.alice), /该计划已处理/);
  });

  it("取消勾选：未勾选步骤跳过，依赖它的后续步骤自动跳过；至少勾选一步", async () => {
    const r = await propose("alice", {
      title: "勾选过滤",
      steps: [todo("勾选-A"), todo("勾选-B"), { action: "pms_create_task", args: { title: "勾选-C", parentId: "{{$step.1.taskId}}" } }],
    });
    await assert.rejects(approveActionPlan(db, r.result.planId, ids.alice, { steps: [] }), /至少勾选一个/);
    const plan = await approveActionPlan(db, r.result.planId, ids.alice, { steps: [0, 2] });
    assert.equal(plan.status, "COMPLETED");
    const steps = planSteps(plan);
    assert.deepEqual(steps.map((s) => s.status), ["succeeded", "skipped", "skipped"]);
    assert.equal(steps[1].error, "未勾选");
    assert.equal(steps[2].error, "依赖的第 2 步未勾选");
    assert.equal(await db.task.count({ where: { title: { startsWith: "勾选-" } } }), 1);
  });

  it("L3 硬门禁：含审批决定的计划必须二次强确认，驳回必须填写理由；强确认后才执行", async () => {
    const r = await propose("alice", { title: "处理报销并跟进", steps: [{ action: "oa_decide_approval", args: { instanceId: ids.ap1, decision: "approve" } }, todo("跟进报销付款")] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.steps[0].risk, "L3");
    assert.match(r.result.note, /二次强确认/);
    await assert.rejects(approveActionPlan(db, r.result.planId, ids.alice), (e) => e instanceof PlanError && /第 1 步.*二次强确认/.test(e.message));
    await assert.rejects(approveActionPlan(db, r.result.planId, ids.alice, { strong: true, decisions: { 0: "reject" } }), /驳回审批必须填写理由/);
    assert.equal((await planOf(r.result.planId)).status, "PENDING", "门禁拦截不改变计划状态");
    assert.equal((await db.approvalTask.findFirstOrThrow({ where: { instanceId: ids.ap1 } })).status, "PENDING");
    const plan = await approveActionPlan(db, r.result.planId, ids.alice, { strong: true, reasons: { 0: "票据齐全" } });
    assert.equal(plan.status, "COMPLETED");
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.ap1 } })).status, "APPROVED");
    const d = await db.aiActionDraft.findFirstOrThrow({ where: { planId: plan.id, planStep: 0 } });
    assert.deepEqual([d.riskLevel, d.executionMode, d.undoJson], ["L3", "strong", null]);
    assert.match((await db.auditLog.findFirstOrThrow({ where: { entityType: "ai_plan", entityId: plan.id, action: "approved" } })).detail ?? "", /二次强确认/);
  });

  it("驳回路径：改选驳回并填写理由后执行", async () => {
    const r = await propose("alice", { title: "驳回报销", steps: [{ action: "oa_decide_approval", args: { instanceId: ids.ap2, decision: "approve" } }, todo("通知申请人补票")] });
    const plan = await approveActionPlan(db, r.result.planId, ids.alice, { strong: true, decisions: { 0: "reject" }, reasons: { 0: "缺少发票" } });
    assert.equal(plan.status, "COMPLETED");
    const inst = await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.ap2 }, include: { tasks: true } });
    assert.equal(inst.status, "REJECTED");
    assert.equal(inst.tasks[0].comment, "缺少发票");
  });

  it("中途失败：保留已完成步骤（L1 可撤销），计划记为部分失败；修正后「重试剩余步骤」从失败处继续，不重复执行", async () => {
    const r = await propose("alice", {
      title: "推进商机并建任务",
      steps: [todo("重试-整理需求"), { action: "crm_change_opportunity_stage", args: { opportunity: ids.opp, stage: "NEGOTIATION" } }, { action: "pms_create_task", args: { title: "重试-准备合同", description: "商机：{{$step.1.href}}" } }],
    });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    // 批准前商机已被他人推进到同一阶段：第 2 步执行时重新 prepare 发现无需变更
    await db.opportunity.update({ where: { id: ids.opp }, data: { stage: "NEGOTIATION" } });
    const failed = await approveActionPlan(db, r.result.planId, ids.alice);
    assert.equal(failed.status, "PARTIAL_FAILED");
    assert.equal(failed.currentStep, 1);
    assert.match(failed.error ?? "", /商机已处于「商务谈判」阶段/);
    assert.deepEqual(planSteps(failed).map((s) => s.status), ["succeeded", "failed", "pending"]);
    const card = await cardOf(failed.id);
    assert.equal(card.status!.label, "部分失败");
    assert.ok(card.plan!.steps[0].undoUntil, "已完成的 L1 步骤可撤销");
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_plan", entityId: failed.id, action: "step_failed" } }), 1);
    await assert.rejects(approveActionPlan(db, failed.id, ids.alice), /该计划已处理/);
    await db.opportunity.update({ where: { id: ids.opp }, data: { stage: "PROPOSAL" } });
    const done = await retryActionPlan(db, failed.id, ids.alice);
    assert.equal(done.status, "COMPLETED");
    assert.equal(await db.task.count({ where: { title: "重试-整理需求" } }), 1, "已完成的步骤不重复执行");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "NEGOTIATION");
    assert.match((await db.task.findFirstOrThrow({ where: { title: "重试-准备合同" } })).description ?? "", new RegExp(`/crm/opportunities/${ids.opp}`));
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_plan", entityId: failed.id, action: "retried" } }), 1);
    await assert.rejects(retryActionPlan(db, failed.id, ids.alice), /只有中途失败的计划可以重试/);
  });

  it("计划中的 L1 步骤可单独撤销（仅本人、10 分钟内），计划卡显示「已撤销」", async () => {
    const r = await propose("alice", { title: "撤销步骤", steps: [todo("撤销-A"), todo("撤销-B")] });
    const plan = await approveActionPlan(db, r.result.planId, ids.alice);
    const step0 = planSteps(plan)[0];
    await assert.rejects(undoActionDraft(db, step0.draftId!, ids.bob), /只有发起人本人可以撤销/);
    const u = await undoActionDraft(db, step0.draftId!, ids.alice);
    assert.equal(u.status, "UNDONE");
    assert.equal(await db.task.count({ where: { title: "撤销-A" } }), 0);
    const card = await cardOf(plan.id);
    assert.deepEqual(card.plan!.steps.map((s) => s.status), ["undone", "succeeded"]);
    assert.equal(card.plan!.steps[0].undoUntil, null);
  });

  it("执行时以批准人当前权限重新预检：提交后被收回权限的步骤失败，不越权执行", async () => {
    const r = await propose("alice", { title: "记跟进", steps: [todo("权限-A"), { action: "crm_create_followup", args: { customer: ids.custA, content: "电话回访" } }] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    const role = await db.role.findFirstOrThrow({ where: { key: "r-alice" } });
    await db.role.update({ where: { id: role.id }, data: { permissions: JSON.stringify(FULL.filter((x) => x !== "crm:write")) } });
    try {
      const plan = await approveActionPlan(db, r.result.planId, ids.alice);
      assert.equal(plan.status, "PARTIAL_FAILED");
      assert.match(planSteps(plan)[1].error ?? "", /编辑权限/);
      assert.equal(await db.followUp.count({ where: { content: "电话回访" } }), 0);
    } finally {
      await db.role.update({ where: { id: role.id }, data: { permissions: JSON.stringify(FULL) } });
    }
  });

  it("取消 / 终止：待批准计划取消后不能再批准；部分失败的计划终止后已完成步骤保留", async () => {
    const a = await propose("alice", { title: "取消我", steps: [todo("取消-A"), todo("取消-B")] });
    const canceled = await cancelActionPlan(db, a.result.planId, ids.alice);
    assert.equal(canceled.status, "CANCELED");
    assert.deepEqual(planSteps(canceled).map((s) => s.status), ["canceled", "canceled"]);
    await assert.rejects(approveActionPlan(db, canceled.id, ids.alice), /该计划已处理/);
    await assert.rejects(cancelActionPlan(db, canceled.id, ids.alice), /该计划已处理/);
    await db.opportunity.update({ where: { id: ids.opp }, data: { stage: "PROPOSAL" } });
    const b = await propose("alice", { title: "终止我", steps: [todo("终止-A"), { action: "crm_change_opportunity_stage", args: { opportunity: ids.opp, stage: "NEGOTIATION" } }, todo("终止-C")] });
    assert.equal(b.ok, true, JSON.stringify(b.result));
    await db.opportunity.update({ where: { id: ids.opp }, data: { stage: "NEGOTIATION" } });
    const failed = await approveActionPlan(db, b.result.planId, ids.alice);
    assert.equal(failed.status, "PARTIAL_FAILED");
    const stopped = await cancelActionPlan(db, failed.id, ids.alice);
    assert.equal(stopped.status, "CANCELED");
    assert.deepEqual(planSteps(stopped).map((s) => s.status), ["succeeded", "failed", "canceled"]);
    assert.equal(await db.task.count({ where: { title: "终止-A" } }), 1);
    assert.equal(await db.task.count({ where: { title: "终止-C" } }), 0);
  });

  it("只有发起人本人可以批准；并发重复批准只有一个成功，步骤只执行一次", async () => {
    const r = await propose("alice", { title: "并发", steps: [todo("并发-A"), todo("并发-B")] });
    await assert.rejects(approveActionPlan(db, r.result.planId, ids.bob), /只有计划发起人本人/);
    const results = await Promise.allSettled([approveActionPlan(db, r.result.planId, ids.alice), approveActionPlan(db, r.result.planId, ids.alice)]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(await db.task.count({ where: { title: "并发-A" } }), 1);
  });
});

describe("计划状态机与卡片文本", () => {
  it("执行中的计划不能重试或终止；中断超过 5 分钟（进程重启）后允许重试剩余步骤", async () => {
    const r = await propose("alice", { title: "中断恢复", steps: [todo("中断-A"), todo("中断-B")] });
    const steps = planSteps(await planOf(r.result.planId)).map((x, i) => ({ ...x, status: i === 0 ? "running" : "pending" }));
    await db.aiActionPlan.update({ where: { id: r.result.planId }, data: { status: "RUNNING", steps: JSON.stringify(steps) } });
    await assert.rejects(retryActionPlan(db, r.result.planId, ids.alice), /计划正在执行中/);
    await assert.rejects(cancelActionPlan(db, r.result.planId, ids.alice), /正在执行中/);
    const later = new Date(Date.now() + 6 * 60_000);
    const done = await retryActionPlan(db, r.result.planId, ids.alice, {}, later);
    assert.equal(done.status, "COMPLETED");
    assert.equal(await db.task.count({ where: { title: { startsWith: "中断-" } } }), 2);
  });

  it("计划卡纯文本（会话列表预览 / 搜索）列出每步模块、动作与风险等级", async () => {
    const r = await propose("alice", { title: "卡片文本", summary: "两步", steps: [todo("文本-A"), { action: "calendar_create_event", args: { title: "文本会", startAt: `${tomorrow()} 10:00` } }] });
    const plan = await planOf(r.result.planId);
    const msg = await db.message.findUniqueOrThrow({ where: { id: plan.messageId! } });
    assert.equal(msg.type, "CARD");
    assert.match(msg.text, /^\[复合计划\] 卡片文本\n两步\n1\. ➕ 创建任务：文本-A（L1）\n2\. 🗓️ 新建日程：文本会（L2）$/);
  });
});

describe("Hermes MCP 调用复合计划", () => {
  let key = "";
  let grant = "";
  let rpcId = 0;
  const rpc = async (method: string, params?: unknown) => {
    const res = await handleMcpHttp(
      new Request("http://127.0.0.1:3000/api/ai/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) }),
      db,
    );
    return (await res.json()) as any;
  };

  before(async () => {
    process.env.OA_PUBLIC_BASE_URL = "http://127.0.0.1:3000";
    const admin = (await loadAiViewer(db, ids.admin))!;
    const p = await createProvider(db, admin, createProviderSchema.parse({ name: "Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9/v1", apiKey: "placeholder-key-0000" }));
    const profile = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: p.id, name: "default" } });
    const agent = await db.$transaction((tx) =>
      createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: p.id, hermesProfileId: profile.id, visibility: "ALL", enabledTools: AI_ACTION_NAMES })),
    );
    key = (await issueMcpCredential(db, admin, profile.id)).token;
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, agent.botUserId));
    ids.hermesConv = conv.id;
    grant = (await issueMcpGrant(db, { providerId: p.id, profileId: profile.id, userId: ids.alice, chat: { conversationId: conv.id, botUserId: agent.botUserId, replyToId: null, threadRootId: null } }))!;
  });

  it("tools/list 含 propose_action_plan（必填 oa_session）；tools/call 以提问人身份在 Hermes 会话中生成计划卡，批准后按序执行", async () => {
    const tools = (await rpc("tools/list")).result.tools as { name: string; inputSchema: { required?: string[] } }[];
    assert.ok(tools.find((t) => t.name === "propose_action_plan")?.inputSchema.required?.includes(MCP_SESSION_ARG));
    const call = (await rpc("tools/call", { name: "propose_action_plan", arguments: { title: "Hermes 计划", steps: [todo("H-A"), todo("H-B")], oa_session: grant } })).result as McpToolResult;
    assert.equal(call.isError, false, call.content[0].text);
    const data = JSON.parse(call.content[0].text);
    assert.equal(data.status, "pending_confirmation");
    const plan = await planOf(data.planId);
    assert.deepEqual([plan.source, plan.userId, plan.conversationId], ["mcp", ids.alice, ids.hermesConv]);
    const done = await approveActionPlan(db, plan.id, ids.alice);
    assert.equal(done.status, "COMPLETED");
    assert.equal((await db.aiActionDraft.findFirstOrThrow({ where: { planId: plan.id } })).source, "mcp");
    const noSession = (await rpc("tools/call", { name: "propose_action_plan", arguments: { title: "x", steps: [todo("a"), todo("b")] } })).result as McpToolResult;
    assert.equal(noSession.isError, true);
  });
});
