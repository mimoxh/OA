// 免确认只对本人独占的对象生效，发消息例外；内置助手发消息也认这个开关，并受每分钟次数限制
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { AI_ACTION_DEFS, type AiActionMeta } from "@/lib/ai/actions/catalog";
import { loadTrustSettings, setTrustPolicy } from "@/lib/ai/actions/trust";
import { isOwnTarget } from "@/lib/ai/actions/own-target";
import { isTrustableAction, trustLayerOf } from "@/lib/ai/actions/trust-shared";
import { confirmDraft } from "@/lib/ai/drafts";
import { db } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import { ics } from "../calendar/fixture-ics";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const PERMS = ["crm:view", "crm:write", "pms:view", "pms:write", "pms:manage", "oa:view", "docs:view", "docs:edit", "workflow:view", "workflow:edit", "ai:use"];

/** 以 alice 的身份调用一次，返回结果状态 */
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await f.call(await f.ctx("alice"), name, args);
  assert.ok(r.ok, JSON.stringify(r.result));
  return r.result as { status?: string; mode?: string; draftId: string; trustRateLimited?: boolean };
};
const statusOf = async (name: string, args: Record<string, unknown>) => (await call(name, args)).status;
/** 绕过设置页，把所有动作都写成已开启：只看执行时怎么判断 */
const trustEverything = () => db.aiTrustPolicy.createMany({ data: AI_ACTION_DEFS.map((a) => ({ userId: ids.alice, actionName: a.name, autoApprove: true, maxPerMinute: 60 })) });

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: PERMS, scopes: { crm: "ALL", pms: "ALL", oa: "ALL" } },
    { key: "bob", perms: PERMS, scopes: { crm: "ALL", pms: "ALL", oa: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  for (const [who, code] of [["alice", "A"], ["bob", "B"]] as const) {
    const customer = await db.customer.create({ data: { code: `CUS-${code}`, name: `客户${code}`, ownerId: ids[who] } });
    await db.contact.create({ data: { customerId: customer.id, name: `联系人${code}` } });
    await db.opportunity.create({ data: { name: `商机${code}`, customerId: customer.id, stage: "QUALIFY", ownerId: ids[who] } });
    // alice 负责的项目 B 有别的成员，项目 A 只有本人
    const project = await db.project.create({ data: { code: `PRJ-${code}`, name: `项目${code}`, ownerId: ids.alice, members: { create: code === "B" ? [{ userId: ids.alice }, { userId: ids.bob }] : [{ userId: ids.alice }] } } });
    await db.milestone.create({ data: { projectId: project.id, name: `里程碑${code}` } });
  }
  ids.task = (await db.task.create({ data: { no: 9001, title: "bob 的任务", reporterId: ids.bob, assigneeId: ids.bob, sortOrder: 1, collaborators: { create: { userId: ids.alice } } } })).id;
  const day = (h: number) => new Date(Date.now() + 86_400_000 + h * 3_600_000);
  ids.solo = (await db.calendarEvent.create({ data: { title: "独自", startAt: day(0), endAt: day(1), organizerId: ids.alice } })).id;
  ids.shared = (await db.calendarEvent.create({ data: { title: "一起", startAt: day(2), endAt: day(3), organizerId: ids.alice, attendees: { create: { userId: ids.bob } } } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "项目群", [ids.bob]))).id;
});
after(() => f.close());
beforeEach(async () => {
  await db.aiTrustPolicy.deleteMany();
  await db.aiActionDraft.updateMany({ data: { createdAt: new Date(Date.now() - 600_000) } });
});

describe("免确认只对本人独占的对象生效", () => {
  const time = (h: number) => `2030-05-0${h} 10:00`;
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["crm_upsert_customer", { customerId: "客户A", industry: "制造" }, { customerId: "客户B", industry: "制造" }],
    ["crm_upsert_customer", { name: "新客户甲" }, { name: "新客户乙", owner: "bob" }],
    ["crm_upsert_opportunity", { name: "新商机甲", customer: "客户A", amount: 1 }, { name: "新商机乙", customer: "客户B", amount: 1 }],
    ["crm_upsert_opportunity", { opportunityId: "商机A", amount: 9 }, { opportunityId: "商机A", owner: "bob" }],
    ["crm_change_opportunity_stage", { opportunity: "商机A", stage: "NEEDS" }, { opportunity: "商机B", stage: "NEEDS" }],
    ["crm_create_followup", { customer: "客户A", content: "电话" }, { customer: "客户B", content: "电话" }],
    ["crm_create_contact", { customer: "客户A", name: "甲" }, { customer: "客户B", name: "乙" }],
    ["crm_update_contact", { contact: "联系人A", title: "经理" }, { contact: "联系人B", title: "经理" }],
    ["pms_create_task", { title: "整理", subtasks: [{ title: "一" }] }, { title: "整理", subtasks: [{ title: "一", assignee: "bob" }] }],
    ["pms_create_project", { name: "独自项目" }, { name: "公开项目", visibility: "PUBLIC" }],
    ["pms_create_project", { name: "独自项目二" }, { name: "多人项目", members: ["bob"] }],
    ["pms_create_milestone", { project: "项目A", name: "上线" }, { project: "项目B", name: "上线" }],
    ["pms_update_milestone", { milestone: "里程碑A", status: "DONE" }, { milestone: "里程碑B", status: "DONE" }],
    ["workflow_create_draft", { name: "我的流程" }, {}],
  ];
  for (const [i, [name, own, others]] of cases.entries()) {
    it(`${name}（${i + 1}）：本人的直接执行，涉及他人的仍待确认`, async () => {
      await trustEverything();
      assert.equal(await statusOf(name, own), "executed");
      if (Object.keys(others).length) assert.equal(await statusOf(name, others), "pending_confirmation");
    });
  }

  it("日程：没有参会人的直接执行，有参会人或新加参会人的待确认", async () => {
    await trustEverything();
    assert.equal(await statusOf("calendar_create_event", { title: "专注", startAt: time(1) }), "executed");
    assert.equal(await statusOf("calendar_create_event", { title: "评审", startAt: time(2), attendees: ["bob"] }), "pending_confirmation");
    assert.equal(await statusOf("calendar_update_event", { eventId: ids.shared, title: "改名" }), "pending_confirmation");
    assert.equal(await statusOf("calendar_update_event", { eventId: ids.solo, addAttendees: ["bob"] }), "pending_confirmation");
    assert.equal(await statusOf("calendar_update_event", { eventId: ids.solo, title: "改名" }), "executed");
  });

  it("外部导入的日程：只有本人的直接执行；原日历里有参会人、或还不知道有没有的待确认", async () => {
    await trustEverything();
    const account = await db.calendarAccount.create({ data: { userId: ids.alice, provider: "QQ", label: "QQ 日历", enabled: false } });
    const imported = async (title: string, remoteIcs: string | null, extra = {}) => {
      const startAt = new Date(Date.now() + 86_400_000);
      const ev = await db.calendarEvent.create({ data: { title, startAt, endAt: new Date(startAt.getTime() + 3_600_000), organizerId: ids.alice, sourceAccountId: account.id, ...extra } });
      await db.calendarSyncLink.create({ data: { accountId: account.id, eventId: ev.id, externalUid: title, externalHref: `/${title}.ics`, remoteIcs } });
      return ev.id;
    };
    const mine = await imported("体检", ics({ uid: "a" }));
    const meeting = await imported("客户会", ics({ uid: "b", extra: ["ATTENDEE;CN=客户:mailto:client@example.com"] }));
    const folded = await imported("折行", ics({ uid: "c", extra: ["ATTEN\r\n DEE:mailto:client@example.com"] }));
    const unknown = await imported("未取回", null);
    for (const eventId of [meeting, folded, unknown]) {
      assert.equal(await statusOf("calendar_update_event", { eventId, title: "改名" }), "pending_confirmation");
      assert.equal(await statusOf("calendar_update_event", { eventId, cancel: true }), "pending_confirmation");
    }
    assert.equal(await statusOf("calendar_update_event", { eventId: mine, title: "改名" }), "executed");
    assert.equal(await statusOf("calendar_update_event", { eventId: mine, cancel: true }), "executed");

    // 手机新建的日程没有外部日历，OA 日程写入本人外部日历后也仍是本人的
    const phone = await db.calendarEvent.create({ data: { title: "手机", startAt: new Date(), endAt: new Date(), organizerId: ids.alice, sourceAccountId: `phone:${ids.alice}` } });
    assert.equal(await statusOf("calendar_update_event", { eventId: phone.id, title: "改名" }), "executed");
    await db.calendarSyncLink.create({ data: { accountId: account.id, eventId: ids.solo, externalUid: "solo", externalHref: "/solo.ics" } });
    assert.equal(await statusOf("calendar_update_event", { eventId: ids.solo, title: "再改名" }), "executed");
  });

  it("已取消的日程、别人导入的日程不算本人独占，管理员也改不了别人导入的", async () => {
    await trustEverything();
    const at = { startAt: new Date(), endAt: new Date() };
    const gone = await db.calendarEvent.create({ data: { ...at, title: "已取消", organizerId: ids.alice, status: "CANCELLED", deletedAt: new Date() } });
    const others = await db.calendarEvent.create({ data: { ...at, title: "私人", organizerId: ids.bob, sourceAccountId: `phone:${ids.bob}` } });
    const ctx = await f.ctx("alice");
    ctx.user.permissions = [...ctx.user.permissions, "admin"];
    for (const eventId of [gone.id, others.id]) {
      assert.equal(await isOwnTarget(ctx, "calendar_update_event", { payload: { eventId, patch: {} } } as never), false);
      assert.equal((await f.call(ctx, "calendar_update_event", { eventId, title: "改名" })).ok, false);
    }
  });

  it("没有开关的动作即使库里有旧设置也要确认：改同事的任务、拉人进群", async () => {
    await trustEverything();
    assert.equal(await statusOf("pms_update_task", { taskId: ids.task, status: "IN_PROGRESS" }), "pending_confirmation");
    assert.equal(await statusOf("im_update_group", { group: "项目群", name: "改名群" }), "pending_confirmation");
  });
});

describe("说明页", () => {
  it("每个写动作只放在一层；有开关的都写明范围，红线没有开关", async () => {
    await trustEverything();
    const view = await loadTrustSettings(db, ids.alice);
    const actions = view.groups.flatMap((g) => g.actions);
    for (const a of actions) {
      assert.equal(a.trustable, a.scope !== null, a.name);
      assert.ok(!(a.layer === "red" && a.trustable), a.name);
    }
    assert.deepEqual(actions.filter((a) => a.layer === "others" && a.trustable).map((a) => a.name), ["im_send_message"]);
    assert.ok(view.retiredCount > 0, "以前开启过、现在不再生效的设置要提示");
    const switches = AI_ACTION_DEFS.filter((a) => isTrustableAction(a.name));
    assert.equal(switches.length, 15);
    assert.ok(switches.every((a) => a.name === "im_send_message" || trustLayerOf(a as AiActionMeta) === "own"));
  });
});

describe("发消息免确认", () => {
  const say = (content: string) => call("im_send_message", { target: "项目群", content });
  const sent = (content: string) => db.message.count({ where: { conversationId: ids.group, text: { contains: content } } });

  it("没开启时出确认卡；开启后直接发出并留下可查的回执", async () => {
    const before = await say("第一条");
    assert.deepEqual([before.mode, await sent("第一条")], ["pending_confirmation", 0]);
    await setTrustPolicy(db, ids.alice, { actionName: "im_send_message", autoApprove: true });
    const r = await say("第二条");
    assert.deepEqual([r.mode, await sent("第二条")], ["sent", 1]);
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.draftId } });
    assert.deepEqual([d.status, d.actionName, d.autoApproved, d.riskLevel, d.executionMode], ["CONFIRMED", "im_send_message", true, "L2", "direct"]);
    const card = await f.card(d.id);
    assert.deepEqual([card.draft!.action!.trusted, card.title], [true, "发给项目群的消息"]);
    const row = (await loadTrustSettings(db, ids.alice)).groups.flatMap((g) => g.actions).find((a) => a.name === "im_send_message")!;
    assert.equal(row.recentAuto, 1);
  });

  it("超过每分钟上限：没有发出，退回确认卡并说明原因，确认后照常发送", async () => {
    await setTrustPolicy(db, ids.alice, { actionName: "im_send_message", autoApprove: true, maxPerMinute: 2 });
    for (const text of ["限一", "限二"]) assert.equal((await say(text)).mode, "sent");
    const r = await say("限三");
    assert.deepEqual([r.mode, r.trustRateLimited, await sent("限三")], ["pending_confirmation", true, 0]);
    assert.match((await f.card(r.draftId)).body!, /限流保护/);
    assert.equal((await confirmDraft(db, r.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal(await sent("限三"), 1);
  });

  it("定时巡检始终出确认卡", async () => {
    await setTrustPolicy(db, ids.alice, { actionName: "im_send_message", autoApprove: true });
    const ctx = await f.ctx("alice");
    ctx.source = "schedule";
    ctx.proactiveRun = { taskId: "t", created: 0, name: "巡检" };
    const r = await f.call(ctx, "im_send_message", { target: "项目群", content: "巡检消息" });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal(await sent("巡检消息"), 0);
  });
});
