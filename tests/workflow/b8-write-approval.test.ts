// PRJ001-31 B8：OA 写动作、人工审批、阶段 B 放开、触发器管理与手动运行。用本地假服务走真实的模型、HTTP 与 MCP 请求
import "./setup-db";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { cancelDraft, confirmDraft } from "@/lib/ai/drafts";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { SUPER_ADMIN_ROLE_KEY } from "@/lib/auth/access";
import { db } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { actOnApproval, withdrawApproval } from "@/lib/services/approval";
import { approvalHooks } from "@/lib/services/approval-hooks";
import { createWorkflowConnection } from "@/lib/workflow/connect/connections";
import { createWorkflowMcpServer, setWorkflowMcpTool, testWorkflowMcpServer } from "@/lib/workflow/connect/mcp-servers";
import { createWorkflowSkill } from "@/lib/workflow/connect/skills";
import type { WorkflowSkillInput } from "@/lib/workflow/connect/skills-shared";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { WORKFLOW_RUN_STATUS } from "@/lib/workflow/definitions-shared";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { loadEditorOptions } from "@/lib/workflow/server/editor-options";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS, workflowActionCatalog } from "@/lib/workflow/server/nodes";
import { DRAFT_TIMEOUT_MS } from "@/lib/workflow/server/nodes/oa-write";
import { previewWorkflowPublish, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { rerunWorkflow } from "@/lib/workflow/server/rerun";
import { purgeExpiredPayloads } from "@/lib/workflow/server/retention";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { getWorkflowRun, getWorkflowRunNode, startPublishedRun, startTrialRun } from "@/lib/workflow/server/runs";
import { createWorkflowTrigger, deleteWorkflowTrigger, listWorkflowTriggers, runTriggerTick, setWorkflowTriggerEnabled, updateWorkflowTrigger } from "@/lib/workflow/server/triggers";
import { action, ai, brief, cond, def, each, end, raw, set, start, str, type RawNode } from "./core/helpers";

const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "ai:use", "pms:view", "oa:view", "oa:announcement"];
const MIN = 60_000;

// ───────────── 假服务 ─────────────

let seen: { method: string; url: string; body: string }[] = [];
let baseUrl = "";
const TOOL = { name: "create_ticket", description: "新建工单", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false } };
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const url = req.url!;
  const send = (status: number, value?: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  if (url === "/mcp") {
    if (req.method !== "POST") return send(405);
    const rpc = JSON.parse(body) as { id?: number; method: string };
    if (rpc.id === undefined) return send(202);
    if (rpc.method === "tools/call") seen.push({ method: "POST", url, body });
    const result = rpc.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } : rpc.method === "tools/list" ? { tools: [TOOL] } : { content: [{ type: "text", text: "已创建" }] };
    return send(200, { jsonrpc: "2.0", id: rpc.id, result });
  }
  seen.push({ method: req.method!, url, body });
  if (url.includes("chat/completions")) return send(200, { choices: [{ message: { content: "摘要" }, finish_reason: "stop" }] });
  send(200, { ok: true });
});

const ids: Record<string, string> = {};
async function addUser(id: string, perms: readonly string[], key = `k-${id}`) {
  await db.role.create({ data: { id: `role-${id}`, key, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}
const setPerms = (id: string, perms: readonly string[]) => db.role.update({ where: { id: `role-${id}` }, data: { permissions: JSON.stringify(perms) } });

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.REALTIME_INTERNAL_URL = baseUrl;
  await addUser("boss", ["workflow:view", "workflow:edit", "workflow:manage", "ai:use", "oa:view"], SUPER_ADMIN_ROLE_KEY);
  await addUser("editor", EDITOR);
  await addUser("other", EDITOR);
  await addUser("runner", ["workflow:view", "workflow:run", "ai:use", "pms:view"]);
  for (const key of ["workflow", "pms", "oa", "ai"]) await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  await db.aiProvider.create({ data: { id: "p1", name: "假服务", kind: "OPENAI_COMPATIBLE", baseUrl: `${baseUrl}/v1`, models: '["m1"]', defaultModel: "m1", allowPrivateNetwork: true, scope: "SYSTEM" } });
  await db.user.create({ data: { id: "bot", email: "bot@x.test", name: "助手", passwordHash: "h", isBot: true, roleId: "role-editor" } });
  await db.aiAgent.create({ data: { id: "helper", botUserId: "bot", providerId: "p1", createdById: "boss", visibility: "ALL" } });
  await db.project.create({ data: { code: "B8", name: "写动作项目", ownerId: "editor", status: "ACTIVE", members: { create: [{ userId: "editor", role: "owner" }] } } });
  const fields = [{ name: "reason", label: "事由", type: "textarea", required: true }, { name: "amount", label: "金额", type: "number" }];
  const steps = [{ name: "主管", approverType: "user", approverId: "boss" }];
  await db.approvalFlow.create({ data: { key: "expense", name: "报销", formSchema: JSON.stringify(fields), steps: JSON.stringify(steps) } });
  await db.approvalFlow.create({ data: { key: "free", name: "免审", formSchema: "[]", steps: "[]" } });
  await db.approvalFlow.create({ data: { key: "sys", name: "业务专用", formSchema: "[]", steps: "[]", system: true } });
  ids.conn = (await createWorkflowConnection(db, "boss", { name: "工单系统", baseUrl: `${baseUrl}/api`, authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: true, allowedMethods: ["GET", "POST"], allowedPathPrefixes: ["/tickets"] })).id;
  ids.mcp = (await createWorkflowMcpServer(db, "boss", { name: "工单 MCP", url: `${baseUrl}/mcp`, authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: true })).id;
  await testWorkflowMcpServer(db, "boss", ids.mcp);
  const t = await db.workflowMcpTool.findFirstOrThrow({ where: { serverId: ids.mcp } });
  await setWorkflowMcpTool(db, "boss", t.id, { enabled: true, effect: "WRITE", schemaHash: t.schemaHash });
  const skill = (name: string, content: object) => createWorkflowSkill(db, "boss", { name, description: "", params: [{ key: "title", type: { type: "string" }, required: true }], outputs: [], ...content } as unknown as WorkflowSkillInput).then((r) => r.id);
  ids.httpSkill = await skill("登记", { kind: "http", config: { connectionId: ids.conn, method: "POST", url: "/tickets/skill", headers: [], body: "" } });
  ids.mcpSkill = await skill("建单", { kind: "mcp", config: { serverId: ids.mcp, toolName: "create_ticket", args: [{ key: "title", value: "inputs.title" }] } });
  ids.systemSkill = await skill("角色", { kind: "prompt", config: { agentId: "helper", system: "你负责 {{ inputs.title }}", prompt: "写" } });
  ids.oaSkill = await skill("公告", { kind: "oa_action", config: { actionKey: "oa_publish_announcement", args: [{ key: "title", value: "inputs.title" }, { key: "content", value: "inputs.title" }] } });
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  seen = [];
  await setPerms("editor", EDITOR);
  await db.workflow.deleteMany();
  await db.approvalTask.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.aiActionDraft.deleteMany();
  await db.task.deleteMany();
  await db.announcement.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
  await db.journalEntry.deleteMany();
});

// ───────────── 流程与运行 ─────────────

type Definition = ReturnType<typeof def>;
const kv = (args: Record<string, string>) => Object.entries(args).map(([key, value]) => ({ key, value }));
const L1 = action("w", "pms_create_task", kv({ title: '"自己的待办"' }));
const L2 = action("w", "pms_create_task", kv({ title: '"项目任务"', project: '"写动作项目"' }));
const L3 = action("w", "oa_publish_announcement", kv({ title: '"放假通知"', content: '"正文"' }));
const approval = (config: object = {}) => raw("w", "approval", { flowKey: "expense", title: "报销 {{ nodes.start.topic }}", args: kv({ reason: '"差旅"', amount: "120" }), ...config });
/** w 通过后走 ok，未通过走 no；branch 为 false 时不接未通过的出口 */
const flow = (w: RawNode, branch = true) =>
  def([start([{ key: "topic", type: str, required: false }]), w, set("ok"), ...(branch ? [set("no")] : []), end()], ["start>w", "w>ok", "ok>end", ...(branch ? ["w:rejected>no", "no>end"] : [])]);

async function addFlow(definition: Definition, { publish = true } = {}) {
  const wf = await db.workflow.create({ data: { name: "流程", ownerId: "editor", enabled: true, draftJson: JSON.stringify(definition), members: { create: [{ userId: "runner", role: "RUNNER" }, { userId: "other", role: "EDITOR" }] } } });
  if (!publish) return { workflowId: wf.id, versionId: null };
  const { dependencies } = await previewWorkflowPublish(db, "editor", wf.id, { baseRevision: 0 });
  const v = await db.workflowVersion.create({ data: { workflowId: wf.id, version: 1, status: "APPROVED", definitionJson: JSON.stringify(definition), contentHash: definitionHash(definition), dependenciesJson: JSON.stringify(dependencies), runAsUserId: "editor", submittedById: "editor" } });
  await db.workflow.update({ where: { id: wf.id }, data: { publishedVersionId: v.id } });
  return { workflowId: wf.id, versionId: v.id };
}
async function inspect(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const node = (nodeId: string) => row.nodeRuns.find((n) => n.nodeId === nodeId);
  const w = node("w");
  return { id, status: row.status, w, output: JSON.parse(w?.outputJson ?? "null"), error: parseNodeError(w?.error ?? null), at: (...n: string[]) => n.map((x) => node(x)?.status ?? null), why: JSON.stringify(row.nodeRuns.map((n) => [n.nodeId, n.status, n.error])) };
}
async function run(definition: Definition, triggerKind = "SCHEDULE", input: unknown = {}) {
  const f = await addFlow(definition);
  const { id } = await createWorkflowRun(db, { ...f, definitionJson: JSON.stringify(definition), mode: "LIVE", triggerKind, runAsUserId: "editor", startedById: triggerKind === "MANUAL" ? "editor" : null, input });
  await runWorkflowTick(db, new Date());
  return inspect(id);
}
const later = async (id: string, ms = 2 * MIN) => {
  await runWorkflowTick(db, new Date(Date.now() + ms));
  return inspect(id);
};
const theDraft = async () => {
  const drafts = await db.aiActionDraft.findMany();
  assert.equal(drafts.length, 1);
  return drafts[0];
};

// ───────────── 用例 ─────────────

describe("OA 写动作（定时触发，无人值守）", () => {
  it("L1 自动执行，回执进运行身份的收件箱、不进会话，可撤销", async () => {
    const r = await run(flow(L1));
    assert.equal(r.status, "SUCCEEDED", r.why);
    assert.deepEqual([r.output.status, r.at("ok", "no"), await db.task.count()], ["executed", ["SUCCEEDED", "SKIPPED"], 1]);
    const draft = await theDraft();
    assert.deepEqual([draft.userId, draft.executionMode, draft.source, draft.workflowNodeRunId], ["editor", "direct", "workflow", r.w!.id]);
    assert.deepEqual([draft.conversationId, draft.messageId], [null, null]);
    assert.equal(await db.notification.count({ where: { userId: "editor", type: "workflow" } }), 1);
    await undoActionDraft(db, draft.id, "editor");
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: draft.id } })).status, "UNDONE");
  });

  it("L2 停在等待，让出并发名额并提醒本人；确认后继续", async () => {
    const r = await run(flow(L2));
    assert.deepEqual([r.status, r.w?.status, r.w?.waitKind, await db.task.count()], ["WAITING", "WAITING", "ai_draft", 0], r.why);
    const { leaseToken, lockedUntil } = await db.workflowRun.findUniqueOrThrow({ where: { id: r.id } });
    assert.deepEqual([leaseToken, lockedUntil], [null, null]);
    assert.equal(await db.notification.count({ where: { userId: "editor", title: { contains: "拍板" } } }), 1);
    assert.equal((await later(r.id)).status, "WAITING", "没拍板就一直等");
    const draft = await theDraft();
    await confirmDraft(db, draft.id, "editor");
    const done = await later(r.id, 5 * MIN);
    assert.deepEqual([done.status, done.output.status, done.at("ok", "no"), await db.task.count()], ["SUCCEEDED", "executed", ["SUCCEEDED", "SKIPPED"], 1], done.why);
    assert.equal(await db.aiActionDraft.count(), 1);
  });

  it("取消后走「未通过」出口；没接这个出口时跳过后续，运行以「未通过」结束", async () => {
    const r = await run(flow(L2));
    await cancelDraft(db, (await theDraft()).id, "editor");
    const done = await later(r.id);
    assert.deepEqual([done.status, done.output.status, done.output.reason, done.at("ok", "no", "end")], ["SUCCEEDED", "cancelled", "cancelled", ["SKIPPED", "SUCCEEDED", "SUCCEEDED"]], done.why);

    await db.aiActionDraft.deleteMany();
    const bare = await run(flow(L2, false));
    await cancelDraft(db, (await theDraft()).id, "editor");
    const ended = await later(bare.id);
    assert.deepEqual([ended.status, ended.at("ok", "end")], ["REJECTED", ["SKIPPED", "SKIPPED"]], ended.why);
    assert.equal(WORKFLOW_RUN_STATUS.REJECTED.label, "未通过");
    const shown = (await getWorkflowRun(db, "editor", bare.id)).content!.nodes.find((n) => n.nodeId === "w")!;
    assert.equal(shown.status, "REJECTED");
    assert.ok(!JSON.stringify(await getWorkflowRunNode(db, "editor", bare.id, shown.id)).includes("$rejected"));
    const again = await rerunWorkflow(db, "editor", bare.id, "full");
    assert.equal((await db.workflowRun.findUniqueOrThrow({ where: { id: again.id } })).retryOfId, bare.id);
    assert.equal(await db.task.count(), 0);
  });

  it("循环里某一轮未通过，其余各轮照常", async () => {
    const d = def([start([{ key: "rows", type: { type: "array", items: str } }]), each("l", "nodes.start.rows"), { ...L2, parentId: "l" }, set("ok", "1", undefined, "l"), end()], ["start>l", "l>end", "w>ok"]);
    const r = await run(d, "SCHEDULE", { rows: ["a", "b"] });
    // 遍历逐轮执行，前一轮有结果后才开始下一轮
    const pending = () => db.aiActionDraft.findFirstOrThrow({ where: { status: "PENDING" } });
    await cancelDraft(db, (await pending()).id, "editor");
    assert.equal((await later(r.id)).status, "WAITING");
    await confirmDraft(db, (await pending()).id, "editor");
    const done = await later(r.id, 5 * MIN);
    assert.equal(done.status, "SUCCEEDED", done.why);
    const rows = await db.workflowNodeRun.findMany({ where: { runId: r.id, nodeId: "ok" }, orderBy: { iterationKey: "asc" } });
    assert.deepEqual(rows.map((n) => [n.iterationKey, n.status]), [["0", "SKIPPED"], ["1", "SUCCEEDED"]]);
    assert.equal(await db.task.count(), 1);
  });

  it("L3 必须由本人二次确认；他人确认被拒", async () => {
    const r = await run(flow(L3));
    const draft = await theDraft();
    assert.deepEqual([r.status, draft.riskLevel, draft.executionMode], ["WAITING", "L3", "strong"], r.why);
    await assert.rejects(confirmDraft(db, draft.id, "editor"), /二次确认/);
    await assert.rejects(confirmDraft(db, draft.id, "other", { strong: true }), /本人/);
    await assert.rejects(confirmDraft(db, draft.id, "boss", { strong: true }), /本人/);
    assert.deepEqual([(await later(r.id)).status, await db.announcement.count()], ["WAITING", 0]);
    await confirmDraft(db, draft.id, "editor", { strong: true });
    const done = await later(r.id, 5 * MIN);
    assert.deepEqual([done.status, await db.announcement.count()], ["SUCCEEDED", 1], done.why);
  });

  it("带 module 的节点：送审、审批、运行与不带时相同；L3 仍等本人拍板，取消后走「未通过」", async () => {
    const wf = await addFlow(flow({ ...L3, config: { module: "oa", ...L3.config } }), { publish: false });
    const v = await submitWorkflowVersion(db, "editor", wf.workflowId, { baseRevision: 0 });
    const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: v.approvalId! } });
    await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: "boss", action: "APPROVE" }));
    const { id } = await startPublishedRun(db, "editor", wf.workflowId, {});
    await runWorkflowTick(db, new Date());
    const draft = await theDraft();
    assert.deepEqual([(await inspect(id)).status, draft.riskLevel, draft.executionMode], ["WAITING", "L3", "strong"]);
    await cancelDraft(db, draft.id, "editor");
    const done = await later(id);
    assert.deepEqual([done.status, done.output.status, done.at("ok", "no")], ["SUCCEEDED", "cancelled", ["SKIPPED", "SUCCEEDED"]], done.why);
    assert.equal(await db.announcement.count(), 0);
  });

  it("执行时不查 module：已发布版本里的动作与模块对不上，照样运行到结束", async () => {
    const f = await addFlow(flow(L1));
    const wrong = flow({ ...L1, config: { module: "im", ...L1.config } });
    await db.workflowVersion.update({ where: { id: f.versionId! }, data: { definitionJson: JSON.stringify(wrong), contentHash: definitionHash(wrong) } });
    const { id } = await startPublishedRun(db, "editor", f.workflowId, {});
    await runWorkflowTick(db, new Date());
    const r = await inspect(id);
    assert.deepEqual([r.status, r.output.status, await db.task.count()], ["SUCCEEDED", "executed", 1], r.why);
  });

  it("等待满 7 天按取消处理，卡片也不能再确认", async () => {
    const r = await run(flow(L2));
    assert.equal(DRAFT_TIMEOUT_MS, 7 * 86_400_000);
    assert.equal((await later(r.id, DRAFT_TIMEOUT_MS - 5 * MIN)).status, "WAITING");
    const done = await later(r.id, DRAFT_TIMEOUT_MS + MIN);
    assert.deepEqual([done.status, done.output.reason, done.at("ok", "no")], ["SUCCEEDED", "timeout", ["SKIPPED", "SUCCEEDED"]], done.why);
    const draft = await theDraft();
    assert.equal(draft.status, "CANCELLED");
    await assert.rejects(confirmDraft(db, draft.id, "editor"), /已处理/);
    assert.equal(await db.task.count(), 0);
  });

  it("等待期间失去权限，确认时被拒绝，什么也没写", async () => {
    const r = await run(flow(L3));
    const draft = await theDraft();
    await setPerms("editor", EDITOR.filter((p) => p !== "oa:announcement"));
    const out = await confirmDraft(db, draft.id, "editor", { strong: true });
    assert.equal(out.status, "FAILED");
    assert.deepEqual([(await later(r.id)).status, await db.announcement.count()], ["WAITING", 0]);
  });

  it("手动运行时 L1 直接执行、L2 仍要确认；试运行只模拟", async () => {
    assert.equal((await run(flow(L1), "MANUAL")).output.status, "executed");
    await db.aiActionDraft.deleteMany();
    assert.equal((await run(flow(L2), "MANUAL")).status, "WAITING");
    await db.aiActionDraft.deleteMany();
    const { workflowId } = await addFlow(flow(L3), { publish: false });
    const { id } = await startTrialRun(db, "editor", workflowId, { input: {}, baseRevision: 0, step: false });
    await runWorkflowTick(db, new Date());
    const t = await inspect(id);
    assert.deepEqual([t.status, t.output.simulated, await db.aiActionDraft.count(), await db.announcement.count()], ["SUCCEEDED", true, 0, 0], t.why);
  });

  it("Skill 封装的写动作一样走「未通过」出口", async () => {
    const r = await run(flow(raw("w", "skill", { skillId: ids.oaSkill, args: kv({ title: '"通知"' }) })));
    assert.equal(r.status, "WAITING", r.why);
    await cancelDraft(db, (await theDraft()).id, "editor");
    const done = await later(r.id);
    assert.deepEqual([done.status, done.at("ok", "no")], ["SUCCEEDED", ["SKIPPED", "SUCCEEDED"]], done.why);
  });

  it("提交人没有可用助手时也能发布", async () => {
    await db.aiAgent.update({ where: { id: "helper" }, data: { enabled: false } });
    try {
      await addFlow(flow(L1));
    } finally {
      await db.aiAgent.update({ where: { id: "helper" }, data: { enabled: true } });
    }
  });
});

describe("人工审批", () => {
  const instance = () => db.approvalInstance.findFirstOrThrow({ include: { tasks: true } });
  async function decide(what: "APPROVE" | "REJECT") {
    const inst = await instance();
    const { flush } = await withRealtimeBuffer(() => db.$transaction((tx) => actOnApproval(tx, { taskId: inst.tasks[0].id, userId: "boss", action: what, comment: "看过了" })));
    await flush();
  }

  it("以运行身份发起，通过后走通过的出口；不触发流程原本的记账", async () => {
    const r = await run(flow(approval()));
    assert.deepEqual([r.status, r.w?.waitKind], ["WAITING", "approval"], r.why);
    const inst = await instance();
    assert.deepEqual([inst.applicantId, inst.bizType, inst.bizId, JSON.parse(inst.formData)], ["editor", "workflow_node", r.w!.id, { reason: "差旅", amount: 120 }]);
    await decide("APPROVE");
    // 回调已唤醒，不用等到下一次轮询
    const done = await later(r.id, 0);
    assert.deepEqual([done.status, done.output.status, done.output.comment, done.at("ok", "no")], ["SUCCEEDED", "approved", "看过了", ["SUCCEEDED", "SKIPPED"]], done.why);
    assert.equal(await db.journalEntry.count(), 0);
  });

  it("驳回与撤回走未通过的出口；没接时以「未通过」结束", async () => {
    const r = await run(flow(approval()));
    await decide("REJECT");
    const done = await later(r.id, 0);
    assert.deepEqual([done.status, done.output.status, done.at("ok", "no")], ["SUCCEEDED", "rejected", ["SKIPPED", "SUCCEEDED"]], done.why);

    await db.approvalTask.deleteMany();
    await db.approvalInstance.deleteMany();
    const bare = await run(flow(approval(), false));
    const inst = await instance();
    await db.$transaction((tx) => withdrawApproval(tx, { instanceId: inst.id, userId: "editor" }));
    const ended = await later(bare.id, 0);
    assert.deepEqual([ended.status, ended.output.status], ["REJECTED", "withdrawn"], ended.why);
  });

  it("输出过期清空后，未通过的节点仍显示未通过，不变成成功", async () => {
    const r = await run(flow(approval()));
    await decide("REJECT");
    await later(r.id, 0);
    const statuses = async () => Object.fromEntries((await getWorkflowRun(db, "editor", r.id)).content!.nodes.map((n) => [n.nodeId, n.status]));
    const before = await statuses();
    assert.equal(before.w, "REJECTED");

    const expired = new Date(Date.now() + 31 * 86_400_000);
    const count = (await purgeExpiredPayloads(db, expired)).nodeRuns;
    assert.equal((await purgeExpiredPayloads(db, expired, { dryRun: false })).nodeRuns, count);
    const row = await db.workflowNodeRun.findUniqueOrThrow({ where: { id: r.w!.id } });
    assert.deepEqual([row.inputJson, row.outputJson], [null, '{"$rejected":true}'], "正文清空，只留标记");
    assert.deepEqual(await statuses(), before);
    assert.deepEqual([(await purgeExpiredPayloads(db, expired)).nodeRuns, (await purgeExpiredPayloads(db, expired, { dryRun: false })).nodeRuns], [0, 0], "不会反复清理同一条");
  });

  it("回调在事务内只唤醒等待的节点，不发网络请求", async () => {
    const r = await run(flow(approval()));
    const inst = await instance();
    const calls: string[] = [];
    const fetching = mock.method(globalThis, "fetch", async () => (calls.push("fetch"), new Response("{}")));
    const request = mock.method(http, "request", () => {
      throw new Error("不应发起请求");
    });
    try {
      for (const hook of ["onApproved", "onRejected", "onWithdrawn"] as const) {
        await db.workflowNodeRun.update({ where: { id: r.w!.id }, data: { resumeAt: new Date(Date.now() + 3_600_000) } });
        await db.$transaction((tx) => approvalHooks.workflow_node[hook]!(tx, inst, "boss"));
        const node = await db.workflowNodeRun.findUniqueOrThrow({ where: { id: r.w!.id } });
        assert.ok(node.resumeAt! <= new Date(), hook);
        assert.equal(node.status, "WAITING", "结果由执行器写，回调不改节点状态");
      }
      assert.deepEqual(calls, []);
    } finally {
      fetching.mock.restore();
      request.mock.restore();
    }
  });

  it("没有审批步骤的流程立即通过；试运行不发起审批", async () => {
    const free = approval({ flowKey: "free", args: [] });
    const r = await run(flow(free));
    assert.deepEqual([r.status, r.output.status], ["SUCCEEDED", "approved"], r.why);
    await db.approvalInstance.deleteMany();
    const { workflowId } = await addFlow(flow(approval()), { publish: false });
    const { id } = await startTrialRun(db, "editor", workflowId, { input: {}, baseRevision: 0, step: false });
    await runWorkflowTick(db, new Date());
    const t = await inspect(id);
    assert.deepEqual([t.status, t.output.simulated, await db.approvalInstance.count()], ["SUCCEEDED", true, 0], t.why);
  });

  it("送审时检查审批流程与表单：不存在、业务专用、缺必填、多余字段都拒绝", async () => {
    for (const [config, message] of [
      [{ flowKey: "nope" }, /审批流程/],
      [{ flowKey: "sys", args: [] }, /审批流程/],
      [{ flowKey: "workflow_publish", args: [] }, /审批流程/],
      [{ args: [] }, /事由/],
      [{ args: kv({ reason: '"x"', other: "1" }) }, /other/],
    ] as const) await assert.rejects(addFlow(flow(approval(config))), message, JSON.stringify(config));
  });

  it("运行时表单不合格：节点失败，不留审批单", async () => {
    const r = await run(flow(approval({ args: kv({ reason: '"x"', amount: '"很多"' }) })));
    assert.equal(r.status, "FAILED");
    assert.match(r.error!.message, /数字/);
    assert.equal(await db.approvalInstance.count(), 0);
  });
});

describe("MCP 返回的内容不能进 AI 的系统提示词", () => {
  const sys = (system: string, prompt = "写") => ({ ...ai("a", prompt), config: { ...ai("a", prompt).config, system } });
  const mcp = raw("m", "mcp", { serverId: "s", toolName: "t", args: [] });
  const HIT = "a|config.system|untrusted_system";
  const flowOf = (nodes: RawNode[], edges: string[]) => brief(def([start(), mcp, ...nodes, end()], ["start>m", ...edges]), { mode: "publish" });

  it("直接引用被拦截，草稿期就报；提示词里可以引用", () => {
    assert.deepEqual(flowOf([sys("{{ nodes.m.text }}")], ["m>a", "a>end"]), [HIT]);
    assert.deepEqual(brief(def([start(), mcp, sys('{{ nodes["m"].text }}'), end()], ["start>m", "m>a", "a>end"])), [HIT]);
    assert.deepEqual(flowOf([sys("固定设定", "总结 {{ nodes.m.text }}")], ["m>a", "a>end"]), []);
    assert.deepEqual(flowOf([sys("{{ nodes.start.topic }}")], ["m>a", "a>end"]), []);
  });

  it("经转换、AI、循环转手也拦；同一转换节点里没沾上的字段不拦", () => {
    const pass = raw("t", "transform", { fields: [{ key: "bad", type: { type: "any" }, value: "nodes.m.text" }, { key: "good", type: str, value: "nodes.start.topic" }] });
    assert.deepEqual(flowOf([pass, sys("{{ nodes.t.bad }}")], ["m>t", "t>a", "a>end"]), [HIT]);
    assert.deepEqual(flowOf([pass, sys("{{ nodes.t.good }}")], ["m>t", "t>a", "a>end"]), []);
    assert.deepEqual(flowOf([ai("b", "总结 {{ nodes.m.text }}"), sys("{{ nodes.b.text }}")], ["m>b", "b>a", "a>end"]), [HIT]);
    const inside = { ...sys("{{ loops.l.item }}"), parentId: "l" };
    assert.deepEqual(flowOf([each("l", "nodes.m.rows"), inside], ["m>l", "l>end"]), [HIT]);
    const indexed = { ...sys("第 {{ loops.l.index }} 轮"), parentId: "l" };
    assert.deepEqual(flowOf([each("l", "nodes.m.rows"), indexed], ["m>l", "l>end"]), []);
    assert.deepEqual(flowOf([each("l", "nodes.m.rows", "nodes.x.v"), set("x", "loops.l.item", { type: "any" }, "l"), sys("{{ json(nodes.l.results) }}")], ["m>l", "l>a", "a>end"]), [HIT]);
  });

  it("封装在 Skill 里的 MCP 与系统提示词，送审时同样拦截", async () => {
    const use = (id: string, skillId: string, title: string) => raw(id, "skill", { skillId, args: kv({ title }) });
    const real = raw("m", "mcp", { serverId: ids.mcp, toolName: "create_ticket", args: kv({ title: '"x"' }) });
    await assert.rejects(addFlow(def([start([]), use("m", ids.mcpSkill, '"x"'), sys("{{ nodes.m.text }}"), end()], ["start>m", "m>a", "a>end"])), /系统提示词/);
    await assert.rejects(addFlow(def([start([]), real, use("k", ids.systemSkill, "nodes.m.text"), end()], ["start>m", "m>k", "k>end"])), /系统提示词/);
    await addFlow(def([start([]), use("k", ids.systemSkill, '"客服"'), end()], ["start>k", "k>end"]));
  });
});

describe("阶段 B 放开", () => {
  const full = () =>
    def(
      [
        start([{ key: "title", type: str }]),
        raw("h", "http", { connectionId: ids.conn, method: "POST", url: "/tickets/new", headers: [], body: '{"title": {{ json(nodes.start.title) }}}' }),
        raw("m", "mcp", { serverId: ids.mcp, toolName: "create_ticket", args: kv({ title: "nodes.start.title" }) }),
        raw("k", "skill", { skillId: ids.httpSkill, args: kv({ title: "nodes.start.title" }) }),
        action("o", "pms_create_task", kv({ title: "nodes.start.title" })),
        raw("p", "approval", { flowKey: "expense", title: "确认 {{ nodes.start.title }}", args: kv({ reason: "nodes.start.title" }) }),
        ai("a", "总结 {{ nodes.m.text }}"),
        cond("c", 'nodes.a.text != ""'),
        end("nodes.a.text"),
      ],
      ["start>h", "h>m", "m>k", "k>o", "o>p", "p>a", "a>c", "c:yes>end", "c:else>end"],
    );

  it("全部节点都有适配器，默认就按阶段 B 校验", () => {
    assert.deepEqual(Object.keys(NODE_ADAPTERS).sort(), ["action", "ai", "approval", "condition", "delay", "end", "http", "js", "mcp", "skill", "sql", "start", "subflow", "transform"]);
    assert.deepEqual(validateDefinition(full(), { mode: "publish", actions: workflowActionCatalog() }).issues, []);
  });

  it("送审 → 审批通过 → 手动填参运行 → 人工审批通过 → 完成", async () => {
    const { workflowId } = await addFlow(full(), { publish: false });
    const v = await submitWorkflowVersion(db, "editor", workflowId, { baseRevision: 0 });
    const pending = await db.approvalInstance.findUniqueOrThrow({ where: { id: v.approvalId! }, include: { tasks: true } });
    const items = (JSON.parse(pending.formData) as { sideEffectItems: { kind: string }[] }).sideEffectItems;
    assert.deepEqual(items.map((i) => i.kind), ["http", "mcp", "skill", "action", "approval"]);
    for (let i = 0; i < 5; i++) {
      const task = await db.approvalTask.findFirst({ where: { instanceId: v.approvalId!, status: "PENDING", approverId: "boss" } });
      if (!task) break;
      await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: "boss", action: "APPROVE" }));
    }
    assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: workflowId } })).publishedVersionId, v.id);

    const { id } = await startPublishedRun(db, "editor", workflowId, { title: "漏水" });
    await runWorkflowTick(db, new Date());
    const waiting = await inspect(id);
    assert.equal(waiting.status, "WAITING", waiting.why);
    assert.deepEqual(seen.filter((s) => s.url.startsWith("/api") || s.url === "/mcp").map((s) => s.url), ["/api/tickets/new", "/mcp", "/api/tickets/skill"]);
    const inst = await db.approvalInstance.findFirstOrThrow({ where: { bizType: "workflow_node" }, include: { tasks: true } });
    await db.$transaction((tx) => actOnApproval(tx, { taskId: inst.tasks[0].id, userId: "boss", action: "APPROVE" }));
    const done = await later(id, 0);
    assert.equal(done.status, "SUCCEEDED", done.why);
    assert.equal(await db.task.count({ where: { title: "漏水" } }), 1);
  });
});

describe("手动运行已发布版本", () => {
  const FIELDS = def([start([{ key: "topic", type: str }]), end("nodes.start.topic")], ["start>end"]);

  it("运行者以本人身份运行已发布的内容，不受草稿改动影响；输入按开始节点检查", async () => {
    const { workflowId, versionId } = await addFlow(FIELDS);
    await db.workflow.update({ where: { id: workflowId }, data: { draftJson: JSON.stringify(def([start([]), end()], ["start>end"])) } });
    await assert.rejects(startPublishedRun(db, "runner", workflowId, {}), /topic/);
    const { id } = await startPublishedRun(db, "runner", workflowId, { topic: "周报" });
    const row = await db.workflowRun.findUniqueOrThrow({ where: { id } });
    assert.deepEqual([row.mode, row.triggerKind, row.versionId, row.runAsUserId, row.startedById], ["LIVE", "MANUAL", versionId, "runner", "runner"]);
    assert.deepEqual((await runWorkflowTick(db, new Date())).map((r) => r.status), ["SUCCEEDED"]);
    assert.equal(await db.auditLog.count({ where: { entityType: "workflow", entityId: workflowId, action: "manual_run" } }), 1);
  });

  it("没有权限、没发布、已停用、版本内容被改过都拒绝", async () => {
    const { workflowId, versionId } = await addFlow(FIELDS);
    const input = { topic: "x" };
    await db.workflowMember.update({ where: { workflowId_userId: { workflowId, userId: "runner" } }, data: { role: "VIEWER" } });
    await assert.rejects(startPublishedRun(db, "runner", workflowId, input), WorkflowAccessError);
    await db.workflow.update({ where: { id: workflowId }, data: { enabled: false } });
    await assert.rejects(startPublishedRun(db, "editor", workflowId, input), /停用/);
    await db.workflow.update({ where: { id: workflowId }, data: { enabled: true } });
    await db.workflowVersion.update({ where: { id: versionId! }, data: { contentHash: "x" } });
    await assert.rejects(startPublishedRun(db, "editor", workflowId, input), /不一致/);
    const draft = await addFlow(FIELDS, { publish: false });
    await assert.rejects(startPublishedRun(db, "editor", draft.workflowId, input), /发布/);
    assert.equal(await db.workflowRun.count(), 0);
  });
});

describe("触发器管理", () => {
  const FLOW = def([start([]), end()], ["start>end"]);
  const audits = async () => (await db.auditLog.findMany({ where: { entityType: "workflow" }, orderBy: { createdAt: "asc" } })).map((a) => a.action);

  it("增删改查与启停；重新启用写 enable 审计，熔断据此重置", async () => {
    const { workflowId } = await addFlow(FLOW);
    const now = new Date("2027-01-04T02:00:00Z");
    const { id } = await createWorkflowTrigger(db, "editor", workflowId, { kind: "SCHEDULE", config: { schedule: "DAILY", timeOfDay: "10:05" } }, now);
    const [item] = await listWorkflowTriggers(db, "runner", workflowId);
    assert.deepEqual([item.id, item.kind, item.enabled, item.nextRunAt?.toISOString()], [id, "SCHEDULE", true, "2027-01-04T02:05:00.000Z"]);

    await updateWorkflowTrigger(db, "editor", workflowId, id, { kind: "SCHEDULE", config: { schedule: "DAILY", timeOfDay: "11:00" } }, now);
    assert.equal((await listWorkflowTriggers(db, "editor", workflowId))[0].nextRunAt?.toISOString(), "2027-01-04T03:00:00.000Z");
    await updateWorkflowTrigger(db, "editor", workflowId, id, { kind: "EVENT", config: { event: "task.created" } }, now);
    const [event] = await listWorkflowTriggers(db, "editor", workflowId);
    assert.deepEqual([event.kind, event.nextRunAt, event.config], ["EVENT", null, { event: "task.created" }]);

    await setWorkflowTriggerEnabled(db, "editor", workflowId, id, false, now);
    // 停用着改配置仍是停用
    await updateWorkflowTrigger(db, "editor", workflowId, id, { kind: "SCHEDULE", config: { schedule: "INTERVAL", intervalMinutes: 5 } }, now);
    const [off] = await listWorkflowTriggers(db, "editor", workflowId);
    assert.deepEqual([off.enabled, off.nextRunAt], [false, null]);
    await runTriggerTick(db, new Date(now.getTime() + 3_600_000));
    assert.equal(await db.workflowRun.count(), 0);
    await setWorkflowTriggerEnabled(db, "editor", workflowId, id, true, now);
    assert.equal((await listWorkflowTriggers(db, "editor", workflowId))[0].nextRunAt?.toISOString(), "2027-01-04T02:05:00.000Z");

    await deleteWorkflowTrigger(db, "editor", workflowId, id);
    assert.deepEqual(await listWorkflowTriggers(db, "editor", workflowId), []);
    assert.deepEqual(await audits(), ["trigger_created", "trigger_updated", "trigger_updated", "disable", "trigger_updated", "enable", "trigger_deleted"]);
  });

  it("只有能发布的人能改；别的流程的触发器改不到；配置不合法时拒绝", async () => {
    const a = await addFlow(FLOW);
    const b = await addFlow(FLOW);
    const { id } = await createWorkflowTrigger(db, "editor", a.workflowId, { kind: "EVENT", config: { event: "task.created" } });
    const next = { kind: "EVENT", config: { event: "task.status_changed" } } as const;
    await assert.rejects(updateWorkflowTrigger(db, "runner", a.workflowId, id, next), WorkflowAccessError);
    await assert.rejects(deleteWorkflowTrigger(db, "runner", a.workflowId, id), WorkflowAccessError);
    await assert.rejects(updateWorkflowTrigger(db, "editor", b.workflowId, id, next), /不存在/);
    await assert.rejects(deleteWorkflowTrigger(db, "editor", b.workflowId, id), /不存在/);
    await assert.rejects(updateWorkflowTrigger(db, "editor", a.workflowId, id, { kind: "SCHEDULE", config: { schedule: "INTERVAL", intervalMinutes: 1 } }), /5 分钟/);
    await assert.rejects(listWorkflowTriggers(db, "nobody", a.workflowId), WorkflowAccessError);
    assert.deepEqual((await listWorkflowTriggers(db, "editor", a.workflowId))[0].config, { event: "task.created" });
  });
});

describe("编辑器可选项", () => {
  it("只列启用的连接、工具、Skill 与可发起的审批流程，不带凭据；动作标出等级", async () => {
    const o = await loadEditorOptions(db, "editor");
    assert.deepEqual(o.connections.map((c) => [c.name, c.methods]), [["工单系统", ["GET", "POST"]]]);
    assert.deepEqual(o.tools.map((t) => [t.serverId, t.name, t.params]), [[ids.mcp, "create_ticket", [{ name: "title", required: true }]]]);
    assert.deepEqual(o.skills.map((s) => s.name).sort(), ["公告", "建单", "登记", "角色"].sort());
    assert.deepEqual(o.approvalFlows.map((f) => f.key).sort(), ["expense", "free"]);
    const of = (key: string) => o.actions.find((a) => a.key === key)!;
    assert.deepEqual([of("pms_create_task").effect, of("pms_create_task").risks, of("oa_publish_announcement").risks, of("pms_list_tasks").effect, of("pms_list_tasks").risks], ["write", ["L1", "L2"], ["L3"], "read", []]);
    assert.ok(!/secret|Encrypted|inputSchema/i.test(JSON.stringify({ c: o.connections, t: o.tools })));
    await assert.rejects(loadEditorOptions(db, "nobody"), WorkflowAccessError);
  });
});
