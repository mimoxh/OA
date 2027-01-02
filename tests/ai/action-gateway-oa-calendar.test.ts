/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { approvalHooks } from "@/lib/services/approval-hooks";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { approvalDraftPrefill, confirmDraft } from "@/lib/ai/drafts";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const hookCalls: { status: string; id: string }[] = [];
const at = (s: string) => new Date(s);

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["oa:view", "ai:use"], scopes: { oa: "SELF" } },
    { key: "bob", perms: ["oa:view", "ai:use"], scopes: { oa: "SELF" } },
    { key: "carol", perms: ["oa:view", "ai:use"], scopes: { oa: "SELF" } },
    { key: "mgr", perms: ["oa:view", "ai:use"], scopes: { oa: "SELF" } },
  ]);
  Object.assign(ids, f.ids);
  // 日程：alice 组织周会邀请 bob；bob 私人体检；carol 的评审 bob 已拒绝
  ids.weekly = (
    await db.calendarEvent.create({
      data: { title: "周会", location: "3 楼会议室", startAt: at("2026-12-07T10:00:00+08:00"), endAt: at("2026-12-07T11:00:00+08:00"), organizerId: ids.alice, attendees: { create: [{ userId: ids.bob }] } },
    })
  ).id;
  await db.calendarEvent.create({ data: { title: "体检（私密）", description: "肝功能复查", location: "协和医院", startAt: at("2026-12-07T10:30:00+08:00"), endAt: at("2026-12-07T12:00:00+08:00"), organizerId: ids.bob } });
  await db.calendarEvent.create({
    data: { title: "评审会", startAt: at("2026-12-07T14:00:00+08:00"), endAt: at("2026-12-07T15:00:00+08:00"), organizerId: ids.carol, attendees: { create: [{ userId: ids.bob, status: "declined" }] } },
  });
  // 审批流程：请假（主管 mgr 审批）；测试用业务回调确认 approvalHooks 被触发
  await db.approvalFlow.create({
    data: {
      key: "leave_t",
      name: "请假申请",
      formSchema: JSON.stringify([
        { name: "type", label: "请假类型", type: "select", required: true, options: ["年假", "事假"] },
        { name: "days", label: "请假天数", type: "number", required: true },
        { name: "reason", label: "请假事由", type: "textarea", required: true },
        { name: "handover", label: "工作交接人", type: "user", required: false },
      ]),
      steps: JSON.stringify([{ name: "主管审批", approverType: "user", approverId: ids.mgr }]),
    },
  });
  approvalHooks.leave_t = {
    onApproved: async (_tx, inst) => void hookCalls.push({ status: "APPROVED", id: inst.id }),
    onRejected: async (_tx, inst) => void hookCalls.push({ status: "REJECTED", id: inst.id }),
    onWithdrawn: async (_tx, inst) => void hookCalls.push({ status: "WITHDRAWN", id: inst.id }),
  };
});

after(() => f.close());

describe("日历日程域", () => {
  it("calendar_list_events 只返回本人组织或受邀的日程及参会状态", async () => {
    const r = await f.call(await f.ctx("bob"), "calendar_list_events", { from: "2026-12-07", to: "2026-12-07" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    const titles = r.result.items.map((e: any) => e.title);
    assert.deepEqual(titles, ["周会", "体检（私密）", "评审会"]);
    assert.equal(r.result.items[0].myStatus, "pending");
    const alice = await f.call(await f.ctx("alice"), "calendar_list_events", { from: "2026-12-07", to: "2026-12-07" });
    assert.deepEqual(alice.result.items.map((e: any) => e.title), ["周会"], "看不到同事的私人日程");
  });

  it("calendar_check_availability 只返回合并后的忙碌时段，绝不泄露日程标题 / 描述 / 地点；已拒绝的邀请不算忙", async () => {
    const r = await f.call(await f.ctx("alice"), "calendar_check_availability", { users: ["bob"], from: "2026-12-07 08:00", to: "2026-12-07 18:00" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.deepEqual(r.result.users, [
      { userId: ids.bob, name: "bob", busySlots: [{ startAt: at("2026-12-07T10:00:00+08:00").toISOString(), endAt: at("2026-12-07T12:00:00+08:00").toISOString() }] },
    ]);
    const raw = JSON.stringify(r.result);
    for (const secret of ["体检", "肝功能", "协和", "周会", "评审", "会议室"]) assert.ok(!raw.includes(secret), `不含「${secret}」`);
  });

  it("calendar_respond_event 判 L1：直接回复 + 通知组织者，10 分钟内撤销恢复原状态；非参会人拒绝", async () => {
    const r = await f.call(await f.ctx("bob"), "calendar_respond_event", { eventId: ids.weekly, status: "tentative" });
    assert.equal(r.result.status, "executed");
    const att = () => db.eventAttendee.findUniqueOrThrow({ where: { eventId_userId: { eventId: ids.weekly, userId: ids.bob } } });
    assert.equal((await att()).status, "tentative");
    assert.ok(await db.notification.findFirst({ where: { userId: ids.alice, title: { contains: "待定" } } }));
    await undoActionDraft(db, r.result.draftId, ids.bob);
    assert.equal((await att()).status, "pending");
    const carol = await f.call(await f.ctx("carol"), "calendar_respond_event", { eventId: ids.weekly, status: "accepted" });
    assert.equal(carol.ok, false);
    assert.match(carol.result.error, /不是该日程的参会人/);
  });

  it("calendar_update_event 判 L2：展示时间 / 参会人 Diff，确认后改期并通知；非组织者拒绝", async () => {
    const r = await f.call(await f.ctx("alice"), "calendar_update_event", { eventId: ids.weekly, startAt: "2026-12-08 15:00", addAttendees: ["carol"] });
    assert.equal(r.result.status, "pending_confirmation");
    const card = await f.card(r.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.map((d) => d.label), ["时间", "参会人"]);
    assert.match(card.draft!.action!.diff![0].after!, /12月8日 15:00 - 16:00/);
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const ev = await db.calendarEvent.findUniqueOrThrow({ where: { id: ids.weekly }, include: { attendees: true } });
    assert.equal(ev.startAt.toISOString(), at("2026-12-08T15:00:00+08:00").toISOString());
    assert.equal(ev.attendees.length, 2);
    assert.ok(await db.notification.findFirst({ where: { userId: ids.bob, title: { contains: "时间或地点已变更" } } }));
    assert.ok(await db.notification.findFirst({ where: { userId: ids.carol, title: { contains: "邀请你参加「周会」" } } }));
    const bob = await f.call(await f.ctx("bob"), "calendar_update_event", { eventId: ids.weekly, location: "线上" });
    assert.equal(bob.ok, false);
    assert.match(bob.result.error, /只有组织者/);
  });

  it("calendar_create_event 判 L2，确认后创建并邀请；取消日程也需确认", async () => {
    const r = await f.call(await f.ctx("alice"), "calendar_create_event", { title: "需求评审", startAt: "2026-12-09 09:30", durationMinutes: 45, attendees: ["bob"] });
    assert.equal(r.result.risk, "L2");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const ev = await db.calendarEvent.findFirstOrThrow({ where: { title: "需求评审" }, include: { attendees: true } });
    assert.equal(ev.endAt.getTime() - ev.startAt.getTime(), 45 * 60_000);
    assert.deepEqual(ev.attendees.map((a) => a.userId), [ids.bob]);
    const cancel = await f.call(await f.ctx("alice"), "calendar_update_event", { eventId: ev.id, cancel: true });
    assert.equal(cancel.result.risk, "L2");
    assert.match((await f.card(cancel.result.draftId)).draft!.action!.warning!, /通知 1 位参会人/);
    assert.equal((await confirmDraft(db, cancel.result.draftId, ids.alice)).status, "CONFIRMED");
    const gone = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } });
    assert.equal(gone.status, "CANCELLED");
    assert.ok(gone.deletedAt);
  });
});

describe("OA 审批域", () => {
  it("oa_list_approval_flows 返回完整表单字段定义（必填 / 选项）", async () => {
    const r = await f.call(await f.ctx("alice"), "oa_list_approval_flows");
    const flow = r.result.items.find((x: any) => x.key === "leave_t");
    assert.deepEqual(flow.fields.map((x: any) => [x.name, x.required]), [["type", true], ["days", true], ["reason", true], ["handover", false]]);
    assert.deepEqual(flow.fields[0].options, ["年假", "事假"]);
    assert.deepEqual(flow.steps, ["主管审批"]);
  });

  it("表单完整：L2 预览卡，确认后正式提交（成员字段按姓名解析）；缺少必填项时生成预填链接", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "oa_submit_approval", { flow: "请假申请", formData: { 请假类型: "年假", days: 2, reason: "回家", 工作交接人: "bob" } });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.ok(card.fields!.some((x) => x.label === "工作交接人" && x.value === "bob"));
    assert.equal(card.draft!.action!.confirmLabel, "确认提交");
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "CONFIRMED", out.error ?? "");
    const inst = await db.approvalInstance.findFirstOrThrow({ where: { applicantId: ids.alice }, include: { tasks: true } });
    assert.deepEqual(JSON.parse(inst.formData), { type: "年假", days: 2, reason: "回家", handover: ids.bob });
    assert.deepEqual(inst.tasks.map((t) => t.approverId), [ids.mgr]);
    ids.inst1 = inst.id;
    ids.no1 = inst.no;

    const partial = await f.call(ctx, "oa_submit_approval", { flow: "leave_t", formData: { type: "事假" } });
    const pc = await f.card(partial.result.draftId);
    assert.equal(pc.draft!.action!.confirmLabel, "确认并填写");
    assert.match(pc.body!, /请填写「请假天数」/);
    const po = await confirmDraft(db, partial.result.draftId, ids.alice);
    assert.match(po.result!.href, new RegExp(`/oa/approvals/new\\?flow=leave_t&aiDraft=${partial.result.draftId}`));
    assert.deepEqual(await approvalDraftPrefill(db, partial.result.draftId, ids.alice, "leave_t"), { title: "alice的请假申请", formData: { type: "事假" } });
    assert.equal(await approvalDraftPrefill(db, partial.result.draftId, ids.bob, "leave_t"), null, "只能本人预填");
    assert.equal(await db.approvalInstance.count({ where: { applicantId: ids.alice } }), 1, "预填不会提交");
  });

  it("oa_get_approval_detail 读取有权查看的审批单的表单与步骤；无关同事拒绝", async () => {
    const r = await f.call(await f.ctx("mgr"), "oa_get_approval_detail", { instanceId: ids.no1 });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.awaitingMyDecision, true);
    assert.ok(r.result.form.some((x: any) => x.label === "请假天数" && x.value === "2"));
    assert.equal(r.result.steps[0].approver, "mgr");
    const todo = await f.call(await f.ctx("mgr"), "oa_get_approval_detail", { scope: "todo" });
    assert.equal(todo.result.count, 1);
    const carol = await f.call(await f.ctx("carol"), "oa_get_approval_detail", { instanceId: ids.inst1 });
    assert.equal(carol.ok, false);
    assert.equal(carol.result.error, "审批单不存在或当前用户无权查看");
  });

  it("oa_decide_approval 判 L3：非当前审批人拒绝；未二次确认 / 驳回无理由时服务端拒绝执行", async () => {
    const notMine = await f.call(await f.ctx("alice"), "oa_decide_approval", { instanceId: ids.inst1, decision: "approve" });
    assert.equal(notMine.ok, false);
    assert.match(notMine.result.error, /没有待你处理/);
    const r = await f.call(await f.ctx("mgr"), "oa_decide_approval", { instanceId: ids.inst1, decision: "approve" });
    assert.equal(r.result.status, "pending_confirmation");
    assert.equal(r.result.risk, "L3");
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.mode, "strong");
    assert.deepEqual(card.draft!.action!.decision, { suggested: "approve" });
    assert.ok(card.fields!.some((x) => x.label === "请假天数"));
    await assert.rejects(confirmDraft(db, r.result.draftId, ids.mgr), /二次确认/);
    await assert.rejects(confirmDraft(db, r.result.draftId, ids.mgr, { strong: true, decision: "reject" }), /驳回必须填写理由/);
    await assert.rejects(confirmDraft(db, r.result.draftId, ids.alice, { strong: true }), /只有草稿发起人本人/);
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.inst1 } })).status, "PENDING", "被拒绝的确认没有执行");
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } })).status, "PENDING");
    ids.decideDraft = r.result.draftId;
  });

  it("强确认同意：二次校验当前审批人后执行 actOnApproval，流程通过并触发 approvalHooks", async () => {
    const out = await confirmDraft(db, ids.decideDraft, ids.mgr, { strong: true, decision: "approve", reason: "同意，注意交接" });
    assert.equal(out.status, "CONFIRMED", out.error ?? "");
    const inst = await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.inst1 }, include: { tasks: true } });
    assert.equal(inst.status, "APPROVED");
    assert.equal(inst.tasks[0].comment, "同意，注意交接");
    assert.deepEqual(hookCalls.at(-1), { status: "APPROVED", id: ids.inst1 });
    assert.ok(await db.notification.findFirst({ where: { userId: ids.alice, title: { contains: "审批通过" } } }));
    assert.equal((await f.card(ids.decideDraft)).status!.label, "已执行");
  });

  it("卡片上改选驳回并填写理由；审批已被他人处理后确认失败", async () => {
    const mk = async (reason: string) => {
      const r = await f.call(await f.ctx("alice"), "oa_submit_approval", { flow: "leave_t", formData: { type: "事假", days: 1, reason } });
      await confirmDraft(db, r.result.draftId, ids.alice);
      return db.approvalInstance.findFirstOrThrow({ where: { applicantId: ids.alice, status: "PENDING" }, orderBy: { createdAt: "desc" } });
    };
    const i2 = await mk("看病");
    const d = await f.call(await f.ctx("mgr"), "oa_decide_approval", { instanceId: i2.id, decision: "approve" });
    const out = await confirmDraft(db, d.result.draftId, ids.mgr, { strong: true, decision: "reject", reason: "材料不全" });
    assert.equal(out.status, "CONFIRMED", out.error ?? "");
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: i2.id } })).status, "REJECTED");
    assert.deepEqual(hookCalls.at(-1), { status: "REJECTED", id: i2.id });

    const i3 = await mk("搬家");
    const d3 = await f.call(await f.ctx("mgr"), "oa_decide_approval", { instanceId: i3.id, decision: "approve" });
    await db.approvalTask.updateMany({ where: { instanceId: i3.id }, data: { status: "APPROVED" } });
    const late = await confirmDraft(db, d3.result.draftId, ids.mgr, { strong: true });
    assert.equal(late.status, "FAILED");
    assert.match(late.error!, /没有待处理的审批任务/);
    await db.approvalTask.updateMany({ where: { instanceId: i3.id }, data: { status: "PENDING" } });
    ids.inst3 = i3.id;
  });

  it("oa_withdraw_approval 判 L2（Phase 4）：只有申请人可以撤回，确认后撤回并触发回调", async () => {
    const bob = await f.call(await f.ctx("bob"), "oa_withdraw_approval", { instanceId: ids.inst3 });
    assert.equal(bob.ok, false);
    const r = await f.call(await f.ctx("alice"), "oa_withdraw_approval", { instanceId: ids.inst3 });
    assert.equal(r.result.risk, "L2");
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.mode, "confirm");
    assert.match(card.draft!.action!.warning!, /立即终止/);
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.inst3 } })).status, "WITHDRAWN");
    assert.deepEqual(hookCalls.at(-1), { status: "WITHDRAWN", id: ids.inst3 });
  });
});
