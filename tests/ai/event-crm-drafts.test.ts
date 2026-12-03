import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { loadToolContext, toolSpecsFor, type AiToolContext } from "@/lib/ai/tools";
import { cancelDraft, confirmDraft, createDraftCard, prepareEventDraft, prepareFollowUpDraft, type EventDraftPayload, type FollowUpDraftPayload } from "@/lib/ai/drafts";
import { AI_TOOL_NAMES, aiReplyAttrs } from "@/lib/ai/shared";
import type { Card } from "@/lib/im/types";

type ChatBody = { messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[] };
const requests: ChatBody[] = [];
let toolCall: { name: string; args: object } | null = null;
let llm: Server;
let rt: Server;
const ids: Record<string, string> = {};
let botUserId = "";

function sse(res: ServerResponse, payloads: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const SALES_PERMS = ["crm:view", "crm:write", "oa:view", "ai:use"];

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as ChatBody;
    requests.push(body);
    if (toolCall && !body.messages.some((m) => m.role === "tool")) {
      return sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_w", type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    sse(res, [{ choices: [{ delta: { content: "已生成卡片，请核对后确认" }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const sales = await role("sales", SALES_PERMS, { dataScopes: JSON.stringify({ crm: "SELF" }) });
  const viewer = await role("crm-viewer", ["crm:view", "oa:view", "ai:use"], { dataScopes: JSON.stringify({ crm: "ALL" }) });
  const noOa = await role("no-oa", ["crm:view", "crm:write", "ai:use"]);
  ids.salesRole = sales.id;
  const user = async (key: string, name: string, roleId: string, extra: object = {}) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@ev.test`, name, passwordHash: "x", roleId, ...extra } })).id;
  };
  await user("admin", "管理员", adminRole.id);
  await user("alice", "陈爱丽", sales.id);
  await user("bob", "王小明", sales.id);
  await user("bob2", "王小红", sales.id);
  await user("vic", "李维", viewer.id);
  await user("nina", "周妮", noOa.id);
  await user("gone", "赵离职", sales.id, { active: false });
  ids.custA = (await db.customer.create({ data: { code: "C-001", name: "星河科技", ownerId: ids.alice } })).id;
  ids.custA2 = (await db.customer.create({ data: { code: "C-002", name: "星河物流", ownerId: ids.alice, status: "CUSTOMER" } })).id;
  ids.custB = (await db.customer.create({ data: { code: "C-003", name: "远山贸易", ownerId: ids.bob } })).id;
  ids.oppA = (await db.opportunity.create({ data: { name: "二期扩容", customerId: ids.custA, ownerId: ids.alice } })).id;
  ids.oppB = (await db.opportunity.create({ data: { name: "年度框架", customerId: ids.custB, ownerId: ids.bob } })).id;

  const admin = (await loadAiViewer(db, ids.admin))!;
  const p = await createProvider(
    db,
    admin,
    createProviderSchema.parse({ name: "mock", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`, models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  const a = await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "OA 助手", avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", enabledTools: AI_TOOL_NAMES })));
  botUserId = a.botUserId;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

async function askWrite(userKey: string, name: string, args: object) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc("帮我安排一下") }));
  requests.length = 0;
  toolCall = { name, args };
  try {
    await dispatchAiReplies(sent.message.id);
  } finally {
    toolCall = null;
  }
  const draft = await db.aiActionDraft.findFirstOrThrow({ where: { userId: ids[userKey] }, orderBy: { createdAt: "desc" } });
  const card = JSON.parse((await db.message.findUniqueOrThrow({ where: { id: draft.messageId! } })).content) as Card;
  const reply = await db.message.findFirstOrThrow({ where: { conversationId: conv.id, senderId: botUserId, type: "TEXT" }, orderBy: { seq: "desc" } });
  return { conv, draft, card, reply };
}

const cardOf = async (messageId: string) => JSON.parse((await db.message.findUniqueOrThrow({ where: { id: messageId } })).content) as Card;
const field = (c: Card, label: string) => c.fields?.find((f) => f.label === label)?.value;

async function chatCtx(userKey: string): Promise<AiToolContext> {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const ctx = (await loadToolContext(db, ids[userKey]))!;
  ctx.chat = { conversationId: conv.id, botUserId, replyToId: null, threadRootId: null };
  return ctx;
}

describe("日程草稿卡片（draft_calendar_event）", () => {
  let eventDraftId = "";

  it("模型调用写工具只生成待确认卡片：时间、地点、组织者、参与人；未确认不创建日程", async () => {
    const { draft, card, reply } = await askWrite("alice", "draft_calendar_event", {
      title: "星河科技方案评审",
      startAt: "2026-12-10 14:00",
      endAt: "2026-12-10 15:30",
      location: "3 楼会议室",
      attendees: ["王小明", "陈爱丽"],
      description: "评审二期方案",
    });
    eventDraftId = draft.id;
    assert.ok(requests[0].tools?.some((t) => t.function.name === "draft_calendar_event"));
    assert.equal(draft.kind, "create_event");
    assert.equal(draft.status, "PENDING");
    assert.equal(await db.calendarEvent.count(), 0);
    assert.equal(card.template, "ai_draft");
    assert.equal(card.title, "星河科技方案评审");
    assert.equal(card.draft?.kindLabel, "新建日程");
    assert.equal(field(card, "时间"), "12月10日 14:00 - 15:30");
    assert.equal(field(card, "地点"), "3 楼会议室");
    assert.equal(field(card, "组织者"), "陈爱丽");
    assert.equal(field(card, "参与人"), "王小明", "参与人不重复包含自己");
    assert.equal(card.link, null);
    assert.match(requests[1].messages.find((m) => m.role === "tool")!.content!, /pending_confirmation/);
    assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ['📅 新建日程："星河科技方案评审"']);
  });

  it("其他人不能确认别人的日程卡片", async () => {
    await assert.rejects(confirmDraft(db, eventDraftId, ids.bob), /只有草稿发起人本人/);
    await assert.rejects(cancelDraft(db, eventDraftId, ids.admin), /只有草稿发起人本人/);
    assert.equal(await db.calendarEvent.count(), 0);
  });

  it("确认后以本人身份创建日程并邀请参与人；卡片显示已创建并带链接；不能重复确认", async () => {
    const r = await confirmDraft(db, eventDraftId, ids.alice);
    assert.equal(r.status, "CONFIRMED");
    const ev = await db.calendarEvent.findFirstOrThrow({ include: { attendees: true } });
    assert.equal(ev.organizerId, ids.alice);
    assert.equal(ev.location, "3 楼会议室");
    assert.equal(ev.description, "评审二期方案");
    assert.equal(ev.allDay, false);
    assert.equal(ev.endAt.getTime() - ev.startAt.getTime(), 90 * 60_000);
    assert.deepEqual(ev.attendees.map((a) => [a.userId, a.status]), [[ids.bob, "pending"]]);
    assert.equal(r.result?.href, `/oa/calendar?date=2026-12-10&event=${ev.id}`);
    const n = await db.notification.findFirstOrThrow({ where: { userId: ids.bob, type: "event" } });
    assert.match(n.title, /陈爱丽 邀请你参加「星河科技方案评审」/);
    const c = await cardOf((await db.aiActionDraft.findUniqueOrThrow({ where: { id: eventDraftId } })).messageId!);
    assert.equal(c.draft?.status, "CONFIRMED");
    assert.equal(c.status?.label, "已创建日程");
    assert.equal(c.link, r.result?.href);
    await assert.rejects(confirmDraft(db, eventDraftId, ids.alice), /已处理/);
    assert.equal(await db.calendarEvent.count(), 1);
  });

  it("取消后卡片显示已取消，不能再确认", async () => {
    const { draft } = await askWrite("alice", "draft_calendar_event", { title: "要取消的会", startAt: "2026-12-11 09:00" });
    const r = await cancelDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "CANCELLED");
    const c = await cardOf(draft.messageId!);
    assert.equal(c.status?.label, "已取消");
    assert.equal(c.draft?.status, "CANCELLED");
    await assert.rejects(confirmDraft(db, draft.id, ids.alice), /已处理/);
    assert.equal(await db.calendarEvent.count({ where: { title: "要取消的会" } }), 0);
  });

  it("双击确认（并发）只创建一个日程", async () => {
    const { draft } = await askWrite("alice", "draft_calendar_event", { title: "并发日程", startAt: "2026-12-12 10:00", durationMinutes: 30 });
    const results = await Promise.allSettled([confirmDraft(db, draft.id, ids.alice), confirmDraft(db, draft.id, ids.alice), confirmDraft(db, draft.id, ids.alice)]);
    assert.equal(results.filter((x) => x.status === "fulfilled" && x.value.status === "CONFIRMED").length, 1);
    assert.equal(await db.calendarEvent.count({ where: { title: "并发日程" } }), 1);
    const ev = await db.calendarEvent.findFirstOrThrow({ where: { title: "并发日程" } });
    assert.equal(ev.endAt.getTime() - ev.startAt.getTime(), 30 * 60_000);
  });

  it("全天日程、时间校验与参与人匹配", async () => {
    const ctx = await chatCtx("alice");
    const allDay = await prepareEventDraft(ctx, { title: "团建", startAt: "2026-12-20", endAt: "2026-12-21", allDay: true });
    assert.equal(allDay.allDay, true);
    assert.equal(new Date(allDay.startAt).getHours(), 0);
    assert.equal(new Date(allDay.endAt).getHours(), 23);
    await assert.rejects(prepareEventDraft(ctx, { title: "x", startAt: "明天下午" }), /格式应为 YYYY-MM-DD HH:mm/);
    await assert.rejects(prepareEventDraft(ctx, { title: "x" }), /请提供开始时间/);
    await assert.rejects(prepareEventDraft(ctx, { startAt: "2026-12-10 10:00" }), /请提供日程标题/);
    await assert.rejects(prepareEventDraft(ctx, { title: "x", startAt: "2026-12-10 10:00", endAt: "2026-12-10 09:00" }), /结束时间不能早于开始时间/);
    await assert.rejects(prepareEventDraft(ctx, { title: "x", startAt: "2026-12-10 10:00", attendees: ["王小"] }), /匹配到多位成员：王小明、王小红/);
    await assert.rejects(prepareEventDraft(ctx, { title: "x", startAt: "2026-12-10 10:00", attendees: ["赵离职"] }), /没有找到参与人「赵离职」/);
    const ok = await prepareEventDraft(ctx, { title: "x", startAt: "2026-12-10 10:00", attendees: "王小红，李维" });
    assert.deepEqual(ok.attendees.map((a) => a.name), ["王小红", "李维"]);
  });

  it("无权限：没有 OA 权限时不提供该工具、起草被拒；确认前参与人被停用则确认失败并显示原因", async () => {
    const nina = await chatCtx("nina");
    assert.ok(!toolSpecsFor(AI_TOOL_NAMES, nina).some((t) => t.function.name === "draft_calendar_event"));
    await assert.rejects(prepareEventDraft(nina, { title: "x", startAt: "2026-12-10 10:00" }), /没有「OA 日程」的使用权限/);

    const ctx = await chatCtx("alice");
    const payload = await prepareEventDraft(ctx, { title: "与王小红对齐", startAt: "2026-12-15 10:00", attendees: ["王小红"] });
    const draft = await createDraftCard(ctx, "create_event", payload);
    await db.user.update({ where: { id: ids.bob2 }, data: { active: false } });
    try {
      const r = await confirmDraft(db, draft.id, ids.alice);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!, /参与人 王小红 已停用/);
      const c = await cardOf(draft.messageId!);
      assert.equal(c.draft?.status, "FAILED");
      assert.match(c.draft?.error ?? "", /已停用/);
      assert.equal(await db.calendarEvent.count({ where: { title: "与王小红对齐" } }), 0);
    } finally {
      await db.user.update({ where: { id: ids.bob2 }, data: { active: true } });
    }
    assert.equal((await confirmDraft(db, draft.id, ids.alice)).status, "CONFIRMED", "恢复后可以再次确认");

    const p2 = (await createDraftCard(ctx, "create_event", await prepareEventDraft(ctx, { title: "权限被收回", startAt: "2026-12-16 10:00" }))).id;
    await db.role.update({ where: { id: ids.salesRole }, data: { permissions: JSON.stringify(["crm:view", "crm:write", "ai:use"]) } });
    try {
      const r = await confirmDraft(db, p2, ids.alice);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!, /没有「OA 日程」的使用权限/);
    } finally {
      await db.role.update({ where: { id: ids.salesRole }, data: { permissions: JSON.stringify(SALES_PERMS) } });
    }
  });
});

describe("CRM 跟进草稿卡片（draft_crm_followup）", () => {
  let fuDraftId = "";

  it("模型调用写工具只生成待确认卡片：客户、商机、方式、下次跟进；未确认不写入", async () => {
    const { draft, card } = await askWrite("alice", "draft_crm_followup", {
      customer: "星河科技",
      opportunity: "二期",
      type: "visit",
      content: "上门沟通二期扩容预算，客户倾向 Q1 启动",
      nextAt: "2026-12-20 10:00",
    });
    fuDraftId = draft.id;
    assert.ok(requests[0].tools?.some((t) => t.function.name === "draft_crm_followup"));
    assert.equal(draft.kind, "crm_followup");
    assert.equal(draft.status, "PENDING");
    assert.equal(await db.followUp.count(), 0);
    const p = JSON.parse(draft.payload) as FollowUpDraftPayload;
    assert.equal(p.customerId, ids.custA);
    assert.equal(p.opportunityId, ids.oppA);
    assert.equal(card.title, "跟进 · 星河科技");
    assert.equal(card.draft?.kindLabel, "记录客户跟进");
    assert.equal(field(card, "客户"), "星河科技");
    assert.equal(field(card, "商机"), "二期扩容");
    assert.equal(field(card, "跟进方式"), "拜访");
    assert.equal(field(card, "下次跟进"), "2026-12-20 10:00");
    assert.equal(field(card, "记录人"), "陈爱丽");
  });

  it("确认后以本人身份写入跟进；线索客户转为意向；卡片显示已记录并链接到客户；不能重复确认", async () => {
    await assert.rejects(confirmDraft(db, fuDraftId, ids.bob), /只有草稿发起人本人/);
    const r = await confirmDraft(db, fuDraftId, ids.alice);
    assert.equal(r.status, "CONFIRMED");
    const fu = await db.followUp.findFirstOrThrow();
    assert.equal(fu.userId, ids.alice);
    assert.equal(fu.customerId, ids.custA);
    assert.equal(fu.opportunityId, ids.oppA);
    assert.equal(fu.type, "visit");
    assert.match(fu.content, /二期扩容预算/);
    assert.ok(fu.nextAt);
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: ids.custA } })).status, "PROSPECT");
    assert.equal(r.result?.href, `/crm/customers/${ids.custA}`);
    const c = await cardOf((await db.aiActionDraft.findUniqueOrThrow({ where: { id: fuDraftId } })).messageId!);
    assert.equal(c.status?.label, "已记录跟进");
    assert.equal(c.link, `/crm/customers/${ids.custA}`);
    await assert.rejects(confirmDraft(db, fuDraftId, ids.alice), /已处理/);
    assert.equal(await db.followUp.count(), 1);
  });

  it("取消后不写入", async () => {
    const { draft } = await askWrite("alice", "draft_crm_followup", { customer: "C-002", content: "电话回访", type: "电话" });
    assert.equal((JSON.parse(draft.payload) as FollowUpDraftPayload).type, "call");
    assert.equal((await cancelDraft(db, draft.id, ids.alice)).status, "CANCELLED");
    assert.equal((await cardOf(draft.messageId!)).status?.label, "已取消");
    await assert.rejects(confirmDraft(db, draft.id, ids.alice), /已处理/);
    assert.equal(await db.followUp.count({ where: { customerId: ids.custA2 } }), 0);
  });

  it("双击确认（并发）只写入一条跟进", async () => {
    const { draft } = await askWrite("alice", "draft_crm_followup", { customer: "星河物流", content: "微信沟通发货", type: "wechat" });
    const results = await Promise.allSettled([confirmDraft(db, draft.id, ids.alice), confirmDraft(db, draft.id, ids.alice)]);
    assert.equal(results.filter((x) => x.status === "fulfilled" && x.value.status === "CONFIRMED").length, 1);
    assert.equal(await db.followUp.count({ where: { customerId: ids.custA2 } }), 1);
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: ids.custA2 } })).status, "CUSTOMER", "非线索客户的状态不变");
  });

  it("起草只能选择本人数据范围内的客户与商机", async () => {
    const ctx = await chatCtx("alice");
    await assert.rejects(prepareFollowUpDraft(ctx, { customer: "远山贸易", content: "x" }), /没有找到你数据范围内的客户「远山贸易」。可选客户：/);
    await assert.rejects(prepareFollowUpDraft(ctx, { customer: ids.custB, content: "x" }), /没有找到你数据范围内的客户/);
    await assert.rejects(prepareFollowUpDraft(ctx, { customer: "星河", content: "x" }), /匹配到多个客户：/);
    await assert.rejects(prepareFollowUpDraft(ctx, { customer: "星河科技", opportunity: "年度框架", content: "x" }), /没有你可见的商机「年度框架」/);
    await assert.rejects(prepareFollowUpDraft(ctx, { customer: "星河科技" }), /请提供跟进内容/);
    await assert.rejects(prepareFollowUpDraft(ctx, { content: "x" }), /请指定客户。你负责范围内最近的客户：/);
    const vic = await chatCtx("vic");
    assert.ok(!toolSpecsFor(AI_TOOL_NAMES, vic).some((t) => t.function.name === "draft_crm_followup"), "只读 CRM 成员没有写工具");
    await assert.rejects(prepareFollowUpDraft(vic, { customer: "远山贸易", content: "x" }), /没有「CRM 客户」的编辑权限/);
  });

  it("无权限：确认前客户被转给他人则确认失败并显示原因；转回后可以再次确认", async () => {
    const ctx = await chatCtx("alice");
    const draft = await createDraftCard(ctx, "crm_followup", await prepareFollowUpDraft(ctx, { customer: "星河科技", content: "补充报价" }));
    await db.customer.update({ where: { id: ids.custA }, data: { ownerId: ids.bob } });
    try {
      const r = await confirmDraft(db, draft.id, ids.alice);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!, /客户「星河科技」已不在你的数据范围内/);
      const c = await cardOf(draft.messageId!);
      assert.equal(c.draft?.status, "FAILED");
      assert.equal(await db.followUp.count({ where: { content: "补充报价" } }), 0);
    } finally {
      await db.customer.update({ where: { id: ids.custA }, data: { ownerId: ids.alice } });
    }
    assert.equal((await confirmDraft(db, draft.id, ids.alice)).status, "CONFIRMED");
    assert.equal(await db.followUp.count({ where: { content: "补充报价" } }), 1);

    const d2 = await createDraftCard(ctx, "crm_followup", await prepareFollowUpDraft(ctx, { customer: "星河科技", content: "权限收回" }));
    await db.role.update({ where: { id: ids.salesRole }, data: { permissions: JSON.stringify(["crm:view", "oa:view", "ai:use"]) } });
    try {
      const r = await confirmDraft(db, d2.id, ids.alice);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!, /没有「CRM 客户」的编辑权限/);
    } finally {
      await db.role.update({ where: { id: ids.salesRole }, data: { permissions: JSON.stringify(SALES_PERMS) } });
    }
  });

  it("草稿载荷只保存解析后的结构化字段", async () => {
    const d = await db.aiActionDraft.findFirstOrThrow({ where: { kind: "create_event" } });
    const p = JSON.parse(d.payload) as EventDraftPayload;
    assert.deepEqual(Object.keys(p).sort(), ["allDay", "attendees", "description", "endAt", "location", "startAt", "title"]);
  });
});
