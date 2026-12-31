// AI 协作中心（/studio）：待拍板收件箱聚合与筛选、导航角标计数、来源识别（含历史 studio 话题）、跨用户严格隔离、
// 执行轨迹与一键撤销、计划步骤撤销入口、多智能体与本人巡检、概览统计与巡检模板
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { loadAiViewer } from "@/lib/ai/visibility";
import { cancelDraft, confirmDraft } from "@/lib/ai/drafts";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { approveActionPlan, PlanError } from "@/lib/ai/actions/plan";
import { setTrustPolicy } from "@/lib/ai/actions/trust";
import { actionDef } from "@/lib/ai/actions/registry";
import { createProactiveTask } from "@/lib/ai/agent-proactive";
import { normalizeSchedule } from "@/lib/ai/agent-proactive";
import { openStudioSession } from "@/lib/ai/studio/sessions";
import { countPending, filterInbox, loadActivityStream, loadAgentsCenter, loadPendingInbox, loadStudioOverview } from "@/lib/ai/studio/center";
import { domainOfAction, effectiveSource, entityHref, INSPECTION_TEMPLATES, moduleOfDomain, parseStudioTab, STUDIO_MODULES } from "@/lib/ai/studio/center-shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const FULL = ["crm:view", "crm:write", "pms:view", "oa:view", "ai:use"];

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: FULL, scopes: { crm: "SELF", pms: "SELF", oa: "SELF" } },
    { key: "bob", perms: FULL, scopes: { crm: "SELF", pms: "SELF", oa: "SELF" } },
  ]);
  Object.assign(ids, f.ids);
  ids.cust = (await db.customer.create({ data: { code: "CUS-C1", name: "中心客户", ownerId: ids.alice } })).id;
  ids.opp = (await db.opportunity.create({ data: { name: "中心商机", customerId: ids.cust, amount: 3000, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } })).id;
  const flow = await db.approvalFlow.create({ data: { key: "center_exp", name: "中心报销", formSchema: JSON.stringify([{ name: "amount", label: "金额", type: "number" }]), steps: "[]" } });
  ids.ap = (
    await db.approvalInstance.create({
      data: { no: "EXP-C1", flowId: flow.id, title: "报销 EXP-C1", applicantId: ids.bob, formData: JSON.stringify({ amount: 800 }), tasks: { create: [{ step: 0, stepName: "主管审批", approverId: ids.alice }] } },
    })
  ).id;
  // alice：L2 单步卡（IM）、L3 强确认卡（IM）、复合计划卡（IM）、AI Studio 侧栏里的 L2 卡
  ids.stageDraft = (await f.call(await f.ctx("alice"), "crm_change_opportunity_stage", { opportunity: ids.opp, stage: "NEGOTIATION" })).result.draftId;
  ids.decideDraft = (await f.call(await f.ctx("alice"), "oa_decide_approval", { instanceId: ids.ap, decision: "approve", comment: "同意" })).result.draftId;
  ids.plan = (
    await f.call(await f.ctx("alice"), "propose_action_plan", {
      title: "待办两步走",
      steps: [
        { action: "pms_create_task", args: { title: "中心待办一" } },
        { action: "pms_create_task", args: { title: "中心待办二", description: "承接 {{$step.0.href}}" } },
      ],
    })
  ).result.planId;
  const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
  ids.studioConv = conversationId;
  const sc = await f.ctx("alice");
  sc.chat = { conversationId, botUserId: f.bot, replyToId: null, threadRootId: null };
  sc.source = "studio";
  ids.studioDraft = (await f.call(sc, "crm_create_followup", { customer: ids.cust, content: "侧栏里记录的跟进" })).result.draftId;
  // Phase 3 之前侧栏里生成的卡片 source 也是 im：按会话的 studio 标记识别
  const legacy = await f.ctx("alice");
  legacy.chat = { conversationId, botUserId: f.bot, replyToId: null, threadRootId: null };
  ids.legacyStudioDraft = (await f.call(legacy, "crm_create_followup", { customer: ids.cust, content: "旧版侧栏跟进" })).result.draftId;
  // bob 自己的一张待确认卡
  ids.bobCust = (await db.customer.create({ data: { code: "CUS-C2", name: "鲍勃客户", ownerId: ids.bob } })).id;
  ids.bobDraft = (await f.call(await f.ctx("bob"), "crm_create_followup", { customer: ids.bobCust, content: "鲍勃的跟进" })).result.draftId;
});

after(() => f.close());

describe("待我拍板收件箱与角标", () => {
  it("聚合本人全部待处理单步卡与复合计划卡（最近在前），卡片按草稿 / 计划实时重算；角标计数一致", async () => {
    const inbox = await loadPendingInbox(db, ids.alice);
    const byId = new Map(inbox.items.map((i) => [i.id, i]));
    for (const k of ["stageDraft", "decideDraft", "studioDraft", "legacyStudioDraft"]) assert.equal(byId.get(ids[k])?.kind, "draft", k);
    assert.equal(byId.get(ids.plan)?.kind, "plan");
    assert.ok(!byId.has(ids.bobDraft), "不含他人的卡片");
    const sorted = [...inbox.items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((i) => i.id);
    assert.deepEqual(inbox.items.map((i) => i.id), sorted);
    const decide = byId.get(ids.decideDraft)!;
    assert.deepEqual([decide.card.draft!.action!.risk, decide.card.draft!.action!.mode], ["L3", "strong"]);
    assert.deepEqual(decide.modules, ["oa"]);
    assert.equal(decide.targetHref, `/oa/approvals/${ids.ap}`);
    assert.ok(decide.conversation && !decide.conversation.studio && decide.conversation.seq! > 0, "普通会话可跳转并定位到卡片");
    const plan = byId.get(ids.plan)!;
    assert.equal(plan.card.template, "ai_plan");
    assert.deepEqual(plan.modules, ["pms"]);
    assert.equal(plan.agent?.id, f.agentId);
    const count = await countPending(db, ids.alice);
    assert.deepEqual(count, { total: inbox.items.length, drafts: inbox.items.length - 1, plans: 1 });
  });

  it("来源识别与筛选：AI Studio 侧栏话题（含历史 source = im 的卡片）记为 studio；按来源 / 业务模块筛选", async () => {
    const inbox = await loadPendingInbox(db, ids.alice);
    const by = (id: string) => inbox.items.find((i) => i.id === id)!;
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: ids.studioDraft } })).source, "studio");
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: ids.legacyStudioDraft } })).source, "im");
    assert.equal(by(ids.studioDraft).source, "studio");
    assert.equal(by(ids.legacyStudioDraft).source, "studio");
    assert.equal(by(ids.studioDraft).conversation?.studio, true);
    assert.equal(by(ids.stageDraft).source, "im");
    assert.deepEqual(filterInbox(inbox.items, { source: "studio" }).map((i) => i.id).sort(), [ids.studioDraft, ids.legacyStudioDraft].sort());
    assert.ok(filterInbox(inbox.items, { module: "crm" }).every((i) => i.modules.includes("crm")));
    assert.deepEqual(filterInbox(inbox.items, { source: "im", module: "pms" }).map((i) => i.id), [ids.plan]);
    assert.equal(filterInbox(inbox.items, { source: "mcp" }).length, 0);
  });

  it("跨用户严格隔离：bob 与超级管理员都看不到 alice 的待拍板卡；他人不能确认、拒绝、批准或撤销", async () => {
    assert.deepEqual((await loadPendingInbox(db, ids.bob)).items.map((i) => i.id), [ids.bobDraft]);
    assert.equal((await loadPendingInbox(db, ids.admin)).items.length, 0, "超级管理员默认同样只看本人的");
    assert.equal((await countPending(db, ids.admin)).total, 0);
    await assert.rejects(confirmDraft(db, ids.stageDraft, ids.bob), /只有草稿发起人本人/);
    await assert.rejects(confirmDraft(db, ids.decideDraft, ids.admin, { strong: true }), /只有草稿发起人本人/);
    await assert.rejects(cancelDraft(db, ids.stageDraft, ids.bob), /只有草稿发起人本人/);
    await assert.rejects(approveActionPlan(db, ids.plan, ids.bob), (e: unknown) => e instanceof PlanError && /只有计划发起人本人/.test((e as Error).message));
    assert.equal((await loadActivityStream(db, ids.bob)).length, 0);
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "PROPOSAL");
  });

  it("就地批准后移出收件箱、角标递减，业务数据生效；L3 强确认卡缺少二次确认时服务端拒绝", async () => {
    const before = (await countPending(db, ids.alice)).total;
    const r = await confirmDraft(db, ids.stageDraft, ids.alice);
    assert.equal(r.status, "CONFIRMED", r.error ?? "");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "NEGOTIATION");
    await assert.rejects(confirmDraft(db, ids.decideDraft, ids.alice), /二次确认/);
    assert.equal((await countPending(db, ids.alice)).total, before - 1, "未强确认的 L3 卡仍留在收件箱");
    const ok = await confirmDraft(db, ids.decideDraft, ids.alice, { strong: true });
    assert.equal(ok.status, "CONFIRMED", ok.error ?? "");
    assert.equal((await countPending(db, ids.alice)).total, before - 2);
    assert.ok(!(await loadPendingInbox(db, ids.alice)).items.some((i) => i.id === ids.stageDraft || i.id === ids.decideDraft));
  });
});

describe("执行轨迹与撤销流", () => {
  it("按时间倒序记录已执行 / 已拒绝 / 已撤销，附审计轨迹；L1 直执在 10 分钟窗口内提供一键撤销，撤销后状态更新", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_create_task", { title: "轨迹待办" });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    await cancelDraft(db, ids.legacyStudioDraft, ids.alice);
    let stream = await loadActivityStream(db, ids.alice);
    const l1 = stream.find((e) => e.id === r.result.draftId)!;
    assert.deepEqual([l1.status, l1.risk, l1.trusted], ["executed", "L1", false]);
    assert.ok(l1.undo && Date.parse(l1.undo.until) > Date.now(), "撤销窗口内提供一键撤销");
    assert.ok(l1.audit.some((a) => a.action === "executed"));
    const stage = stream.find((e) => e.id === ids.stageDraft)!;
    assert.equal(stage.undo, null, "人工确认的 L2 不可撤销");
    assert.deepEqual(stage.audit.map((a) => a.action), ["drafted", "confirmed"]);
    assert.equal(stream.find((e) => e.id === ids.legacyStudioDraft)!.status, "rejected");
    assert.equal(stream.find((e) => e.id === ids.legacyStudioDraft)!.source, "studio");
    assert.deepEqual(stream.map((e) => e.at), [...stream.map((e) => e.at)].sort().reverse(), "时间倒序");
    await undoActionDraft(db, r.result.draftId, ids.alice);
    stream = await loadActivityStream(db, ids.alice);
    const undone = stream.find((e) => e.id === r.result.draftId)!;
    assert.deepEqual([undone.status, undone.undo], ["undone", null]);
    assert.ok(undone.audit.some((a) => a.action === "undone"));
    assert.ok((await loadActivityStream(db, ids.alice, { status: "undone" })).every((e) => e.status === "undone"));
    assert.ok((await loadActivityStream(db, ids.alice, { source: "studio" })).every((e) => e.source === "studio"));
  });

  it("信任策略自动执行的 L2 在轨迹中带 ⚡ 标识与撤销入口；复合计划条目列出步骤状态与 L1 步骤撤销入口", async () => {
    await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true });
    const t = await f.call(await f.ctx("alice"), "crm_change_opportunity_stage", { opportunity: ids.opp, stage: "WON" });
    assert.equal(t.result.status, "executed", JSON.stringify(t.result));
    await approveActionPlan(db, ids.plan, ids.alice);
    const stream = await loadActivityStream(db, ids.alice);
    const trusted = stream.find((e) => e.id === t.result.draftId)!;
    assert.deepEqual([trusted.trusted, trusted.statusLabel, trusted.risk], [true, "已自动执行", "L2"]);
    assert.ok(trusted.undo, "支持撤销的信任执行同样可在 10 分钟内撤销");
    const plan = stream.find((e) => e.id === ids.plan)!;
    assert.equal(plan.kind, "plan");
    assert.equal(plan.status, "executed");
    assert.equal(plan.steps.length, 2);
    assert.ok(plan.steps.every((s) => s.status === "succeeded" && s.undoUntil && s.draftId));
    assert.ok(plan.audit.some((a) => a.action === "approved") && plan.audit.some((a) => a.action === "completed"));
  });
});

describe("多智能体与巡检、概览", () => {
  it("列出可用助手（能力标签、读写数量）；只列本人名下的巡检任务及其待拍板数", async () => {
    const viewerA = (await loadAiViewer(db, ids.alice))!;
    const viewerB = (await loadAiViewer(db, ids.bob))!;
    const mine = await createProactiveTask(db, viewerA, f.agentId, { name: "Alice 巡检", scheduleKind: "DAILY", timeOfDay: "09:00", mode: "PROMPT", prompt: "巡检", targetKind: "SELF" });
    await createProactiveTask(db, viewerB, f.agentId, { name: "Bob 巡检", scheduleKind: "DAILY", timeOfDay: "09:00", mode: "PROMPT", prompt: "巡检", targetKind: "SELF" });
    await db.aiActionDraft.update({ where: { id: ids.studioDraft }, data: { reminderId: mine.id } });
    const center = await loadAgentsCenter(db, viewerA);
    const agent = center.agents.find((a) => a.id === f.agentId)!;
    assert.equal(agent.kind, "ai");
    assert.equal(agent.canInspect, true);
    assert.ok(agent.writeCount > 0 && agent.readCount > 0 && agent.planEnabled);
    assert.ok(["crm", "pms", "docs"].every((k) => agent.capabilities.some((c) => c.key === k)));
    assert.deepEqual(center.inspections.map((t) => t.name), ["Alice 巡检"]);
    assert.equal(center.inspections[0].pending, 1);
    assert.equal(center.inspections[0].mine, true);
    assert.deepEqual((await loadAgentsCenter(db, viewerB)).inspections.map((t) => t.name), ["Bob 巡检"]);
  });

  it("概览：待拍板、今日已执行、可撤销、已开启免确认与启用中的巡检数量", async () => {
    const o = await loadStudioOverview(db, ids.alice);
    assert.equal(o.pending, (await countPending(db, ids.alice)).total);
    assert.ok(o.executedToday >= 4, `今日执行 ${o.executedToday}`);
    assert.ok(o.undoable >= 3, `可撤销 ${o.undoable}`);
    assert.equal(o.trusted, 1);
    assert.equal(o.inspections, 1);
    const b = await loadStudioOverview(db, ids.bob);
    assert.deepEqual([b.trusted, b.inspections], [0, 1]);
  });

  it("巡检模板与共享工具函数：模板动作均已注册、定时设置有效；模块 / 来源 / 链接映射", () => {
    assert.ok(INSPECTION_TEMPLATES.length >= 3 && INSPECTION_TEMPLATES.length <= 4);
    for (const t of INSPECTION_TEMPLATES) {
      for (const n of t.tools) assert.ok(actionDef(n), `${t.key}: ${n}`);
      assert.ok(t.prompt.length > 20 && t.name && t.emoji);
      assert.ok(normalizeSchedule({ scheduleKind: t.scheduleKind, runAt: null, delayMinutes: null, timeOfDay: t.timeOfDay, weekdays: t.weekdays, intervalMinutes: null, timezone: "Asia/Shanghai" }, new Date()).nextRunAt);
    }
    assert.deepEqual(STUDIO_MODULES.map((m) => m.key), ["docs", "pms", "crm", "oa", "im", "workflow"]);
    assert.equal(moduleOfDomain(domainOfAction("calendar_update_event")), "oa");
    assert.equal(moduleOfDomain(domainOfAction("inbox_triage_notifications")), "im");
    assert.equal(moduleOfDomain(domainOfAction("create_doc")), "docs", "旧版草稿 kind");
    assert.deepEqual([effectiveSource("im", true), effectiveSource("im", false), effectiveSource("schedule", false), effectiveSource("weird", false)], ["studio", "im", "schedule", "im"]);
    assert.equal(entityHref("opportunity", "o1"), "/crm/opportunities/o1");
    assert.equal(entityHref("unknown", "x"), null);
    assert.deepEqual([parseStudioTab("trust"), parseStudioTab("bogus"), parseStudioTab(undefined)], ["trust", "inbox", "inbox"]);
  });
});
