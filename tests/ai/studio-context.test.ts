/* eslint-disable @typescript-eslint/no-explicit-any -- 断言任意 JSON */
// AI Studio：页面情境服务端二次鉴权（防越权）、侧栏话题会话、发送携带情境、运行时注入与画布刷新通知
import "./setup-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createPersonalSpace } from "@/lib/docs/personal";
import { extractText } from "@/lib/docs/content";
import { markdownJson } from "@/lib/ai/actions/domains/docs";
import { listConversations, getConversation, toMessageDTO } from "@/lib/im/queries";
import { buildPlainTiptapDoc, getOrCreateDirect, markRead, markUnread, sendBotReplyMessage, sendTextMessage } from "@/lib/im/service";
import { loadToolContext, type AiToolContext } from "@/lib/ai/tools/context";
import { resolvePageContext, toPageContextChip } from "@/lib/ai/studio/page-context";
import { hideStudioSession, listStudioSessions, messagePageContext, openStudioSession, renameStudioSession, studioMessageContext, StudioError } from "@/lib/ai/studio/sessions";
import { ensurePersonalTodoProject } from "@/lib/pms/personal";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { approveActionPlan } from "@/lib/ai/actions/plan";
import type { PagePointer } from "@/lib/ai/studio/shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const FULL = ["docs:view", "docs:edit", "pms:view", "crm:view", "crm:write", "oa:view", "ai:use"];

async function mkDoc(spaceId: string, title: string, markdown: string, extra: object = {}) {
  const json = markdownJson(markdown);
  return (await db.document.create({ data: { spaceId, title, content: JSON.stringify(json), text: extractText(json), createdById: ids.admin, ...extra } })).id;
}

const ctxOf = async (key: string) => (await loadToolContext(db, ids[key]))!;
const p = (entityType: PagePointer["entityType"], entityId: string | null = null, route = "/x"): PagePointer => ({ route, entityType, entityId });
const resolveAs = async (key: string, pointer: PagePointer, tweak?: (c: AiToolContext) => void) => {
  const c = await ctxOf(key);
  tweak?.(c);
  return resolvePageContext(c, pointer);
};

// LLM：记录请求；按脚本发 tool_calls（用于 L1 执行后的画布刷新通知）
let llm: Server;
const llmRequests: { messages: { role: string; content: string | null }[] }[] = [];
let script: { name: string; args: object }[] = [];
// 实时服务：记录 /publish 的事件
let rt: Server;
const published: any[] = [];

function sse(res: ServerResponse, payloads: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const x of payloads) res.write(`data: ${JSON.stringify(x)}\n\n`);
  res.end("data: [DONE]\n\n");
}

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: FULL, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "bob", perms: FULL, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "carol", perms: FULL, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "nodocs", perms: ["pms:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  ids.alicePersonal = await createPersonalSpace(db, ids.alice);
  ids.bobPersonal = await createPersonalSpace(db, ids.bob);
  ids.team = (await db.space.create({ data: { name: "产品空间", visibility: "PUBLIC", createdById: ids.admin } })).id;
  ids.note = await mkDoc(ids.alicePersonal, "Alice 周报", "# 周报\n\n## 进展\n\n完成登录模块联调。\n\n## 风险\n\n接口延期。");
  ids.bobNote = await mkDoc(ids.bobPersonal, "鲍勃私人笔记", "鲍勃的秘密计划");
  ids.teamDoc = await mkDoc(ids.team, "团队方案", "# 方案\n\n提升留存。");
  ids.trashed = await mkDoc(ids.team, "已删除文档", "旧内容", { deletedAt: new Date() });
  ids.template = await mkDoc(ids.team, "周报模板", "模板", { isTemplate: true });
  const meta = {
    type: "oa-file", v: 1, key: randomUUID(), fileName: "报价单.pdf", ext: "pdf", family: "pdf", mediaType: "application/pdf", size: 20480,
    sha256: "x", version: 1, uploadedById: ids.admin, uploadedAt: new Date().toISOString(), textStatus: "ok", textChars: 20,
  };
  ids.fileDoc = (await db.document.create({ data: { spaceId: ids.team, kind: "file", title: "报价单", content: JSON.stringify(meta), text: "合同总价 128 万元，交付期 90 天", createdById: ids.admin } })).id;
  ids.dbDoc = (await db.document.create({ data: { spaceId: ids.team, kind: "database", title: "客户需求表", createdById: ids.admin } })).id;
  await db.databaseSchema.create({ data: { documentId: ids.dbDoc, properties: JSON.stringify([{ id: "p1", name: "需求", type: "title" }, { id: "p2", name: "优先级", type: "select" }]), views: "[]" } });
  for (const t of ["导出报表", "单点登录"]) await db.document.create({ data: { spaceId: ids.team, kind: "row", parentId: ids.dbDoc, title: t, createdById: ids.admin } });

  ids.alp = (await db.project.create({ data: { code: "ALP", name: "Alpha 项目", ownerId: ids.admin, status: "ACTIVE", members: { create: [{ userId: ids.alice, role: "member" }] } } })).id;
  ids.alpTask = (await db.task.create({ data: { projectId: ids.alp, no: 1, title: "联调支付接口", status: "TODO", priority: "HIGH", assigneeId: ids.alice, reporterId: ids.admin, dueDate: new Date("2020-01-01") } })).id;
  ids.soloTask = (await db.task.create({ data: { no: 1, title: "我的独立任务", status: "TODO", assigneeId: ids.alice, reporterId: ids.alice } })).id;
  ids.bobSoloTask = (await db.task.create({ data: { no: 2, title: "鲍勃的独立任务", status: "TODO", assigneeId: ids.bob, reporterId: ids.bob } })).id;
  ids.aliceTodo = (await ensurePersonalTodoProject(db, ids.alice)).id;

  ids.custA = (await db.customer.create({ data: { code: "CUS-A", name: "甲科技", level: "A", ownerId: ids.alice, contacts: { create: { name: "张经理", isPrimary: true } } } })).id;
  await db.opportunity.create({ data: { name: "甲科技一期", customerId: ids.custA, amount: 100000, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } });
  ids.custB = (await db.customer.create({ data: { code: "CUS-B", name: "乙贸易", ownerId: ids.bob } })).id;

  const flow = await db.approvalFlow.create({ data: { key: "expense_t", name: "费用报销", formSchema: JSON.stringify([{ name: "amount", label: "金额", type: "number" }]), steps: "[]" } });
  ids.approval = (
    await db.approvalInstance.create({
      data: { no: "EXP-001", flowId: flow.id, title: "鲍勃的差旅报销", applicantId: ids.bob, formData: JSON.stringify({ amount: 3200 }), tasks: { create: [{ step: 0, stepName: "主管审批", approverId: ids.alice }] } },
    })
  ).id;

  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    llmRequests.push(body);
    const round = body.messages.filter((m: { role: string }) => m.role === "tool").length;
    const next = script[round];
    if (next) {
      return sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${round}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    sse(res, [{ choices: [{ delta: { content: "好的" }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  const agent = await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } });
  await db.aiProvider.update({ where: { id: agent.providerId }, data: { baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1` } });
  rt = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    try {
      for (const item of JSON.parse(raw).batch ?? []) published.push(item);
    } catch {}
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
  await f.close();
});

describe("页面情境：服务端按当前用户权限二次鉴权", () => {
  it("个人空间文档：本人得到胶囊与正文摘要；同事、超级管理员都拿不到（不泄露标题）", async () => {
    const mine = await resolveAs("alice", p("doc", ids.note));
    assert.equal(mine?.label, "📄 当前文档：Alice 周报");
    assert.match(mine!.summary, /完成登录模块联调/);
    assert.match(mine!.summary, /大纲：## 进展 \/ ## 风险/);
    assert.equal(mine!.href, `/docs/${ids.note}`);
    assert.equal(await resolveAs("bob", p("doc", ids.note)), null);
    assert.equal(await resolveAs("admin", p("doc", ids.note)), null, "超管也看不到他人个人空间");
    const chip = toPageContextChip(mine!);
    assert.equal("summary" in chip, false, "返回客户端的胶囊不含正文");
  });

  it("团队文档按空间可见；无 docs:view、应用停用、回收站、模板、不存在的文档一律静默忽略", async () => {
    assert.equal((await resolveAs("bob", p("doc", ids.teamDoc)))?.title, "团队方案");
    assert.equal(await resolveAs("nodocs", p("doc", ids.teamDoc)), null);
    assert.equal(await resolveAs("alice", p("doc", ids.teamDoc), (c) => c.disabledApps.add("docs")), null);
    assert.equal(await resolveAs("alice", p("doc", ids.trashed)), null);
    assert.equal(await resolveAs("alice", p("doc", ids.template)), null);
    assert.equal(await resolveAs("alice", p("doc", "no_such_doc")), null);
    assert.equal(await resolveAs("alice", p("doc", null)), null);
  });

  it("#70 上传文件文档与多维表格：摘要来自服务端提取的文字 / 字段与记录", async () => {
    const file = await resolveAs("alice", p("doc", ids.fileDoc));
    assert.equal(file?.label, "📎 当前文件：报价单");
    assert.equal(file?.docKind, "file");
    assert.match(file!.summary, /原文件：报价单\.pdf（PDF/);
    assert.match(file!.summary, /合同总价 128 万元/);
    const table = await resolveAs("alice", p("doc", ids.dbDoc));
    assert.equal(table?.label, "🗃️ 当前多维表格：客户需求表");
    assert.match(table!.summary, /字段：需求（title）、优先级（select）/);
    assert.match(table!.summary, /共 2 条记录/);
  });

  it("项目：按 PMS 数据范围；成员看到逾期任务，非成员拿不到；他人的「个人待办」超管也拿不到", async () => {
    const r = await resolveAs("alice", p("project", ids.alp));
    assert.equal(r?.label, "📁 当前项目：Alpha 项目");
    assert.match(r!.summary, /已逾期 1 个：ALP-1「联调支付接口」/);
    assert.equal(await resolveAs("bob", p("project", ids.alp)), null);
    assert.ok(await resolveAs("admin", p("project", ids.alp)));
    assert.equal(await resolveAs("admin", p("project", ids.aliceTodo)), null);
  });

  it("任务：给出编号、id 与所属项目，助手才知道「这个任务」是哪个；看不到的任务拿不到，超管也看不到别人的独立任务", async () => {
    const inProject = await resolveAs("alice", p("task", ids.alpTask));
    assert.equal(inProject?.label, "✅ 当前任务：联调支付接口");
    assert.ok(inProject!.summary.includes(`任务 ALP-1「联调支付接口」（id: ${ids.alpTask}`), inProject!.summary);
    assert.ok(inProject!.summary.includes(`Alpha 项目（id: ${ids.alp}）`), inProject!.summary);
    assert.match((await resolveAs("alice", p("task", ids.soloTask)))!.summary, /任务 TSK-1「我的独立任务」/);
    for (const [who, task] of [["bob", ids.alpTask], ["bob", ids.soloTask], ["admin", ids.soloTask]]) assert.equal(await resolveAs(who, p("task", task)), null);
  });

  it("客户与审批：按 CRM / OA 数据范围与审批可见性；无关同事拿不到", async () => {
    const c = await resolveAs("alice", p("customer", ids.custA));
    assert.equal(c?.label, "🏢 当前客户：甲科技");
    assert.match(c!.summary, /甲科技一期/);
    assert.match(c!.summary, /张经理/);
    assert.equal(await resolveAs("alice", p("customer", ids.custB)), null);
    const a = await resolveAs("alice", p("approval", ids.approval));
    assert.equal(a?.label, "📝 当前审批：鲍勃的差旅报销");
    assert.match(a!.summary, /正在等待我审批/);
    assert.match(a!.summary, /金额：3200/);
    assert.ok(await resolveAs("bob", p("approval", ids.approval)), "申请人可见");
    assert.equal(await resolveAs("carol", p("approval", ids.approval)), null);
  });

  it("列表 / 工作台类页面：只汇总本人可见的数据", async () => {
    const todo = await resolveAs("alice", p("approvals"));
    assert.match(todo!.summary, /待我审批 1 条：EXP-001/);
    assert.equal(todo!.label, "📝 审批中心");
    assert.match((await resolveAs("carol", p("approvals")))!.summary, /暂无待我审批/);
    assert.match((await resolveAs("alice", p("workbench")))!.summary, /联调支付接口/);
    assert.match((await resolveAs("alice", p("crm_home")))!.summary, /客户 1 个/);
    const home = await resolveAs("alice", p("pms_home"));
    assert.match(home!.summary, /「我的独立任务」（独立任务）/, "PMS 首页情境列出可见的独立任务并标注");
    assert.doesNotMatch(home!.summary, /鲍勃的独立任务/, "他人的独立任务不出现");
    assert.doesNotMatch((await resolveAs("alice", p("workbench")))!.summary, /鲍勃的独立任务/);
  });
});

describe("AI Studio 侧栏话题会话", () => {
  it("新建侧栏会话：本人 × 助手的 studio 会话，不进普通 IM 列表；再次打开复用，空话题不重复新建", async () => {
    const a = await openStudioSession(db, ids.alice, { agentId: f.agentId });
    assert.equal(a.created, true);
    const conv = await db.conversation.findUniqueOrThrow({ where: { id: a.conversationId }, include: { members: true } });
    assert.equal(conv.studio, true);
    assert.equal(conv.type, "DIRECT");
    assert.deepEqual(conv.members.map((m) => m.userId).sort(), [ids.alice, f.bot].sort());
    const dm = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, f.bot));
    assert.notEqual(dm.id, a.conversationId, "普通单聊不受影响");
    const list = await listConversations(ids.alice);
    assert.ok(!list.some((c) => c.id === a.conversationId));
    assert.ok(list.some((c) => c.id === dm.id));
    assert.equal((await getConversation(ids.alice, a.conversationId))?.conversation.studio, true);
    assert.equal((await openStudioSession(db, ids.alice, { agentId: f.agentId })).conversationId, a.conversationId);
    assert.equal((await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true })).conversationId, a.conversationId, "最近的话题还没有消息：复用");
  });

  it("首条消息成为话题标题；有消息后「新建对话」开新话题；历史列表按最近排序；他人不能打开", async () => {
    const first = await openStudioSession(db, ids.alice, { agentId: f.agentId });
    await db.$transaction((tx) => sendTextMessage(tx, { conversationId: first.conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("帮我总结一下本周进展和风险点") }));
    assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: first.conversationId } })).name, "帮我总结一下本周进展和风险点");
    const second = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    assert.notEqual(second.conversationId, first.conversationId);
    const sessions = await listStudioSessions(db, ids.alice, f.agentId);
    assert.ok(sessions.some((s) => s.id === first.conversationId && s.title === "帮我总结一下本周进展和风险点" && !s.empty));
    assert.ok(sessions.some((s) => s.id === second.conversationId && s.empty));
    await assert.rejects(openStudioSession(db, ids.bob, { agentId: f.agentId, conversationId: first.conversationId }), StudioError);
    await assert.rejects(openStudioSession(db, ids.alice, { agentId: "no_such_agent" }), /不存在或无权使用/);
  });

  it("发送时携带情境：只保存服务端重验后的指针与标签（伪造的标题被丢弃）；无权对象与普通会话不保存", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const json = await studioMessageContext(db, ids.alice, conversationId, { route: `/docs/${ids.note}`, entityType: "doc", entityId: ids.note, label: "📄 伪造标题" });
    assert.deepEqual(JSON.parse(json!), { route: `/docs/${ids.note}`, entityType: "doc", entityId: ids.note, label: "📄 当前文档：Alice 周报", emoji: "📄" });
    assert.equal(await studioMessageContext(db, ids.alice, conversationId, { route: "/docs/x", entityType: "doc", entityId: ids.bobNote }), null, "无权对象静默忽略");
    const dm = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, f.bot));
    assert.equal(await studioMessageContext(db, ids.alice, dm.id, { route: "/docs/x", entityType: "doc", entityId: ids.note }), null, "普通单聊不携带情境");
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("提炼摘要"), pageContext: json }));
    const dto = await toMessageDTO(db, sent.message);
    assert.equal(dto.pageContext?.label, "📄 当前文档：Alice 周报");
    const plain = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: dm.id, senderId: ids.alice, content: buildPlainTiptapDoc("hi"), pageContext: json }));
    assert.equal(plain.message.pageContext, null, "非 studio 会话即使传了也不保存");
  });

  it("运行时注入：回复前按提问人当前权限重新读取情境写进系统提示；失去权限后不再注入", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const json = await studioMessageContext(db, ids.alice, conversationId, { route: "/docs/x", entityType: "doc", entityId: ids.teamDoc });
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("这篇讲了什么"), pageContext: json }));
    script = [];
    llmRequests.length = 0;
    await dispatchAiReplies(sent.message.id);
    const system = llmRequests[0].messages[0].content!;
    assert.match(system, /【当前页面情境】/);
    assert.match(system, /团队方案/);
    assert.match(system, /提升留存/);
    // 文档移入回收站后（或失去权限）：同一条指针不再注入
    await db.document.update({ where: { id: ids.teamDoc }, data: { deletedAt: new Date() } });
    assert.equal(await messagePageContext(db, ids.alice, json), null);
    const again = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("再说说"), pageContext: json }));
    llmRequests.length = 0;
    await dispatchAiReplies(again.message.id);
    assert.doesNotMatch(llmRequests[0].messages[0].content!, /当前页面情境|提升留存/);
    await db.document.update({ where: { id: ids.teamDoc }, data: { deletedAt: null } });
  });

  it("侧栏中 L1 直接执行后向本人推送 ai.changed（左侧画布免刷新），侧栏会话不产生手机推送", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("记一个待办：写周报") }));
    script = [{ name: "pms_create_task", args: { title: "写周报（Studio）" } }];
    published.length = 0;
    await dispatchAiReplies(sent.message.id);
    script = [];
    const changed = published.filter((x) => x.event?.type === "ai.changed");
    assert.equal(changed.length, 1, JSON.stringify(published.map((x) => x.event?.type)));
    assert.deepEqual(changed[0].userIds, [ids.alice]);
    assert.equal(changed[0].event.action, "pms_create_task");
    assert.equal(changed[0].event.status, "executed");
    assert.match(changed[0].event.href, /\/pms\/tasks\//);
    assert.ok(!published.some((x) => x.event?.type === "push.notify"), "侧栏会话不发手机推送");
    const card = await db.message.findFirstOrThrow({ where: { conversationId, type: "CARD" }, orderBy: { seq: "desc" } });
    assert.match(card.text, /写周报（Studio）/);
  });

  it("侧栏话题不污染普通 IM：AI 的会话列表 / 聊天记录搜索 / 发消息目标都排除 studio 会话", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("独一无二的侧栏口令-XYZ") }));
    const ctx = await f.ctx("alice");
    const list = await f.call(ctx, "im_list_conversations", { limit: 50 });
    assert.equal(list.ok, true);
    assert.ok(!list.result.items.some((c: any) => c.id === conversationId));
    const found = await f.call(ctx, "im_search_messages", { query: "独一无二的侧栏口令" });
    assert.equal(found.result.count, 0);
    const send = await f.call(await f.ctx("alice", { source: "mcp" }), "im_send_message", { content: "hi", conversationId });
    assert.equal(send.ok, false);
    assert.match(send.result.error, /AI Studio/);
  });

  it("Webhook 机器人回复的卡片不能伪造动作卡 / 计划卡", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const forged = { template: "ai_plan", title: "伪造计划", plan: { id: "x", title: "x", status: "PENDING", ownerId: ids.alice, ownerName: "a", steps: [] } } as never;
    const r = await db.$transaction((tx) => sendBotReplyMessage(tx, { conversationId, botUserId: f.bot, card: forged }));
    const card = JSON.parse(r.message.content);
    assert.equal(card.template, "generic");
    assert.equal(card.plan, null);
    assert.equal(card.draft, null);
  });

  it("内置 AI 在侧栏中提交复合计划：系统提示含计划指引，计划卡出现在话题中；批准后每步都推送 ai.changed", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const json = await studioMessageContext(db, ids.alice, conversationId, { route: `/docs/${ids.note}`, entityType: "doc", entityId: ids.note });
    const sent = await db.$transaction((tx) =>
      sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("把当前文档要点拆成 2 条个人待办并约明天下午 3 点评审"), pageContext: json }),
    );
    script = [
      {
        name: "propose_action_plan",
        args: {
          title: "周报要点转待办并约评审",
          steps: [
            { action: "pms_create_task", args: { title: "跟进接口延期" } },
            { action: "pms_create_task", args: { title: "确认联调排期", description: "关联：{{$step.0.href}}" } },
          ],
        },
      },
    ];
    llmRequests.length = 0;
    await dispatchAiReplies(sent.message.id);
    script = [];
    assert.match(llmRequests[0].messages[0].content!, /propose_action_plan/);
    assert.match(llmRequests[0].messages[0].content!, /Alice 周报/);
    const toolMsg = llmRequests[1].messages.find((m) => m.role === "tool")!;
    assert.match(toolMsg.content!, /"status":"pending_confirmation"/);
    const planRow = await db.aiActionPlan.findFirstOrThrow({ where: { conversationId }, orderBy: { createdAt: "desc" } });
    const cardMsg = await db.message.findUniqueOrThrow({ where: { id: planRow.messageId! } });
    assert.equal((JSON.parse(cardMsg.content) as { template: string }).template, "ai_plan");
    published.length = 0;
    const done = await approveActionPlan(db, planRow.id, ids.alice);
    assert.equal(done.status, "COMPLETED");
    const changed = published.filter((x) => x.event?.type === "ai.changed");
    assert.equal(changed.length, 2);
    assert.ok(changed.every((x) => x.event.planId === planRow.id && x.userIds[0] === ids.alice));
    assert.ok(published.some((x) => x.event?.type === "message.updated"), "计划卡随每步状态实时刷新");
  });

  it("侧栏历史话题重命名与隐藏（零迁移），跨用户隔离；IM 会话支持轻量标记未读与恢复已读", async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids.alice, content: buildPlainTiptapDoc("原始话题内容") }));

    const renamed = await renameStudioSession(db, ids.alice, conversationId, "  客户跟进专题  ");
    assert.equal(renamed.title, "客户跟进专题");
    const sessionsAfterRename = await listStudioSessions(db, ids.alice, f.agentId);
    assert.equal(sessionsAfterRename.find((s) => s.id === conversationId)?.title, "客户跟进专题");

    // 跨用户不能重命名或隐藏他人话题；普通非 studio 会话同样被拒绝
    await assert.rejects(renameStudioSession(db, ids.bob, conversationId, "越权标题"), /不在该会话/);
    await assert.rejects(hideStudioSession(db, ids.bob, conversationId), /不在该会话/);
    const directConv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, ids.bob));
    await assert.rejects(renameStudioSession(db, ids.alice, directConv.id, "非侧栏会话"), (e: unknown) => e instanceof StudioError);

    // 隐藏后不再出现在历史列表中
    await hideStudioSession(db, ids.alice, conversationId);
    const sessionsAfterHide = await listStudioSessions(db, ids.alice, f.agentId);
    assert.equal(sessionsAfterHide.some((s) => s.id === conversationId), false);

    // IM 会话轻量标记未读：把 lastReadSeq 回退到 lastSeq - 1，不改变对方回执
    await db.$transaction((tx) => sendTextMessage(tx, { conversationId: directConv.id, senderId: ids.bob, content: buildPlainTiptapDoc("请查收") }));
    const beforeUnread = await getConversation(ids.alice, directConv.id, db);
    assert.ok(beforeUnread && beforeUnread.conversation.lastSeq >= 1);
    await db.$transaction((tx) => markRead(tx, ids.alice, directConv.id, beforeUnread.conversation.lastSeq));
    assert.equal((await getConversation(ids.alice, directConv.id, db))?.conversation.unread, 0);

    await db.$transaction((tx) => markUnread(tx, ids.alice, directConv.id));
    const afterUnread = await getConversation(ids.alice, directConv.id, db);
    assert.equal(afterUnread?.conversation.unread, 1);
  });
});
