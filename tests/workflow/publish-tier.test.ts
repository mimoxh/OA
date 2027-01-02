// 发布分级：哪些发布直接生效、哪些必须审批、回滚什么时候可以例外
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AI_ACTION_DEFS } from "@/lib/ai/actions/catalog";
import { NODE_TYPES } from "@/lib/workflow/core/schema";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import { publishTier, type FlowFacts, type RollbackFacts } from "@/lib/workflow/publish-tier";
import { action, ai, cond, def, each, end, raw, set, start, type RawNode } from "./core/helpers";

const ME = "me";
/** 分级只看节点类型与动作名，不必是能发布的完整定义 */
const parsed = (nodes: RawNode[]) => def(nodes, []) as unknown as WorkflowDefinition;
const flow = (nodes: RawNode[], extra: Partial<FlowFacts> = {}): FlowFacts => ({ ownerId: ME, memberNames: [], definition: parsed([start([]), ...nodes, end()]), subflows: new Map(), ...extra });
const sub = (id: string, workflowId: string) => raw(id, "subflow", { workflowId, args: [] });
const js = (id: string) => raw(id, "js", { code: "return 1", inputs: [], timeoutMs: 1000, memoryMb: 16 });
const http = (id: string, method = "GET") => raw(id, "http", { connectionId: "c", method, url: "/x", headers: [], body: "" });
const lines = (f: FlowFacts) => publishTier(f, ME).reasons.map((r) => `${r.rule}:${r.nodeName}`);

describe("发布分级", () => {
  it("本人独占，只有内部计算、模型、只读动作与站内消息：免审", () => {
    const f = flow([set("a"), ai("b"), cond("c"), each("d", "[1]"), js("e"), action("f", "pms_list_tasks"), action("g", "im_send_message")]);
    assert.deepEqual(publishTier(f, ME), { mode: "exempt", reasons: [] });
  });

  it("HTTP GET、MCP、SQL、Skill、审批都必审，原因写明是哪一步", () => {
    const red = [
      http("取数"),
      raw("工具", "mcp", { serverId: "s", toolName: "list", args: [] }),
      raw("查询", "sql", { source: "oa", databaseId: null, statement: "SELECT 1", params: [], columns: [], maxRows: 10, timeoutMs: 1000 }),
      raw("封装", "skill", { skillId: "s", args: [] }),
      raw("审批", "approval", { flowKey: "leave", title: "x", args: [] }),
    ];
    for (const node of red) assert.deepEqual(lines(flow([node])), [`red:${node.name}`], node.type);
    assert.deepEqual(lines(flow([...red, http("写", "POST")])), ["取数", "工具", "查询", "封装", "审批", "写"].map((n) => `red:${n}`), "列出全部命中项");
  });

  it("不在允许清单里的节点类型都必审", () => {
    const allowed = new Set(["start", "end", "condition", "transform", "loop", "delay", "ai", "js"]);
    for (const type of [...(NODE_TYPES as Set<string>), "将来新增的"]) {
      const node = { id: "n", type, name: "步骤", position: { x: 0, y: 0 }, config: {} } as unknown as WorkflowDefinition["nodes"][number];
      const f: FlowFacts = { ownerId: ME, memberNames: [], subflows: new Map(), definition: { schemaVersion: 1, nodes: [node], edges: [] } as WorkflowDefinition };
      assert.equal(publishTier(f, ME).mode, allowed.has(type) ? "exempt" : "review", type);
    }
  });

  it("除只读与站内消息外，动作目录里的每个写动作都必审；认不出的也是", () => {
    for (const a of AI_ACTION_DEFS) assert.equal(publishTier(flow([action("x", a.name)]), ME).mode, a.access === "read" || a.name === "im_send_message" ? "exempt" : "review", a.name);
    assert.equal(publishTier(flow([action("x", "没有这个动作")]), ME).mode, "review");
  });

  it("有其他成员（查看者也算）或提交人不是所有者：必审", () => {
    assert.deepEqual(lines(flow([], { memberNames: ["查看者"] })), ["shared:流程成员"]);
    assert.deepEqual(lines(flow([], { ownerId: "别人" })), ["shared:流程成员"]);
  });

  it("子流程逐层按同一规则判断，原因写到里面的步骤", () => {
    const clean = flow([set("a")]);
    const parent = (child: FlowFacts | null) => flow([sub("调用", "w2")], { subflows: new Map([["w2", child]]) });
    assert.equal(publishTier(parent(clean), ME).mode, "exempt");
    const deep = flow([sub("再调用", "w3")], { subflows: new Map([["w3", flow([http("取数")])]]) });
    assert.deepEqual(publishTier(parent(deep), ME).reasons.map((r) => [r.nodeId, r.nodeName]), [["调用/再调用/取数", "调用 › 再调用 › 取数"]]);
    assert.deepEqual(lines(parent({ ...clean, memberNames: ["同事"] })), ["shared:调用"]);
    assert.deepEqual(lines(parent({ ...clean, ownerId: "别人" })), ["shared:调用"]);
    assert.deepEqual(lines(parent(null)), ["red:调用"], "认不出、互相引用或过深");
    assert.deepEqual(lines(flow([sub("调用", "没登记")])), ["red:调用"]);
  });

  it("回滚例外要 4 个条件全部满足，含红线与成员的流程也适用", () => {
    const f = flow([http("取数")], { memberNames: ["同事"] });
    const facts: RollbackFacts = { humanApproved: true, sameContent: true, sameCapabilities: true, runAsUserId: ME };
    assert.deepEqual(publishTier(f, ME, facts), { mode: "rollback", reasons: [] });
    for (const broken of [{ humanApproved: false }, { sameContent: false }, { sameCapabilities: false }, { runAsUserId: "别人" }]) {
      assert.equal(publishTier(f, ME, { ...facts, ...broken }).mode, "review", JSON.stringify(broken));
    }
    assert.equal(publishTier(flow([]), ME, { ...facts, humanApproved: false }).mode, "exempt", "不满足例外时按普通规则");
  });
});
