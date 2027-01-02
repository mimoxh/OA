// 工单 201：AI 节点直选模型服务，或复用内置助手。假的模型服务走真实请求，断言实际请求体
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { Inspector } from "@/components/workflow/canvas/inspector";
import { encryptApiKey } from "@/lib/ai/secret";
import { db } from "@/lib/db";
import { currentModeOnly, switchAiMode, type AiConfig } from "@/lib/workflow/core/ai-mode";
import { parseDefinition } from "@/lib/workflow/core/schema";
import { validateDefinition } from "@/lib/workflow/core/validate";
import type { ProviderOption } from "@/lib/workflow/definitions-shared";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { WorkflowDefinitionError, saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import { loadEditorOptions } from "@/lib/workflow/server/editor-options";
import { editWorkflowDraft } from "@/lib/workflow/server/generate";
import { createWorkflowRun, type NodeExecution } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { previewWorkflowPublish, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { getWorkflowRunNode, startTrialRun } from "@/lib/workflow/server/runs";
import { patchWorkflowDraft } from "@/lib/workflow/server/tools";
import { ai, def, end, raw, start } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const WF = "wf";
const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const AGENT_SYSTEM = "助手自己的系统提示词";
const KEY = "sk-very-secret-key-123456";
const CLAUDE = "claude-opus-5-6";

type Body = { model?: string; messages?: { role: string; content: unknown }[]; temperature?: number; max_tokens?: number };
let server: Server;
let baseUrl = "";
let calls: Body[] = [];
let failWith: string | null = null;
let reply = "好的";

const provider = (id: string, extra: Record<string, unknown> = {}) =>
  db.aiProvider.create({ data: { id, name: `服务${id}`, kind: "OPENAI_COMPATIBLE", baseUrl, apiKeyEncrypted: encryptApiKey(KEY), models: JSON.stringify(["m1", "m2", CLAUDE, "embed"]), defaultModel: "m1", allowPrivateNetwork: true, scope: "SYSTEM", ...extra } });

before(async () => {
  server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    calls.push(JSON.parse(text) as Body);
    res.writeHead(failWith === null ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(failWith === null ? { choices: [{ message: { content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } } : { error: { message: failWith } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await db.department.create({ data: { id: "dept", name: "研发" } });
  // other 没有 ai:use；aiadmin 只有系统级服务的管理权限
  for (const [id, perms] of [["owner", [...PERMS, "ai:use"]], ["other", PERMS], ["aiadmin", [...PERMS, "settings:ai"]], ["root", ["admin"]], ["aiuser", [...PERMS, "ai:use"]], ["boss", ["oa:view"]]] as const) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}`, departmentId: "dept" } });
  }
  await db.department.update({ where: { id: "dept" }, data: { managerId: "boss" } });
  await provider("sys");
  await db.aiModelCapability.create({ data: { providerId: "sys", model: "embed", capability: "EMBEDDING" } });
  await provider("mine", { scope: "PERSONAL", createdById: "owner" });
  await provider("theirs", { scope: "PERSONAL", createdById: "other", name: "别人的私有服务" });
  await provider("off", { enabled: false });
  await provider("hermes", { kind: "HERMES" });
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  calls = [];
  failWith = null;
  reply = "好的";
  await db.workflow.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.workflow.create({ data: { id: WF, name: "周报", ownerId: "owner", enabled: true, draftJson: JSON.stringify(def([start([]), end()], ["start>end"])), draftRevision: 1, members: { create: [{ userId: "other", role: "EDITOR" }, { userId: "aiuser", role: "EDITOR" }, { userId: "aiadmin", role: "EDITOR" }, { userId: "root", role: "EDITOR" }] } } });
});

const DIRECT = { mode: "direct", providerId: "sys", prompt: "写一段话", output: { mode: "text" } };
const direct = (extra: Record<string, unknown> = {}) => ({ ...DIRECT, ...extra });
const flow = (config: Record<string, unknown>) => def([start([]), raw("ai", "ai", config), end()], ["start>ai", "ai>end"]);

async function run(config: Record<string, unknown>, userId = "owner") {
  const { id } = await createWorkflowRun(db, { workflowId: WF, versionId: null, definitionJson: JSON.stringify(flow(config)), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: userId, startedById: userId, input: {} });
  await runWorkflowTick(db, NOW);
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const node = row.nodeRuns.find((n) => n.nodeId === "ai")!;
  return { status: row.status, error: parseNodeError(node.error), detail: await getWorkflowRunNode(db, userId, id, node.id, NOW) };
}
/** 直接调用适配器，不经执行器 */
function execute(config: Record<string, unknown>) {
  const parsed = parseDefinition(flow(config));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const node = parsed.definition.nodes[1] as Extract<(typeof parsed.definition.nodes)[number], { type: "ai" }>;
  const x = {
    client: db,
    node,
    input: NODE_ADAPTERS.ai!.resolveInput(node, { nodes: {}, loops: {} }),
    identity: { userId: "owner", name: "owner", permissions: PERMS, dataScopes: {}, superAdmin: false },
    run: { id: "r", workflowId: WF, workflowName: "", versionId: null, mode: "LIVE", triggerKind: "MANUAL" },
    nodeRunId: "n",
    iterationKey: "",
    signal: new AbortController().signal,
    now: () => NOW,
    countAiCall: async () => {},
  } as unknown as NodeExecution<typeof node>;
  return NODE_ADAPTERS.ai!.execute(x);
}
const revision = async () => (await db.workflow.findUniqueOrThrow({ where: { id: WF } })).draftRevision;
const save = async (config: Record<string, unknown>, userId = "owner") => saveWorkflowDraft(db, userId, WF, { definition: flow(config), baseRevision: await revision() });
/** 绕过保存时的检查，直接写进草稿 */
const putDraft = (config: Record<string, unknown>) => db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(flow(config)) } });
const issue = (e: unknown) => {
  assert.ok(e instanceof WorkflowDefinitionError, String(e));
  return e.issues.map((i) => [i.nodeId, i.field]);
};
const caught = (p: Promise<unknown>) => p.then(() => assert.fail("应当拒绝"), (e: unknown) => e);

describe("直选模型服务", () => {
  it("没有任何助手也能执行，请求体里只有节点自己的内容", async () => {
    assert.equal(await db.aiAgent.count(), 0);
    await execute(direct({ system: "你是编辑", modelId: "m2", temperature: 0.5, maxTokens: 1000 }));
    assert.deepEqual(calls.map(({ model, messages, temperature, max_tokens }) => ({ model, messages, temperature, max_tokens })), [
      { model: "m2", messages: [{ role: "system", content: "你是编辑" }, { role: "user", content: "写一段话" }], temperature: 0.5, max_tokens: 1000 },
    ]);
  });

  it("经执行器运行：不填角色设定就没有 system，模型取服务默认，用量记在这个服务上", async () => {
    const r = await run(direct());
    assert.deepEqual([r.status, r.error], ["SUCCEEDED", null]);
    assert.deepEqual([calls[0].model, calls[0].messages, calls[0].temperature], ["m1", [{ role: "user", content: "写一段话" }], undefined]);
    assert.deepEqual(r.detail.output, { text: "好的" });
    assert.deepEqual(r.detail.ai, { provider: "服务sys", model: "m1", calls: 1, usage: { inputTokens: 3, outputTokens: 2 } });
    assert.equal((await db.workflowAiUsage.findFirstOrThrow({ orderBy: { createdAt: "desc" } })).providerId, "sys");
  });

  it("没用上的助手配置不影响运行", async () => {
    assert.equal((await run(direct({ agentId: "gone", otherModelId: "x" }))).status, "SUCCEEDED");
  });

  it("本人的个人服务可用；不在列表里的模型、对话以外的模型、超出上限的输出都拒绝", async () => {
    assert.equal((await run(direct({ providerId: "mine" }))).status, "SUCCEEDED");
    calls = [];
    for (const modelId of ["nope", "embed"]) assert.match((await run(direct({ modelId }))).error!.message, /不在模型服务/);
    assert.match((await run(direct({ modelId: CLAUDE, maxTokens: 200_000 }))).error!.message, /输出上限 200000 超过/);
    assert.equal(calls.length, 0);
  });

  it("没选服务：草稿可以保存，运行前要补上", async () => {
    await save(direct({ providerId: undefined }));
    const issues = validateDefinition(flow(direct({ providerId: undefined })), { mode: "publish" }).issues;
    assert.deepEqual(issues.map((i) => [i.field, i.message]), [["config.providerId", "请选择模型服务"]]);
  });
});

describe("旧定义", () => {
  before(async () => {
    await db.user.create({ data: { id: "bot", email: "bot@x.test", name: "小助手", passwordHash: "h", isBot: true, roleId: "role-owner" } });
    await db.aiAgent.create({ data: { id: "helper", botUserId: "bot", providerId: "sys", createdById: "owner", visibility: "ALL", systemPrompt: AGENT_SYSTEM, temperature: 0.2 } });
  });
  const OLD = { agentId: "helper", modelId: "m2", system: "你是编辑", prompt: "写一段话", temperature: 0.5, output: { mode: "text" } };

  it("没有 mode 的哈希不变，送审裁剪后也不变", () => {
    const parsed = parseDefinition(flow(OLD));
    assert.ok(parsed.ok);
    assert.equal(definitionHash(parsed.definition), "3cdb695bae21ef1691d31c9e8a0204433c217671aedb15473b9fa497d3d25b65");
    assert.deepEqual(currentModeOnly(parsed.definition), parsed.definition);
  });

  it("仍按助手执行：带助手的提示词与温度，仍要 ai:use", async () => {
    const r = await run({ ...OLD, temperature: undefined }, "aiuser");
    assert.deepEqual([r.status, r.detail.ai], ["SUCCEEDED", { agent: "小助手", model: "m2", calls: 1, usage: { inputTokens: 3, outputTokens: 2 } }]);
    assert.deepEqual([calls[0].messages![0], calls[0].temperature], [{ role: "system", content: `${AGENT_SYSTEM}\n\n你是编辑` }, 0.2]);
    assert.equal((await run(OLD, "other")).error?.code, "permission_denied");
    assert.equal((await run({ ...OLD, mode: "agent" }, "aiuser")).status, "SUCCEEDED");
  });

  it("直选同一个服务时不带助手的提示词与温度", async () => {
    await run(direct({ agentId: "helper" }));
    assert.doesNotMatch(JSON.stringify(calls[0]), new RegExp(AGENT_SYSTEM));
    assert.equal(calls[0].temperature, undefined);
  });
});

describe("用描述修改流程", () => {
  const edit = (ops: unknown[]) => {
    reply = JSON.stringify({ ops });
    return editWorkflowDraft(db, "aiuser", WF, { agentId: "helper", prompt: "修改节点 ai", definition: flow(direct()) });
  };

  it("直选的节点不补助手；用不了的服务与模型算问题", async () => {
    const added = await edit([{ op: "add_node", node: { id: "x", type: "ai", name: "", config: direct({ modelId: "m2" }) } }]);
    assert.ok(added.ok, JSON.stringify(added));
    assert.deepEqual((added.ops[0] as unknown as { node: { config: unknown } }).node.config, direct({ modelId: "m2" }));
    for (const [config, why] of [[{ providerId: "theirs" }, /模型服务不存在或不可用/], [{ modelId: "nope" }, /没有模型「nope」/]] as const) {
      const bad = await edit([{ op: "add_node", node: { id: "x", type: "ai", name: "", config: direct(config) } }]);
      assert.ok(!bad.ok);
      assert.match(bad.issues[0].message, why);
    }
  });
});

describe("不能用的服务", () => {
  it("选项里没有，也不带地址与密钥", async () => {
    const { providers } = await loadEditorOptions(db, "owner");
    const models = ["m1", "m2", CLAUDE];
    assert.deepEqual(providers, [{ id: "mine", name: "服务mine", model: "m1", models: [...models, "embed"] }, { id: "sys", name: "服务sys", model: "m1", models }]);
    const json = JSON.stringify(await loadEditorOptions(db, "owner"));
    for (const secret of [baseUrl, "127.0.0.1", KEY, "baseUrl\":\"http", "apiKey"]) assert.ok(!json.includes(secret), secret);
    assert.deepEqual((await loadEditorOptions(db, "other")).providers.map((p) => p.id), ["theirs"], "没有 ai:use 只列本人的");
  });

  for (const [id, why] of [["theirs", /不存在，或你无权使用|不存在或无权使用/], ["gone", /不存在，或你无权使用|不存在或无权使用/], ["off", /已停用/], ["hermes", /Hermes/]] as const) {
    it(`${id}：保存、送审、运行都拒绝`, async () => {
      const config = direct({ providerId: id });
      const saved = await caught(save(config));
      assert.deepEqual(issue(saved), [["ai", "config.providerId"]]);
      assert.match(String(saved), why);
      assert.equal(await revision(), 1);

      await putDraft(config);
      for (const attempt of [previewWorkflowPublish(db, "owner", WF, { baseRevision: 1 }), submitWorkflowVersion(db, "owner", WF, { baseRevision: 1 })]) {
        const e = await caught(attempt);
        assert.deepEqual(issue(e), [["ai", "config.providerId"]]);
        assert.match(String(e), why);
        assert.doesNotMatch(String(e), /别人的私有服务/);
      }

      const r = await run(config);
      assert.equal(r.status, "FAILED");
      assert.match(r.error!.message, why);
      assert.doesNotMatch(r.error!.message, /别人的私有服务/);
      assert.equal(calls.length, 0);
    });
  }

  it("草稿里原来就有的不拦：别的编辑者还能改其他内容；没在用的也不查", async () => {
    await save(direct({ providerId: "mine" }));
    await save(direct({ providerId: "mine", prompt: "改一改" }), "other");
    await caught(previewWorkflowPublish(db, "other", WF, { baseRevision: await revision() }));
    await save({ ...DIRECT, mode: undefined, providerId: "theirs" });
    assert.match(String(await caught(save(direct({ providerId: "theirs" })))), /无权使用/, "从助手模式切过来算新选的");
  });
});

describe("系统级服务的权限", () => {
  const listed = async (userId: string) => (await loadEditorOptions(db, userId)).providers.map((p) => p.id);
  const patch = async (userId: string) => patchWorkflowDraft(db, userId, WF, { baseRevision: await revision(), ops: [{ op: "add_node", node: { id: "ai", type: "ai", name: "", config: direct() } }] });

  for (const [userId, who] of [["aiuser", "有 ai:use"], ["aiadmin", "能管理系统级服务"], ["root", "超级管理员"]] as const) {
    it(`${who}：能选、能保存与打补丁、能送审、能运行`, async () => {
      assert.ok((await listed(userId)).includes("sys"));
      await patch(userId);
      await save(direct(), userId);
      await db.workflow.update({ where: { id: WF }, data: { ownerId: userId } });
      await previewWorkflowPublish(db, userId, WF, { baseRevision: await revision() });
      assert.equal((await run(direct(), userId)).status, "SUCCEEDED");
    });
  }

  it("都没有：列表里没有，保存、打补丁、送审、试运行与运行都拒绝，不调用也不透露服务", async () => {
    assert.deepEqual(await listed("other"), ["theirs"]);
    const errors = [await caught(save(direct(), "other")), await caught(patch("other"))];
    assert.equal(await revision(), 1);
    await putDraft(direct());
    await db.workflow.update({ where: { id: WF }, data: { ownerId: "other" } });
    for (const attempt of [previewWorkflowPublish, submitWorkflowVersion]) errors.push(await caught(attempt(db, "other", WF, { baseRevision: 1 })));
    for (const e of errors) {
      assert.deepEqual(issue(e), [["ai", "config.providerId"]]);
      assert.match(String(e), /不存在，或你无权使用|不存在或无权使用/);
    }
    assert.equal(await db.workflowVersion.count(), 0);

    const trial = await startTrialRun(db, "other", WF, { input: {}, baseRevision: 1, step: false });
    await runWorkflowTick(db, NOW);
    const node = await db.workflowNodeRun.findFirstOrThrow({ where: { runId: trial.id, nodeId: "ai" } });
    const failed = [parseNodeError(node.error), (await run(direct(), "other")).error];
    for (const e of failed) assert.equal(e?.code, "permission_denied");
    assert.equal(calls.length, 0);
    const text = errors.map(String).join() + JSON.stringify([failed, errors]);
    for (const secret of ["服务sys", baseUrl, "127.0.0.1", KEY]) assert.ok(!text.includes(secret), secret);
  });

  it("本人的个人服务不要求 ai:use", async () => {
    await save(direct({ providerId: "theirs" }), "other");
    assert.equal((await run(direct({ providerId: "theirs" }), "other")).status, "SUCCEEDED");
  });

  it("送审后被收回 ai:use：运行时按此刻的权限拒绝", async () => {
    const role = { where: { id: "role-aiuser" } };
    await db.role.update({ ...role, data: { permissions: JSON.stringify(PERMS) } });
    try {
      assert.equal((await run(direct(), "aiuser")).error?.code, "permission_denied");
    } finally {
      await db.role.update({ ...role, data: { permissions: JSON.stringify([...PERMS, "ai:use"]) } });
    }
  });
});

describe("切换模式", () => {
  const FULL = { agentId: "helper", modelId: "m2", system: "角色", prompt: "提示", maxTokens: 100, temperature: 0.3, timeoutSec: 60, output: { mode: "text" } } as AiConfig;

  it("切走再切回，两边填过的都在", () => {
    const picked = { ...switchAiMode(FULL, "direct"), providerId: "sys", modelId: "m1" };
    assert.deepEqual([picked.mode, picked.agentId], ["direct", "helper"]);
    const back = switchAiMode(picked, "agent");
    assert.deepEqual([back.agentId, back.modelId, back.providerId], ["helper", "m2", "sys"]);
    assert.deepEqual(switchAiMode(back, "direct"), picked);
    assert.deepEqual(switchAiMode(back, "agent"), back, "没有真的切换就不动");
    assert.deepEqual(JSON.parse(JSON.stringify(switchAiMode(switchAiMode(FULL, "direct"), "agent"))), FULL, "只是看一眼，内容与原来一样");
  });

  it("草稿保留两边，送审快照只留当前模式的字段", async () => {
    const both = { ...switchAiMode({ agentId: "helper", modelId: "m2", prompt: "写一段话", output: { mode: "text" } }, "direct"), providerId: "sys", modelId: "m1" };
    await save(both);
    const draft = JSON.parse((await db.workflow.findUniqueOrThrow({ where: { id: WF } })).draftJson) as { nodes: { config: unknown }[] };
    assert.deepEqual(draft.nodes[1].config, both);

    const submitted = await submitWorkflowVersion(db, "owner", WF, { baseRevision: await revision() });
    const v = await db.workflowVersion.findUniqueOrThrow({ where: { id: submitted.id } });
    const snapshot = JSON.parse(v.definitionJson) as { nodes: { config: unknown }[] };
    assert.deepEqual(snapshot.nodes[1].config, { ...DIRECT, modelId: "m1" });
    assert.equal(definitionHash(snapshot), v.contentHash);
    assert.deepEqual(JSON.parse(v.dependenciesJson), [{ kind: "provider", id: "sys", name: "服务sys", model: "m1" }]);
    const { formData } = await db.approvalInstance.findUniqueOrThrow({ where: { id: submitted.approvalId! } });
    assert.match(formData, /模型服务 服务sys m1/);
    assert.ok(!formData.includes(baseUrl));
  });

  it("助手模式的快照不带直选的字段", () => {
    const parsed = parseDefinition(flow({ ...FULL, providerId: "sys", otherModelId: "m1" }));
    assert.ok(parsed.ok);
    assert.deepEqual(currentModeOnly(parsed.definition).nodes[1].config, FULL);
  });
});

describe("地址与密钥不外露", () => {
  it("服务在错误里回显了地址和密钥，运行详情里也看不到", async () => {
    failWith = `upstream ${baseUrl}/v1 rejected Bearer ${KEY} at 127.0.0.1`;
    const r = await run(direct());
    assert.equal(r.status, "FAILED");
    assert.match(r.error!.message, /HTTP 400/);
    for (const text of [r.error!.message, JSON.stringify(r.detail)]) for (const secret of [baseUrl, "127.0.0.1", KEY]) assert.ok(!text.includes(secret), text);
  });

  it("密钥在截断处只剩一半也遮住", async () => {
    failWith = `${"x".repeat(190)}${KEY}`;
    assert.ok(!(await run(direct())).error!.message.includes(KEY.slice(0, 6)));
  });

  it("地址不允许访问时不报出地址", async () => {
    await db.aiProvider.update({ where: { id: "mine" }, data: { allowPrivateNetwork: false } });
    const { error } = await run(direct({ providerId: "mine" }));
    await db.aiProvider.update({ where: { id: "mine" }, data: { allowPrivateNetwork: true } });
    assert.match(error!.message, /模型服务/);
    assert.ok(!error!.message.includes("127.0.0.1"), error!.message);
    assert.equal(calls.length, 0);
  });
});

describe("配置面板", () => {
  const PROVIDERS: ProviderOption[] = [{ id: "sys", name: "公司服务", model: "m1", models: ["m1", CLAUDE, "claude-opus-4-8", "claude-opus-4-6"] }];
  const NOTE = "该模型使用默认温度，暂不提供思考强度";
  function render(config: Record<string, unknown>): string {
    const checked = validateDefinition(flow(config), { mode: "draft" });
    assert.ok(checked.ok, JSON.stringify(checked));
    const store = createEditorStore({ definition: checked.definition, revision: 0 });
    store.select(["ai"]);
    const options = { agents: [{ id: "helper", name: "小助手", model: "m1", models: ["m1", CLAUDE] }], providers: PROVIDERS, actions: [], connections: [], tools: [], approvalFlows: [], skills: [] };
    const value = { workflowId: WF, store, canEdit: true, options, catalog: new Map(), issues: [], errors: new Map(), labels: {}, statuses: null, canPaste: false, commands: {} } as unknown as EditorContextValue;
    return renderToStaticMarkup(createElement(EditorContext.Provider, { value }, createElement(Inspector)));
  }
  const has = (html: string, field: string) => html.includes(`data-wf-field="config.${field}"`);

  it("按模式显示助手或服务，输出上限与时限两边都有", () => {
    const agent = render(ai("ai").config);
    const picked = render(direct());
    assert.deepEqual([has(agent, "agentId"), has(agent, "providerId")], [true, false]);
    assert.deepEqual([has(picked, "agentId"), has(picked, "providerId")], [false, true]);
    for (const html of [agent, picked]) for (const f of ["mode", "modelId", "maxTokens", "temperature", "timeoutSec"]) assert.ok(has(html, f), f);
  });

  it("不接受温度的模型禁用温度并说明", () => {
    const slider = (html: string) => /<input[^>]*type="range"[^>]*>/.exec(html)![0];
    for (const modelId of [CLAUDE, "claude-opus-4-8"]) {
      const html = render(direct({ modelId }));
      assert.match(slider(html), /disabled=""/);
      assert.ok(html.includes(NOTE));
    }
    for (const modelId of [undefined, "claude-opus-4-6"]) {
      const html = render(direct({ modelId }));
      assert.doesNotMatch(slider(html), /disabled=""/);
      assert.ok(!html.includes(NOTE));
    }
    assert.ok(render({ ...ai("ai").config, modelId: CLAUDE }).includes(NOTE), "助手模式同样处理");
  });
});
