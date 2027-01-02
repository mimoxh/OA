// #238：OA 业务节点在节点库、画布、属性面板与列表里的样子，以及旧版「OA 动作」节点的兼容
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { ActionList } from "@/components/workflow/canvas/action-picker";
import { Inspector } from "@/components/workflow/canvas/inspector";
import { NodeLibrary } from "@/components/workflow/canvas/library";
import { ACTION_MODULES, ACTION_MODULE_META, type ActionModule } from "@/lib/workflow/core/action-modules";
import type { WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { checkDraft } from "@/lib/workflow/editor/checks";
import { commit, createHistory, undo } from "@/lib/workflow/editor/history";
import { NODE_GROUPS, kindKey, nodeKind, nodeKindOf, nodeTitle, parseKindKey, searchLibrary } from "@/lib/workflow/editor/node-catalog";
import { addNode, copyNodes, pasteNodes, updateNode, upgradeActionNode } from "@/lib/workflow/editor/operations";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { workflowActionCatalog, workflowActionOptions } from "@/lib/workflow/server/nodes";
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

describe("属性面板", () => {
  const actions = workflowActionOptions();
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  function inspect(config: object, { canEdit = true, name = "x" } = {}) {
    const definition = wf([start(), { ...raw("x", "action", { args: [], ...config }), name }, end()], ["start>x", "x>end"]);
    const store = createEditorStore({ definition, revision: 0 });
    store.select(["x"]);
    const options = { agents: [], providers: [], actions, connections: [], tools: [], approvalFlows: [], skills: [], databases: [], oaTables: [], subflows: [], canUseSql: true };
    const value = { workflowId: "wf", store, canEdit, options, catalog: workflowActionCatalog(), issues: [], errors: new Map(), labels: (_: string, k: string) => k, statuses: null, canPaste: false, commands: {} } as unknown as EditorContextValue;
    return renderToStaticMarkup(createElement(EditorContext.Provider, { value }, createElement(Inspector)));
  }
  const listed = (module?: ActionModule) => {
    const html = renderToStaticMarkup(createElement(ActionList, { actions, module, value: "", onPick: () => {} }));
    return {
      html,
      keys: [...html.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]),
      groups: [...html.matchAll(/<h3[^>]*>([^<]+)/g)].map((m) => m[1]),
    };
  };

  it("模块节点只列本模块的动作，查询在前，写明动作 ID 与等级", () => {
    const count = { im: 8, docs: 16, calendar: 5, oa: 7, pms: 10, crm: 9, org: 2 };
    for (const m of ACTION_MODULES) {
      const { html, keys, groups } = listed(m);
      const mine = actions.filter((a) => a.module === m);
      assert.equal(keys.length, count[m], m);
      assert.deepEqual(keys, [...mine.filter((a) => a.effect === "read"), ...mine.filter((a) => a.effect === "write")].map((a) => a.key));
      assert.deepEqual(groups, ["查询", "操作"]);
      for (const a of mine) {
        const option = html.match(new RegExp(`<div[^>]*data-action="${a.key}"[\\s\\S]*?(?=<div[^>]*role="(?:option|group)"|$)`))![0];
        assert.deepEqual(text(option).match(/\bL\d\b/g), a.risks.length ? a.risks : ["L0"], a.key);
        assert.ok(text(option).includes(a.label) && text(option).includes(a.key), a.key);
      }
    }
  });

  it("旧节点列出全部动作，按模块再分查询与操作", () => {
    const { keys, groups } = listed();
    assert.deepEqual([...keys].sort(), actions.map((a) => a.key).sort());
    assert.deepEqual(groups, ACTION_MODULES.flatMap((m) => [`${label(m)} · 查询`, `${label(m)} · 操作`]));
  });

  it("旧节点说明当前动作属于哪个模块并可以升级；只读成员只看到说明；没选动作或动作不存在时不能升级", () => {
    const html = inspect({ actionKey: "crm_record_payment" });
    assert.match(text(html), /当前动作属于「CRM 客户商机」/);
    assert.match(html, /<button[^>]*data-upgrade-node="crm"/);
    const readOnly = inspect({ actionKey: "crm_record_payment" }, { canEdit: false });
    assert.match(text(readOnly), /当前动作属于「CRM 客户商机」/);
    assert.ok(!readOnly.includes("data-upgrade-node"));
    for (const actionKey of ["", "gone", "workflow_list"]) assert.ok(!inspect({ actionKey }).includes("data-upgrade-node"), actionKey);
    const tagged = inspect({ module: "crm", actionKey: "crm_record_payment" });
    assert.ok(!tagged.includes("data-upgrade-node") && !tagged.includes("旧版"));
  });

  it("动作不属于本模块：照样显示它和错误，不清空；模块不能在面板里改", () => {
    const html = inspect({ module: "im", actionKey: "crm_record_payment" });
    const trigger = html.match(/<button[^>]*data-wf-field="config\.actionKey"[\s\S]*?<\/button>/)![0];
    assert.match(text(trigger), /登记回款.*L3/);
    assert.match(trigger, /aria-invalid="true"/);
    assert.match(html, /data-field-error[^>]*>动作「登记回款」属于「CRM 客户商机」/);
    assert.ok(!html.includes('data-wf-field="config.module"'));
    assert.match(text(inspect({ module: "im", actionKey: "gone" })), /gone（不可用）/);
  });

  it("动作与模块对不上时列入待补齐，不拦保存；其他节点不受影响", () => {
    const d = wf([start(), moduleNode("x", "im", "im_list_conversations"), moduleNode("y", "im", "crm_get_customer_360"), end()], ["start>x", "x>y", "y>end"]);
    const { blocking, pending } = checkDraft(d, workflowActionCatalog());
    assert.deepEqual(blocking, []);
    assert.deepEqual(pending.map((i) => [i.code, i.nodeId, i.field]), [["module_mismatch", "y", "config.actionKey"]]);
  });
});

describe("旧节点升级", () => {
  const args = [{ key: "amount", value: "nodes.start.count" }];
  const old = (name: string, actionKey = "crm_record_payment") => wf([start(), { ...action("a", actionKey, args), name, position: { x: 8, y: 16 } }, set("ok"), set("no"), end()], ["start>a", "a>ok", "a:rejected>no", "ok>end", "no>end"]);

  it("只多写 module：编号、参数、位置、连线与自定义名称都不变；默认名称改为模块名；一步撤销", () => {
    for (const [name, expected] of [["收款登记", "收款登记"], ["OA 动作", "CRM 客户商机"], ["", ""]]) {
      const d = old(name);
      const next = upgradeActionNode(d, "a");
      assert.deepEqual(next, { ...d, nodes: d.nodes.map((n) => (n.id === "a" ? { ...n, name: expected, config: { module: "crm", actionKey: "crm_record_payment", args } } : n)) });
      assert.equal(next.edges, d.edges);
      assert.equal(undo(commit(createHistory(d), next, 0)).present, d);
      assert.equal(upgradeActionNode(next, "a"), next, "已经升级过");
    }
  });

  it("没选动作、动作不存在、不是 OA 动作节点：原样返回", () => {
    for (const d of [old("OA 动作", ""), old("OA 动作", "gone"), old("OA 动作", "workflow_list")]) assert.equal(upgradeActionNode(d, "a"), d);
    const d = old("x");
    for (const id of ["ok", "nope"]) assert.equal(upgradeActionNode(d, id), d);
  });

  it("换动作、改参数不会写入 module；换成只读动作时去掉「未通过」的连线", () => {
    const d = old("x");
    const node = actionOf(d, "a");
    const read = updateNode(d, { ...node, config: { ...node.config, actionKey: "crm_get_customer_360" } });
    assert.ok(!("module" in actionOf(read, "a").config));
    assert.deepEqual(read.edges.filter((e) => e.source === "a").map((e) => e.target), ["ok"]);
  });
});
