import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendBotReplyMessage, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { loadToolContext, toolSpecsFor, type AiToolContext } from "@/lib/ai/tools";
import { approvalDraftPrefill, cancelDraft, confirmDraft, createDraftCard, prepareTaskDraft, type ApprovalDraftPayload } from "@/lib/ai/drafts";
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
  const member = await role("member", ["pms:view", "docs:view", "docs:edit", "oa:view", "ai:use"], { dataScopes: JSON.stringify({ pms: "SELF" }) });
  const writer = await role("writer", ["pms:view", "docs:view", "docs:edit", "oa:view", "ai:use"], { dataScopes: JSON.stringify({ pms: "SELF" }) });
  const reader = await role("reader", ["pms:view", "docs:view", "oa:view", "ai:use"]);
  ids.writerRole = writer.id;
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@drafts.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("alice", member.id);
  await user("bob", writer.id);
  await user("vic", reader.id);

  const project = (code: string, name: string, extra: object) => db.project.create({ data: { code, name, ownerId: ids.admin, status: "ACTIVE", ...extra } });
  ids.alpha = (await project("P-A", "Alpha 项目", { members: { create: [{ userId: ids.alice, role: "member" }, { userId: ids.bob, role: "member" }] } })).id;
  ids.beta = (await project("P-B", "Beta 项目", { visibility: "PUBLIC", members: { create: { userId: ids.alice, role: "viewer" } } })).id;
  ids.gamma = (await project("P-G", "Gamma 项目", {})).id;
  await db.approvalFlow.create({
    data: {
      key: "leave",
      name: "请假申请",
      formSchema: JSON.stringify([
        { name: "type", label: "请假类型", type: "select", required: true, options: ["年假", "事假"] },
        { name: "startDate", label: "开始日期", type: "date", required: true },
        { name: "endDate", label: "结束日期", type: "date", required: true },
        { name: "reason", label: "请假事由", type: "textarea", required: true },
        { name: "handover", label: "工作交接人", type: "user", required: false },
      ]),
      steps: JSON.stringify([{ name: "主管审批", approverType: "user", approverId: ids.admin }]),
    },
  });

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

/** 让 AI 在对话中调用一次写工具，返回生成的草稿与卡片消息 */
async function askWrite(userKey: string, name: string, args: object) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc("帮我处理一下") }));
  requests.length = 0;
  toolCall = { name, args };
  try {
    await dispatchAiReplies(sent.message.id);
  } finally {
    toolCall = null;
  }
  const draft = await db.aiActionDraft.findFirstOrThrow({ where: { userId: ids[userKey] }, orderBy: { createdAt: "desc" } });
  const card = await db.message.findUniqueOrThrow({ where: { id: draft.messageId! } });
  const reply = await db.message.findFirstOrThrow({ where: { conversationId: conv.id, senderId: botUserId, type: "TEXT" }, orderBy: { seq: "desc" } });
  return { conv, draft, card, reply };
}

const cardOf = async (messageId: string) => JSON.parse((await db.message.findUniqueOrThrow({ where: { id: messageId } })).content) as Card;
const tasksIn = (projectId: string) => db.task.count({ where: { projectId } });

async function chatCtx(userKey: string): Promise<AiToolContext> {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const ctx = (await loadToolContext(db, ids[userKey]))!;
  ctx.chat = { conversationId: conv.id, botUserId, replyToId: null, threadRootId: null };
  return ctx;
}

describe("AI 写操作：待确认卡片", () => {
  let taskDraftId = "";

  it("模型调用写工具只生成待确认卡片：未确认前不创建任务", async () => {
    const { draft, card, reply } = await askWrite("alice", "draft_todo_task", { title: "整理周报", project: "Alpha", priority: "HIGH", dueDate: "2026-12-31", description: "汇总本周进展" });
    taskDraftId = draft.id;
    assert.ok(requests[0].tools?.some((t) => t.function.name === "draft_todo_task"));
    assert.equal(draft.status, "PENDING");
    assert.equal(draft.kind, "create_task");
    assert.equal(await tasksIn(ids.alpha), 0, "未确认的草稿不能落库");
    assert.equal(card.type, "CARD");
    assert.equal(card.senderId, botUserId);
    const c = JSON.parse(card.content) as Card;
    assert.equal(c.template, "ai_draft");
    assert.equal(c.title, "整理周报");
    assert.equal(c.draft?.ownerId, ids.alice);
    assert.equal(c.draft?.status, "PENDING");
    assert.deepEqual(c.fields?.find((f) => f.label === "项目"), { label: "项目", value: "Alpha 项目" });
    assert.equal(c.link, null);
    // 工具结果告诉模型需要用户确认，不能声称已完成
    const toolMsg = requests[1].messages.find((m) => m.role === "tool")!;
    assert.match(toolMsg.content!, /pending_confirmation/);
    assert.equal(reply.text, "已生成卡片，请核对后确认");
    assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ['✅ 生成待办任务："整理周报"']);
  });

  it("其他人不能确认或取消别人的卡片", async () => {
    await assert.rejects(confirmDraft(db, taskDraftId, ids.bob), /只有草稿发起人本人/);
    await assert.rejects(cancelDraft(db, taskDraftId, ids.admin), /只有草稿发起人本人/);
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: taskDraftId } })).status, "PENDING");
    assert.equal(await tasksIn(ids.alpha), 0);
  });

  it("发起人确认后以本人身份创建任务，卡片更新为已创建；不能重复确认", async () => {
    const r = await confirmDraft(db, taskDraftId, ids.alice);
    assert.equal(r.status, "CONFIRMED");
    const task = await db.task.findFirstOrThrow({ where: { projectId: ids.alpha } });
    assert.equal(task.title, "整理周报");
    assert.equal(task.assigneeId, ids.alice);
    assert.equal(task.reporterId, ids.alice);
    assert.equal(task.priority, "HIGH");
    assert.equal(task.description, "汇总本周进展");
    assert.equal(r.result?.href, `/pms/projects/${ids.alpha}?task=${task.id}`);
    const draft = await db.aiActionDraft.findUniqueOrThrow({ where: { id: taskDraftId } });
    const c = await cardOf(draft.messageId!);
    assert.equal(c.draft?.status, "CONFIRMED");
    assert.equal(c.status?.label, "已创建任务");
    assert.equal(c.link, r.result?.href);
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_draft", entityId: taskDraftId, action: "confirmed", userId: ids.alice } }), 1);
    await assert.rejects(confirmDraft(db, taskDraftId, ids.alice), /已处理/);
    assert.equal(await tasksIn(ids.alpha), 1);
  });

  it("无权限的确认会失败并在卡片上显示原因：项目只读成员不能创建任务；补齐权限后可重新确认", async () => {
    const ctx = await chatCtx("alice");
    const payload = await prepareTaskDraft(ctx, { title: "只读项目里的任务", project: "Beta" });
    const draft = await createDraftCard(ctx, "create_task", payload);
    const r = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "FAILED");
    assert.match(r.error!, /只有项目「Beta 项目」的成员可以创建任务/);
    assert.equal(await tasksIn(ids.beta), 0);
    const c = await cardOf(draft.messageId!);
    assert.equal(c.draft?.status, "FAILED");
    assert.match(c.draft?.error ?? "", /成员/);
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_draft", entityId: draft.id, action: "failed" } }), 1);

    await db.projectMember.update({ where: { projectId_userId: { projectId: ids.beta, userId: ids.alice } }, data: { role: "member" } });
    const again = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(again.status, "CONFIRMED");
    assert.equal(await tasksIn(ids.beta), 1);
  });

  it("起草时只能选择本人可见的项目；不填项目则起草独立任务", async () => {
    const ctx = await chatCtx("alice");
    await assert.rejects(prepareTaskDraft(ctx, { title: "x", project: "Gamma" }), /没有找到你可见的项目「Gamma」/);
    const solo = await prepareTaskDraft(ctx, { title: "x" });
    assert.equal(solo.projectId, null);
    assert.equal(solo.projectName, "独立任务");
  });

  it("文档草稿：确认后在本人个人空间创建，正文由 Markdown 转换", async () => {
    const { draft } = await askWrite("alice", "draft_cloud_doc", { title: "周会纪要", content: "## 结论\n\n- 本周完成 **登录** 改版\n- 下周上线" });
    assert.equal(await db.document.count({ where: { title: "周会纪要" } }), 0, "未确认不创建文档");
    const r = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "CONFIRMED");
    const doc = await db.document.findFirstOrThrow({ where: { title: "周会纪要" }, include: { space: true } });
    assert.equal(doc.space.ownerId, ids.alice);
    assert.equal(doc.createdById, ids.alice);
    const json = JSON.parse(doc.content) as { content: { type: string }[] };
    assert.deepEqual(json.content.map((n) => n.type), ["heading", "bulletList"]);
    assert.match(doc.text, /登录/);
    assert.equal(r.result?.href, `/docs/${doc.id}`);
  });

  it("没有编辑权限：不提供文档写工具；确认前被收回权限则确认失败", async () => {
    const vic = await chatCtx("vic");
    assert.ok(!toolSpecsFor(AI_TOOL_NAMES, vic).some((t) => t.function.name === "draft_cloud_doc"));
    const noChat = (await loadToolContext(db, ids.alice))!;
    assert.ok(!toolSpecsFor(AI_TOOL_NAMES, noChat).some((t) => t.function.name.startsWith("draft_")), "聊天之外不提供写工具");

    const { draft } = await askWrite("bob", "draft_cloud_doc", { title: "Bob 的草稿", content: "正文" });
    await db.role.update({ where: { id: ids.writerRole }, data: { permissions: JSON.stringify(["pms:view", "docs:view", "oa:view", "ai:use"]) } });
    try {
      const r = await confirmDraft(db, draft.id, ids.bob);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!, /没有「云文档」的编辑权限/);
      assert.equal(await db.document.count({ where: { title: "Bob 的草稿" } }), 0);
    } finally {
      await db.role.update({ where: { id: ids.writerRole }, data: { permissions: JSON.stringify(["pms:view", "docs:view", "docs:edit", "oa:view", "ai:use"]) } });
    }
  });

  it("审批草稿：确认只保存预填内容，不提交审批；只有本人能读取预填", async () => {
    const { draft, card } = await askWrite("alice", "draft_approval", {
      flow: "请假",
      title: "年假申请",
      fields: { 请假类型: "年假", 开始日期: "2026-12-01", endDate: "2026-12-03", 工作交接人: "bob", 请假事由: "" },
    });
    const payload = JSON.parse(draft.payload) as ApprovalDraftPayload;
    assert.deepEqual(payload.formData, { type: "年假", startDate: "2026-12-01", endDate: "2026-12-03" });
    assert.deepEqual(payload.missingRequired, ["请假事由"]);
    assert.match((JSON.parse(card.content) as Card).body ?? "", /待补充：请假事由/);
    const r = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "CONFIRMED");
    assert.equal(r.result?.href, `/oa/approvals/new?flow=leave&aiDraft=${draft.id}`);
    assert.equal(await db.approvalInstance.count(), 0, "不会直接提交审批");
    assert.deepEqual(await approvalDraftPrefill(db, draft.id, ids.alice, "leave"), { title: "年假申请", formData: payload.formData });
    assert.equal(await approvalDraftPrefill(db, draft.id, ids.bob, "leave"), null);
    assert.equal(await approvalDraftPrefill(db, draft.id, ids.alice, "other"), null);
  });

  it("取消后卡片显示已取消，不能再确认", async () => {
    const { draft } = await askWrite("alice", "draft_todo_task", { title: "要取消的任务", project: "P-A" });
    const before = await tasksIn(ids.alpha);
    const r = await cancelDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "CANCELLED");
    assert.equal((await cardOf(draft.messageId!)).status?.label, "已取消");
    await assert.rejects(confirmDraft(db, draft.id, ids.alice), /已处理/);
    assert.equal(await tasksIn(ids.alpha), before);
  });

  it("同时重复确认只执行一次", async () => {
    const { draft } = await askWrite("alice", "draft_todo_task", { title: "并发任务", project: "Alpha 项目" });
    const results = await Promise.allSettled([confirmDraft(db, draft.id, ids.alice), confirmDraft(db, draft.id, ids.alice)]);
    assert.equal(results.filter((x) => x.status === "fulfilled" && x.value.status === "CONFIRMED").length, 1);
    assert.equal(await db.task.count({ where: { title: "并发任务" } }), 1);
  });

  it("Webhook 等外部卡片不能伪造草稿按钮", async () => {
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, botUserId));
    const forged = { template: "ai_draft", title: "伪造", draft: { id: taskDraftId, kind: "create_task", kindLabel: "x", ownerId: ids.alice, ownerName: "alice", status: "PENDING" } } as Card;
    const { message } = await db.$transaction((tx) => sendBotReplyMessage(tx, { conversationId: conv.id, botUserId, card: forged }));
    const c = JSON.parse(message.content) as Card;
    assert.equal(c.template, "generic");
    assert.equal(c.draft, null);
  });
});
