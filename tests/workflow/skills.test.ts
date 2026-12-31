// PRJ001-31 B5：声明式 Skill 的登记、修订锁定、运行与网关判级。用本地假服务走真实的模型、HTTP 与 MCP 请求
import "./setup-db";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { cancelDraft, confirmDraft } from "@/lib/ai/drafts";
import { db } from "@/lib/db";
import { createWorkflowConnection } from "@/lib/workflow/connect/connections";
import { createWorkflowMcpServer, setWorkflowMcpTool, testWorkflowMcpServer } from "@/lib/workflow/connect/mcp-servers";
import { createWorkflowSkill, deleteWorkflowSkill, getWorkflowSkillHistory, listWorkflowSkills, resolveSkillRevision, setWorkflowSkillEnabled, updateWorkflowSkill, workflowSkillOptions } from "@/lib/workflow/connect/skills";
import type { SkillContent, SkillParam, WorkflowSkillInput } from "@/lib/workflow/connect/skills-shared";
import type { WorkflowDependency } from "@/lib/workflow/publish-shared";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { def, end, raw, start } from "./core/helpers";

const SECRET = "tok-PLAINTEXT-abcdefWXYZ";
const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "ai:use", "pms:view", "oa:view", "oa:announcement"];

// ───────────── 假服务：/v1/chat/completions、/api/*、/mcp ─────────────

type Seen = { method: string; url: string; body: string; auth?: string };
let seen: Seen[] = [];
let reply = "";
let baseUrl = "";
const hits = (path: string) => seen.filter((s) => s.url.startsWith(path));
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
    const rpc = JSON.parse(body) as { id?: number; method: string; params?: { arguments?: unknown } };
    if (rpc.id === undefined) return send(202);
    if (rpc.method === "tools/call") seen.push({ method: "POST", url: "/mcp", body: JSON.stringify(rpc.params) });
    const result =
      rpc.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
        : rpc.method === "tools/list"
          ? { tools: [TOOL] }
          : { content: [{ type: "text", text: "已创建" }] };
    return send(200, { jsonrpc: "2.0", id: rpc.id, result });
  }
  seen.push({ method: req.method!, url, body, auth: req.headers.authorization });
  if (url.includes("chat/completions")) return send(200, { choices: [{ message: { content: reply }, finish_reason: "stop" }] });
  send(200, { ok: true });
});

const ids: Record<string, string> = {};

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.REALTIME_INTERNAL_URL = baseUrl;
  await addUser("manager", ["workflow:manage", "ai:use"]);
  await addUser("editor", EDITOR);
  for (const key of ["workflow", "pms", "oa", "ai"]) await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  await db.aiProvider.create({ data: { id: "p1", name: "假服务", kind: "OPENAI_COMPATIBLE", baseUrl: `${baseUrl}/v1`, models: '["m1"]', defaultModel: "m1", allowPrivateNetwork: true, scope: "SYSTEM" } });
  await db.user.create({ data: { id: "bot", email: "bot@x.test", name: "助手", passwordHash: "h", isBot: true, roleId: "role-editor" } });
  await db.aiAgent.create({ data: { id: "helper", botUserId: "bot", providerId: "p1", createdById: "manager", visibility: "ALL" } });
  ids.project = (await db.project.create({ data: { code: "SK", name: "技能项目", ownerId: "editor", status: "ACTIVE", members: { create: [{ userId: "editor", role: "owner" }] } } })).id;
  ids.conn = (await createWorkflowConnection(db, "manager", { name: "工单系统", baseUrl: `${baseUrl}/api`, authKind: "BEARER", authName: "", secret: SECRET, allowPrivateNetwork: true, allowedMethods: ["GET", "POST"], allowedPathPrefixes: ["/tickets"] })).id;
  ids.mcp = (await createWorkflowMcpServer(db, "manager", { name: "工单 MCP", url: `${baseUrl}/mcp`, authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: true })).id;
  await testWorkflowMcpServer(db, "manager", ids.mcp);
  await enableTool();
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  seen = [];
  reply = "摘要";
  await db.workflow.deleteMany();
  await db.workflowSkill.deleteMany();
  await db.aiActionDraft.deleteMany();
  await db.task.deleteMany();
  await db.announcement.deleteMany();
  await db.auditLog.deleteMany();
});

const tool = () => db.workflowMcpTool.findUniqueOrThrow({ where: { serverId_name: { serverId: ids.mcp, name: "create_ticket" } } });
async function enableTool() {
  const t = await tool();
  await setWorkflowMcpTool(db, "manager", t.id, { enabled: true, effect: "WRITE", schemaHash: t.schemaHash });
}

// ───────────── 数据 ─────────────

const TITLE: SkillParam[] = [{ key: "title", label: "标题", type: { type: "string" }, required: true }];
const input = (content: Omit<SkillContent, "params" | "outputs"> & { params?: SkillParam[]; outputs?: unknown }, name = "示例") =>
  ({ name, description: "", params: TITLE, outputs: [], ...content }) as unknown as WorkflowSkillInput;
const prompt = (text = "总结：{{ inputs.title }}") => input({ kind: "prompt", config: { agentId: "helper", prompt: text } });
const httpSkill = (method = "POST", body = '{"title": {{ json(inputs.title) }}}') => input({ kind: "http", config: { connectionId: ids.conn, method, url: "/tickets/{{ inputs.title }}", headers: [], body } as never });
const mcpSkill = () => input({ kind: "mcp", config: { serverId: ids.mcp, toolName: "create_ticket", args: [{ key: "title", value: "inputs.title" }] } });
const oa = (actionKey: string, args: Record<string, string> = { title: "inputs.title" }) => input({ kind: "oa_action", config: { actionKey, args: Object.entries(args).map(([key, value]) => ({ key, value })) } });

const create = async (i: WorkflowSkillInput) => (await createWorkflowSkill(db, "manager", i)).id;
const definitionOf = (skillId: string, args: Record<string, string> = { title: '"漏水"' }) => def([start([]), raw("k", "skill", { skillId, args: Object.entries(args).map(([key, value]) => ({ key, value })) }), end()], ["start>k", "k>end"]);

const addFlow = (skillId: string) => db.workflow.create({ data: { name: "流程", ownerId: "editor", enabled: true, draftJson: JSON.stringify(definitionOf(skillId)) } });
const preview = (workflowId: string, target: { baseRevision: number } | { versionId: string } = { baseRevision: 0 }) => previewWorkflowPublish(db, "editor", workflowId, target, { stage: "B" });
/** 按送审时固定的依赖生成通过审批的版本 */
async function publish(workflowId: string, target?: Parameters<typeof preview>[1]) {
  const p = await preview(workflowId, target);
  const { draftJson } = await db.workflow.findUniqueOrThrow({ where: { id: workflowId } });
  const v = await db.workflowVersion.create({ data: { workflowId, version: p.nextVersion, status: "APPROVED", definitionJson: draftJson, contentHash: "h", dependenciesJson: JSON.stringify(p.dependencies), runAsUserId: "editor", submittedById: "editor" } });
  await db.workflow.update({ where: { id: workflowId }, data: { publishedVersionId: v.id } });
  return { ...p, id: v.id };
}
async function published(skill: WorkflowSkillInput) {
  const skillId = await create(skill);
  const wf = await addFlow(skillId);
  return { skillId, workflowId: wf.id, ...(await publish(wf.id)), versionId: (await db.workflow.findUniqueOrThrow({ where: { id: wf.id } })).publishedVersionId! };
}
const skillDep = (deps: readonly WorkflowDependency[]) => deps.find((d) => d.kind === "skill")!;

async function result(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const k = row.nodeRuns.find((n) => n.nodeId === "k");
  return { id, status: row.status, node: k, output: JSON.parse(k?.outputJson ?? "null"), error: parseNodeError(k?.error ?? null) };
}
async function run(workflowId: string, versionId: string | null, { mode = "LIVE", triggerKind = "SCHEDULE", definition }: { mode?: "LIVE" | "TRIAL"; triggerKind?: string; definition?: unknown } = {}) {
  const { draftJson } = await db.workflow.findUniqueOrThrow({ where: { id: workflowId } });
  const { id } = await createWorkflowRun(db, { workflowId, versionId, definitionJson: definition ? JSON.stringify(definition) : draftJson, mode, triggerKind, runAsUserId: "editor", startedById: triggerKind === "MANUAL" ? "editor" : null, input: {} });
  await runWorkflowTick(db, new Date());
  return result(id);
}
const trial = (workflowId: string) => run(workflowId, null, { mode: "TRIAL", triggerKind: "MANUAL" });
const later = async (id: string, minutes = 5) => {
  await runWorkflowTick(db, new Date(Date.now() + minutes * 60_000));
  return result(id);
};

// ───────────── 用例 ─────────────

describe("四类 Skill 各跑通一次", () => {
  it("提示词：渲染参数后调用助手，可以声明输出字段", async () => {
    const { workflowId, versionId, sideEffects } = await published(prompt());
    const r = await run(workflowId, versionId);
    assert.equal(r.status, "SUCCEEDED", r.node?.error ?? "");
    assert.equal(r.output.text, "摘要");
    assert.match(hits("/v1")[0].body, /总结：漏水/);
    assert.deepEqual(sideEffects, []);

    reply = '{"level":"高"}';
    const f = await published({ ...prompt(), outputs: [{ key: "level", label: "等级", type: { type: "string" } }] } as WorkflowSkillInput);
    assert.equal((await run(f.workflowId, f.versionId)).output.level, "高");
  });

  it("HTTP：走登记的连接与凭据，变量按段编码；凭据不进节点记录", async () => {
    const { workflowId, versionId, sideEffects } = await published(httpSkill());
    const r = await run(workflowId, versionId);
    assert.equal(r.status, "SUCCEEDED", r.node?.error ?? "");
    const [call] = hits("/api");
    assert.deepEqual([call.method, call.url, call.body, call.auth], ["POST", `/api/tickets/${encodeURIComponent("漏水")}`, '{"title": "漏水"}', `Bearer ${SECRET}`]);
    assert.equal(sideEffects[0].kind, "skill");
    assert.match(sideEffects[0].target, /示例 · r1.*POST 工单系统/);
    assert.ok(!JSON.stringify([r, await db.auditLog.findMany(), await listWorkflowSkills(db, "manager"), sideEffects]).includes("PLAINTEXT"));
  });

  it("MCP：调用已启用的工具", async () => {
    const { workflowId, versionId } = await published(mcpSkill());
    const r = await run(workflowId, versionId);
    assert.equal(r.status, "SUCCEEDED", r.node?.error ?? "");
    assert.equal(r.output.text, "已创建");
    assert.deepEqual(JSON.parse(hits("/mcp")[0].body).arguments, { title: "漏水" });
  });

  it("OA 动作：只读动作直接返回数据", async () => {
    const { workflowId, versionId, sideEffects } = await published(oa("pms_list_tasks", { keyword: "inputs.title" }));
    const r = await run(workflowId, versionId);
    assert.equal(r.status, "SUCCEEDED", r.node?.error ?? "");
    assert.deepEqual(sideEffects, []);
  });
});

describe("OA 动作类 Skill 由网关判级", () => {
  const task = { title: "inputs.title" };
  const drafts = () => db.aiActionDraft.findMany();

  it("L1 无人值守自动执行；试运行只模拟", async () => {
    const { workflowId, versionId, sideEffects } = await published(oa("pms_create_task", task));
    assert.deepEqual(sideEffects[0].risks, ["L1", "L2"]);
    assert.match(sideEffects[0].handling, /待拍板/);
    const t = await trial(workflowId);
    assert.deepEqual([t.status, t.output.simulated, await db.task.count(), (await drafts()).length], ["SUCCEEDED", true, 0, 0]);
    const r = await run(workflowId, versionId);
    assert.deepEqual([r.status, r.output.status, await db.task.count()], ["SUCCEEDED", "executed", 1], r.node?.error ?? "");
  });

  it("L2 进入待拍板：确认前不写库、运行等待，本人确认后继续", async () => {
    const { workflowId, versionId } = await published(oa("pms_create_task", { ...task, project: '"技能项目"' }));
    const r = await run(workflowId, versionId);
    assert.equal(r.status, "WAITING", r.node?.error ?? "");
    const [draft] = await drafts();
    assert.deepEqual([draft.status, draft.riskLevel, draft.executionMode, draft.source, await db.task.count()], ["PENDING", "L2", "confirm", "workflow", 0]);
    assert.equal((await later(r.id)).status, "WAITING", "没拍板就一直等");

    await confirmDraft(db, draft.id, "editor");
    const done = await later(r.id, 10);
    assert.deepEqual([done.status, done.output?.status, await db.task.count(), (await drafts()).length], ["SUCCEEDED", "executed", 1, 1], done.node?.error ?? "");
  });

  it("L3 只生成强确认卡；取消后「未通过」，不执行", async () => {
    const { workflowId, versionId, sideEffects } = await published(oa("oa_publish_announcement", { title: "inputs.title", content: "inputs.title" }));
    assert.deepEqual(sideEffects[0].risks, ["L3"]);
    assert.match(sideEffects[0].handling, /待拍板/);
    const r = await run(workflowId, versionId);
    const [draft] = await drafts();
    assert.deepEqual([r.status, draft?.riskLevel, draft?.executionMode, await db.announcement.count()], ["WAITING", "L3", "strong", 0], r.node?.error ?? "");
    await cancelDraft(db, draft.id, "editor");
    const done = await later(r.id);
    assert.deepEqual([done.status, await db.announcement.count()], ["REJECTED", 0]);
  });
});

describe("修订锁定", () => {
  it("修改后修订号加 1；已发布版本仍用旧修订，重新发布才升级，回滚沿用旧修订", async () => {
    const { skillId, workflowId, versionId, dependencies } = await published(prompt("旧版：{{ inputs.title }}"));
    assert.deepEqual([skillDep(dependencies)], [{ kind: "skill", id: skillId, name: "示例", revision: 1, effect: "read" }]);
    assert.ok(dependencies.some((d) => d.kind === "agent" && d.id === "helper"), "封装的能力也要固定");

    await updateWorkflowSkill(db, "manager", skillId, prompt("新版：{{ inputs.title }}"), 1);
    const [view] = await listWorkflowSkills(db, "manager");
    assert.deepEqual([view.revision, view.usedBy, view.outdated], [2, 1, 1]);
    await run(workflowId, versionId);
    assert.match(hits("/v1")[0].body, /旧版：漏水/);

    const next = await publish(workflowId);
    assert.equal((skillDep(next.dependencies) as { revision: number }).revision, 2);
    assert.equal((await listWorkflowSkills(db, "manager"))[0].outdated, 0);
    seen = [];
    await run(workflowId, next.id);
    assert.match(hits("/v1")[0].body, /新版：漏水/);

    const back = await preview(workflowId, { versionId });
    assert.equal((skillDep(back.dependencies) as { revision: number }).revision, 1);
    const history = await getWorkflowSkillHistory(db, "manager", skillId);
    assert.deepEqual([history.latest, history.revisions.map((r) => r.revision), history.usage, history.hiddenUsage], [2, [2, 1], [], 1], "不是成员，只看得到数量");
    await db.workflowMember.create({ data: { workflowId, userId: "manager", role: "VIEWER" } });
    await db.role.update({ where: { id: "role-manager" }, data: { permissions: JSON.stringify(["workflow:manage", "workflow:view", "ai:use"]) } });
    assert.deepEqual((await getWorkflowSkillHistory(db, "manager", skillId)).usage.map((u) => u.revision), [2]);
  });

  it("别人先改过时拒绝保存；类型不能改", async () => {
    const id = await create(prompt());
    await updateWorkflowSkill(db, "manager", id, prompt("二"), 1);
    await assert.rejects(updateWorkflowSkill(db, "manager", id, prompt("三"), 1), /已被其他人修改/);
    await assert.rejects(updateWorkflowSkill(db, "manager", id, httpSkill(), 2), /类型/);
    assert.equal(await db.workflowSkillRevision.count({ where: { skillId: id } }), 2);
    assert.ok("problem" in (await resolveSkillRevision(db, id, 9)));
  });

  it("送审固定数据库里的修订号与 MCP schemaHash；没登记、已停用或参数不符的拒绝", async () => {
    const { schemaHash } = await tool();
    const a = await published(mcpSkill());
    assert.deepEqual(a.dependencies.find((d) => d.kind === "mcp"), { kind: "mcp", serverId: ids.mcp, serverName: "工单 MCP", toolName: "create_ticket", schemaHash, effect: "write" });
    assert.deepEqual([skillDep(a.dependencies).kind, (skillDep(a.dependencies) as { revision: number }).revision], ["skill", 1]);

    const direct = def([start([]), raw("k", "mcp", { serverId: ids.mcp, toolName: "create_ticket", args: [{ key: "title", value: '"x"' }] }), end()], ["start>k", "k>end"]);
    const wf = await db.workflow.create({ data: { name: "直连", ownerId: "editor", draftJson: JSON.stringify(direct) } });
    assert.equal(((await preview(wf.id)).dependencies[0] as { schemaHash: string }).schemaHash, schemaHash);

    await db.workflowMcpTool.updateMany({ data: { schemaHash: "changed" } });
    try {
      assert.equal(((await preview(a.workflowId)).dependencies.find((d) => d.kind === "mcp") as { schemaHash: string }).schemaHash, "changed");
      const r = await run(a.workflowId, a.versionId);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!.message, /定义在发布后有变化/);
      assert.equal(hits("/mcp").length, 0);
    } finally {
      await db.workflowMcpTool.updateMany({ data: { schemaHash } });
    }

    const flow = async (definition: unknown) => (await db.workflow.create({ data: { name: "x", ownerId: "editor", draftJson: JSON.stringify(definition) } })).id;
    await assert.rejects(preview(await flow(definitionOf("nope"))), /没有登记/);
    await assert.rejects(preview(await flow(definitionOf(a.skillId, {}))), /缺少参数/);
    await assert.rejects(preview(await flow(definitionOf(a.skillId, { title: '"x"', other: "1" }))), /没有参数/);
    await setWorkflowSkillEnabled(db, "manager", a.skillId, false);
    await assert.rejects(preview(a.workflowId), /已停用/);
  });
});

describe("管理", () => {
  it("被草稿或任一版本引用时不能删除，只能停用；停用后运行失败", async () => {
    const id = await create(prompt());
    const wf = await addFlow(id);
    await assert.rejects(deleteWorkflowSkill(db, "manager", id), /停用/);
    const v = await publish(wf.id);
    await db.workflow.update({ where: { id: wf.id }, data: { draftJson: "{}" } });
    await assert.rejects(deleteWorkflowSkill(db, "manager", id), /停用/, "只剩旧版本引用也不能删");
    await setWorkflowSkillEnabled(db, "manager", id, false);
    const r = await run(wf.id, v.id, { definition: definitionOf(id) });
    assert.deepEqual([r.status, hits("/v1/chat").length], ["FAILED", 0], "没有请求模型；失败通知的实时事件也发到这个假服务");
    assert.match(r.error!.message, /已停用/);

    const free = await create(prompt());
    await deleteWorkflowSkill(db, "manager", free);
    assert.equal(await db.workflowSkillRevision.count({ where: { skillId: free } }), 0);
    assert.deepEqual([...new Set((await db.auditLog.findMany({ where: { entityType: "workflow_skill" } })).map((a) => a.action))].sort(), ["create", "delete", "disable"]);
  });

  it("没有 workflow:manage 的人不能查看或修改", async () => {
    const id = await create(prompt());
    const denied = [
      () => listWorkflowSkills(db, "editor"),
      () => getWorkflowSkillHistory(db, "editor", id),
      () => workflowSkillOptions(db, "editor"),
      () => createWorkflowSkill(db, "editor", prompt()),
      () => updateWorkflowSkill(db, "editor", id, prompt(), 1),
      () => setWorkflowSkillEnabled(db, "editor", id, false),
      () => deleteWorkflowSkill(db, "editor", id),
    ];
    for (const call of denied) await assert.rejects(call, (e) => e instanceof WorkflowAccessError && e.code === "forbidden");
  });

  it("出现脚本字段一律拒绝，在哪一层都一样", async () => {
    for (const key of ["script", "code", "command", "exec", "Script"]) {
      const bad: unknown[] = [
        { ...prompt(), [key]: "rm -rf /" },
        { ...prompt(), config: { ...prompt().config, [key]: "1" } },
        { ...httpSkill(), config: { ...httpSkill().config, headers: [{ key: "X-A", value: "1", [key]: "1" }] } },
        { ...prompt(), params: [...TITLE, { key, type: { type: "string" }, required: false }] },
        { ...prompt(), outputs: [{ key, type: { type: "string" } }] },
      ];
      for (const b of bad) await assert.rejects(createWorkflowSkill(db, "manager", b as WorkflowSkillInput), /脚本/, JSON.stringify(b));
    }
    for (const kind of ["script", "zip"]) await assert.rejects(createWorkflowSkill(db, "manager", { ...prompt(), kind } as never), /类型/);
    await assert.rejects(createWorkflowSkill(db, "manager", { ...prompt(), config: { ...prompt().config, extra: 1 } } as never), /无法识别/);
    assert.equal(await db.workflowSkill.count(), 0);
  });

  it("保存时检查引用、绑定与凭据", async () => {
    const cases: [WorkflowSkillInput, RegExp][] = [
      [prompt("{{ inputs.missing }}"), /missing/],
      [prompt("{{ inputs.title"), /}}/],
      [input({ kind: "prompt", config: { agentId: "nope", prompt: "x" } }), /助手/],
      [httpSkill("DELETE", ""), /不允许 DELETE/],
      [input({ kind: "http", config: { connectionId: ids.conn, method: "GET", url: "/tickets", headers: [{ key: "Authorization", value: "Bearer x" }], body: "" } }), /凭据/],
      [input({ kind: "mcp", config: { serverId: ids.mcp, toolName: "nope", args: [] } }), /没有登记/],
      [input({ kind: "mcp", config: { serverId: ids.mcp, toolName: "create_ticket", args: [] } }), /缺少参数/],
      [oa("no_such_action"), /不存在/],
      [oa("pms_create_task", { nope: "inputs.title" }), /没有参数/],
    ];
    for (const [bad, message] of cases) await assert.rejects(create(bad), message, JSON.stringify(bad.config));
  });

  it("试运行：有副作用的 HTTP 与 MCP 只模拟，只读的真实执行，用最新修订", async () => {
    for (const s of [httpSkill(), mcpSkill()]) {
      const r = await trial((await addFlow(await create(s))).id);
      assert.deepEqual([r.status, r.output?.simulated, seen.length], ["SUCCEEDED", true, 0], r.node?.error ?? "");
    }
    const r = await trial((await addFlow(await create(httpSkill("GET", "")))).id);
    assert.deepEqual([r.status, hits("/api").length], ["SUCCEEDED", 1], r.node?.error ?? "");
  });
});
