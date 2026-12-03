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
import { collectDailyReport, dailyReportMessages, dailyReportText } from "@/lib/ai/daily-report";
import { buildInlineAiMessages, INLINE_AI_MAX_INPUT, isMostlyChinese } from "@/lib/ai/shared";

type ChatBody = { model: string; messages: { role: string; content: string }[]; tools?: unknown[] };
const requests: ChatBody[] = [];
let llm: Server;
const ids: Record<string, string> = {};
// 日报的「现在」固定为今天中午，避免临近零点时跨天导致的不稳定
const noon = new Date();
noon.setHours(12, 0, 0, 0);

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
  const read = await db.announcement.create({ data: { title: "已读制度", content: "x", category: "制度", authorId: ids.admin } });
  await db.announcementRead.create({ data: { announcementId: read.id, userId: ids.amy } });
  await task(alpha.id, 4, "今天要交的周报", ids.amy, { priority: "URGENT", dueDate: new Date(noon.getTime() + 3 * 3600_000) });
  const event = (title: string, organizerId: string, startH: number, endH: number, attendee?: string) =>
    db.calendarEvent.create({
      data: {
        title,
        organizerId,
        startAt: new Date(noon.getTime() + startH * 3600_000),
        endAt: new Date(noon.getTime() + endH * 3600_000),
        ...(attendee ? { attendees: { create: { userId: attendee } } } : {}),
      },
    });
  await event("晨会", ids.amy, -3, -2.5);
  await event("需求评审", ids.ben, -0.5, 1, ids.amy);
  await event("Ben 的私人日程", ids.ben, 2, 3);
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
  const ctxOf = async (key: string) => ({ ...(await loadToolContext(db, ids[key]))!, now: noon });

  it("任务限定在数据范围内的项目；审批只含待我审批的；条目都带详情链接与状态", async () => {
    const data = await collectDailyReport(await ctxOf("amy"));
    assert.deepEqual(data.unavailable, []);
    assert.deepEqual(data.tasks!.items.map((t) => t.title).sort(), ["今天要交的周报", "写接口文档", "联调"]);
    assert.equal(data.tasks!.open, 3, "数据范围外项目里的任务不计数");
    assert.equal(data.tasks!.overdue, 1);
    assert.equal(data.tasks!.dueToday, 1);
    const overdue = data.tasks!.items.find((t) => t.title === "写接口文档")!;
    assert.equal(overdue.overdue, true);
    assert.equal(overdue.priorityKey, "HIGH");
    assert.equal(overdue.priority, "高");
    assert.equal(overdue.statusKey, "TODO");
    assert.match(overdue.href, /^\/pms\/projects\/[^/?]+\?task=/);
    const today = data.tasks!.items.find((t) => t.title === "今天要交的周报")!;
    assert.equal(today.dueToday, true);
    assert.equal(today.overdue, false);

    assert.deepEqual(data.approvals!.items.map((a) => a.title), ["Ben 的请假（待 amy 审批）"]);
    assert.equal(data.approvals!.count, 1);
    assert.equal(data.approvals!.items[0].flow, "请假申请");
    assert.equal(data.approvals!.items[0].applicant, "ben");
    assert.match(data.approvals!.items[0].href, /^\/oa\/approvals\//);

    // 日程：本人组织或受邀参加的；他人的私人日程不出现
    assert.equal(data.events!.count, 2);
    assert.deepEqual(
      data.events!.items.map((e) => [e.title, e.state]),
      [
        ["晨会", "ended"],
        ["需求评审", "ongoing"],
      ],
    );
    assert.match(data.events!.items[1].time, /^\d\d:\d\d-\d\d:\d\d$/);
    assert.match(data.events!.items[1].href, /^\/oa\/calendar\?date=\d{4}-\d\d-\d\d&event=/);

    // 项目动态包含可见项目里他人的任务，但不包含数据范围外的项目
    assert.ok(data.projects!.updates.some((u) => u.task === "Ben 的任务"));
    assert.ok(data.projects!.updates.every((u) => u.project === "Alpha"));

    assert.equal(data.announcements!.unread, 1, "已读公告不计入未读数");
    assert.deepEqual(data.announcements!.items.map((a) => [a.title, a.read]).sort(), [
      ["已读制度", true],
      ["放假通知", false],
    ]);

    const all = JSON.stringify(data);
    for (const leak of ["保密任务", "保密项目", "别人的报销", "Ben 的私人日程"]) assert.ok(!all.includes(leak), `日报不能包含「${leak}」`);
  });

  it("复制的日报：含数字概览、AI 总结与各分区条目，不带站内链接", async () => {
    const data = await collectDailyReport(await ctxOf("amy"));
    const text = dailyReportText(data, "今天先处理逾期任务。\n\n1. 完成 [写接口文档](/pms/projects/p1?task=t1)");
    assert.match(text, /^# \d{4}-\d\d-\d\d .+ 日报\n/);
    assert.match(text, /- 待办任务 3 项（逾期 1，今日到期 1），今日已完成 0 项/);
    assert.match(text, /- 待我审批 1 项/);
    assert.match(text, /- 今日日程 2 个/);
    assert.match(text, /- 未读公告 1 条/);
    assert.match(text, /## AI 总结\n\n今天先处理逾期任务。\n\n1\. 完成 写接口文档\n/);
    assert.match(text, /- 写接口文档（Alpha · 待办 · 优先级高 · 已逾期，/);
    assert.match(text, /- 今天要交的周报（Alpha · 待办 · 优先级紧急 · 今日到期，/);
    assert.match(text, /- Ben 的请假（待 amy 审批）（请假申请 · 发起人 ben · /);
    assert.match(text, /- \d\d:\d\d-\d\d:\d\d 需求评审/);
    assert.match(text, /- 放假通知（通知 · .+ · 未读）/);
    assert.ok(!text.includes("](/") && !text.includes("/oa/") && !text.includes("/pms/"), "不带站内链接");
    assert.ok(!dailyReportText(data).includes("AI 总结"), "没有 AI 总结时不输出该分区");
  });

  it("AI 总结的提示词只要求简短总结与建议，发给模型的数据不含内部 ID", async () => {
    const data = await collectDailyReport(await ctxOf("amy"));
    const [sys, user] = dailyReportMessages(data);
    assert.match(sys.content, /日报助手/);
    assert.match(sys.content, /不要编造/);
    assert.match(sys.content, /不超过 200 字/);
    assert.ok(!sys.content.includes("不要输出也不要提及"), "全部模块可见时没有限制说明");
    const json = JSON.parse(user.content.slice(user.content.indexOf("\n") + 1)) as Record<string, unknown>;
    assert.ok(json.tasks && json.approvals && json.events);
    assert.ok(!/"(id|statusKey|priorityKey|color|projectIcon|flowIcon)"/.test(user.content));
    assert.match(user.content, /写接口文档/);
  });

  it("没有 OA 权限：审批、日程、公告不取数，提示词要求模型不要提及，复制的日报也不含这些分区", async () => {
    const data = await collectDailyReport(await ctxOf("pam"));
    assert.equal(data.approvals, undefined);
    assert.equal(data.events, undefined);
    assert.equal(data.announcements, undefined);
    assert.deepEqual(data.unavailable, ["待我审批", "今日日程", "最新公告"]);
    assert.ok(!JSON.stringify(data).includes("请假"));
    const [sys, user] = dailyReportMessages(data);
    assert.match(sys.content, /不要输出也不要提及：待我审批、今日日程、最新公告/);
    assert.ok(!user.content.includes("approvals"));
    const text = dailyReportText(data);
    for (const s of ["待我审批", "日程", "公告"]) assert.ok(!text.includes(s), `不能出现「${s}」`);
    assert.match(text, /## 项目动态/);
  });

  it("没有 PMS 权限：不汇总任务与项目", async () => {
    const data = await collectDailyReport(await ctxOf("nia"));
    assert.equal(data.tasks, undefined);
    assert.equal(data.projects, undefined);
    assert.deepEqual(data.unavailable, ["待办任务", "项目动态"]);
    assert.ok(!dailyReportText(data).includes("任务"));
  });

  it("应用停用时即使有权限也不取数", async () => {
    const data = await collectDailyReport({ ...(await ctxOf("amy")), disabledApps: new Set(["oa", "pms"] as const) });
    assert.equal(data.tasks, undefined);
    assert.equal(data.approvals, undefined);
    assert.equal(data.events, undefined);
    assert.deepEqual(data.unavailable, ["待办任务", "项目动态", "待我审批", "今日日程", "最新公告"]);
    assert.equal(dailyReportText(data), `# ${data.date} ${data.weekday} 日报\n\n## 今日概览\n\n暂无可汇总的数据\n`);
  });
});
