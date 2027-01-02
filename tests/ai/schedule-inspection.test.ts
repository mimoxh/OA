// 定时巡检（AiAgentProactiveTask PROMPT）升级为「主动巡检产出待拍板建议卡」：以所有人身份可调只读工具与网关写动作，
// 但无人值守上下文（source = schedule）中所有写动作（L1 / L2 / 已开启信任策略 / 复合计划 / 发消息）一律只生成 PENDING 卡，绝不静默写库
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import { createAgent, createAgentSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { createProactiveTask } from "@/lib/ai/agent-proactive";
import { runProactiveTaskNow, scheduledToolNames } from "@/lib/ai/agent-proactive-scheduler";
import { confirmDraft } from "@/lib/ai/drafts";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { setTrustPolicy } from "@/lib/ai/actions/trust";
import { AI_DEFAULT_AGENT_TOOLS, isAiWriteTool } from "@/lib/ai/shared";
import { countInbox, filterPending, loadPendingItems } from "@/lib/inbox/pending";
import type { Card } from "@/lib/im/types";
import { setupGateway, type Fixture } from "./gateway-fixture";

type ChatBody = { messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[] };
let f: Fixture;
let llm: Server;
const requests: ChatBody[] = [];
let script: { name: string; args: object }[] = [];
const ids: Record<string, string> = {};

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
    const round = body.messages.filter((m) => m.role === "tool").length;
    const next = script[round];
    if (next && body.tools?.length) {
      return sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${round}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    sse(res, [{ choices: [{ delta: { content: "巡检完成：已生成待拍板建议" }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  f = await setupGateway([
    { key: "alice", perms: ["crm:view", "crm:write", "pms:view", "oa:view", "ai:use"], scopes: { crm: "SELF", pms: "SELF" } },
    { key: "bob", perms: ["crm:view", "ai:use"], scopes: { crm: "SELF" } },
  ]);
  Object.assign(ids, f.ids);
  const agent = await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } });
  await db.aiProvider.update({ where: { id: agent.providerId }, data: { baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1` } });
  ids.cust = (await db.customer.create({ data: { code: "CUS-S1", name: "巡检客户", ownerId: ids.alice } })).id;
  ids.opp = (await db.opportunity.create({ data: { name: "停滞商机", customerId: ids.cust, amount: 9000, stage: "PROPOSAL", probability: 50, ownerId: ids.alice } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "巡检群", [ids.bob]))).id;
  const viewer = (await loadAiViewer(db, ids.alice))!;
  ids.task = (await createProactiveTask(db, viewer, f.agentId, { name: "商机停滞巡检", scheduleKind: "DAILY", timeOfDay: "09:00", mode: "PROMPT", prompt: "【巡检】检查停滞商机", targetKind: "SELF" })).id;
});

after(async () => {
  await new Promise<void>((r) => llm.close(() => r()));
  await f.close();
});

async function inspect(steps: { name: string; args: object }[], taskId = ids.task) {
  script = steps;
  requests.length = 0;
  const since = new Date();
  const outcome = await runProactiveTaskNow(db, (await loadAiViewer(db, ids.alice))!, taskId);
  script = [];
  const drafts = await db.aiActionDraft.findMany({ where: { reminderId: taskId, createdAt: { gte: since } }, orderBy: { createdAt: "asc" } });
  const plans = await db.aiActionPlan.findMany({ where: { reminderId: taskId, createdAt: { gte: since } } });
  return { outcome, drafts, plans };
}

const cardOf = async (messageId: string) => JSON.parse((await db.message.findUniqueOrThrow({ where: { id: messageId } })).content) as Card;
const dmId = async () => (await db.conversation.findUniqueOrThrow({ where: { directKey: [ids.alice, f.bot].sort().join(":") } })).id;

describe("定时巡检：只读查询 + 写动作只生成待拍板卡", () => {
  it("可用工具：只读工具 + 网关写动作 + 跟进工具；内置专属工具与旧起草类写工具不提供", () => {
    assert.deepEqual(scheduledToolNames(["docs_read", "draft_todo_task", "send_im_message", "pms_update_task", "propose_action_plan", "get_my_workbench_summary"], true), [
      "docs_read",
      "pms_update_task",
      "propose_action_plan",
      "get_my_workbench_summary",
      "schedule_followup_reminder",
    ]);
    assert.deepEqual(scheduledToolNames(["schedule_im_reminder", "docs_search"], false), ["docs_search"]);
  });

  it("L2 推进商机：只生成来源为「定时巡检」的待拍板卡（发到所有人与助手的私聊），商机阶段不变；系统提示说明无人值守铁律", async () => {
    const { outcome, drafts } = await inspect([{ name: "crm_change_opportunity_stage", args: { opportunity: ids.opp, stage: "NEGOTIATION" } }]);
    assert.equal(outcome.status, "SENT", outcome.error ?? "");
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.deepEqual([d.status, d.source, d.riskLevel, d.executionMode, d.autoApproved, d.userId], ["PENDING", "schedule", "L2", "confirm", false, ids.alice]);
    assert.equal(d.conversationId, await dmId(), "卡片投递到所有人与助手的私聊");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "PROPOSAL", "后台绝不静默写库");
    const card = await cardOf(d.messageId!);
    assert.match(card.draft!.action!.notice ?? "", /来自定时巡检「商机停滞巡检」.*不会自动修改业务数据/);
    assert.equal(card.draft!.action!.source, "schedule");
    const offered = requests[0].tools!.map((t) => t.function.name);
    assert.ok(offered.includes("crm_change_opportunity_stage") && offered.includes("schedule_followup_reminder"));
    assert.ok(!offered.includes("send_im_message") && !offered.includes("draft_todo_task"));
    assert.match(requests[0].messages[0].content!, /无人值守的后台巡检.*只会生成待拍板卡片/);
    const toolMsg = requests[1].messages.find((m) => m.role === "tool")!;
    assert.match(toolMsg.content!, /"status":"pending_confirmation"/);
    const last = await db.message.findFirstOrThrow({ where: { conversationId: await dmId(), senderId: f.bot, type: "TEXT" }, orderBy: { seq: "desc" } });
    assert.equal(last.text, "巡检完成：已生成待拍板建议");
  });

  it("L1 动作（个人待办）在巡检中也不直执：生成 L1 待拍板卡，本人确认后才执行，且确认后 10 分钟内可撤销", async () => {
    const { drafts } = await inspect([{ name: "pms_create_task", args: { title: "巡检生成的待办" } }]);
    const d = drafts[0];
    assert.deepEqual([d.status, d.riskLevel, d.executionMode], ["PENDING", "L1", "confirm"]);
    assert.equal(await db.task.count({ where: { title: "巡检生成的待办" } }), 0, "未确认前没有创建任务");
    const card = await cardOf(d.messageId!);
    assert.deepEqual([card.draft!.action!.risk, card.draft!.action!.mode, card.status!.label], ["L1", "confirm", "待确认"]);
    const r = await confirmDraft(db, d.id, ids.alice);
    assert.equal(r.status, "CONFIRMED", r.error ?? "");
    assert.equal(await db.task.count({ where: { title: "巡检生成的待办" } }), 1);
    const after = await db.aiActionDraft.findUniqueOrThrow({ where: { id: d.id } });
    assert.ok(after.undoJson, "确认后的 L1 记录撤销信息");
    assert.equal((await cardOf(d.messageId!)).draft!.action!.undoUntil !== null, true);
    await undoActionDraft(db, d.id, ids.alice);
    assert.equal(await db.task.count({ where: { title: "巡检生成的待办" } }), 0);
  });

  it("已开启信任策略的 L2 动作在巡检中同样只生成待拍板卡（信任策略只在交互态生效）", async () => {
    await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true });
    const { drafts } = await inspect([{ name: "crm_change_opportunity_stage", args: { opportunity: ids.opp, stage: "WON" } }]);
    assert.deepEqual([drafts[0].status, drafts[0].autoApproved], ["PENDING", false]);
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "PROPOSAL");
  });

  it("复合计划：生成待批准计划卡（来源 = 定时巡检、带巡检来源提示），不执行任何步骤", async () => {
    const { plans } = await inspect([
      {
        name: "propose_action_plan",
        args: {
          title: "停滞商机跟进计划",
          steps: [
            { action: "crm_create_followup", args: { customer: ids.cust, content: "巡检建议：本周电话回访" } },
            { action: "pms_create_task", args: { title: "巡检计划待办", description: "跟进：{{$step.0.href}}" } },
          ],
        },
      },
    ]);
    assert.equal(plans.length, 1);
    const p = plans[0];
    assert.deepEqual([p.status, p.source, p.userId], ["PENDING", "schedule", ids.alice]);
    const card = await cardOf(p.messageId!);
    assert.match(card.plan!.notice ?? "", /来自定时巡检「商机停滞巡检」.*批准后才按序执行/);
    assert.equal(card.plan!.source, "schedule");
    assert.equal(await db.task.count({ where: { title: "巡检计划待办" } }), 0);
    assert.equal(await db.followUp.count({ where: { customerId: ids.cust } }), 0);
  });

  it("发消息：巡检中不走白名单直发，只生成以本人身份发送的待确认卡，群里不会出现消息", async () => {
    const before = await db.message.count({ where: { conversationId: ids.group } });
    const { drafts } = await inspect([{ name: "im_send_message", args: { target: "巡检群", content: "提醒：今天下班前更新商机进展" } }]);
    assert.equal(drafts[0].actionName, "im_send_message");
    assert.equal(drafts[0].status, "PENDING");
    assert.equal(await db.message.count({ where: { conversationId: ids.group } }), before);
  });

  it("产出的待拍板卡自动汇聚进收件箱「待我处理」：来源筛选「定时巡检」、显示巡检任务名称", async () => {
    const alice = { id: ids.alice, permissions: ["ai:use"] };
    const items = await loadPendingItems(db, alice);
    const fromSchedule = filterPending(items, { source: "schedule" }).flatMap((i) => (i.kind === "ai" ? [i.item] : []));
    assert.ok(fromSchedule.length >= 4, `巡检卡 ${fromSchedule.length}`);
    assert.ok(fromSchedule.every((i) => i.reminder?.name === "商机停滞巡检"));
    assert.ok(fromSchedule.some((i) => i.kind === "plan"));
    assert.ok((await countInbox(db, alice)).pending >= fromSchedule.length);
    assert.deepEqual(filterPending(items, { source: "schedule", module: "crm" }).every((i) => i.kind === "ai" && i.item.modules.includes("crm")), true);
  });

  it("只读助手（未启用写动作）：巡检照常只读，不提供写工具，提示本次不能执行写操作", async () => {
    const admin = (await loadAiViewer(db, ids.admin))!;
    const providerId = (await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } })).providerId;
    const ro = await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "只读助手", avatarColor: "#448361", providerId, visibility: "ALL", enabledTools: AI_DEFAULT_AGENT_TOOLS })));
    const viewer = (await loadAiViewer(db, ids.alice))!;
    const task = await createProactiveTask(db, viewer, ro.id, { name: "只读巡检", scheduleKind: "DAILY", timeOfDay: "10:00", mode: "PROMPT", prompt: "汇总我的客户", targetKind: "SELF" });
    const { outcome, drafts } = await inspect([{ name: "crm_get_customer_360", args: {} }], task.id);
    assert.equal(outcome.status, "SENT", outcome.error ?? "");
    assert.equal(drafts.length, 0);
    const offered = requests[0].tools!.map((t) => t.function.name);
    assert.ok(offered.includes("crm_get_customer_360"));
    assert.ok(offered.every((n) => n === "schedule_followup_reminder" || !isAiWriteTool(n)), offered.join(","));
    assert.doesNotMatch(requests[0].messages[0].content!, /无人值守的后台巡检/);
  });
});
