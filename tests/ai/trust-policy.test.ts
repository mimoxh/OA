// 个人 L2 信任策略（AiTrustPolicy）：交互态 L2 免确认直执 + 回执标识 + 撤销、每分钟限流退回 PENDING、L3 永久门禁、
// 不放大 RBAC / 数据范围、跨用户隔离、无人值守（定时巡检）不生效、Hermes MCP 同样适用、一键恢复默认
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { activeTrustRule, loadTrustSettings, resetTrustPolicies, setTrustPolicy, TrustPolicyError } from "@/lib/ai/actions/trust";
import { clampTrustRate, isTrustableAction, isTrustLockedAction, TRUST_DEFAULT_MAX_PER_MINUTE, TRUST_DOMAINS, trustCatalog, trustTierOf } from "@/lib/ai/actions/trust-shared";
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const FULL = ["crm:view", "crm:write", "pms:view", "oa:view", "ai:use"];
const stage = async (id: string) => (await db.opportunity.findUniqueOrThrow({ where: { id } })).stage;
const draftOf = (id: string) => db.aiActionDraft.findUniqueOrThrow({ where: { id } });
const advance = async (key: string, opp: string, to = "NEGOTIATION", ctxOpts?: { source?: "im" | "mcp" }) => f.call(await f.ctx(key, ctxOpts), "crm_change_opportunity_stage", { opportunity: opp, stage: to });

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: FULL, scopes: { crm: "SELF", pms: "SELF", oa: "SELF" } },
    { key: "bob", perms: FULL, scopes: { crm: "SELF", pms: "SELF", oa: "SELF" } },
    { key: "carol", perms: ["crm:view", "oa:view", "ai:use"], scopes: { crm: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  ids.custA = (await db.customer.create({ data: { code: "CUS-T1", name: "信任甲科技", ownerId: ids.alice } })).id;
  ids.custB = (await db.customer.create({ data: { code: "CUS-T2", name: "鲍勃乙贸易", ownerId: ids.bob } })).id;
  for (let i = 1; i <= 8; i++) ids[`opp${i}`] = (await db.opportunity.create({ data: { name: `信任商机${i}`, customerId: ids.custA, amount: 1000 * i, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } })).id;
  ids.oppBob = (await db.opportunity.create({ data: { name: "鲍勃的商机", customerId: ids.custB, amount: 5000, stage: "PROPOSAL", probability: 50, ownerId: ids.bob } })).id;
  const flow = await db.approvalFlow.create({ data: { key: "trust_exp", name: "信任报销", formSchema: JSON.stringify([{ name: "amount", label: "金额", type: "number" }]), steps: "[]" } });
  ids.ap = (
    await db.approvalInstance.create({
      data: { no: "EXP-T1", flowId: flow.id, title: "报销 EXP-T1", applicantId: ids.bob, formData: JSON.stringify({ amount: 500 }), tasks: { create: [{ step: 0, stepName: "主管审批", approverId: ids.alice }] } },
    })
  ).id;
});

after(() => f.close());

describe("信任策略分组（trust-shared）", () => {
  it("L3 永久锁定、L2 / 动态 L2 可开启、L1 与复合计划不参与；8 大业务模块；每分钟上限规整到 1~60", () => {
    for (const n of ["oa_decide_approval", "oa_publish_announcement", "crm_convert_opportunity_to_order", "crm_record_payment"]) {
      assert.equal(isTrustLockedAction(n), true, n);
      assert.equal(isTrustableAction(n), false, n);
    }
    // 总是涉及他人的（撤回审批），与本人对象已经直接执行的（改任务、改文档）没有开关
    for (const n of ["crm_change_opportunity_stage", "calendar_update_event", "crm_create_followup", "im_send_message"]) assert.equal(isTrustableAction(n), true, n);
    for (const n of ["oa_withdraw_approval", "pms_update_task", "docs_patch_content", "calendar_respond_event", "inbox_triage_notifications", "propose_action_plan", "docs_read", "not_an_action"]) assert.equal(isTrustableAction(n), false, n);
    assert.equal(trustTierOf(aiActionMeta("calendar_respond_event")!), "L1");
    assert.equal(trustTierOf(aiActionMeta("pms_create_task")!), "L2");
    assert.deepEqual(TRUST_DOMAINS.map((d) => d.key), ["im", "docs", "calendar", "oa", "pms", "crm", "org", "workflow"]);
    assert.ok(trustCatalog().every((g) => g.actions.every((a) => a.access === "write" && a.name !== "propose_action_plan")));
    assert.deepEqual([clampTrustRate(0), clampTrustRate(5.7), clampTrustRate(999), clampTrustRate("x")], [1, 5, 60, TRUST_DEFAULT_MAX_PER_MINUTE]);
  });
});

describe("交互态 L2 免确认直执", () => {
  it("未开启时：L2 推进商机只生成待确认卡，商机不变", async () => {
    const r = await advance("alice", ids.opp1);
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L2");
    assert.equal(await stage(ids.opp1), "PROPOSAL");
    const d = await draftOf(r.result.draftId);
    assert.equal(d.autoApproved, false);
    assert.equal(d.status, "PENDING");
  });

  it("开启后：二次鉴权直接执行，回执卡带 ⚡ 信任标识与审计，10 分钟内一键撤销（乐观锁恢复原阶段）", async () => {
    const view = await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true });
    assert.equal(view.autoApprove, true);
    assert.equal(view.maxPerMinute, TRUST_DEFAULT_MAX_PER_MINUTE);
    const r = await advance("alice", ids.opp2);
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    assert.equal(r.result.trusted, true);
    assert.equal(r.result.risk, "L2");
    assert.ok(r.result.undoableUntil, "支持撤销的动作附带撤销截止时间");
    assert.equal(await stage(ids.opp2), "NEGOTIATION");
    const d = await draftOf(r.result.draftId);
    assert.deepEqual([d.status, d.riskLevel, d.executionMode, d.autoApproved, d.source], ["CONFIRMED", "L2", "direct", true, "im"]);
    const card = await f.card(d.id);
    assert.equal(card.draft!.action!.trusted, true);
    assert.equal(card.status!.label, "已执行");
    assert.ok(card.draft!.action!.undoUntil);
    const audit = await db.auditLog.findFirst({ where: { entityType: "ai_draft", entityId: d.id } });
    assert.equal(audit?.action, "trust_executed");
    assert.match(audit!.detail!, /个人信任策略免确认/);
    await assert.rejects(undoActionDraft(db, d.id, ids.bob), /只有发起人本人/);
    const u = await undoActionDraft(db, d.id, ids.alice);
    assert.equal(u.status, "UNDONE");
    assert.equal(await stage(ids.opp2), "PROPOSAL", "撤销后恢复推进前的阶段");
  });

  it("执行后又被修改过的商机拒绝撤销（乐观锁），不覆盖后续修改", async () => {
    const r = await advance("alice", ids.opp3);
    assert.equal(r.result.status, "executed");
    await db.opportunity.update({ where: { id: ids.opp3 }, data: { stage: "WON" } });
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.alice), /执行后又被修改过/);
    assert.equal(await stage(ids.opp3), "WON");
  });

  it("每分钟限流：maxPerMinute = 2 时第 3 次退回 PENDING 待确认卡，并在卡片上提示触发限流保护", async () => {
    await db.aiActionDraft.updateMany({ where: { userId: ids.alice, autoApproved: true }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true, maxPerMinute: 2 });
    const r1 = await advance("alice", ids.opp4);
    const r2 = await advance("alice", ids.opp5);
    const r3 = await advance("alice", ids.opp6);
    assert.deepEqual([r1.result.status, r2.result.status, r3.result.status], ["executed", "executed", "pending_confirmation"]);
    assert.equal(r3.result.trustRateLimited, true);
    assert.equal(await stage(ids.opp6), "PROPOSAL", "超限的一次没有执行");
    const card = await f.card(r3.result.draftId);
    assert.match(card.draft!.action!.notice ?? "", /限流保护.*上限 2 次/);
    assert.equal(card.status!.label, "待确认");
  });

  it("并发调用也不会突破上限：先占位再计数，maxPerMinute = 1 时并发两次只自动执行 1 次", async () => {
    await db.aiActionDraft.updateMany({ where: { userId: ids.alice, autoApproved: true }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true, maxPerMinute: 1 });
    const [a, b] = await Promise.all([advance("alice", ids.opp7), advance("alice", ids.opp8)]);
    assert.deepEqual([a.result.status, b.result.status].sort(), ["executed", "pending_confirmation"]);
    assert.equal(await db.aiActionDraft.count({ where: { userId: ids.alice, autoApproved: true, createdAt: { gte: new Date(Date.now() - 60_000) } } }), 1);
  });

  it("Hermes MCP（本人会话态）同样适用信任策略：来源记为 mcp", async () => {
    await db.aiActionDraft.updateMany({ where: { userId: ids.alice, autoApproved: true }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    const opp = (await db.opportunity.create({ data: { name: "MCP 商机", customerId: ids.custA, stage: "PROPOSAL", ownerId: ids.alice } })).id;
    const r = await advance("alice", opp, "NEGOTIATION", { source: "mcp" });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    const d = await draftOf(r.result.draftId);
    assert.deepEqual([d.source, d.autoApproved], ["mcp", true]);
  });

  it("无人值守（定时巡检）上下文中信任策略不生效：一律生成待拍板卡，来源记为 schedule", async () => {
    const ctx = await f.ctx("alice");
    ctx.source = "schedule";
    ctx.proactiveRun = { taskId: "reminder-x", created: 0, name: "测试巡检" };
    assert.equal(await activeTrustRule(ctx, "crm_change_opportunity_stage"), null);
    const opp = (await db.opportunity.create({ data: { name: "巡检商机", customerId: ids.custA, stage: "PROPOSAL", ownerId: ids.alice } })).id;
    const r = await f.call(ctx, "crm_change_opportunity_stage", { opportunity: opp, stage: "NEGOTIATION" });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal(await stage(opp), "PROPOSAL");
    const d = await draftOf(r.result.draftId);
    assert.deepEqual([d.source, d.reminderId, d.autoApproved, d.executionMode], ["schedule", "reminder-x", false, "confirm"]);
  });
});

describe("L3 永久强门禁与权限边界", () => {
  it("L3 动作不能写入信任策略（API 拒绝），L1 动作无需信任策略", async () => {
    for (const n of ["oa_decide_approval", "crm_record_payment"]) {
      await assert.rejects(setTrustPolicy(db, ids.alice, { actionName: n, autoApprove: true }), (e: unknown) => e instanceof TrustPolicyError && /L3 高危动作，永久强确认门禁/.test((e as Error).message));
    }
    await assert.rejects(setTrustPolicy(db, ids.alice, { actionName: "calendar_respond_event", autoApprove: true }), /没有免确认开关/);
    await assert.rejects(setTrustPolicy(db, ids.alice, { actionName: "oa_withdraw_approval", autoApprove: true }), /总会涉及他人/);
    await assert.rejects(setTrustPolicy(db, ids.alice, { actionName: "docs_read", autoApprove: true }), /未知的 AI 写动作/);
    assert.equal(await db.aiTrustPolicy.count({ where: { userId: ids.alice, actionName: { in: ["oa_decide_approval", "crm_record_payment", "calendar_respond_event"] } } }), 0);
  });

  it("即使库里被强行写入 L3 的免确认记录，执行层也强制忽略：审批决定仍只生成强确认卡", async () => {
    await db.aiTrustPolicy.create({ data: { userId: ids.alice, actionName: "oa_decide_approval", autoApprove: true, maxPerMinute: 60 } });
    const ctx = await f.ctx("alice");
    assert.equal(await activeTrustRule(ctx, "oa_decide_approval"), null);
    const r = await f.call(ctx, "oa_decide_approval", { instanceId: ids.ap, decision: "approve", comment: "同意" });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L3");
    const d = await draftOf(r.result.draftId);
    assert.deepEqual([d.executionMode, d.autoApproved], ["strong", false]);
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.ap } })).status, "PENDING");
    const settings = await loadTrustSettings(db, ids.alice);
    const decide = settings.groups.flatMap((g) => g.actions).find((a) => a.name === "oa_decide_approval")!;
    assert.deepEqual([decide.locked, decide.autoApprove, decide.trustable], [true, false, false], "设置页同样显示为锁定、未开启");
  });

  it("不放大 RBAC：缺少 crm:write 时不能开启；强插记录后调用仍被二次鉴权拒绝", async () => {
    await assert.rejects(setTrustPolicy(db, ids.carol, { actionName: "crm_change_opportunity_stage", autoApprove: true }), /没有使用「推进商机阶段」的权限/);
    await db.aiTrustPolicy.create({ data: { userId: ids.carol, actionName: "crm_change_opportunity_stage", autoApprove: true } });
    const r = await advance("carol", ids.oppBob);
    assert.equal(r.ok, false);
    assert.match(String(r.result.error), /编辑权限/);
    assert.equal(await stage(ids.oppBob), "PROPOSAL");
  });

  it("不放大数据范围：开启后对数据范围外（他人）的商机仍然找不到，不会执行", async () => {
    const r = await advance("alice", ids.oppBob);
    assert.equal(r.ok, false);
    assert.match(String(r.result.error), /没有找到/);
    assert.equal(await stage(ids.oppBob), "PROPOSAL");
  });
});

describe("跨用户隔离与恢复默认", () => {
  it("bob 的信任策略不影响 alice；设置页只返回本人的配置（含近 24 小时自动执行次数）", async () => {
    await setTrustPolicy(db, ids.bob, { actionName: "crm_create_followup", autoApprove: true });
    const r = await f.call(await f.ctx("alice"), "crm_create_followup", { customer: ids.custA, content: "电话沟通" });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    const mine = (await loadTrustSettings(db, ids.alice)).groups.flatMap((g) => g.actions);
    assert.equal(mine.find((a) => a.name === "crm_create_followup")!.autoApprove, false);
    const stageRow = mine.find((a) => a.name === "crm_change_opportunity_stage")!;
    assert.equal(stageRow.autoApprove, true);
    assert.ok(stageRow.recentAuto >= 5, `近 24 小时自动执行 ${stageRow.recentAuto} 次`);
    const theirs = (await loadTrustSettings(db, ids.bob)).groups.flatMap((g) => g.actions);
    assert.equal(theirs.find((a) => a.name === "crm_create_followup")!.autoApprove, true);
    assert.equal(theirs.find((a) => a.name === "crm_change_opportunity_stage")!.autoApprove, false);
  });

  it("设置页按业务模块分组、只列本人有权使用的写动作；carol 没有 crm:write 时不显示 CRM 写动作", async () => {
    const alice = await loadTrustSettings(db, ids.alice);
    assert.ok(alice.groups.every((g) => TRUST_DOMAINS.some((d) => d.key === g.key)));
    assert.ok(alice.groups.some((g) => g.key === "crm") && alice.groups.some((g) => g.key === "oa"));
    const carol = await loadTrustSettings(db, ids.carol);
    assert.ok(!carol.groups.some((g) => g.actions.some((a) => a.name === "crm_change_opportunity_stage")));
  });

  it("复合计划不受信任策略影响：propose_action_plan 仍生成待批准计划卡，不执行任何步骤", async () => {
    const opp = (await db.opportunity.create({ data: { name: "计划商机", customerId: ids.custA, stage: "PROPOSAL", ownerId: ids.alice } })).id;
    const r = await f.call(await f.ctx("alice"), "propose_action_plan", {
      title: "推进并记录",
      steps: [
        { action: "crm_change_opportunity_stage", args: { opportunity: opp, stage: "NEGOTIATION" } },
        { action: "crm_create_followup", args: { customer: ids.custA, content: "谈判开始" } },
      ],
    });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal((await db.aiActionPlan.findUniqueOrThrow({ where: { id: r.result.planId } })).status, "PENDING");
    assert.equal(await stage(opp), "PROPOSAL");
  });

  it("一键全部恢复默认待确认：关闭本人全部免确认（不影响他人），之后 L2 重新生成待确认卡", async () => {
    await db.aiActionDraft.updateMany({ where: { userId: ids.alice, autoApproved: true }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    const n = await resetTrustPolicies(db, ids.alice);
    assert.ok(n >= 1);
    assert.equal(await db.aiTrustPolicy.count({ where: { userId: ids.alice, autoApprove: true, actionName: { not: "oa_decide_approval" } } }), 0);
    assert.equal(await db.aiTrustPolicy.count({ where: { userId: ids.bob, autoApprove: true } }), 1, "bob 的配置不受影响");
    const opp = (await db.opportunity.create({ data: { name: "恢复默认商机", customerId: ids.custA, stage: "PROPOSAL", ownerId: ids.alice } })).id;
    const r = await advance("alice", opp);
    assert.equal(r.result.status, "pending_confirmation");
    const kept = await db.aiTrustPolicy.findUniqueOrThrow({ where: { userId_actionName: { userId: ids.alice, actionName: "crm_change_opportunity_stage" } } });
    assert.equal(kept.maxPerMinute, 1, "保留自定义的每分钟上限，下次开启时沿用");
    const audit = await db.auditLog.findFirst({ where: { entityType: "ai_trust", entityId: ids.alice, action: "reset" } });
    assert.ok(audit && !/推进商机/.test(audit.detail ?? ""), "审计不记录具体动作（个人配置不暴露给管理员）");
  });
});
