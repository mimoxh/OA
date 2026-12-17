import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, leaveGroup, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema, deleteAgent } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { confirmDraft } from "@/lib/ai/drafts";
import { loadToolContext, toolSpecsFor } from "@/lib/ai/tools";
import { AI_TOOL_DEFS, AI_TOOL_NAMES, isAiWriteTool } from "@/lib/ai/shared";
import {
  createFollowUpTask,
  createProactiveTask,
  deleteProactiveTask,
  loadProactiveSummaries,
  loadProactiveView,
  saveProactiveConfig,
  sendProactiveMessage,
  setProactiveTaskEnabled,
  updateProactiveTask,
  type ProactiveConfigInput,
  type ProactiveTaskInput,
} from "@/lib/ai/agent-proactive";
import { executeProactiveTask, runDueProactiveTasks, runProactiveTaskNow } from "@/lib/ai/agent-proactive-scheduler";
import {
  PROACTIVE_FOLLOWUP_MAX_DEPTH,
  PROACTIVE_PERSONAL_TASK_LIMIT,
} from "@/lib/ai/agent-proactive-shared";
import { PUSH_MAX_RATE_PER_HOUR, PUSH_MAX_RATE_PER_MINUTE } from "@/lib/bots/push-shared";
import type { Card } from "@/lib/im/types";

type ChatBody = { messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[] };
const requests: ChatBody[] = [];
let toolCall: { name: string; args: object } | null = null;
let toolCalls: { name: string; args: object }[] | null = null;
let llmReply = "好的";
let llm: Server;
let rt: Server;
const ids: Record<string, string> = {};
const SECRET = "SECRET-PROMPT-不应出现在审计里";
const READ_TOOL = AI_TOOL_DEFS.find((t) => t.access === "read")!.name;

function sse(res: ServerResponse, payloads: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const directKey = (a: string, b: string) => [a, b].sort().join(":");
const dmOf = async (userKey: string, bot = ids.bot) => (await db.conversation.findUnique({ where: { directKey: directKey(ids[userKey], bot) } }))?.id ?? null;
const botMessages = (conversationId: string | null, bot = ids.bot) =>
  db.message.findMany({ where: { conversationId: conversationId ?? "__none__", senderId: bot }, orderBy: { seq: "asc" } });
const lastAudit = (action: string, agentId = ids.agent) =>
  db.auditLog.findFirst({ where: { entityType: "ai_agent_proactive", entityId: agentId, action }, orderBy: { createdAt: "desc" } });
const reloadTask = (id: string) => db.aiAgentProactiveTask.findUniqueOrThrow({ where: { id } });

/** 只让指定任务到期（其他任务的 nextRunAt 清空，避免互相干扰） */
async function dueNow(taskIds: string[], at = new Date(Date.now() - 1000)) {
  await db.aiAgentProactiveTask.updateMany({ where: { id: { notIn: taskIds } }, data: { nextRunAt: null } });
  await db.aiAgentProactiveTask.updateMany({ where: { id: { in: taskIds } }, data: { nextRunAt: at, lockedUntil: null, enabled: true } });
}

const baseTask = (patch: Partial<ProactiveTaskInput> = {}): ProactiveTaskInput => ({
  name: "测试提醒",
  scheduleKind: "DAILY",
  timeOfDay: "09:00",
  mode: "TEXT",
  prompt: "到点了",
  ...patch,
});

async function newTask(actorKey: string, patch: Partial<ProactiveTaskInput> = {}, agentId = ids.agent) {
  return createProactiveTask(db, await viewer(actorKey), agentId, baseTask(patch));
}

async function opsConfig(patch: Partial<ProactiveConfigInput> = {}) {
  const view = await loadProactiveView(db, await viewer("ops"), ids.agent);
  const def = view.targets.find((t) => t.isDefault);
  return saveProactiveConfig(db, await viewer("ops"), ids.agent, {
    enabled: view.enabled,
    allowPersonalReminders: view.allowPersonalReminders,
    ratePerMinute: view.ratePerMinute,
    ratePerHour: view.ratePerHour,
    targets: view.targets.map((t) => ({ kind: t.kind, refId: t.refId })),
    defaultTarget: def ? { kind: def.kind, refId: def.refId } : null,
    ...patch,
  });
}

/** 在与助手的私聊中让模型调用一次工具，返回工具结果 */
async function askTool(userKey: string, name: string, args: object, bot = ids.bot) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], bot));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc("请帮我处理") }));
  requests.length = 0;
  toolCall = { name, args };
  try {
    await dispatchAiReplies(sent.message.id);
  } finally {
    toolCall = null;
  }
  const toolMsg = requests.flatMap((r) => r.messages).find((m) => m.role === "tool");
  assert.ok(toolMsg, "模型调用了工具");
  return { conv, result: JSON.parse(toolMsg!.content!) as Record<string, unknown>, offered: (requests[0]?.tools ?? []).map((t) => t.function.name) };
}

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as ChatBody;
    requests.push(body);
    const pendingCalls = toolCalls ?? (toolCall ? [toolCall] : null);
    if (pendingCalls?.length && !body.messages.some((m) => m.role === "tool")) {
      return sse(res, [
        {
          choices: [
            {
              delta: {
                tool_calls: pendingCalls.map((c, idx) => ({
                  index: idx,
                  id: `call_p_${idx}`,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    sse(res, [{ choices: [{ delta: { content: llmReply }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const superRole = await role("admin", ["admin"], { system: true });
  const aiAdmin = await role("ai-admin", ["oa:view", "pms:view", "ai:use", "settings:ai"]);
  const staff = await role("staff", ["oa:view", "pms:view", "ai:use"]);
  const plain = await role("plain", ["oa:view"]);
  ids.aiAdminRole = aiAdmin.id;
  ids.staffRole = staff.id;
  ids.plainRole = plain.id;
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@proactive.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("root", superRole.id);
  await user("ops", aiAdmin.id);
  await user("alice", staff.id);
  await user("bob", staff.id);
  await user("carol", staff.id);
  await user("dave", plain.id);

  const ops = await viewer("ops");
  const p = await createProvider(
    db,
    ops,
    createProviderSchema.parse({ name: "mock", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`, models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  ids.provider = p.id;
  const a = await db.$transaction((tx) => createAgent(tx, ops, createAgentSchema.parse({ name: "OA 助手", avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", enabledTools: AI_TOOL_NAMES })));
  ids.agent = a.id;
  ids.bot = a.botUserId;
  const alice = await viewer("alice");
  // 普通成员只能用本人的个人模型服务建私有助手（系统级服务仅 AI 管理员可用）
  const personal = await createProvider(
    db,
    alice,
    createProviderSchema.parse({ name: "我的 mock", kind: "OPENAI_COMPATIBLE", baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`, models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  const pa = await db.$transaction((tx) => createAgent(tx, alice, createAgentSchema.parse({ name: "我的助手", avatarColor: "#65b090", providerId: personal.id, visibility: "PRIVATE" })));
  ids.privateAgent = pa.id;
  ids.privateBot = pa.botUserId;

  ids.opsGroup = (await db.$transaction((tx) => createGroup(tx, ids.ops, "项目群", [ids.bob]))).id;
  ids.aliceGroup = (await db.$transaction((tx) => createGroup(tx, ids.alice, "Alice 小组", [ids.bob]))).id;
  ids.bobGroup = (await db.$transaction((tx) => createGroup(tx, ids.bob, "Bob 的群", [ids.ops]))).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("配置与权限：默认关闭、共享助手需 settings:ai、私有助手仅创建者", () => {
  it("默认关闭；普通成员看不到白名单、不能修改共享助手的推送设置或手动发送", async () => {
    const alice = await viewer("alice");
    const view = await loadProactiveView(db, alice, ids.agent);
    assert.equal(view.enabled, false);
    assert.equal(view.manageable, false);
    assert.equal(view.canUseReminders, true);
    assert.deepEqual(view.targets, []);
    assert.deepEqual(view.userOptions, []);
    await assert.rejects(saveProactiveConfig(db, alice, ids.agent, { enabled: true, targets: [{ kind: "dm", refId: ids.alice }] }), /settings:ai/);
    await assert.rejects(sendProactiveMessage(db, alice, ids.agent, { content: "hi" }), /settings:ai/);
    await assert.rejects(loadProactiveView(db, await viewer("dave"), ids.agent), /不存在或无权访问/, "没有 ai:use 的成员看不到");
  });

  it("私有助手严格只对创建者开放：超级管理员与 AI 管理员都无法读取或修改", async () => {
    for (const k of ["root", "ops", "bob"]) {
      await assert.rejects(loadProactiveView(db, await viewer(k), ids.privateAgent), /不存在或无权访问/, k);
      await assert.rejects(saveProactiveConfig(db, await viewer(k), ids.privateAgent, { enabled: false }), /不存在或无权访问/, k);
      await assert.rejects(createProactiveTask(db, await viewer(k), ids.privateAgent, baseTask()), /不存在或无权访问/, k);
    }
    const alice = await viewer("alice");
    const view = await loadProactiveView(db, alice, ids.privateAgent);
    assert.equal(view.manageable, true);
    assert.equal(view.selfOnlyDm, true);
    assert.deepEqual(view.userOptions.map((u) => u.id), [ids.alice], "私有助手只能选创建者本人");
    await assert.rejects(saveProactiveConfig(db, alice, ids.privateAgent, { enabled: true, targets: [{ kind: "dm", refId: ids.bob }] }), /私有助手只能发到与其创建者本人的私聊/);
    const saved = await saveProactiveConfig(db, alice, ids.privateAgent, { enabled: true, targets: [{ kind: "dm", refId: ids.alice }, { kind: "group", refId: ids.aliceGroup }] });
    assert.equal(saved.view.targets.length, 2);
    assert.deepEqual(saved.joinedGroups, ["Alice 小组"]);
    const sent = await sendProactiveMessage(db, alice, ids.privateAgent, { content: "私有助手测试" });
    assert.equal(sent.conversationId, await dmOf("alice", ids.privateBot), "默认目标是与创建者的私聊");
  });

  it("管理员开启并配置白名单：同事候选只含在职、有 ai:use、能看到助手的真人；保存时自动拉助手进群", async () => {
    const ops = await viewer("ops");
    const view = await loadProactiveView(db, ops, ids.agent);
    assert.equal(view.manageable, true);
    const names = view.userOptions.map((u) => u.id);
    assert.ok(names.includes(ids.alice) && names.includes(ids.bob) && names.includes(ids.ops));
    assert.ok(!names.includes(ids.dave), "没有 ai:use 的成员不在候选里");
    assert.ok(!names.includes(ids.bot), "不含机器人账号");
    assert.equal(view.userOptions[0].isSelf, true, "「与我的私聊」排在最前");
    assert.ok(!view.groupOptions.some((g) => g.id === ids.aliceGroup), "只列出自己所在的群");

    await assert.rejects(saveProactiveConfig(db, ops, ids.agent, { enabled: true, targets: [] }), /至少添加一个白名单目标/);
    await assert.rejects(saveProactiveConfig(db, ops, ids.agent, { enabled: true, targets: [{ kind: "dm", refId: ids.dave }] }), /无权使用助手/);
    await assert.rejects(saveProactiveConfig(db, ops, ids.agent, { enabled: true, targets: [{ kind: "group", refId: ids.aliceGroup }] }), /只能添加你所在的群聊/);

    const r = await saveProactiveConfig(db, ops, ids.agent, {
      enabled: true,
      ratePerMinute: PUSH_MAX_RATE_PER_MINUTE,
      ratePerHour: PUSH_MAX_RATE_PER_HOUR,
      targets: [
        { kind: "dm", refId: ids.ops },
        { kind: "group", refId: ids.opsGroup },
        { kind: "dm", refId: ids.bob },
        { kind: "group", refId: ids.bobGroup },
      ],
      defaultTarget: { kind: "group", refId: ids.opsGroup },
    });
    assert.equal(r.view.enabled, true);
    assert.deepEqual(r.joinedGroups.sort(), ["Bob 的群", "项目群"]);
    assert.ok(await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: ids.opsGroup, userId: ids.bot } } }), "助手已入群");
    assert.equal(r.view.targets.find((t) => t.isDefault)?.refId, ids.opsGroup);
    assert.equal((await lastAudit("config_update"))?.userId, ids.ops);

    const summaries = await loadProactiveSummaries(db, ops, [
      { id: ids.agent, manageable: true, providerKind: "OPENAI_COMPATIBLE" },
      { id: "hermes-x", manageable: true, providerKind: "HERMES" },
    ]);
    assert.deepEqual(summaries, { [ids.agent]: { enabled: true, taskCount: 0 } });
  });

  it("手动发送：默认目标为群聊，以助手身份写入 `### 标题` 正文；不会触发 AI 自动回复（无回环）", async () => {
    const ops = await viewer("ops");
    const out = await sendProactiveMessage(db, ops, ids.agent, { title: "上线通知", content: "今晚 **22:00** 发布" });
    assert.equal(out.conversationId, ids.opsGroup);
    const msg = await db.message.findUniqueOrThrow({ where: { id: out.messageId! } });
    assert.equal(msg.senderId, ids.bot);
    assert.equal(msg.text, "### 上线通知\n\n今晚 **22:00** 发布");
    const before = requests.length;
    await dispatchAiReplies(msg.id);
    assert.equal(requests.length, before, "机器人消息不会再触发模型");
    assert.equal((await botMessages(ids.opsGroup)).length, 1);
  });

  it("发给白名单同事：没有私聊时自动创建", async () => {
    const ops = await viewer("ops");
    assert.equal(await dmOf("bob"), null);
    const view = await loadProactiveView(db, ops, ids.agent);
    const bob = view.targets.find((t) => t.kind === "dm" && t.refId === ids.bob)!;
    const out = await sendProactiveMessage(db, ops, ids.agent, { targetId: bob.targetId, content: "你好 Bob" });
    assert.equal(out.createdConversation, true);
    assert.equal(out.conversationId, await dmOf("bob"));
    assert.equal((await botMessages(out.conversationId)).at(-1)?.text, "你好 Bob");
  });

  it("限流：超过每分钟上限直接拒绝并写审计", async () => {
    const ops = await viewer("ops");
    await opsConfig({ ratePerMinute: 2 });
    const future = new Date(Date.now() + 10 * 86_400_000);
    await sendProactiveMessage(db, ops, ids.agent, { content: "限流 1" }, future);
    await sendProactiveMessage(db, ops, ids.agent, { content: "限流 2" }, future);
    await assert.rejects(sendProactiveMessage(db, ops, ids.agent, { content: "限流 3" }, future), /每分钟最多 2 条/);
    assert.ok(await lastAudit("proactive_rate_limited"));
    await opsConfig({ ratePerMinute: PUSH_MAX_RATE_PER_MINUTE });
  });
});

describe("任务：个人提醒仅本人、共享任务需管理员", () => {
  it("普通成员只能给自己建提醒；任务只对本人可见，他人不能修改或删除", async () => {
    const t = await newTask("alice", { name: "下班打卡", prompt: SECRET });
    assert.equal(t.personal, true);
    assert.equal(t.targetLabel, "与我的私聊");
    assert.ok(t.nextRunAt);
    await assert.rejects(newTask("alice", { targetKind: "GROUP", targetRefId: ids.opsGroup }), /普通成员只能给自己设置提醒/);
    const opsView = await loadProactiveView(db, await viewer("ops"), ids.agent);
    assert.ok(!opsView.tasks.some((x) => x.id === t.id), "管理员也看不到他人的个人提醒");
    for (const k of ["bob", "ops", "root"]) {
      await assert.rejects(updateProactiveTask(db, await viewer(k), t.id, baseTask()), /不存在或无权访问/, k);
      await assert.rejects(setProactiveTaskEnabled(db, await viewer(k), t.id, false), /不存在或无权访问/, k);
      await assert.rejects(deleteProactiveTask(db, await viewer(k), t.id), /不存在或无权访问/, k);
      await assert.rejects(runProactiveTaskNow(db, await viewer(k), t.id), /不存在或无权访问/, k);
    }
    ids.aliceTask = t.id;
  });

  it("共享任务只能发到白名单目标；对所有管理员可见", async () => {
    await assert.rejects(newTask("ops", { targetKind: "GROUP", targetRefId: ids.aliceGroup }), /不在该助手的主动推送白名单中/);
    const t = await newTask("ops", { name: "群日报", targetKind: "GROUP", targetRefId: ids.opsGroup, mode: "PROMPT", prompt: SECRET });
    assert.equal(t.personal, false);
    assert.equal(t.targetLabel, "项目群");
    ids.groupTask = t.id;
    const view = await loadProactiveView(db, await viewer("ops"), ids.agent);
    assert.ok(view.tasks.some((x) => x.id === t.id));
    assert.equal((await loadProactiveView(db, await viewer("alice"), ids.agent)).tasks.some((x) => x.id === t.id), false);
  });

  it("间隔至少 5 分钟；一次性提醒必须晚于当前时间", async () => {
    await assert.rejects(newTask("alice", { scheduleKind: "INTERVAL", intervalMinutes: 4 }), /不能小于 5 分钟/);
    await assert.rejects(newTask("alice", { scheduleKind: "ONCE", runAt: "2020-01-01 09:00" }), /晚于当前时间/);
    await assert.rejects(newTask("alice", { scheduleKind: "WEEKLY", weekdays: [] }), /至少选择一个星期几/);
  });

  it(`每人最多同时启用 ${PROACTIVE_PERSONAL_TASK_LIMIT} 个个人提醒（停用的不计入）`, async () => {
    const carol = await viewer("carol");
    const created: string[] = [];
    for (let i = 0; i < PROACTIVE_PERSONAL_TASK_LIMIT; i++) created.push((await newTask("carol", { name: `提醒 ${i}` })).id);
    await assert.rejects(newTask("carol", { name: "第 21 个" }), /最多同时启用 20 个/);
    const off = await newTask("carol", { name: "停用的", enabled: false });
    assert.equal(off.enabled, false);
    await assert.rejects(setProactiveTaskEnabled(db, carol, off.id, true), /最多同时启用 20 个/);
    for (const id of [...created, off.id]) await deleteProactiveTask(db, carol, id);
  });

  it("关闭「允许成员设置个人提醒」后普通成员不能新建", async () => {
    await opsConfig({ allowPersonalReminders: false });
    await assert.rejects(newTask("bob"), /未开放个人提醒/);
    assert.equal((await loadProactiveView(db, await viewer("bob"), ids.agent)).canUseReminders, false);
    await opsConfig({ allowPersonalReminders: true });
  });
});

describe("调度：到期执行、抢占、停机不补发、NO_PUSH", () => {
  it("固定文本的一次性提醒：到点以助手身份发到所有人私聊（自动创建），执行后自动停用", async () => {
    const t = await newTask("alice", { name: "喝水", scheduleKind: "ONCE", delayMinutes: 30, mode: "TEXT", prompt: "该喝水了", title: "提醒" });
    await dueNow([t.id]);
    const before = requests.length;
    const results = await runDueProactiveTasks(db, new Date());
    assert.deepEqual(results.map((r) => [r.taskId, r.status]), [[t.id, "SENT"]]);
    assert.equal(requests.length, before, "固定文本不调用模型");
    const dm = await dmOf("alice");
    assert.equal((await botMessages(dm)).at(-1)?.text, "### 提醒\n\n该喝水了");
    const row = await reloadTask(t.id);
    assert.equal(row.enabled, false);
    assert.equal(row.nextRunAt, null);
    assert.equal(row.lastStatus, "SENT");
    assert.equal(row.lastConversationId, dm);
    assert.equal(row.runCount, 1);
    assert.equal(row.lockedUntil, null);
    assert.deepEqual(await runDueProactiveTasks(db, new Date()), [], "不会重复执行");
  });

  it("生成型共享任务发到群：以任务所有人权限运行、只提供只读工具、可多轮调用工具；发送后顺延到下一天", async () => {
    await dueNow([ids.groupTask]);
    requests.length = 0;
    toolCall = { name: READ_TOOL, args: {} };
    llmReply = "## 今日要点\n- 发布顺利";
    try {
      const [r] = await runDueProactiveTasks(db, new Date());
      assert.equal(r.status, "SENT", r.error ?? "");
    } finally {
      toolCall = null;
      llmReply = "好的";
    }
    assert.equal(requests.length, 2, "一轮工具调用 + 一轮生成");
    const offered = requests[0].tools?.map((t) => t.function.name) ?? [];
    assert.ok(offered.includes(READ_TOOL));
    assert.ok(offered.includes("schedule_followup_reminder"), "定时执行（深度 < 上限）提供受控跟进工具");
    assert.ok(offered.every((n) => n === "schedule_followup_reminder" || !isAiWriteTool(n)), `不提供其他写工具：${offered.join(",")}`);
    assert.match(requests[0].messages[0].content!, /定时任务「群日报」/);
    assert.equal(requests[0].messages.at(-1)?.content, SECRET);
    assert.equal((await botMessages(ids.opsGroup)).at(-1)?.text, "## 今日要点\n- 发布顺利");
    const row = await reloadTask(ids.groupTask);
    assert.equal(row.enabled, true);
    assert.ok(row.nextRunAt!.getTime() > Date.now() && row.nextRunAt!.getTime() <= Date.now() + 86_400_000);
  });

  it("勾选「没有内容时跳过」：模型只回复 NO_PUSH 时记为跳过、不发送", async () => {
    const t = await newTask("alice", { name: "有事才提醒", mode: "PROMPT", prompt: "有到期任务就提醒我", skipIfEmpty: true });
    await dueNow([t.id]);
    const dm = await dmOf("alice");
    const count = (await botMessages(dm)).length;
    llmReply = "NO_PUSH";
    requests.length = 0;
    try {
      const [r] = await runDueProactiveTasks(db, new Date());
      assert.equal(r.status, "SKIPPED");
    } finally {
      llmReply = "好的";
    }
    assert.match(requests[0].messages[0].content!, /只回复 NO_PUSH/);
    assert.equal((await botMessages(dm)).length, count);
    assert.equal((await reloadTask(t.id)).lastStatus, "SKIPPED");
    await deleteProactiveTask(db, await viewer("alice"), t.id);
  });

  it("重启不补发：计划时间已过去很久的任务记为「已错过」并跳到下一个未来时间点", async () => {
    const daily = await newTask("alice", { name: "早报", timeOfDay: "09:00" });
    const interval = await newTask("alice", { name: "每 5 分钟", scheduleKind: "INTERVAL", intervalMinutes: 5 });
    const now = new Date();
    await dueNow([daily.id], new Date(now.getTime() - 2 * 86_400_000));
    await db.aiAgentProactiveTask.update({ where: { id: interval.id }, data: { nextRunAt: new Date(now.getTime() - 3 * 3_600_000), enabled: true } });
    const dm = await dmOf("alice");
    const count = (await botMessages(dm)).length;
    const results = await runDueProactiveTasks(db, now);
    assert.deepEqual(results.map((r) => r.status).sort(), ["MISSED", "MISSED"]);
    assert.equal((await botMessages(dm)).length, count, "一条都不补发");
    for (const id of [daily.id, interval.id]) {
      const row = await reloadTask(id);
      assert.equal(row.lastStatus, "MISSED");
      assert.equal(row.runCount, 0);
      assert.ok(row.nextRunAt!.getTime() > now.getTime(), "顺延到未来");
      assert.match(row.lastError!, /服务未运行/);
    }
    const intervalRow = await reloadTask(interval.id);
    assert.ok(intervalRow.nextRunAt!.getTime() <= now.getTime() + 5 * 60_000);
    assert.equal((intervalRow.nextRunAt!.getTime() - (now.getTime() - 3 * 3_600_000)) % (5 * 60_000), 0, "仍按原步长对齐");
    assert.deepEqual(await runDueProactiveTasks(db, now), []);

    // 宽限期内（如刚重启）只执行一次，下一次排到未来
    await dueNow([interval.id], new Date(now.getTime() - 5 * 60_000));
    const once = await runDueProactiveTasks(db, new Date());
    assert.deepEqual(once.map((r) => r.status), ["SENT"]);
    assert.equal((await botMessages(dm)).length, count + 1);
    assert.ok((await reloadTask(interval.id)).nextRunAt!.getTime() > Date.now());
    for (const id of [daily.id, interval.id]) await deleteProactiveTask(db, await viewer("alice"), id);
  });

  it("原子抢占：并发轮询只有一方执行；加锁中的任务跳过，锁过期后可重新抢占", async () => {
    const t = await newTask("alice", { name: "并发" });
    await dueNow([t.id]);
    const dm = await dmOf("alice");
    const count = (await botMessages(dm)).length;
    const [a, b] = await Promise.all([runDueProactiveTasks(db, new Date()), runDueProactiveTasks(db, new Date())]);
    assert.equal(a.length + b.length, 1);
    assert.equal((await botMessages(dm)).length, count + 1);

    await dueNow([t.id]);
    await db.aiAgentProactiveTask.update({ where: { id: t.id }, data: { lockedUntil: new Date(Date.now() + 60_000) } });
    assert.deepEqual(await runDueProactiveTasks(db, new Date()), [], "执行中（已加锁）不重复执行");
    await db.aiAgentProactiveTask.update({ where: { id: t.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    assert.equal((await runDueProactiveTasks(db, new Date())).length, 1, "锁过期（执行进程已退出）后重新抢占");
    await deleteProactiveTask(db, await viewer("alice"), t.id);
  });

  it("dedupKey：同一任务同一计划时间重复投递只发送一次", async () => {
    const task = await reloadTask(ids.aliceTask);
    const dm = await dmOf("alice");
    const count = (await botMessages(dm)).length;
    const now = new Date();
    const first = await executeProactiveTask(db, task, now, "task:dup:slot-1");
    const second = await executeProactiveTask(db, task, now, "task:dup:slot-1");
    assert.equal(first.status, "SENT");
    assert.equal(second.status, "SENT");
    assert.equal(second.deduplicated, true);
    assert.equal(second.messageId, first.messageId);
    assert.equal((await botMessages(dm)).length, count + 1);
  });

  it("立即执行一次：结果写回任务，不改变下一次计划时间", async () => {
    const before = await reloadTask(ids.aliceTask);
    await db.aiAgentProactiveTask.update({ where: { id: before.id }, data: { nextRunAt: new Date(Date.now() + 3_600_000) } });
    const planned = (await reloadTask(ids.aliceTask)).nextRunAt;
    const r = await runProactiveTaskNow(db, await viewer("alice"), ids.aliceTask);
    assert.equal(r.status, "SENT");
    const after = await reloadTask(ids.aliceTask);
    assert.deepEqual(after.nextRunAt, planned);
    assert.equal(after.lastStatus, "SENT");
    assert.equal(after.lockedUntil, null);
  });
});

describe("每次投递前重新校验：拒绝并写审计（不含提示词）", () => {
  async function expectDenied(taskId: string, pattern: RegExp, action = "proactive_denied") {
    await dueNow([taskId]);
    const [r] = await runDueProactiveTasks(db, new Date());
    assert.equal(r.status, "DENIED", r.error ?? "");
    assert.match(r.error!, pattern);
    const row = await reloadTask(taskId);
    assert.equal(row.lastStatus, "DENIED");
    assert.ok(row.nextRunAt && row.nextRunAt.getTime() > Date.now(), "周期任务继续排期");
    const audit = await lastAudit(action);
    assert.ok(audit, action);
    assert.match(audit!.detail ?? "", pattern);
    assert.doesNotMatch(audit!.detail ?? "", /SECRET-PROMPT/);
  }

  it("助手停用 / 模型服务停用", async () => {
    await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: false } });
    await expectDenied(ids.aliceTask, /已停用/, "proactive_disabled");
    await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: true } });
    await db.aiProvider.update({ where: { id: ids.provider }, data: { enabled: false } });
    await expectDenied(ids.aliceTask, /模型服务已停用/, "proactive_disabled");
    await db.aiProvider.update({ where: { id: ids.provider }, data: { enabled: true } });
  });

  it("任务所有人离职 / 失去 ai:use；共享任务所有人失去 settings:ai", async () => {
    await db.user.update({ where: { id: ids.alice }, data: { active: false } });
    await expectDenied(ids.aliceTask, /离职/, "proactive_disabled");
    await db.user.update({ where: { id: ids.alice }, data: { active: true, roleId: ids.plainRole } });
    await expectDenied(ids.aliceTask, /ai:use/, "proactive_disabled");
    await db.user.update({ where: { id: ids.alice }, data: { roleId: ids.staffRole } });
    await db.user.update({ where: { id: ids.ops }, data: { roleId: ids.staffRole } });
    await expectDenied(ids.groupTask, /管理权限/, "proactive_disabled");
    await db.user.update({ where: { id: ids.ops }, data: { roleId: ids.aiAdminRole } });
  });

  it("目标同事离职、群解散、授权人离开群", async () => {
    const dmTask = await newTask("ops", { name: "发给 Bob", targetKind: "DM", targetRefId: ids.bob, prompt: SECRET });
    await db.user.update({ where: { id: ids.bob }, data: { active: false } });
    await expectDenied(dmTask.id, /已停用或离职/);
    await db.user.update({ where: { id: ids.bob }, data: { active: true } });

    const tmp = await db.$transaction((tx) => createGroup(tx, ids.ops, "临时群", [ids.bob]));
    await opsConfig({ targets: [...(await loadProactiveView(db, await viewer("ops"), ids.agent)).targets.map((t) => ({ kind: t.kind, refId: t.refId })), { kind: "group", refId: tmp.id }] });
    const tmpTask = await newTask("ops", { name: "临时群任务", targetKind: "GROUP", targetRefId: tmp.id, prompt: SECRET });
    await db.conversation.delete({ where: { id: tmp.id } });
    await expectDenied(tmpTask.id, /不存在或已解散/);

    const bobGroupTask = await newTask("ops", { name: "Bob 群任务", targetKind: "GROUP", targetRefId: ids.bobGroup, prompt: SECRET });
    await db.$transaction((tx) => leaveGroup(tx, ids.bobGroup, ids.ops));
    await expectDenied(bobGroupTask.id, /离开该群/);
    for (const id of [dmTask.id, tmpTask.id, bobGroupTask.id]) await db.aiAgentProactiveTask.delete({ where: { id } });
  });

  it("目标被移出白名单后，共享任务不再发送", async () => {
    const t = await newTask("ops", { name: "发给 Bob 2", targetKind: "DM", targetRefId: ids.bob, prompt: SECRET });
    const view = await loadProactiveView(db, await viewer("ops"), ids.agent);
    await opsConfig({ targets: view.targets.filter((x) => x.refId !== ids.bob).map((x) => ({ kind: x.kind, refId: x.refId })) });
    await expectDenied(t.id, /不在该助手的主动推送白名单中/);
    await db.aiAgentProactiveTask.delete({ where: { id: t.id } });
  });
});

describe("IM 工具：send_im_message / schedule_im_reminder", () => {
  it("工具只在聊天中可用，且不会出现在定时任务（只读）里", async () => {
    const ctx = (await loadToolContext(db, ids.ops))!;
    const names = toolSpecsFor(AI_TOOL_NAMES, ctx).map((t) => t.function.name);
    assert.ok(!names.includes("send_im_message") && !names.includes("schedule_im_reminder"));
    ctx.chat = { conversationId: ids.opsGroup, botUserId: ids.bot, replyToId: null, threadRootId: null };
    const inChat = toolSpecsFor(AI_TOOL_NAMES, ctx).map((t) => t.function.name);
    assert.ok(inChat.includes("send_im_message") && inChat.includes("schedule_im_reminder"));
  });

  it("send_im_message ①：管理员发到白名单目标，直接以助手身份发送", async () => {
    const before = (await botMessages(ids.opsGroup)).length;
    const { result } = await askTool("ops", "send_im_message", { target: "项目群", title: "通知", content: "下午三点开会" });
    assert.equal(result.mode, "sent", JSON.stringify(result));
    const msgs = await botMessages(ids.opsGroup);
    assert.equal(msgs.length, before + 1);
    assert.equal(msgs.at(-1)?.text, "### 通知\n\n下午三点开会");
    assert.equal((await lastAudit("message_sent"))?.userId, ids.ops);
  });

  it("send_im_message ②：不在白名单 / 无授权时生成「发送消息」待确认卡片，本人确认后才发送", async () => {
    const before = (await botMessages(ids.aliceGroup)).length;
    const { result } = await askTool("alice", "send_im_message", { target: "Alice 小组", content: "周五聚餐" });
    assert.equal(result.mode, "pending_confirmation", JSON.stringify(result));
    assert.equal((await botMessages(ids.aliceGroup)).length, before, "确认前不发送");
    const draft = await db.aiActionDraft.findUniqueOrThrow({ where: { id: String(result.draftId) } });
    assert.equal(draft.kind, "send_message");
    assert.equal(draft.status, "PENDING");
    await assert.rejects(confirmDraft(db, draft.id, ids.bob), /只有草稿发起人本人/);
    const r = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(r.status, "CONFIRMED", r.error ?? "");
    assert.equal(r.result?.href, `/messages/${ids.aliceGroup}`);
    assert.equal((await botMessages(ids.aliceGroup)).at(-1)?.text, "周五聚餐");
  });

  it("send_im_message ③：提问人自己都发不了的目标直接拒绝（不生成卡片）", async () => {
    const drafts = await db.aiActionDraft.count();
    const { result } = await askTool("alice", "send_im_message", { target: "项目群", content: "越权" });
    assert.match(String(result.error), /你不在群聊：项目群中/);
    const r2 = await askTool("alice", "send_im_message", { target: "dave", content: "越权" });
    assert.match(String(r2.result.error), /无权使用助手/);
    assert.equal(await db.aiActionDraft.count(), drafts);
    assert.ok(await lastAudit("proactive_denied"));
  });

  it("schedule_im_reminder：普通成员给自己建提醒；无权群被拒；管理员可建白名单群的共享任务", async () => {
    const t0 = Date.now();
    const { result } = await askTool("alice", "schedule_im_reminder", { name: "开会提醒", delayMinutes: 30, text: "该去开会了" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, "created");
    const task = await reloadTask(String(result.taskId));
    assert.equal(task.ownerId, ids.alice);
    assert.equal(task.targetKind, "SELF");
    assert.equal(task.scheduleKind, "ONCE");
    assert.equal(task.mode, "TEXT");
    assert.ok(Math.abs(task.nextRunAt!.getTime() - (t0 + 30 * 60_000)) < 60_000);

    const denied = await askTool("alice", "schedule_im_reminder", { name: "群提醒", scheduleKind: "DAILY", timeOfDay: "18:00", text: "下班", target: "项目群" });
    assert.match(String(denied.result.error), /你不在群聊：项目群中/);

    const shared = await askTool("ops", "schedule_im_reminder", { name: "群周报", scheduleKind: "WEEKLY", weekdays: [5], timeOfDay: "17:00", prompt: "汇总本周进展", target: "项目群" });
    assert.equal(shared.result.ok, true, JSON.stringify(shared.result));
    assert.equal(shared.result.mode, "created");
    const st = await reloadTask(String(shared.result.taskId));
    assert.equal(st.targetKind, "GROUP");
    assert.equal(st.targetRefId, ids.opsGroup);
    assert.equal(st.ownerConfirmed, false);
    assert.equal(st.weekdays, "[5]");
  });

  it("存量内置助手（enabledTools 为空 / 未开主动推送）开箱自主创建 TEXT 与 PROMPT 定时任务并到点触发", async () => {
    const ops = await viewer("ops");
    // 模拟存量旧助手：只带一个只读业务工具（或空列表），从未配置过主动推送白名单
    const legacy = await db.$transaction((tx) =>
      createAgent(tx, ops, createAgentSchema.parse({ name: "存量助手", avatarColor: "#448361", providerId: ids.provider, visibility: "ALL", enabledTools: [READ_TOOL] })),
    );
    try {
      const textRes = await askTool("alice", "schedule_im_reminder", { name: "存量文本提醒", delayMinutes: 10, text: "记得提交周报" }, legacy.botUserId);
      assert.equal(textRes.result.ok, true, JSON.stringify(textRes.result));
      assert.ok(textRes.offered.includes("schedule_im_reminder"));
      assert.ok(textRes.offered.includes("list_im_reminders"));
      assert.ok(textRes.offered.includes("update_im_reminder"));
      assert.ok(textRes.offered.includes("delete_im_reminder"));
      assert.ok(!textRes.offered.includes("schedule_followup_reminder"), "聊天中不暴露跟进工具");

      const promptRes = await askTool("alice", "schedule_im_reminder", { name: "存量智能汇总", scheduleKind: "DAILY", timeOfDay: "09:30", prompt: "查询我的待办并总结" }, legacy.botUserId);
      assert.equal(promptRes.result.ok, true, JSON.stringify(promptRes.result));

      const dm = await dmOf("alice", legacy.botUserId);
      const before = (await botMessages(dm, legacy.botUserId)).length;
      await dueNow([String(textRes.result.taskId), String(promptRes.result.taskId)]);
      requests.length = 0;
      toolCall = { name: READ_TOOL, args: {} };
      llmReply = "今日待办：2 项";
      try {
        const ran = await runDueProactiveTasks(db, new Date());
        assert.deepEqual(ran.map((r) => r.status), ["SENT", "SENT"]);
      } finally {
        toolCall = null;
        llmReply = "好的";
      }
      const msgs = await botMessages(dm, legacy.botUserId);
      assert.equal(msgs.length, before + 2);
      assert.ok(msgs.some((m) => m.text === "记得提交周报"));
      assert.ok(msgs.some((m) => m.text === "今日待办：2 项"));
      assert.ok(requests[0]?.tools?.some((t) => t.function.name === READ_TOOL), "PROMPT 任务到点可调只读业务工具");
    } finally {
      await deleteAgent(db, ops, legacy.id);
    }
  });

  it("list / update / delete_im_reminders 工具闭环与跨用户、跨助手隔离", async () => {
    const created = await askTool("alice", "schedule_im_reminder", { name: "晨间站会", scheduleKind: "DAILY", timeOfDay: "09:00", text: "准备站会" });
    const tid = String(created.result.taskId);

    const listed = await askTool("alice", "list_im_reminders", { keyword: "晨间" });
    assert.equal(listed.result.ok, true);
    const tasks = listed.result.tasks as { id: string; name: string; enabled: boolean }[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, tid);

    // alice 看不到 ops 的共享任务
    const allAlice = await askTool("alice", "list_im_reminders", {});
    assert.ok(!(allAlice.result.tasks as { id: string }[]).some((t) => t.id === ids.groupTask), "普通成员看不到共享任务");

    // 修改时间规则与模式
    const updated = await askTool("alice", "update_im_reminder", { taskId: tid, name: "站会智能提醒", scheduleKind: "INTERVAL", intervalMinutes: 45, prompt: "整理今日待办" });
    assert.equal(updated.result.ok, true, JSON.stringify(updated.result));
    const row = await reloadTask(tid);
    assert.equal(row.name, "站会智能提醒");
    assert.equal(row.scheduleKind, "INTERVAL");
    assert.equal(row.intervalMinutes, 45);
    assert.equal(row.mode, "PROMPT");

    // 暂停与恢复
    const paused = await askTool("alice", "update_im_reminder", { taskId: tid, enabled: false });
    assert.equal(paused.result.enabled, false);
    assert.equal((await reloadTask(tid)).enabled, false);
    const onlyDisabled = await askTool("alice", "list_im_reminders", { enabled: false });
    assert.ok((onlyDisabled.result.tasks as { id: string }[]).some((t) => t.id === tid));
    const resumed = await askTool("alice", "update_im_reminder", { taskId: tid, enabled: true });
    assert.equal(resumed.result.enabled, true);
    assert.ok((await reloadTask(tid)).nextRunAt);

    // 跨用户隔离：bob 不能修改或删除 alice 的任务；alice 不能修改或删除 ops 的共享任务
    assert.match(String((await askTool("bob", "update_im_reminder", { taskId: tid, enabled: false })).result.error), /不存在或无权访问/);
    assert.match(String((await askTool("bob", "delete_im_reminder", { taskId: tid })).result.error), /不存在或无权访问/);
    assert.match(String((await askTool("alice", "update_im_reminder", { taskId: ids.groupTask, enabled: false })).result.error), /不存在或无权访问/);
    assert.match(String((await askTool("alice", "delete_im_reminder", { taskId: ids.groupTask })).result.error), /不存在或无权访问/);

    // 跨助手隔离：在私有助手会话中不能通过 id 操作共享助手的任务
    assert.match(String((await askTool("alice", "update_im_reminder", { taskId: tid, enabled: false }, ids.privateBot)).result.error), /不存在或无权访问/);
    assert.match(String((await askTool("alice", "delete_im_reminder", { taskId: tid }, ids.privateBot)).result.error), /不存在或无权访问/);

    // 正常删除
    const deleted = await askTool("alice", "delete_im_reminder", { taskId: tid });
    assert.equal(deleted.result.deleted, true);
    assert.equal(await db.aiAgentProactiveTask.findUnique({ where: { id: tid } }), null);
  });

  it("非白名单群聊定时任务：生成 create_reminder 待确认卡片 → 确认后落库并自动拉群 → 到点推送与离群实时复核", async () => {
    // 创建一个全新非白名单群（bob 建群、alice 在群内，助手尚未入群）
    const g = await db.$transaction((tx) => createGroup(tx, ids.bob, "非白名单讨论群", [ids.alice]));
    const draftsBefore = await db.aiActionDraft.count();
    const { result } = await askTool("alice", "schedule_im_reminder", {
      name: "群每日同步",
      scheduleKind: "DAILY",
      timeOfDay: "10:00",
      prompt: "汇总今日群内关注事项",
      target: "非白名单讨论群",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, "pending_confirmation");
    assert.equal(await db.aiActionDraft.count(), draftsBefore + 1);

    const draft = await db.aiActionDraft.findUniqueOrThrow({ where: { id: String(result.draftId) } });
    assert.equal(draft.kind, "create_reminder");
    assert.equal(draft.status, "PENDING");
    const msg = await db.message.findUniqueOrThrow({ where: { id: draft.messageId! } });
    const card = JSON.parse(msg.content) as Card;
    assert.equal(card.draft?.kind, "create_reminder");
    assert.equal(card.draft?.kindLabel, "创建定时任务");
    assert.equal(card.title, "群每日同步");
    assert.ok(card.fields?.some((f) => f.label === "执行助手" && f.value === "OA 助手"));
    assert.ok(card.fields?.some((f) => f.label === "发送到" && f.value === "群聊：非白名单讨论群"));
    assert.ok(card.fields?.some((f) => f.label === "执行规则" && /每天 10:00/.test(f.value)));
    assert.equal(await db.aiAgentProactiveTask.count({ where: { targetRefId: g.id } }), 0, "确认前不落库");
    assert.equal(await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: g.id, userId: ids.bot } } }), null, "确认前不拉助手进群");

    // 他人不可确认
    await assert.rejects(confirmDraft(db, draft.id, ids.bob), /只有草稿发起人本人/);
    // 本人确认 → 正式落库并自动拉助手进群
    const confirmed = await confirmDraft(db, draft.id, ids.alice);
    assert.equal(confirmed.status, "CONFIRMED", confirmed.error ?? "");
    assert.equal(confirmed.result?.href, `/messages/${g.id}`);
    assert.ok(await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: g.id, userId: ids.bot } } }), "确认后自动拉助手进群");

    const task = await db.aiAgentProactiveTask.findFirstOrThrow({ where: { targetRefId: g.id } });
    assert.equal(task.ownerId, ids.alice);
    assert.equal(task.ownerConfirmed, true);
    assert.equal(task.enabled, true);

    // 权限隔离：alice 可改，bob 不可见不可改，ops 可见但不可改（editable=false）
    const opsView = await loadProactiveView(db, await viewer("ops"), ids.agent);
    const opsItem = opsView.tasks.find((t) => t.id === task.id);
    assert.ok(opsItem, "管理员可见群聊确认任务");
    assert.equal(opsItem!.editable, false, "管理员不能修改他人确认授权的任务");
    assert.equal(opsItem!.ownerConfirmed, true);
    assert.equal((await loadProactiveView(db, await viewer("bob"), ids.agent)).tasks.some((t) => t.id === task.id), false);
    await assert.rejects(updateProactiveTask(db, await viewer("ops"), task.id, baseTask({ targetKind: "GROUP", targetRefId: g.id })), /不存在或无权访问/);

    // 到点成功推送到群聊
    await dueNow([task.id]);
    llmReply = "讨论群今日同步：一切正常";
    try {
      const [r] = await runDueProactiveTasks(db, new Date());
      assert.equal(r.status, "SENT", r.error ?? "");
    } finally {
      llmReply = "好的";
    }
    assert.equal((await botMessages(g.id)).at(-1)?.text, "讨论群今日同步：一切正常");

    // 实时复核：alice 离群后，到点拒绝投递
    await db.$transaction((tx) => leaveGroup(tx, g.id, ids.alice));
    await dueNow([task.id]);
    const [afterLeave] = await runDueProactiveTasks(db, new Date());
    assert.equal(afterLeave.status, "DENIED");
    assert.match(afterLeave.error!, /不在群聊/);

    // 管理员可以清理该群聊任务
    await deleteProactiveTask(db, await viewer("ops"), task.id);
    assert.equal(await db.aiAgentProactiveTask.findUnique({ where: { id: task.id } }), null);
  });

  it("非白名单同事定时任务：普通成员被拒；管理员走待确认卡片，目标离职后拒绝", async () => {
    const draftsBefore = await db.aiActionDraft.count();
    // 普通成员试图给非白名单同事 carol 设定时 → 直接拒绝不发卡片
    const memDenied = await askTool("alice", "schedule_im_reminder", { name: "骚扰提醒", scheduleKind: "DAILY", timeOfDay: "09:00", text: "hi", target: "carol" });
    assert.match(String(memDenied.result.error), /普通成员只能给自己或自己所在的群设置定时任务/);
    assert.equal(await db.aiActionDraft.count(), draftsBefore);

    // 管理员给非白名单在职同事 carol 设定时 → 走待确认卡片
    const adminDraft = await askTool("ops", "schedule_im_reminder", { name: "提醒 Carol", scheduleKind: "DAILY", timeOfDay: "11:00", text: "请确认周计划", target: "carol" });
    assert.equal(adminDraft.result.mode, "pending_confirmation", JSON.stringify(adminDraft.result));
    const confirmed = await confirmDraft(db, String(adminDraft.result.draftId), ids.ops);
    assert.equal(confirmed.status, "CONFIRMED", confirmed.error ?? "");
    const task = await db.aiAgentProactiveTask.findFirstOrThrow({ where: { targetKind: "DM", targetRefId: ids.carol, ownerConfirmed: true } });

    await dueNow([task.id]);
    const [sent] = await runDueProactiveTasks(db, new Date());
    assert.equal(sent.status, "SENT", sent.error ?? "");
    assert.equal((await botMessages(await dmOf("carol"))).at(-1)?.text, "请确认周计划");

    // 目标离职后拒绝
    await db.user.update({ where: { id: ids.carol }, data: { active: false } });
    try {
      await dueNow([task.id]);
      const [denied] = await runDueProactiveTasks(db, new Date());
      assert.equal(denied.status, "DENIED");
      assert.match(denied.error!, /已停用或离职/);
      // 新建发给离职成员也直接拒绝
      const res2 = await askTool("ops", "schedule_im_reminder", { name: "发给离职者", scheduleKind: "DAILY", timeOfDay: "11:00", text: "hi", target: ids.carol });
      assert.match(String(res2.result.error), /已停用或离职/);
    } finally {
      await db.user.update({ where: { id: ids.carol }, data: { active: true } });
      await deleteProactiveTask(db, await viewer("ops"), task.id);
    }
  });

  it("后台定时运行受控自我跟进：单次最多 1 条、延时 >= 5m、链深度上限拦截与任务上限校验", async () => {
    const parent = await newTask("alice", { name: "根监控任务", mode: "PROMPT", prompt: "检查审批并在需要时跟进" });
    try {
      // ① 同一轮同时尝试创建 2 条跟进：第 1 条成功，第 2 条被拦截
      await dueNow([parent.id]);
      requests.length = 0;
      toolCalls = [
        { name: "schedule_followup_reminder", args: { name: "跟进 1", delayMinutes: 10, text: "10 分钟后复查" } },
        { name: "schedule_followup_reminder", args: { name: "跟进 2", delayMinutes: 15, text: "不应创建" } },
      ];
      llmReply = "已检查完毕，已安排 10 分钟后跟进。";
      try {
        const [r] = await runDueProactiveTasks(db, new Date());
        assert.equal(r.status, "SENT", r.error ?? "");
      } finally {
        toolCalls = null;
        llmReply = "好的";
      }
      const toolResults = requests[1].messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!) as Record<string, unknown>);
      assert.equal(toolResults.length, 2);
      assert.equal(toolResults[0].ok, true);
      assert.equal(toolResults[0].followUpDepth, 1);
      assert.match(String(toolResults[1].error), /每次执行最多创建 1 条跟进提醒/);

      const depth1 = await reloadTask(String(toolResults[0].taskId));
      assert.equal(depth1.followUpOfId, parent.id);
      assert.equal(depth1.followUpDepth, 1);
      assert.equal(depth1.scheduleKind, "ONCE");
      assert.equal(depth1.targetKind, "SELF");
      assert.ok(await lastAudit("task_followup"));

      // ② 延时 < 5 分钟被拦截
      await assert.rejects(
        createFollowUpTask(db, { taskId: parent.id, created: 0 }, { name: "太短", delayMinutes: 3, runAt: null, mode: "TEXT", prompt: "hi", title: null }),
        /至少要在 5 分钟之后/,
      );

      // ③ 链深度达到上限（3 层）：执行时不再向模型提供 schedule_followup_reminder，且直接调用也拒绝
      const depth2 = await createFollowUpTask(db, { taskId: depth1.id, created: 0 }, { name: "跟进 2 层", delayMinutes: 10, runAt: null, mode: "PROMPT", prompt: "继续检查", title: null });
      assert.equal(depth2.followUpDepth, 2);
      const depth3 = await createFollowUpTask(db, { taskId: depth2.id, created: 0 }, { name: "跟进 3 层", delayMinutes: 10, runAt: null, mode: "PROMPT", prompt: "最后复查", title: null });
      assert.equal(depth3.followUpDepth, PROACTIVE_FOLLOWUP_MAX_DEPTH);

      await assert.rejects(
        createFollowUpTask(db, { taskId: depth3.id, created: 0 }, { name: "超深跟进", delayMinutes: 10, runAt: null, mode: "TEXT", prompt: "hi", title: null }),
        /最多连续 3 层/,
      );
      await dueNow([depth3.id]);
      requests.length = 0;
      const [r3] = await runDueProactiveTasks(db, new Date());
      assert.equal(r3.status, "SENT", r3.error ?? "");
      const offeredAtDepth3 = (requests[0]?.tools ?? []).map((t) => t.function.name);
      assert.ok(!offeredAtDepth3.includes("schedule_followup_reminder"), "达到深度上限后不再暴露跟进工具");

      // ④ 聊天中不能调用 schedule_followup_reminder
      const inChat = await askTool("alice", "schedule_followup_reminder", { name: "非法调用", delayMinutes: 10, text: "hi" });
      assert.match(String(inChat.result.error), /未启用/);

      // ⑤ 计入用户活跃个人任务上限
      const carolParent = await newTask("carol", { name: "Carol 根任务", mode: "PROMPT", prompt: "check" });
      const fillers: string[] = [];
      for (let i = 1; i < PROACTIVE_PERSONAL_TASK_LIMIT; i++) fillers.push((await newTask("carol", { name: `占位 ${i}` })).id);
      await assert.rejects(
        createFollowUpTask(db, { taskId: carolParent.id, created: 0 }, { name: "超上限跟进", delayMinutes: 10, runAt: null, mode: "TEXT", prompt: "hi", title: null }),
        /最多同时启用 20 个/,
      );
      for (const id of [carolParent.id, ...fillers]) await deleteProactiveTask(db, await viewer("carol"), id);
      for (const id of [depth1.id, depth2.id, depth3.id]) await deleteProactiveTask(db, await viewer("alice"), id);
    } finally {
      await deleteProactiveTask(db, await viewer("alice"), parent.id);
    }
  });

  it("私有助手聊天工具严格隔离：仅创建者本人可用，且不能给他人设私聊定时任务", async () => {
    // 创建者 alice 可在私有助手中自主创建 / 查询 / 删除个人定时任务
    const created = await askTool("alice", "schedule_im_reminder", { name: "私有提醒", delayMinutes: 20, text: "私有测试" }, ids.privateBot);
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    const listed = await askTool("alice", "list_im_reminders", {}, ids.privateBot);
    assert.ok((listed.result.tasks as { id: string }[]).some((t) => t.id === created.result.taskId));
    // 私有助手不能发给其他同事私聊
    const dmDenied = await askTool("alice", "schedule_im_reminder", { name: "发给他人", scheduleKind: "DAILY", timeOfDay: "09:00", text: "hi", target: "bob" }, ids.privateBot);
    assert.match(String(dmDenied.result.error), /私有助手只能发给其创建者本人/);
    // 超级管理员无法查看或操作私有助手的定时任务
    await assert.rejects(deleteProactiveTask(db, await viewer("root"), String(created.result.taskId)), /不存在或无权访问/);
    await askTool("alice", "delete_im_reminder", { taskId: created.result.taskId }, ids.privateBot);
  });

  it("删除助手时一并删除其主动推送配置与任务", async () => {
    const ops = await viewer("ops");
    const extra = await db.$transaction((tx) => createAgent(tx, ops, createAgentSchema.parse({ name: "临时助手", avatarColor: "#337ea9", providerId: ids.provider, visibility: "ALL" })));
    await createProactiveTask(db, ops, extra.id, baseTask());
    assert.equal(await db.aiAgentProactiveTask.count({ where: { agentId: extra.id } }), 1);
    await deleteAgent(db, ops, extra.id);
    assert.equal(await db.aiAgentProactiveConfig.count({ where: { agentId: extra.id } }), 0);
    assert.equal(await db.aiAgentProactiveTask.count({ where: { agentId: extra.id } }), 0);
  });
});
