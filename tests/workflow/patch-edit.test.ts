// 工单 115：用描述修改现有流程。补丁是原子纯函数，没提到的节点逐字节不变；服务端只给模型概要与相关节点，除模型用量外不写库
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { applyPatch, diffDefinitions, type PatchOp } from "@/lib/workflow/core/patch";
import type { WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { absoluteRect, indexNodes, nodeSize, overlaps } from "@/lib/workflow/editor/geometry";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { MAX_EDIT_INPUT_CHARS, editWorkflowDraft } from "@/lib/workflow/server/generate";

/** 坐标带小数、键的顺序与 schema 不同，用来发现任何重新整理 */
const base = (): WorkflowDefinition => ({
  schemaVersion: 1,
  nodes: [
    { position: { y: 7.25, x: -13.5 }, id: "start", type: "start", name: "开始", config: { fields: [{ key: "topic", label: "主题", type: { type: "string" }, required: true }] } },
    { id: "judge", type: "ai", name: "判断紧急程度", position: { x: 301.125, y: 0 }, onBranchFailure: "stop", config: { agentId: "helper", modelId: "m1", system: "你是主管", prompt: "判断 {{ nodes.start.topic }}", output: { mode: "text" } } },
    { id: "each", type: "loop", name: "逐项", position: { x: 640, y: 0 }, size: { width: 333, height: 144 }, config: { mode: "forEach", items: "[1, 2]", result: "nodes.calc.v" } },
    { id: "calc", type: "transform", name: "计算", parentId: "each", position: { x: 24, y: 56 }, config: { fields: [{ key: "v", type: { type: "number" }, value: "loops.each.item" }] } },
    { id: "end", type: "end", name: "结束", position: { x: 1100, y: 3 }, config: { outputs: [{ key: "text", value: "nodes.judge.text" }] } },
  ],
  edges: [
    { id: "e1", source: "start", target: "judge" },
    { id: "e2", source: "judge", target: "each" },
    { id: "e3", source: "each", target: "end" },
  ],
});
const approval = (id = "confirm") => ({ id, type: "approval", name: "主管确认", config: { flowKey: "", title: "确认", args: [] } });
const nodeOf = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id)!;

function ok(ops: unknown, def = base()): WorkflowDefinition {
  const text = JSON.stringify(def);
  const r = applyPatch(def, ops);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(JSON.stringify(def), text, "原定义不变");
  assert.deepEqual(validateDefinition(r.definition, { mode: "draft" }).issues, []);
  return r.definition;
}
function bad(ops: unknown, op: number | null, message: RegExp, def = base()) {
  const text = JSON.stringify(def);
  const r = applyPatch(def, ops);
  assert.ok(!r.ok);
  assert.ok(!("definition" in r));
  assert.equal(r.op, op);
  assert.match(r.issues.map((i) => i.message).join("；"), message);
  assert.equal(JSON.stringify(def), text, "失败时原定义不变");
}
/** 除 ids 外的节点逐字节不变，顺序也不变 */
function untouched(next: WorkflowDefinition, ...ids: string[]) {
  const rest = (d: WorkflowDefinition) => d.nodes.filter((n) => !ids.includes(n.id)).map((n) => JSON.stringify(n));
  assert.deepEqual(rest(next), rest(base()));
}

describe("applyPatch：五种操作", () => {
  it("插入节点：断开旧连线、加节点、连两条新线；其余节点逐字节不变，新节点不压住别人", () => {
    const next = ok([
      { op: "remove_edge", id: "e3" },
      { op: "add_node", node: approval() },
      { op: "add_edge", source: "each", target: "confirm" },
      { op: "add_edge", source: "confirm", target: "end" },
      { op: "add_edge", source: "confirm", target: "end", sourceHandle: "rejected" },
    ]);
    untouched(next, "confirm");
    assert.deepEqual(next.edges.slice(0, 2), base().edges.slice(0, 2));
    assert.equal(new Set(next.edges.map((e) => e.id)).size, 5);
    const nodes = indexNodes(next);
    const added = nodeOf(next, "confirm");
    assert.ok(added.position.x > nodeOf(next, "each").position.x);
    for (const n of next.nodes) if (n !== added && !n.parentId) assert.ok(!overlaps(absoluteRect(nodes, n), absoluteRect(nodes, added)), n.id);
  });

  it("update_node 只换写到的字段，坐标与其余配置原样；null 去掉选填字段", () => {
    const next = ok([{ op: "update_node", id: "judge", set: { name: "评估", onBranchFailure: null, config: { prompt: "新提示词", modelId: null } } }]);
    untouched(next, "judge");
    assert.deepEqual(nodeOf(next, "judge"), { id: "judge", type: "ai", name: "评估", position: { x: 301.125, y: 0 }, config: { agentId: "helper", system: "你是主管", prompt: "新提示词", output: { mode: "text" } } });
    assert.deepEqual(next.edges, base().edges);
  });

  it("remove_node：先删连线与循环体", () => {
    const next = ok([{ op: "remove_node", id: "calc" }, { op: "remove_edge", id: "e2" }, { op: "remove_edge", id: "e3" }, { op: "remove_node", id: "each" }, { op: "add_edge", source: "judge", target: "end" }]);
    assert.deepEqual(next.nodes.map((n) => n.id), ["start", "judge", "end"]);
    untouched(next, "each", "calc");
  });

  it("往循环里加节点：放得下就不动循环，放不下只撑大这个循环", () => {
    const next = ok([{ op: "add_node", node: { id: "more", type: "transform", name: "再算", parentId: "each", config: { fields: [] } } }, { op: "add_edge", source: "calc", target: "more" }]);
    untouched(next, "more", "each");
    const [loop, more] = [nodeOf(next, "each"), nodeOf(next, "more")];
    assert.deepEqual({ ...loop, size: null }, { ...nodeOf(base(), "each"), size: null });
    assert.ok(more.position.x + nodeSize(more).width <= loop.size!.width && more.position.y + nodeSize(more).height <= loop.size!.height);
  });

  it("新循环连同循环体：循环容得下内容", () => {
    const next = ok([
      { op: "add_node", node: { id: "l2", type: "loop", name: "", config: { mode: "forEach", items: "[1]", result: "" } } },
      { op: "add_node", node: { id: "a", type: "transform", name: "", parentId: "l2", config: { fields: [] } } },
      { op: "add_node", node: { id: "b", type: "transform", name: "", parentId: "l2", config: { fields: [] } } },
      { op: "add_edge", source: "a", target: "b" },
    ]);
    untouched(next, "l2", "a", "b");
    const [loop, b] = [nodeOf(next, "l2"), nodeOf(next, "b")];
    assert.ok(b.position.x > nodeOf(next, "a").position.x);
    assert.ok(b.position.x + nodeSize(b).width <= nodeSize(loop).width);
  });

  it("给了坐标就用给的坐标；之后改 ops 不影响结果", () => {
    const ops = [{ op: "add_node", node: { ...approval(), position: { x: 5.5, y: 900 } } }];
    const next = ok(ops);
    ops[0].node.config.title = "被改了";
    const added = nodeOf(next, "confirm");
    assert.deepEqual([added.position, added.type === "approval" && added.config.title], [{ x: 5.5, y: 900 }, "确认"]);
  });

  it("空补丁返回原定义", () => {
    const def = base();
    const r = applyPatch(def, []);
    assert.ok(r.ok && r.definition === def);
  });
});

describe("applyPatch：报错且不改原定义", () => {
  const first: PatchOp = { op: "update_node", id: "judge", set: { name: "改了" } };
  const cases: [string, unknown[], RegExp][] = [
    ["修改未知节点", [{ op: "update_node", id: "ghost", set: { name: "x" } }], /节点「ghost」不存在/],
    ["删除未知节点", [{ op: "remove_node", id: "ghost" }], /节点「ghost」不存在/],
    ["删除未知连线", [{ op: "remove_edge", id: "e9" }], /连线「e9」不存在/],
    ["连到未知节点", [{ op: "add_edge", source: "judge", target: "ghost" }], /节点「ghost」不存在/],
    ["删除仍被连线引用的节点", [{ op: "remove_node", id: "judge" }], /仍有连线（e1、e2）/],
    ["删除还有循环体的循环", [{ op: "remove_edge", id: "e2" }, { op: "remove_edge", id: "e3" }, { op: "remove_node", id: "each" }], /循环体内还有节点（calc）/],
    ["重复连线", [{ op: "add_edge", source: "start", target: "judge", sourceHandle: null }], /已经有这条连线/],
    ["连线编号重复", [{ op: "add_edge", id: "e1", source: "start", target: "end" }], /连线编号「e1」已存在/],
    ["节点编号重复", [{ op: "add_node", node: approval("judge") }], /节点编号「judge」已存在/],
    ["放进不存在的循环", [{ op: "add_node", node: { ...approval(), parentId: "judge" } }], /循环「judge」不存在/],
    ["新节点形状不对", [{ op: "add_node", node: { id: "c", type: "condition", name: "", config: {} } }], /缺少该字段/],
    ["未知节点类型", [{ op: "add_node", node: { id: "c", type: "shell", name: "", config: {} } }], /未知的节点类型/],
    ["改出不认识的配置", [{ op: "update_node", id: "judge", set: { config: { code: "rm" } } }], /无法识别的字段：code/],
    ["去掉必填配置", [{ op: "update_node", id: "judge", set: { config: { prompt: null } } }], /缺少该字段/],
    ["不能改编号与类型", [{ op: "update_node", id: "judge", set: { id: "x", type: "end" } }], /无法识别的字段/],
    ["未知操作", [{ op: "move_node", id: "judge" }], /未知的操作/],
  ];
  for (const [name, ops, message] of cases) it(name, () => bad([first, ...ops], ops.length, message));
  it("ops 不是列表", () => bad({}, null, /必须是列表/));
});

describe("diffDefinitions", () => {
  it("列出新增、修改（到字段）、删除的节点与连线，数出不变的节点", () => {
    const next = ok([
      { op: "remove_edge", id: "e3" },
      { op: "add_node", node: approval() },
      { op: "add_edge", source: "each", target: "confirm" },
      { op: "add_edge", source: "confirm", target: "end" },
      { op: "update_node", id: "judge", set: { name: "评估", config: { modelId: null, prompt: "判断 {{ nodes.start.topic }}" } } },
      { op: "remove_node", id: "calc" },
      { op: "update_node", id: "each", set: { config: { result: "" } } },
    ]);
    const d = diffDefinitions(base(), next);
    assert.deepEqual([d.added.map((n) => n.id), d.removed.map((n) => n.id), d.unchanged], [["confirm"], ["calc"], 2]);
    assert.deepEqual(d.updated.map((u) => [u.after.id, u.fields]), [
      ["judge", [{ field: "name", before: "判断紧急程度", after: "评估" }, { field: "config.modelId", before: "m1", after: undefined }]],
      ["each", [{ field: "config.result", before: "nodes.calc.v", after: "" }]],
    ]);
    assert.deepEqual([d.addedEdges.map((e) => `${e.source}>${e.target}`), d.removedEdges.map((e) => e.id)], [["each>confirm", "confirm>end"], ["e3"]]);
    assert.equal(d.empty, false);
  });
  it("删了又加回同一条连线不算改动", () => {
    assert.equal(diffDefinitions(base(), ok([{ op: "remove_edge", id: "e3" }, { op: "add_edge", source: "each", target: "end" }])).empty, true);
  });
});

// ───────────── 服务端 ─────────────

type Chat = { messages: { role: string; content: string }[] };
let server: Server;
let calls: Chat[] = [];
let replies: (string | { status: number; error: string })[] = [];
const PERMS = ["workflow:view", "workflow:edit", "ai:use"];

before(async () => {
  server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    calls.push(JSON.parse(text) as Chat);
    const next = replies.length > 1 ? replies.shift()! : replies[0];
    res.writeHead(typeof next === "string" ? 200 : next.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(typeof next === "string" ? { choices: [{ message: { content: next }, finish_reason: "stop" }] } : { error: { message: next.error } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  for (const id of ["owner", "viewer"]) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(PERMS), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  await db.aiProvider.create({ data: { id: "p1", name: "假服务", kind: "OPENAI_COMPATIBLE", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, models: '["m1"]', defaultModel: "m1", allowPrivateNetwork: true, scope: "SYSTEM" } });
  await db.user.create({ data: { id: "bot", email: "bot@x.test", name: "助手", passwordHash: "h", isBot: true, roleId: "role-owner" } });
  await db.aiAgent.create({ data: { id: "helper", botUserId: "bot", providerId: "p1", createdById: "owner", visibility: "ALL" } });
  await db.workflow.create({ data: { id: "wf", name: "流程", ownerId: "owner", draftJson: "{}", members: { create: { userId: "viewer", role: "VIEWER" } } } });
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(() => {
  calls = [];
});

const changes = async () => Number((await db.$queryRawUnsafe<{ n: bigint }[]>("SELECT total_changes() AS n"))[0].n);
async function edit(prompt: string, definition: unknown = base(), userId = "owner") {
  const [n, used, asked] = [await changes(), await db.workflowAiUsage.count(), calls.length];
  try {
    return await editWorkflowDraft(db, userId, "wf", { agentId: "helper", prompt, definition });
  } finally {
    const usage = (await db.workflowAiUsage.count()) - used;
    assert.equal(usage, calls.length - asked, "每次调用模型记一行用量");
    assert.equal(await changes(), n + usage, "除用量外不写库");
  }
}
const patch = (...ops: unknown[]) => JSON.stringify({ ops });
const rename = (id: string, name: string) => ({ op: "update_node", id, set: { name } });
const sent = (i = 0) => calls[i].messages.map((m) => m.content).join("\n");

describe("用描述修改现有流程", () => {
  it("只送全部节点的概要与相关节点的配置；返回补丁，应用后没提到的节点逐字节不变", async () => {
    const def = base();
    (nodeOf(def, "calc") as Extract<WorkflowNode, { type: "transform" }>).config.fields[0].value = "loops.each.item * 12345";
    replies = [patch({ op: "update_node", id: "judge", set: { config: { prompt: "只看标题" } } }, { op: "add_node", node: { id: "ask", type: "ai", config: { prompt: "a", output: { mode: "text" } }, position: { x: 1, y: 1 } } })];
    const r = await edit("把「判断紧急程度」改成只看标题", def);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(calls.length, 1);
    const user = calls[0].messages[1].content;
    for (const n of def.nodes) assert.ok(user.includes(`"id":"${n.id}"`), n.id);
    for (const e of def.edges) assert.ok(user.includes(`"id":"${e.id}"`), e.id);
    assert.match(user, /你是主管/);
    assert.doesNotMatch(user, /12345|301\.125/, "不相关节点的配置与坐标不送");
    assert.doesNotMatch(calls[0].messages[0].content, /判断紧急程度.*只看标题/);
    const applied = applyPatch(def, r.ops);
    assert.ok(applied.ok);
    assert.deepEqual(applied.definition.nodes.filter((n) => !["judge", "ask"].includes(n.id)).map((n) => JSON.stringify(n)), def.nodes.filter((n) => n.id !== "judge").map((n) => JSON.stringify(n)));
    const ask = nodeOf(applied.definition, "ask");
    assert.equal(ask.type === "ai" && ask.config.agentId, "helper", "没选助手的补上所选助手");
    assert.notDeepEqual(ask.position, { x: 1, y: 1 }, "坐标不由模型决定");
  });

  it("模型可以先要更多节点的详情", async () => {
    replies = [JSON.stringify({ need: ["calc"] }), patch({ op: "update_node", id: "calc", set: { config: { fields: [{ key: "v", type: { type: "number" }, value: "loops.each.item * 2" }] } } })];
    const r = await edit("数值翻倍");
    assert.ok(r.ok, JSON.stringify(r));
    assert.doesNotMatch(sent(0), /loops\.each\.item"/);
    assert.match(sent(1), /loops\.each\.item/);
  });

  it("没看过配置就改节点：补上详情再让模型改一次", async () => {
    replies = [patch(rename("calc", "翻倍"))];
    const r = await edit("换个名字");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(calls.length, 2);
    assert.match(calls[1].messages.at(-1)!.content, /loops\.each\.item/);
  });

  it("应用后校验不通过：带着问题修正一次，仍不合格就拒绝，不给补丁", async () => {
    replies = [patch({ op: "update_node", id: "judge", set: { config: { prompt: "{{ nodes.ghost.x }}" } } })];
    const r = await edit("改「判断紧急程度」");
    assert.ok(!r.ok && !("ops" in r));
    assert.equal(calls.length, 2);
    assert.match(calls[1].messages.at(-1)!.content, /节点「ghost」不存在/);
    assert.ok(r.issues.some((i) => i.where === "判断紧急程度" && i.field === "config.prompt"), JSON.stringify(r.issues));
  });

  const refused: [string, string, RegExp][] = [
    ["应用失败，写明第几步", patch({ op: "remove_edge", id: "e1" }, { op: "remove_node", id: "judge" }), /仍有连线（e2）/],
    ["没有 ops", "{}", /必须是列表/],
    ["没有改动", patch(), /没有给出任何修改/],
    ["没有的审批流程", patch({ op: "add_node", node: { ...approval(), config: { flowKey: "x", title: "", args: [] } } }), /审批流程「x」不存在/],
    ["节点过多", patch(...Array.from({ length: 100 }, (_, i) => ({ op: "add_node", node: approval(`n${i}`) }))), /最多 100 个节点/],
  ];
  for (const [name, content, message] of refused)
    it(name, async () => {
      replies = [content];
      const r = await edit("改一下");
      assert.ok(!r.ok);
      assert.match(r.issues.map((i) => `${i.where} ${i.message}`).join("；"), message);
    });

  it("原来就用不了的资源不妨碍改别处", async () => {
    const def = base();
    (nodeOf(def, "judge") as Extract<WorkflowNode, { type: "ai" }>).config.agentId = "gone";
    replies = [patch(rename("end", "完成"))];
    const r = await edit("把「结束」改名为完成", def);
    assert.ok(r.ok, JSON.stringify(r));
  });

  describe("OA 业务节点", () => {
    const act = (id: string, config: object) => ({ id, type: "action", name: "", position: { x: 0, y: 900 }, config: { args: [], ...config } });
    const withNodes = (...nodes: object[]) => ({ ...base(), nodes: [...base().nodes, ...nodes] }) as unknown as WorkflowDefinition;
    const old = act("old", { actionKey: "im_list_conversations" });
    const crm = act("pay", { module: "crm", actionKey: "crm_get_customer_360" });
    const config = (id: string, config: object) => ({ op: "update_node", id, set: { config } });
    async function applied(prompt: string, def: WorkflowDefinition) {
      const r = await edit(prompt, def);
      assert.ok(r.ok, JSON.stringify(r));
      const next = applyPatch(def, r.ops);
      assert.ok(next.ok);
      return (id: string) => nodeOf(next.definition, id).config;
    }

    it("新增的节点漏写 module 时补上；修改旧节点时不补", async () => {
      replies = [patch(config("old", { actionKey: "im_search_messages" }), { op: "add_node", node: act("added", { actionKey: "pms_list_tasks" }) })];
      const after = await applied("改 old", withNodes(old));
      assert.deepEqual(after("old"), { args: [], actionKey: "im_search_messages" });
      assert.deepEqual(after("added"), { module: "pms", args: [], actionKey: "pms_list_tasks" });
    });

    it("只把动作换成别的模块的：修正一次后仍不对就拒绝；module 一起换就可以", async () => {
      replies = [patch(config("pay", { actionKey: "im_list_conversations" }))];
      const r = await edit("改 pay", withNodes(crm));
      assert.ok(!r.ok);
      assert.equal(calls.length, 2);
      assert.deepEqual(r.issues.map((i) => [i.where, i.field]), [["CRM 客户商机", "config.actionKey"]]);
      assert.match(r.issues[0].message, /module 为 im/);
      replies = [patch(config("pay", { module: "im", actionKey: "im_list_conversations" }))];
      assert.deepEqual((await applied("改 pay", withNodes(crm)))("pay"), { args: [], module: "im", actionKey: "im_list_conversations" });
    });

    it("原来就对不上的节点不妨碍改别处", async () => {
      replies = [patch(rename("end", "完成"))];
      assert.ok((await edit("把「结束」改名为完成", withNodes(act("bad", { module: "im", actionKey: "crm_get_customer_360" })))).ok);
    });

    it("概要带 module；要求里写模块名能找到节点，写「OA 动作」找到全部", async () => {
      const details = async (prompt: string) => {
        calls = [];
        replies = [patch(rename("end", "完成"))];
        await edit(prompt, withNodes(old, crm));
        const user = calls[0].messages[1].content;
        const at = user.indexOf("# 节点详情");
        return { summary: user.slice(0, at < 0 ? undefined : at), ids: at < 0 ? [] : ["old", "pay"].filter((id) => user.slice(at).includes(`{"id":"${id}"`)) };
      };
      const byModule = await details("把 CRM 客户商机 的步骤去掉");
      assert.match(byModule.summary, /"id":"pay","type":"action","module":"crm"/);
      assert.match(byModule.summary, /"id":"old","type":"action","name"/);
      assert.deepEqual(byModule.ids, ["pay"]);
      assert.deepEqual((await details("把 OA 动作 都去掉")).ids, ["old", "pay"]);
    });
  });

  it("内容超过上限：直接说明，不请求模型，不截断", async () => {
    const def = base();
    (nodeOf(def, "judge") as Extract<WorkflowNode, { type: "ai" }>).config.prompt = "长".repeat(MAX_EDIT_INPUT_CHARS);
    await assert.rejects(edit("改「判断紧急程度」", def), /超过.*上限.*没有改动/);
    assert.equal(calls.length, 0);
    // 补充详情时超限同样报错
    replies = [JSON.stringify({ need: ["judge"] })];
    await assert.rejects(edit("随便改改", def), /超过.*上限.*没有改动/);
    assert.equal(calls.length, 1);
  });

  it("模型服务报上下文超限时给出同样清楚的提示", async () => {
    replies = [{ status: 400, error: "This model's maximum context length is 8192 tokens." }];
    await assert.rejects(edit("改一下"), /超过.*上限.*没有改动/);
    replies = [{ status: 400, error: "bad temperature" }];
    await assert.rejects(edit("改一下"), /bad temperature/);
  });

  it("只读成员不能用；画布内容不合法时说明原因；都不请求模型", async () => {
    await assert.rejects(edit("改一下", base(), "viewer"), (e) => e instanceof WorkflowAccessError && e.status === 403);
    await assert.rejects(edit("改一下", { nodes: 1 }), /当前流程无法读取/);
    await assert.rejects(edit("改一下", { schemaVersion: 1, nodes: [], edges: [] }), /没有节点/);
    assert.equal(calls.length, 0);
  });
});
