/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具 / MCP 返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { handleMcpHttp, issueMcpCredential, issueMcpGrant, type McpToolResult } from "@/lib/ai/mcp";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { AI_ACTION_NAMES } from "@/lib/ai/actions/catalog";
import { PUSH_TOOL_NAMES } from "@/lib/ai/hermes-push-shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const send = (conversationId: string, senderId: string, text: string) => db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId, content: buildPlainTiptapDoc(text) }));

before(async () => {
  f = await setupGateway(
    [
      { key: "alice", perms: ["crm:view", "crm:write", "oa:view", "ai:use"], scopes: { crm: "SELF" }, dept: "east" },
      { key: "bob", perms: ["crm:view", "crm:write", "oa:view", "ai:use"], scopes: { crm: "SELF" }, dept: "east" },
      { key: "lead", perms: ["crm:view", "crm:write", "erp:view", "finance:view", "ai:use"], scopes: { crm: "DEPT_AND_CHILDREN" }, dept: "sales" },
      { key: "vic", perms: ["crm:view", "ai:use"], scopes: { crm: "ALL" }, dept: "ops" },
      { key: "carol", perms: ["oa:view", "ai:use"], dept: "ops" },
    ],
    [
      { key: "sales", name: "销售部" },
      { key: "east", name: "华东组", parent: "sales" },
      { key: "ops", name: "运营部" },
    ],
  );
  Object.assign(ids, f.ids);
  ids.custA = (await db.customer.create({ data: { code: "CUS-A", name: "甲科技", level: "B", ownerId: ids.alice, contacts: { create: { name: "张经理", isPrimary: true } } } })).id;
  ids.custB = (await db.customer.create({ data: { code: "CUS-B", name: "乙贸易", ownerId: ids.bob } })).id;
  ids.opp = (await db.opportunity.create({ data: { name: "甲科技一期", customerId: ids.custA, amount: 100000, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } })).id;

  ids.dmAB = (await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, ids.bob))).id;
  ids.dmBC = (await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, ids.carol))).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "项目群", [ids.bob]))).id;
  ids.secretGroup = (await db.$transaction((tx) => createGroup(tx, ids.bob, "秘密群", [ids.carol]))).id;
  await send(ids.dmAB, ids.bob, "明天对一下预算");
  await send(ids.group, ids.bob, "本周预算已提交");
  await send(ids.dmBC, ids.bob, "私聊：预算超支了");
  await send(ids.secretGroup, ids.carol, "秘密群里的预算讨论");
  await db.contactRemark.create({ data: { ownerId: ids.alice, targetId: ids.bob, remark: "老鲍" } });
  for (const [type, title] of [["task", "任务 A 已指派"], ["task", "任务 B 已指派"], ["approval", "审批待处理"]] as const) {
    await db.notification.create({ data: { userId: ids.alice, type, title } });
  }
  ids.bobNotice = (await db.notification.create({ data: { userId: ids.bob, type: "task", title: "鲍勃的通知" } })).id;
});

after(() => f.close());

describe("CRM 客户与商机域", () => {
  it("crm_get_customer_360：SELF 只看本人客户；部门范围看到下级部门成员的客户；订单 / 应收只在有权限时返回", async () => {
    const a = await f.call(await f.ctx("alice"), "crm_get_customer_360", { customer: "甲科技" });
    assert.equal(a.ok, true, JSON.stringify(a.result));
    assert.equal(a.result.contacts[0].name, "张经理");
    assert.equal(a.result.opportunities[0].stage, "方案报价");
    assert.equal(a.result.salesOrders, undefined);
    assert.equal(a.result.receivables, undefined);
    const b = await f.call(await f.ctx("alice"), "crm_get_customer_360", { customer: "乙贸易" });
    assert.equal(b.ok, false);
    assert.match(b.result.error, /没有找到你数据范围内的客户/);
    const lead = await f.call(await f.ctx("lead"), "crm_get_customer_360", { customer: "CUS-B" });
    assert.equal(lead.ok, true);
    assert.deepEqual(lead.result.salesOrders, []);
    assert.deepEqual(lead.result.receivables, []);
    const list = await f.call(await f.ctx("alice"), "crm_get_customer_360", { entity: "opportunities" });
    assert.deepEqual(list.result.items.map((o: any) => o.name), ["甲科技一期"]);
  });

  it("crm_upsert_customer 判 L2：更新展示字段 Diff 并更新主联系人；新建默认负责人为自己；负责人超出数据范围拒绝", async () => {
    const ctx = await f.ctx("alice");
    const upd = await f.call(ctx, "crm_upsert_customer", { customerId: "甲科技", phone: "021-8888", level: "A", contact: { name: "李总", title: "CTO" } });
    assert.equal(upd.result.risk, "L2", JSON.stringify(upd.result));
    const card = await f.card(upd.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.map((d) => [d.label, d.before, d.after]), [["等级", "B 普通", "A 重要"], ["电话", null, "021-8888"], ["主联系人", "张经理", "李总 · CTO"]]);
    assert.equal((await confirmDraft(db, upd.result.draftId, ids.alice)).status, "CONFIRMED");
    const c = await db.customer.findUniqueOrThrow({ where: { id: ids.custA }, include: { contacts: true } });
    assert.equal(c.phone, "021-8888");
    assert.equal(c.contacts.find((x) => x.isPrimary)!.name, "李总");

    const created = await f.call(ctx, "crm_upsert_customer", { name: "丙制造", industry: "制造" });
    assert.equal(created.result.risk, "L2");
    assert.equal((await confirmDraft(db, created.result.draftId, ids.alice)).status, "CONFIRMED");
    const n = await db.customer.findFirstOrThrow({ where: { name: "丙制造" } });
    assert.equal(n.ownerId, ids.alice);
    assert.equal(n.status, "LEAD");
    const out = await f.call(ctx, "crm_upsert_customer", { name: "丁物流", owner: "bob" });
    assert.equal(out.ok, false);
    assert.match(out.result.error, /负责人只能选择你数据范围内的成员/);
    const vic = await f.call(await f.ctx("vic"), "crm_upsert_customer", { name: "戊" });
    assert.equal(vic.ok, false);
    assert.match(vic.result.error, /编辑权限/);
  });

  it("crm_upsert_opportunity / crm_change_opportunity_stage 判 L2：金额与阶段 Diff；赢单后客户成交，输单必须填原因", async () => {
    const ctx = await f.ctx("alice");
    const amt = await f.call(ctx, "crm_upsert_opportunity", { opportunityId: "甲科技一期", amount: 150000, expectedCloseDate: "2027-01-31" });
    assert.deepEqual((await f.card(amt.result.draftId)).draft!.action!.diff!.map((d) => d.label), ["金额", "预计成交"]);
    assert.equal((await confirmDraft(db, amt.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).amount, 150000);
    const lost = await f.call(ctx, "crm_change_opportunity_stage", { opportunity: ids.opp, stage: "LOST" });
    assert.equal(lost.ok, false);
    assert.match(lost.result.error, /输单必须填写原因/);
    const won = await f.call(ctx, "crm_change_opportunity_stage", { opportunity: ids.opp, stage: "WON", reason: "签约" });
    const diff = (await f.card(won.result.draftId)).draft!.action!.diff!;
    assert.deepEqual(diff[0], { label: "阶段", before: "方案报价", after: "赢单" });
    assert.equal((await confirmDraft(db, won.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "WON");
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: ids.custA } })).status, "CUSTOMER");
    const same = await f.call(ctx, "crm_change_opportunity_stage", { opportunity: ids.opp, stage: "WON" });
    assert.match(same.result.error, /已处于/);
    const other = await f.call(ctx, "crm_upsert_opportunity", { name: "乙贸易项目", customer: "乙贸易", amount: 1 });
    assert.equal(other.ok, false, "不能给范围外客户建商机");
  });

  it("crm_create_followup 判 L2：确认后记录跟进与下次跟进时间", async () => {
    const r = await f.call(await f.ctx("alice"), "crm_create_followup", { customer: "丙制造", type: "visit", content: "上门演示", nextAt: "2026-12-20 10:00" });
    assert.equal(r.result.risk, "L2");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const fu = await db.followUp.findFirstOrThrow({ where: { content: "上门演示" }, include: { customer: true } });
    assert.equal(fu.type, "visit");
    assert.ok(fu.nextAt);
    assert.equal(fu.customer.status, "PROSPECT", "线索客户首次跟进后转为潜在客户");
  });
});

describe("IM 消息域：严格限定本人所在会话", () => {
  it("im_list_conversations 列出本人会话、未读数、最近消息与本人设置的备注", async () => {
    const r = await f.call(await f.ctx("alice"), "im_list_conversations");
    assert.equal(r.ok, true);
    const dm = r.result.items.find((c: any) => c.id === ids.dmAB);
    assert.equal(dm.name, "bob");
    assert.equal(dm.remark, "老鲍");
    assert.equal(dm.unread, 1);
    assert.equal(dm.lastMessage.text, "明天对一下预算");
    assert.ok(r.result.items.some((c: any) => c.name === "项目群"));
    assert.ok(!r.result.items.some((c: any) => c.id === ids.dmBC || c.id === ids.secretGroup));
    const kw = await f.call(await f.ctx("alice"), "im_list_conversations", { keyword: "老鲍" });
    assert.deepEqual(kw.result.items.map((c: any) => c.id), [ids.dmAB]);
  });

  it("im_read_messages 只能读本人是成员的会话：超级管理员也不能读他人私聊或未加入的群聊", async () => {
    const ok = await f.call(await f.ctx("alice"), "im_read_messages", { conversationId: ids.group });
    assert.equal(ok.ok, true);
    assert.ok(ok.result.messages.some((m: any) => m.text === "本周预算已提交"));
    for (const key of ["alice", "admin"]) {
      for (const conv of [ids.dmBC, ids.secretGroup]) {
        const r = await f.call(await f.ctx(key), "im_read_messages", { conversationId: conv });
        assert.equal(r.ok, false, `${key} 读 ${conv}`);
        assert.equal(r.result.error, "会话不存在或你不是该会话的成员");
      }
    }
  });

  it("im_search_messages 只在本人可见的会话里搜索", async () => {
    const r = await f.call(await f.ctx("alice"), "im_search_messages", { query: "预算" });
    assert.deepEqual(r.result.items.map((m: any) => m.conversationId).sort(), [ids.dmAB, ids.group].sort());
    const admin = await f.call(await f.ctx("admin"), "im_search_messages", { query: "预算" });
    assert.equal(admin.result.count, 0, "超管搜不到他人会话");
    const denied = await f.call(await f.ctx("alice"), "im_search_messages", { query: "预算", conversationId: ids.secretGroup });
    assert.equal(denied.ok, false);
  });

  it("im_send_message：Hermes（MCP 来源）生成 L2 确认卡，确认后以本人身份发到本人所在群；不能发到未加入的群", async () => {
    const ctx = await f.ctx("alice", { source: "mcp" });
    const r = await f.call(ctx, "im_send_message", { target: "项目群", content: "今天 5 点前提交周报" });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.ok(card.fields!.some((x) => x.label === "发送到" && x.value === "群聊：项目群"));
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } })).source, "mcp");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const msg = await db.message.findFirstOrThrow({ where: { conversationId: ids.group, text: { contains: "5 点前提交周报" } } });
    assert.equal(msg.senderId, ids.alice);
    const secret = await f.call(ctx, "im_send_message", { target: "秘密群", content: "x" });
    assert.equal(secret.ok, false);
    assert.match(secret.result.error, /没有找到你所在的会话/);
    const byId = await f.call(ctx, "im_send_message", { conversationId: ids.dmBC, content: "x" });
    assert.equal(byId.result.error, "会话不存在或你不是该会话的成员");
  });

  it("im_send_message：内置助手沿用主动发消息工具（非白名单目标生成待确认的发送卡片）", async () => {
    const r = await f.call(await f.ctx("alice"), "im_send_message", { target: "项目群", content: "内置助手发的消息" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.mode, "pending_confirmation");
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } });
    assert.equal(d.kind, "send_message");
    assert.equal(d.actionName, null, "沿用旧的发送卡片");
  });
});

describe("通讯录与收件箱域", () => {
  it("org_search_directory：部门树含成员数；按备注搜到同事（备注只对本人生效）；部门筛选含下级部门", async () => {
    const tree = await f.call(await f.ctx("alice"), "org_search_directory");
    const sales = tree.result.departments.find((d: any) => d.name === "销售部");
    assert.equal(sales.children[0].name, "华东组");
    assert.equal(sales.children[0].members, 2);
    const hit = await f.call(await f.ctx("alice"), "org_search_directory", { keyword: "老鲍" });
    assert.deepEqual(hit.result.items.map((u: any) => [u.name, u.remark]), [["bob", "老鲍"]]);
    const other = await f.call(await f.ctx("carol"), "org_search_directory", { keyword: "老鲍" });
    assert.equal(other.result.count, 0);
    const dept = await f.call(await f.ctx("alice"), "org_search_directory", { department: "销售部" });
    assert.deepEqual(dept.result.items.map((u: any) => u.name).sort(), ["alice", "bob", "lead"]);
  });

  it("inbox_triage_notifications：查询为只读（不生成卡片）；标记已读判 L1，撤销恢复未读；不能动别人的通知", async () => {
    const ctx = await f.ctx("alice");
    const drafts = await db.aiActionDraft.count();
    const list = await f.call(ctx, "inbox_triage_notifications", { action: "list" });
    assert.equal(list.result.unread, 3);
    assert.equal(await db.aiActionDraft.count(), drafts, "查询不落库");
    const r = await f.call(ctx, "inbox_triage_notifications", { action: "mark_read", type: "task" });
    assert.equal(r.result.status, "executed");
    assert.equal(await db.notification.count({ where: { userId: ids.alice, read: false } }), 1);
    assert.equal((await db.notification.findUniqueOrThrow({ where: { id: ids.bobNotice } })).read, false);
    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(await db.notification.count({ where: { userId: ids.alice, read: false } }), 3);
    const steal = await f.call(ctx, "inbox_triage_notifications", { action: "mark_read", ids: [ids.bobNotice] });
    assert.equal(steal.ok, false);
    assert.match(steal.result.error, /没有需要标记的未读通知/);
  });
});

describe("Hermes MCP 同源调用新动作", () => {
  let key = "";
  let grant = "";
  let rpcId = 0;
  const rpc = async (k: string, method: string, params?: unknown) => {
    const res = await handleMcpHttp(
      new Request("http://127.0.0.1:3000/api/ai/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) }),
      db,
    );
    return (await res.json()) as any;
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = (await rpc(key, "tools/call", { name, arguments: args })).result as McpToolResult;
    return { isError: r.isError, data: JSON.parse(r.content[0].text) };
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
    grant = (await issueMcpGrant(db, { providerId: p.id, profileId: profile.id, userId: ids.alice, chat: { conversationId: conv.id, botUserId: agent.botUserId, replyToId: null, threadRootId: null } }))!;
  });

  it("tools/list 同源列出全部新动作（必填 oa_session），主动推送工具仍不要求 oa_session", async () => {
    const tools = (await rpc(key, "tools/list")).result.tools as { name: string; inputSchema: { required?: string[] } }[];
    for (const n of AI_ACTION_NAMES) {
      const t = tools.find((x) => x.name === n);
      assert.ok(t, n);
      assert.ok(t!.inputSchema.required!.includes("oa_session"), n);
    }
    for (const n of PUSH_TOOL_NAMES) assert.ok(!tools.find((x) => x.name === n)!.inputSchema.required?.includes("oa_session"), n);
  });

  it("tools/call 以 oa_session 绑定的提问人身份执行：数据隔离、写动作生成 MCP 来源的卡片；无凭据拒绝", async () => {
    const mine = await tool("crm_get_customer_360", { entity: "customers", oa_session: grant });
    assert.equal(mine.isError, false);
    assert.ok(mine.data.items.every((c: any) => c.name !== "乙贸易"), "只返回提问人 alice 范围内的客户");
    const dm = await tool("im_read_messages", { conversationId: ids.dmBC, oa_session: grant });
    assert.equal(dm.isError, true);
    const card = await tool("crm_create_followup", { customer: "甲科技", content: "电话回访", oa_session: grant });
    assert.equal(card.isError, false, JSON.stringify(card.data));
    assert.equal(card.data.status, "pending_confirmation");
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: card.data.draftId } });
    assert.equal(d.source, "mcp");
    assert.equal(d.userId, ids.alice);
    const none = await tool("crm_get_customer_360", { entity: "customers" });
    assert.equal(none.isError, true);
    const push = await tool("list_push_targets", {});
    assert.equal(push.isError, false, "主动推送工具零回归：不需要 oa_session");
    assert.equal(push.data.enabled, false);
  });
});
