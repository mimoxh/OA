import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { loadToolContext } from "@/lib/ai/tools";
import { AssistError, listAssistAgents, resolveAssistAgent, runAssist } from "@/lib/ai/assist";
import { collectDailyReport, dailyReportMarkdown, dailyReportMessages } from "@/lib/ai/daily-report";
import { buildInlineAiMessages, INLINE_AI_MAX_INPUT, isMostlyChinese } from "@/lib/ai/shared";

type ChatBody = { model: string; messages: { role: string; content: string }[]; tools?: unknown[] };
const requests: ChatBody[] = [];
let llm: Server;
const ids: Record<string, string> = {};

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    requests.push(JSON.parse(raw) as ChatBody);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const d of ["润色", "后的", "文本"]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: d }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const staff = await role("staff", ["pms:view", "oa:view", "docs:view", "ai:use"], { dataScopes: JSON.stringify({ pms: "SELF" }) });
  const pmsOnly = await role("pms_only", ["pms:view", "ai:use"], { dataScopes: JSON.stringify({ pms: "SELF" }) });
  const noAi = await role("no_ai", ["docs:view", "oa:view"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@assist.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("amy", staff.id);
  await user("ben", staff.id);
  await user("pam", pmsOnly.id);
  await user("nia", noAi.id);

  const alpha = await db.project.create({ data: { code: "A", name: "Alpha", ownerId: ids.admin, status: "ACTIVE", members: { create: [{ userId: ids.amy }, { userId: ids.pam }] } } });
  const secret = await db.project.create({ data: { code: "S", name: "保密项目", ownerId: ids.admin, status: "ACTIVE" } });
  const task = (projectId: string, no: number, title: string, assigneeId: string, extra: object = {}) =>
    db.task.create({ data: { projectId, no, title, assigneeId, reporterId: ids.admin, ...extra } });
  await task(alpha.id, 1, "写接口文档", ids.amy, { priority: "HIGH", dueDate: new Date(Date.now() - 86400_000 * 2) });
  await task(alpha.id, 2, "联调", ids.amy);
  // 指派给 amy，但所在项目她看不到（数据范围外）：日报不能出现
  await task(secret.id, 1, "保密任务", ids.amy);
  await task(alpha.id, 3, "Ben 的任务", ids.ben);

  const flow = await db.approvalFlow.create({ data: { key: "leave", name: "请假申请" } });
  const approval = async (no: string, title: string, approverId: string) =>
    db.approvalInstance.create({ data: { no, title, flowId: flow.id, applicantId: ids.ben, tasks: { create: { step: 0, stepName: "主管", approverId } } } });
  await approval("AP-1", "Ben 的请假（待 amy 审批）", ids.amy);
  await approval("AP-2", "别人的报销（待 admin 审批）", ids.admin);
  await db.announcement.create({ data: { title: "放假通知", content: "x", authorId: ids.admin } });
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => llm.close(() => r()));
});

describe("内联 AI 提示词", () => {
  it("四种操作都要求只输出结果；翻译按原文语言决定方向；超长输入截断", () => {
    for (const action of ["summarize", "polish", "continue", "translate"] as const) {
      const [sys, user] = buildInlineAiMessages(action, "测试内容", "周报");
      assert.equal(sys.role, "system");
      assert.match(sys.content, /只输出结果本身/);
      assert.match(sys.content, /《周报》/);
      assert.match(user.content, /<<<原文\n测试内容\n原文>>>/);
    }
    assert.match(buildInlineAiMessages("translate", "今天的会议改到下午三点")[1].content, /翻译成自然、地道的英文/);
    assert.match(buildInlineAiMessages("translate", "The meeting moved to 3pm")[1].content, /翻译成自然、流畅的简体中文/);
    assert.equal(isMostlyChinese("OA 系统 release notes v2"), false);
    const long = "字".repeat(INLINE_AI_MAX_INPUT + 500);
    assert.ok(buildInlineAiMessages("polish", long)[1].content.length < INLINE_AI_MAX_INPUT + 200);
  });
});

describe("AI 助手选择与调用", () => {
  it("没有 ai:use 权限、没有可用 Agent 时给出可区分的错误", async () => {
    await assert.rejects(resolveAssistAgent(db, ids.nia, null), (e: unknown) => e instanceof AssistError && e.code === "no_permission" && e.status === 403);
    await assert.rejects(resolveAssistAgent(db, ids.amy, null), (e: unknown) => e instanceof AssistError && e.code === "no_agent");
  });

  it("只返回本人可见的 Agent 名称与类型；私有 Agent 他人不可用；流式调用带上 Agent 的系统提示词", async () => {
    const admin = (await loadAiViewer(db, ids.admin))!;
    const p = await createProvider(
      db,
      admin,
      createProviderSchema.parse({ name: "内部服务", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`, models: ["gpt-test"], allowPrivateNetwork: true }),
    );
    const shared = await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "写作助手", avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", systemPrompt: "公司写作规范" })));
    const priv = await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "管理员私有", avatarColor: "#337ea9", providerId: p.id, visibility: "PRIVATE" })));
    const list = await listAssistAgents(db, ids.amy);
    assert.equal(list.allowed, true);
    assert.deepEqual(list.agents, [{ id: shared.id, name: "写作助手", kind: "ai" }]);
    await assert.rejects(resolveAssistAgent(db, ids.amy, priv.id), (e: unknown) => e instanceof AssistError && e.code === "agent_unavailable");
    assert.deepEqual(await listAssistAgents(db, ids.nia), { allowed: false, agents: [] });

    const agent = await resolveAssistAgent(db, ids.amy, null);
    requests.length = 0;
    const deltas: string[] = [];
    const r = await runAssist(agent, buildInlineAiMessages("polish", "原文"), { onDelta: (d) => deltas.push(d) });
    assert.equal(r.content, "润色后的文本");
    assert.deepEqual(deltas, ["润色", "后的", "文本"]);
    assert.equal(requests[0].model, "gpt-test");
    assert.deepEqual(requests[0].messages.map((m) => m.role), ["system", "system", "user"]);
    assert.equal(requests[0].messages[0].content, "公司写作规范");
    assert.equal(requests[0].tools, undefined, "内联 AI 不提供工具");
  });

  it("中途取消会中断上游请求", async () => {
    const agent = await resolveAssistAgent(db, ids.amy, null);
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(runAssist(agent, buildInlineAiMessages("polish", "原文"), { signal: ctrl.signal, onDelta: () => undefined }));
  });
});

describe("智能日报：只汇总本人有权查看的数据", () => {
  it("任务限定在数据范围内的项目；审批只含待我审批的", async () => {
    const data = await collectDailyReport((await loadToolContext(db, ids.amy))!);
    assert.deepEqual(data.unavailable, []);
    assert.deepEqual(data.tasks!.items.map((t) => t.title).sort(), ["写接口文档", "联调"]);
    assert.equal(data.tasks!.open, 2, "数据范围外项目里的任务不计数");
    assert.equal(data.tasks!.overdue, 1);
    assert.deepEqual(data.approvals!.items.map((a) => a.title), ["Ben 的请假（待 amy 审批）"]);
    assert.equal(data.approvals!.count, 1);
    // 项目动态包含可见项目里他人的任务，但不包含数据范围外的项目
    assert.ok(data.projects!.updates.some((u) => u.task === "Ben 的任务"));
    assert.ok(data.projects!.updates.every((u) => u.project === "Alpha"));
    const all = JSON.stringify(data);
    for (const leak of ["保密任务", "保密项目", "别人的报销"]) assert.ok(!all.includes(leak), `日报不能包含「${leak}」`);
    const md = dailyReportMarkdown(data);
    assert.match(md, /写接口文档/);
    assert.match(md, /## 待我审批/);
    assert.match(md, /放假通知/);
  });

  it("没有 OA 权限：审批、日程、公告不取数，提示词要求模型不要提及", async () => {
    const data = await collectDailyReport((await loadToolContext(db, ids.pam))!);
    assert.equal(data.approvals, undefined);
    assert.equal(data.events, undefined);
    assert.equal(data.announcements, undefined);
    assert.deepEqual(data.unavailable, ["待我审批", "今日日程", "最新公告"]);
    assert.ok(!JSON.stringify(data).includes("请假"));
    const [sys, user] = dailyReportMessages(data);
    assert.match(sys.content, /不要输出也不要提及：待我审批、今日日程、最新公告/);
    assert.match(sys.content, /依次使用二级标题：今日概览、待办任务、项目动态、建议/);
    assert.match(sys.content, /不要编造/);
    assert.ok(!user.content.includes("approvals"));
    const md = dailyReportMarkdown(data);
    assert.ok(!md.includes("待我审批") && !md.includes("公告"));
  });

  it("没有 PMS 权限：不汇总任务与项目", async () => {
    const data = await collectDailyReport((await loadToolContext(db, ids.nia))!);
    assert.equal(data.tasks, undefined);
    assert.equal(data.projects, undefined);
    assert.deepEqual(data.unavailable, ["待办任务", "项目动态"]);
  });
});
