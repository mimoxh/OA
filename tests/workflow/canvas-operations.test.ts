// PRJ001-31 A6：画布操作的纯函数，新建、连线、循环容器、复制粘贴、对齐分布与自动布局
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { LOOP_ORIGIN, absolutePosition, absoluteRect, clearestCorner, indexNodes, nodeSize, overlaps } from "@/lib/workflow/editor/geometry";
import { autoLayout, readingOrder } from "@/lib/workflow/editor/layout";
import { addNode, addProblem, alignNodes, connect, connectProblem, copyNodes, distributeNodes, loopAt, moveNodes, nextSteps, pasteNodes, removeElements, resizeLoop, setParent, updateNode } from "@/lib/workflow/editor/operations";
import { outletsOf } from "@/lib/workflow/editor/node-catalog";
import { ai, cond, def, each, end, raw, set, start } from "./core/helpers";

type Raw = Parameters<typeof def>[0][number];
const at = (n: Raw, x: number, y: number): Raw => ({ ...n, position: { x, y } });
const wf = (nodes: Raw[], edges: string[] = []) => def(nodes, edges) as unknown as WorkflowDefinition;
const get = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id)!;
const abs = (d: WorkflowDefinition, id: string) => absolutePosition(indexNodes(d), get(d, id));
const links = (d: WorkflowDefinition) => d.edges.map((e) => `${e.source}${e.sourceHandle ? `:${e.sourceHandle}` : ""}>${e.target}`);
const valid = (d: WorkflowDefinition) => assert.deepEqual(validateDefinition(d, { mode: "draft" }).issues, []);

describe("新建与删除", () => {
  it("新节点的 id 不重复，放在选中节点右边且不压住别的节点", () => {
    let d = wf([start(), at(end(), 300, 0)], ["start>end"]);
    for (const expected of ["ai_1", "ai_2", "ai_3"]) {
      const added = addNode(d, "ai", { near: "start" });
      assert.equal(added.id, expected);
      d = added.def;
    }
    const rects = d.nodes.map((n) => absoluteRect(indexNodes(d), n));
    rects.forEach((a, i) => rects.slice(i + 1).forEach((b) => assert.equal(overlaps(a, b), false)));
    valid(d);
  });

  it("每种节点新建后都能存草稿；开始只能有一个", () => {
    let d = wf([]);
    for (const type of ["start", "end", "ai", "condition", "transform", "loop", "action", "http", "mcp", "skill", "approval"] as const) d = addNode(d, type, { near: null }).def;
    valid(d);
    assert.match(addProblem(d, "start")!, /只能有一个/);
    assert.equal(addProblem(d, "end"), null);
  });

  it("写动作、审批与 Skill 有「通过」「未通过」两个出口；改成只读动作时未通过的连线去掉", () => {
    const write = raw("w", "action", { actionKey: "pms_create_task", args: [] });
    let d = wf([write, set("a"), set("b")]);
    d = connect(d, { source: "w", target: "a" });
    d = connect(d, { source: "w", sourceHandle: "rejected", target: "b" });
    assert.deepEqual(links(d), ["w>a", "w:rejected>b"]);
    assert.deepEqual(nextSteps(d, get(d, "w")).map((s) => [s.label, s.edges.length]), [["通过", 1], ["未通过", 1]]);
    assert.match(connectProblem(d, { source: "a", sourceHandle: "rejected", target: "b" })!, /出口/);
    const read = { ...get(d, "w"), config: { actionKey: "pms_list_tasks", args: [] } } as WorkflowDefinition["nodes"][number];
    assert.deepEqual(links(updateNode(d, read)), ["w>a"]);
    for (const type of ["approval", "skill"] as const) assert.deepEqual(outletsOf(get(addNode(wf([]), type, { near: null }).def, `${type}_1`)).map((o) => o.id), [null, "rejected"]);
  });

  it("拖进循环时坐标换算成相对循环，循环随之撑大；结束节点留在顶层", () => {
    const d = wf([at(each("l", ""), 400, 200)]);
    const inside = addNode(d, "ai", { at: { x: 640, y: 280 }, parentId: loopAt(d, { x: 640, y: 280 }) });
    assert.equal(get(inside.def, inside.id).parentId, "l");
    assert.deepEqual(abs(inside.def, inside.id), { x: 640, y: 280 });
    const size = nodeSize(get(inside.def, "l"));
    assert.ok(size.width >= 240 + 208 && size.height >= 80 + 56, JSON.stringify(size));
    const e = addNode(d, "end", { at: { x: 640, y: 280 }, parentId: "l" });
    assert.equal(get(e.def, e.id).parentId, undefined);
  });

  it("删除循环连同循环体与相关连线，删除条件分支连同它的连线", () => {
    const d = wf([start(), each("l", ""), set("a", "1", undefined, "l"), set("b", "1", undefined, "l"), end()], ["start>l", "l>end", "a>b"]);
    const r = removeElements(d, ["l"]);
    assert.deepEqual([r.nodes.map((n) => n.id), r.edges], [["start", "end"], []]);
    assert.deepEqual(links(removeElements(d, [], ["e2"])), ["start>l", "l>end"]);
    assert.equal(removeElements(d, []), d);

    const c = wf([cond("c"), set("a"), set("b")], ["c:yes>a", "c:else>b"]);
    const node = get(c, "c") as Extract<WorkflowNode, { type: "condition" }>;
    assert.deepEqual(outletsOf(node).map((o) => o.id), ["yes", "else"]);
    assert.deepEqual(links(updateNode(c, { ...node, config: { branches: [] } })), ["c:else>b"]);
  });
});

describe("连线", () => {
  const d = wf([start(), cond("c"), set("a"), set("b"), each("l", ""), set("x", "1", undefined, "l"), end()], ["start>c", "c:yes>a", "a>b"]);
  it("允许并行与汇聚", () => {
    assert.deepEqual(links(connect(connect(d, { source: "start", target: "b" }), { source: "c", sourceHandle: "else", target: "b" })).slice(3), ["start>b", "c:else>b"]);
    // 普通节点的出口没有名字，RF 传来的空出口不写进定义
    assert.equal("sourceHandle" in connect(d, { source: "b", sourceHandle: null, target: "end" }).edges[3], false);
  });
  const refused: [string, Parameters<typeof connectProblem>[1], RegExp][] = [
    ["自环", { source: "a", target: "a" }, /自己/],
    ["成环", { source: "b", target: "c" }, /环/],
    ["跨循环边界", { source: "l", target: "x" }, /循环边界/],
    ["连入开始", { source: "a", target: "start" }, /开始/],
    ["从结束连出", { source: "end", target: "a" }, /结束/],
    ["条件没有指定出口", { source: "c", target: "b" }, /分支/],
    ["重复", { source: "a", target: "b" }, /已经/],
  ];
  for (const [name, c, message] of refused) {
    it(`拒绝：${name}`, () => {
      assert.match(connectProblem(d, c)!, message);
      assert.equal(connect(d, c), d);
    });
  }
});

describe("循环容器", () => {
  const d = wf([at(start(), 0, 0), at(set("a"), 500, 260), at(each("l", ""), 400, 200), at(end(), 900, 0)], ["start>a", "a>end", "start>l"]);
  it("移入移出保持画面位置，跨边界的连线断开并计数", () => {
    const into = setParent(d, ["a"], "l");
    assert.deepEqual([into.cut, links(into.def), get(into.def, "a").parentId], [2, ["start>l"], "l"]);
    assert.deepEqual(abs(into.def, "a"), { x: 500, y: 260 });
    const out = setParent(into.def, ["a"], null);
    assert.deepEqual([out.cut, get(out.def, "a").parentId, abs(out.def, "a")], [0, undefined, { x: 500, y: 260 }]);
    valid(out.def);
  });
  it("开始、结束与超过层数的循环不能移入", () => {
    assert.equal(setParent(d, ["start", "end"], "l").def, d);
    const nested = wf([each("l1", ""), each("l2", "", "", "l1"), each("l3", ""), each("l4", "", "", "l3")]);
    assert.equal(setParent(nested, ["l3"], "l2").def, nested);
    assert.equal(setParent(nested, ["l3"], "l1").def, nested);
    assert.equal(get(setParent(nested, ["l4"], "l1").def, "l4").parentId, "l1");
    assert.equal(setParent(nested, ["l1"], "l2").def, nested);
  });
  it("子节点不越过标题栏，循环不能缩到小于内容；移动循环不改子节点的相对坐标", () => {
    const inner = setParent(d, ["a"], "l").def;
    const pushed = moveNodes(inner, new Map([["a", { x: -50, y: -50 }]]));
    assert.deepEqual(get(pushed, "a").position, LOOP_ORIGIN);
    const small = nodeSize(get(resizeLoop(inner, "l", { width: 10, height: 10 }), "l"));
    assert.ok(small.width >= 100 + 208, JSON.stringify(small));
    const moved = moveNodes(inner, new Map([["l", { x: 0, y: 0 }]]));
    assert.equal(get(moved, "a"), get(inner, "a"));
    assert.equal(moveNodes(inner, new Map([["l", { x: 400, y: 200 }]])), inner);
  });
});

describe("复制粘贴", () => {
  it("换新 id，内部引用与连线跟着改，外部引用保留", () => {
    const d = wf(
      [start(), set("a", "nodes.start.count"), ai("b", '数 {{ nodes.a.v }}，原文 nodes.a.v {{ "nodes.a.v" }} {{ nodes["a"].v }}'), each("l", "nodes.start.count"), set("x", "loops.l.index + nodes.a.v", undefined, "l"), end()],
      ["start>a", "a>b", "a>l", "b>end", "l>end"],
    );
    const { def: next, ids } = pasteNodes(d, copyNodes(d, ["start", "a", "b", "l"])!, 40);
    assert.deepEqual(ids, ["transform_1", "ai_1", "loop_1"]);
    assert.deepEqual(links(next).slice(5), ["transform_1>ai_1", "transform_1>loop_1"]);
    const config = (id: string) => JSON.stringify(get(next, id).config);
    assert.match(config("transform_1"), /nodes\.start\.count/);
    assert.equal((get(next, "ai_1") as Extract<WorkflowNode, { type: "ai" }>).config.prompt, '数 {{ nodes.transform_1.v }}，原文 nodes.a.v {{ "nodes.a.v" }} {{ nodes["transform_1"].v }}');
    assert.match(config("transform_2"), /loops\.loop_1\.index \+ nodes\.transform_1\.v/);
    assert.equal(get(next, "transform_2").parentId, "loop_1");
  });
  it("只选中开始节点时没有可复制的内容", () => assert.equal(copyNodes(wf([start()]), ["start"]), null));
  it("粘贴进循环", () => {
    const d = wf([at(set("a"), 40, 40), at(each("l", ""), 400, 0)]);
    const { def: next, ids } = pasteNodes(d, copyNodes(d, ["a"])!, 0, "l");
    assert.equal(get(next, ids[0]).parentId, "l");
    valid(next);
  });
});

describe("对齐与分布", () => {
  const d = wf([at(set("a"), 0, 0), at(set("b"), 30, 100), at(set("c"), 90, 500), at(cond("k"), 300, 40)]);
  it("六种对齐", () => {
    const xy = (mode: Parameters<typeof alignNodes>[2]) => ["a", "b", "k"].map((id) => abs(alignNodes(d, ["a", "b", "k"], mode), id));
    assert.deepEqual(xy("left").map((p) => p.x), [0, 0, 0]);
    assert.deepEqual(xy("right").map((p) => p.x), [300, 300, 300]);
    assert.deepEqual(xy("center").map((p) => p.x), [150, 150, 150]);
    assert.deepEqual(xy("top").map((p) => p.y), [0, 0, 0]);
    // a、b 高 56，k 高 112；选区为 0 到 156
    assert.deepEqual(xy("bottom").map((p) => p.y), [100, 100, 44]);
    assert.deepEqual(xy("middle").map((p) => p.y), [50, 50, 22]);
  });
  it("等距分布保持首尾不动", () => {
    const r = distributeNodes(d, ["a", "b", "c"], "vertical");
    assert.deepEqual(["a", "b", "c"].map((id) => abs(r, id).y), [0, 250, 500]);
    assert.equal(distributeNodes(d, ["a", "b"], "vertical"), d);
  });
});

describe("自动布局与阅读顺序", () => {
  const d = wf(
    [end(), start(), cond("c"), set("yes"), set("no"), each("l", ""), set("y", "1", undefined, "l"), set("x", "1", undefined, "l")],
    ["start>c", "c:yes>yes", "c:else>no", "yes>l", "no>end", "l>end", "x>y"],
  );
  it("连线都从左到右，同层互不重叠，分支按出口顺序上下排列", () => {
    const r = autoLayout(d);
    const nodes = indexNodes(r);
    for (const e of r.edges) {
      const [s, t] = [absoluteRect(nodes, get(r, e.source)), absoluteRect(nodes, get(r, e.target))];
      assert.ok(s.x + s.width < t.x, `${e.source} 应在 ${e.target} 左边`);
    }
    r.nodes.forEach((a, i) => r.nodes.slice(i + 1).forEach((b) => a.parentId === b.parentId && assert.equal(overlaps(absoluteRect(nodes, a), absoluteRect(nodes, b)), false, `${a.id} ${b.id}`)));
    assert.ok(abs(r, "yes").y < abs(r, "no").y);
    const [loop, child] = [absoluteRect(nodes, get(r, "l")), absoluteRect(nodes, get(r, "y"))];
    assert.ok(child.x + child.width <= loop.x + loop.width && child.y + child.height <= loop.y + loop.height);
    assert.equal(autoLayout(r), r);
    valid(r);
  });
  it("有环也能排完", () => {
    const loop = wf([set("a"), set("b"), set("c")], ["a>b", "b>c", "c>a"]);
    assert.equal(new Set(autoLayout(loop).nodes.map((n) => n.position.x)).size, 3);
  });
  it("列表按执行先后，循环体紧跟循环并缩进", () => {
    assert.deepEqual(readingOrder(d).map(({ node, depth }) => `${depth}${node.id}`), ["0start", "0c", "0yes", "0no", "0l", "1x", "1y", "0end"]);
  });
});

describe("缩略图避让", () => {
  const canvas = { width: 800, height: 400 };
  const size = { width: 160, height: 110 };
  const at = (x: number, y: number) => ({ x, y, width: 208, height: 56 });
  const pick = (...nodes: ReturnType<typeof at>[]) => clearestCorner(canvas, size, nodes, { margin: 15, top: 72 });
  it("默认右下角；被节点占用时换到空着的角；都占用时选挡得最少的", () => {
    assert.equal(pick(), "bottom-right");
    assert.equal(pick(at(300, 180)), "bottom-right");
    assert.equal(pick(at(600, 330)), "bottom-left");
    assert.equal(pick(at(600, 330), at(20, 330)), "top-right");
    assert.equal(pick(at(600, 330), at(20, 330), at(600, 90)), "top-left");
    assert.equal(pick(at(600, 330), at(20, 330), at(600, 90), at(150, 90)), "top-left");
  });
});
