// #238：OA 业务节点在节点库、画布、属性面板与列表里的样子，以及旧版「OA 动作」节点的兼容
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { NodeLibrary } from "@/components/workflow/canvas/library";
import { ACTION_MODULES, ACTION_MODULE_META, type ActionModule } from "@/lib/workflow/core/action-modules";
import type { WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { commit, createHistory, undo } from "@/lib/workflow/editor/history";
import { NODE_GROUPS, kindKey, nodeKind, nodeKindOf, nodeTitle, parseKindKey, searchLibrary } from "@/lib/workflow/editor/node-catalog";
import { addNode, copyNodes, pasteNodes, updateNode } from "@/lib/workflow/editor/operations";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { workflowActionOptions } from "@/lib/workflow/server/nodes";
import { action, def, end, raw, set, start } from "./core/helpers";

type ActionNode = Extract<WorkflowNode, { type: "action" }>;
const wf = (nodes: Parameters<typeof def>[0], edges: string[] = []) => def(nodes, edges) as unknown as WorkflowDefinition;
const get = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id)!;
const actionOf = (d: WorkflowDefinition, id: string) => get(d, id) as ActionNode;
const label = (m: ActionModule) => ACTION_MODULE_META[m].label;
const moduleNode = (id: string, module: ActionModule, actionKey = "") => raw(id, "action", { module, actionKey, args: [] });
const found = (query: string) => searchLibrary(query).flatMap((g) => g.items.map((i) => i.kind.label));

describe("节点库", () => {
  const editor = (definition: WorkflowDefinition) =>
    ({ workflowId: "wf", store: createEditorStore({ definition, revision: 0 }), canEdit: true, options: { canUseSql: true }, commands: {} }) as unknown as EditorContextValue;
  const library = () => renderToStaticMarkup(createElement(EditorContext.Provider, { value: editor(wf([start(), end()])) }, createElement(NodeLibrary)));

  it("先是 7 个业务模块，再是原有 14 种；通用「OA 动作」只留给旧节点，不列出", () => {
    const groups = searchLibrary("");
    assert.deepEqual(groups.map((g) => g.label), ["OA 业务", "流程", "处理", "能力"]);
    assert.deepEqual(groups[0].items.map((i) => i.kind.module), [...ACTION_MODULES]);
    assert.equal(groups.slice(1).flatMap((g) => g.items).length, 14);
    assert.deepEqual(NODE_GROUPS.flatMap((g) => g.kinds).filter((k) => k.hidden).map(kindKey), ["action"]);
    const html = library();
    const keys = [...html.matchAll(/data-node-kind="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(keys, groups.flatMap((g) => g.items.map((i) => kindKey(i.kind))));
    assert.ok(!html.includes("OA 动作"));
  });

  it("业务模块写明动作数与说明", () => {
    const html = library();
    for (const [m, count] of Object.entries({ im: 8, docs: 16, calendar: 5, oa: 7, pms: 10, crm: 9, org: 2 })) {
      const button = html.match(new RegExp(`<button[^>]*data-node-kind="action:${m}"[\\s\\S]*?</button>`))![0];
      assert.ok(button.includes(ACTION_MODULE_META[m as ActionModule].hint), m);
      assert.match(button.replace(/<[^>]+>/g, " "), new RegExp(`${label(m as ActionModule)}\\s+${count}\\b`), m);
    }
  });

  it("按节点名、说明、动作名、动作 ID、动作说明搜索；因动作命中时写出是哪个动作", () => {
    assert.deepEqual(found("回款"), [label("crm")]);
    assert.deepEqual(searchLibrary("回款")[0].items[0].actions, ["登记回款"]);
    assert.deepEqual(found("  CRM_RECORD_payment "), [label("crm")]);
    assert.deepEqual(found("OA 动作"), []);
    assert.deepEqual(found("没有这种节点"), []);
    assert.ok(found("工时").includes(label("pms")) && found("JavaScript").includes("JS 脚本"));
    assert.deepEqual(searchLibrary("CRM 客户").flatMap((g) => g.items)[0].actions, [], "节点名命中时照常显示说明");
  });

  it("拖放数据只认节点库里的条目", () => {
    for (const k of NODE_GROUPS.flatMap((g) => g.kinds)) assert.equal(parseKindKey(kindKey(k)), kindKey(k));
    for (const text of ["", "action:erp", "action:", "gone", "constructor", "crm"]) assert.equal(parseKindKey(text), null, text);
  });
});

describe("新建、复制与名称", () => {
  it("7 种都能新建：写入 module，不选动作也能存草稿；编号用模块名", () => {
    let d = wf([start(), end()]);
    for (const m of ACTION_MODULES) {
      const first = addNode(d, `action:${m}`, { near: null });
      const second = addNode(first.def, `action:${m}`, { at: { x: 4000, y: 4000 }, parentId: null });
      assert.deepEqual([first.id, second.id], [`${m}_1`, `${m}_2`]);
      for (const { def: next, id } of [first, second]) {
        assert.deepEqual(actionOf(next, id).config, { module: m, actionKey: "", args: [] }, "拖放与点击得到相同的节点");
        assert.equal(get(next, id).name, label(m));
      }
      d = second.def;
    }
    assert.deepEqual(validateDefinition(d, { mode: "draft" }).issues, []);
  });

  it("旧节点叫「OA 动作」，不显示成某个模块；模块节点用模块名", () => {
    const old = { ...action("a", "crm_record_payment"), name: "" } as unknown as WorkflowNode;
    assert.equal(nodeKindOf(old), nodeKind("action"));
    assert.deepEqual([nodeKindOf(old).label, nodeTitle(old)], ["OA 动作", "OA 动作"]);
    for (const m of ACTION_MODULES) assert.equal(nodeTitle({ ...moduleNode("a", m), name: " " } as unknown as WorkflowNode), label(m));
  });

  it("复制、跨流程粘贴、撤销都保留 module；旧节点复制后仍没有", () => {
    const d = wf([moduleNode("a", "crm", "crm_record_payment"), action("b", "pms_create_task"), set("c")], ["a>b"]);
    const clip = copyNodes(d, ["a", "b"])!;
    for (const target of [d, wf([start()])]) {
      const pasted = pasteNodes(target, clip, 40);
      assert.deepEqual(pasted.ids, ["crm_1", "action_1"]);
      assert.deepEqual(actionOf(pasted.def, "crm_1").config, { module: "crm", actionKey: "crm_record_payment", args: [] });
      assert.deepEqual(actionOf(pasted.def, "action_1").config, { actionKey: "pms_create_task", args: [] });
      const history = commit(createHistory(target), pasted.def, 0);
      assert.equal(undo(history).present, target);
    }
    const edited = updateNode(d, { ...actionOf(d, "a"), name: "收款" });
    assert.equal(undo(commit(createHistory(d), edited, 0)).present, d);
    assert.equal(actionOf(edited, "a").config.module, "crm");
  });

  it("编辑器拿到的动作都标出所属模块", () => {
    const options = workflowActionOptions();
    assert.equal(options.length, 57);
    assert.ok(options.every((o) => ACTION_MODULES.includes(o.module)));
    assert.equal(options.find((o) => o.key === "inbox_triage_notifications")!.module, "org");
  });
});
