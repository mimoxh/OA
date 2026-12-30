// PRJ001-31 A6：撤销栈、编辑器状态，以及变量选择器与校验规则的一致性
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import { availableReferences } from "@/lib/workflow/core/validate";
import { HISTORY_LIMIT, MERGE_WINDOW_MS, commit, createHistory, redo, undo } from "@/lib/workflow/editor/history";
import { addNode, removeElements } from "@/lib/workflow/editor/operations";
import { referenceText } from "@/lib/workflow/editor/references";
import { createEditorStore, isDirty } from "@/lib/workflow/editor/store";
import { ai, brief, cond, def, each, end, set, start, until } from "./core/helpers";

describe("撤销栈", () => {
  it("至少能退回 50 步，再全部重做", () => {
    assert.ok(HISTORY_LIMIT >= 50);
    let h = createHistory(0);
    for (let i = 1; i <= 60; i++) h = commit(h, i, i);
    for (let i = 0; i < 60; i++) h = undo(h);
    assert.equal(h.present, 0);
    assert.equal(undo(h), h);
    for (let i = 0; i < 60; i++) h = redo(h);
    assert.equal(h.present, 60);
    assert.equal(redo(h), h);
  });
  it("超过上限丢掉最早的，新修改清空重做", () => {
    let h = createHistory(0);
    for (let i = 1; i <= HISTORY_LIMIT + 5; i++) h = commit(h, i, i);
    assert.deepEqual([h.past.length, h.past[0]], [HISTORY_LIMIT, 5]);
    h = commit(undo(h), -1, 0);
    assert.equal(h.future.length, 0);
  });
  it("同一字段连续输入并为一步，停顿、换字段或撤销后另起一步；一次拖动不限时长", () => {
    const run = (steps: [number, string?][]) => steps.reduce((h, [at, key], i) => commit(h, i + 1, at, key), createHistory(0)).past.length;
    assert.equal(run([[0, "a"], [MERGE_WINDOW_MS, "a"], [MERGE_WINDOW_MS * 2, "a"]]), 1);
    assert.equal(run([[0, "a"], [MERGE_WINDOW_MS + 1, "a"]]), 2);
    assert.equal(run([[0, "a"], [1, "b"], [2]]), 3);
    assert.equal(run([[0, "drag:1"], [60_000, "drag:1"], [60_001, "drag:2"]]), 2);
    const h = commit(undo(commit(createHistory(0), 1, 0, "a")), 2, 1, "a");
    assert.deepEqual(h.past, [0]);
  });
});

const BASE = def([start(), end()], ["start>end"]) as unknown as WorkflowDefinition;

describe("编辑器状态", () => {
  it("撤销回已保存的内容就不算有改动；删掉的节点不再选中", () => {
    const store = createEditorStore({ definition: BASE, revision: 3 });
    const added = addNode(BASE, "ai", { near: null });
    store.commit(added.def, { select: [added.id] });
    assert.deepEqual([isDirty(store.getState()), [...store.getState().selection.nodes]], [true, ["ai_1"]]);
    store.undo();
    assert.deepEqual([isDirty(store.getState()), store.getState().selection.nodes.size], [false, 0]);
    store.redo();
    store.markSaved(store.definition, 4);
    assert.deepEqual([isDirty(store.getState()), store.getState().revision], [false, 4]);
    store.select(["ai_1"], ["e0"]);
    store.commit(removeElements(store.definition, ["ai_1"], ["e0"]));
    assert.deepEqual([store.getState().selection.nodes.size, store.getState().selection.edges.size, isDirty(store.getState())], [0, 0, true]);
  });
  it("恢复上次没保存的内容，可以撤销回服务端的草稿", () => {
    const recovered = addNode(BASE, "ai", { near: null }).def;
    const store = createEditorStore({ definition: BASE, revision: 3, recovered });
    assert.deepEqual([store.definition, isDirty(store.getState())], [recovered, true]);
    store.undo();
    assert.deepEqual([store.definition, isDirty(store.getState())], [BASE, false]);
  });
  it("没有变化时不通知订阅者", () => {
    const store = createEditorStore({ definition: BASE, revision: 0 });
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.commit(BASE);
    store.undo();
    store.select([]);
    assert.equal(calls, 0);
    store.select(["start"]);
    off();
    store.select([]);
    assert.equal(calls, 1);
  });
});

describe("变量选择器", () => {
  const nodes = [
    start([{ key: "topic", type: { type: "string" } }, { key: "note", type: { type: "string" }, required: false }, { key: "rows", type: { type: "array", items: { type: "string" } } }]),
    ai("p", ""),
    cond("c"),
    ai("a", ""),
    each("l", "nodes.start.rows"),
    set("x", "", { type: "any" }, "l"),
    until("w", "", 3),
    ai("z", ""),
    end(),
  ];
  const edges = ["start>p", "p>c", "c:yes>a", "c:else>l", "a>w", "l>w", "w>z", "z>end"];
  const d = def(nodes, edges) as unknown as WorkflowDefinition;
  const offered = (id: string, field: string) => availableReferences(d, id, field).map((r) => referenceText(r, false));

  it("只列上游，条件分支之后带 default()，选填输入带 default()", () => {
    assert.deepEqual(offered("z", "config.prompt"), [
      "nodes.start.topic",
      'default(nodes.start.note, "")',
      "nodes.start.rows",
      "nodes.p.text",
      "nodes.c.branch",
      'default(nodes.a.text, "")',
      "default(nodes.l.count, 0)",
      'default(nodes.l.results, "")',
      "nodes.w.count",
      'nodes.w.last',
    ]);
  });
  it("循环变量只在循环体内；每轮结束时能用循环体的结果", () => {
    assert.ok(offered("x", "config.fields.0.value").includes("loops.l.index"));
    assert.ok(!offered("l", "config.items").some((r) => r.includes("loops.") || r.includes("nodes.x")));
    assert.ok(offered("l", "config.result").includes("nodes.x.v"));
    assert.ok(offered("w", "config.continueWhen").includes('default(loops.w.previous, "")'));
  });
  it("列出的每个变量插进去都能通过校验", () => {
    for (const [i, id] of [[7, "z"], [3, "a"]] as const) {
      for (const ref of availableReferences(d, id, "config.prompt")) {
        const text = `前文 ${referenceText(ref, true)}`;
        assert.deepEqual(brief(def(nodes.map((n, j) => (j === i ? ai(id, text) : n)), edges)), [], text);
      }
    }
    for (const field of ["continueWhen", "result"] as const) {
      for (const ref of availableReferences(d, "w", `config.${field}`)) {
        const value = field === "result" ? referenceText(ref, false) : `${referenceText(ref, false)} == null`;
        const node = until("w", field === "result" ? "true" : value, 3, field === "result" ? value : "");
        assert.deepEqual(brief(def(nodes.map((n) => (n.id === "w" ? node : n)), edges)), [], value);
      }
    }
  });
});
