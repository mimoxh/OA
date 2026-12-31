// PRJ001-31 A2：流程定义校验。草稿期拦非法引用与表达式错误；试运行 / 送审再查完整性、图结构、阶段能力与规模
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { build } from "esbuild";
import * as limits from "@/lib/workflow/core/limits";
import { parseDefinitionJson } from "@/lib/workflow/core/schema";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { action, ai, brief, catalog, cond, def, each, end, issuesOf, num, raw, set, start, str, until } from "./helpers";

const FULL = ["trial", "publish"] as const;
const chain = (value: string, type: unknown = num) => def([start(), set("a", "1"), set("b", value, type), end()], ["start>a", "a>b", "b>end"]);
const F = "config.fields.0.value";

it("上限常量与规格一致", () => {
  assert.deepEqual(
    [limits.MAX_NODES, limits.MAX_EDGES, limits.MAX_DEFINITION_BYTES, limits.MAX_NODE_PAYLOAD_BYTES, limits.MAX_FOREACH_ITEMS, limits.MAX_WHILE_ITERATIONS, limits.MAX_LOOP_DEPTH, limits.MAX_NODE_EXECUTIONS, limits.MAX_ACTIVE_MS, limits.MAX_AI_CALLS],
    [100, 200, 512 * 1024, 64 * 1024, 100, 20, 2, 500, 30 * 60_000, 30],
  );
});

describe("合法流程", () => {
  it("串行 / 条件 / 并行 / 循环 / AI / 只读动作的完整流程，三种模式都通过并返回定义", () => {
    const d = def(
      [
        start([{ key: "topic", type: str }, { key: "items", type: { type: "array", items: { type: "object", fields: [{ key: "price", type: num }] } } }, { key: "memo", type: str, required: false }]),
        action("q", "task.list", [{ key: "keyword", value: "nodes.start.topic" }]),
        cond("c", "nodes.q.total > 0"),
        ai("w", "主题 {{ nodes.start.topic }}，备注 {{ nodes.start.memo }}，共 {{ nodes.q.total }} 条"),
        each("l", "nodes.start.items", "nodes.p.v"),
        set("p", "loops.l.item.price * 2 + loops.l.index", num, "l"),
        set("m", `default(nodes.w.text, "无")`, str),
        end("nodes.m.v + str(len(nodes.l.results)) + default(nodes.start.memo, '')"),
      ],
      ["start>q", "q>c", "c:yes>w", "c:else>m", "w>m", "start>l", "m>end", "l>end"],
    );
    for (const mode of ["draft", ...FULL] as const) {
      const r = validateDefinition(d, { mode, actions: catalog });
      assert.deepEqual(r.issues, [], mode);
      assert.equal(r.ok, true);
      assert.equal(r.ok && r.definition.nodes.length, 8);
    }
  });
});

describe("草稿期：引用", () => {
  it("引用下游、并行的兄弟、自己：not_upstream", () => {
    assert.deepEqual(brief(def([start(), set("a", "nodes.b.v"), set("b")], ["start>a", "a>b"])), [`a|${F}|not_upstream`]);
    assert.deepEqual(brief(def([start(), set("a", "nodes.b.v"), set("b")], ["start>a", "start>b"])), [`a|${F}|not_upstream`]);
    assert.deepEqual(brief(chain("nodes.b.v")), [`b|${F}|not_upstream`]);
    assert.deepEqual(brief(chain("default(nodes.end.v, 1)")), [`b|${F}|not_upstream`], "default() 不能放行非上游");
  });

  it("另一条件分支：汇合后须加 default()，分支之间互不可见", () => {
    const d = (v: string) => def([start(), cond("c"), set("a"), set("b"), set("t", v)], ["start>c", "c:yes>a", "c:else>b", "a>t", "b>t"]);
    assert.deepEqual(brief(d("nodes.a.v")), [`t|${F}|needs_default`]);
    assert.deepEqual(brief(d("nodes.a.v + default(nodes.b.v, 0)")), [`t|${F}|needs_default`]);
    assert.deepEqual(brief(d("default(nodes.a.v, nodes.b.v)")), [`t|${F}|needs_default`], "备用值本身也要能取到");
    assert.deepEqual(brief(d("default(nodes.a.v, default(nodes.b.v, 0))")), []);
  });

  it("并行汇聚后可直接引用每条并行分支", () => {
    assert.deepEqual(brief(def([start(), set("a"), set("b"), set("t", "nodes.a.v + nodes.b.v")], ["start>a", "start>b", "a>t", "b>t"])), []);
  });

  it("不存在的节点、不存在的字段、嵌套字段", () => {
    assert.deepEqual(brief(chain("nodes.zz.v")), [`b|${F}|unknown_node`]);
    assert.deepEqual(brief(chain("nodes.a.zz")), [`b|${F}|unknown_field`]);
    assert.deepEqual(brief(chain("default(nodes.a.zz, 1)")), [`b|${F}|unknown_field`]);
    assert.deepEqual(brief(chain("nodes.a.v.zz")), [`b|${F}|type_mismatch`]);
    assert.deepEqual(brief(chain("nodes[nodes.a.v]")), [`b|${F}|unknown_identifier`]);
  });

  it("循环：体外引用循环变量或体内节点、体内引用别的循环或所在循环的输出", () => {
    const d = (over: { p?: string; q?: string; t?: string; items?: string; result?: string }) =>
      def(
        [start([{ key: "xs", type: { type: "array", items: num } }]), each("l", over.items ?? "nodes.start.xs", over.result ?? "nodes.p.v"), set("p", over.p ?? "loops.l.item", num, "l"), each("k", "nodes.start.xs"), set("q", over.q ?? "loops.k.item", num, "k"), set("t", over.t ?? "nodes.l.count", num)],
        ["start>l", "l>k", "k>t"],
      );
    assert.deepEqual(brief(d({})), []);
    assert.deepEqual(brief(d({ t: "loops.l.item" })), [`t|${F}|loop_scope`]);
    assert.deepEqual(brief(d({ t: "default(loops.l.item, 1)" })), [`t|${F}|loop_scope`]);
    assert.deepEqual(brief(d({ t: "nodes.p.v" })), [`t|${F}|loop_scope`]);
    assert.deepEqual(brief(d({ q: "loops.l.item" })), [`q|${F}|loop_scope`]);
    assert.deepEqual(brief(d({ q: "nodes.p.v" })), [`q|${F}|loop_scope`]);
    assert.deepEqual(brief(d({ p: "nodes.l.count" })), [`p|${F}|not_upstream`]);
    assert.deepEqual(brief(d({ items: "loops.l.item" })), ["l|config.items|loop_scope"]);
    assert.deepEqual(brief(d({ p: "loops.zz.item" })), [`p|${F}|unknown_node`]);
    assert.deepEqual(brief(d({ p: "loops.start.item" })), [`p|${F}|unknown_node`]);
    assert.deepEqual(brief(d({ p: "loops.l.zz" })), [`p|${F}|unknown_field`]);
    assert.deepEqual(brief(d({ q: "nodes.l.results[0] + nodes.start.xs[1]" })), [], "体内可用循环之前的节点");
  });

  it("循环体末尾的 result：条件分支里的节点须加 default()，结果类型传到循环输出", () => {
    const d = (result: string, t = "nodes.l.results[0]") =>
      def([start([{ key: "xs", type: { type: "array", items: num } }]), each("l", "nodes.start.xs", result), cond("c", "loops.l.index > 0", "l"), set("p", "1", num, "l"), set("t", t)], ["start>l", "c:yes>p", "l>t"]);
    assert.deepEqual(brief(d("nodes.p.v")), ["l|config.result|needs_default"]);
    assert.deepEqual(brief(d("default(nodes.p.v, 0)")), []);
    assert.deepEqual(brief(d("'x'")), [`t|${F}|type_mismatch`]);
  });

  it("条件循环：可用上一轮结果（第一轮为空）", () => {
    const d = (p: string) => def([start(), until("l", "nodes.p.v < 3", 5, "nodes.p.v"), set("p", p, num, "l"), set("t", "nodes.l.last")], ["start>l", "l>t"]);
    assert.deepEqual(brief(d("default(loops.l.previous, 0) + 1")), []);
    assert.deepEqual(brief(d("loops.l.previous + 1")), [`p|${F}|nullable`]);
  });
});

describe("草稿期：表达式", () => {
  it("类型不匹配：运算、比较、条件、声明类型、函数参数、遍历对象、动作参数", () => {
    for (const v of ["nodes.start.topic * 2", "nodes.start.topic + 1", "nodes.start.count == 'x'", "nodes.start.count < 'x'", "!nodes.start.count", "nodes.start.count ? 1 : 2", "len(nodes.start.count)", "nodes.start.count && true", "nodes.start.topic", "abs('x')"]) assert.deepEqual(brief(chain(v)), [`b|${F}|type_mismatch`], v);
    assert.deepEqual(brief(def([start(), cond("c", "nodes.start.count")], ["start>c"])), ["c|config.branches.0.when|type_mismatch"]);
    assert.deepEqual(brief(def([start(), each("l", "nodes.start.count")], ["start>l"])), ["l|config.items|type_mismatch"]);
    assert.deepEqual(brief(def([start(), action("q", "task.list", [{ key: "keyword", value: "nodes.start.count" }])], ["start>q"])), ["q|config.args.0.value|type_mismatch"]);
  });

  it("选填字段可能为空：运算前须 default()，判空与模板可直接用", () => {
    const d = (v: string, type: unknown = num) => def([start([{ key: "n", type: num, required: false }]), set("a", v, type)], ["start>a"]);
    assert.deepEqual(brief(d("nodes.start.n + 1")), [`a|${F}|nullable`]);
    assert.deepEqual(brief(d("nodes.start.n")), [`a|${F}|nullable`]);
    assert.deepEqual(brief(d("default(nodes.start.n, 0) + 1")), []);
    assert.deepEqual(brief(d("nodes.start.n == null", { type: "boolean" })), []);
  });

  it("语法错误带位置；未知函数、参数个数、未知变量", () => {
    const [i] = issuesOf(chain("1 +"));
    assert.deepEqual([i.nodeId, i.field, i.code, i.pos], ["b", F, "syntax", 3]);
    assert.deepEqual(brief(chain("eval('1')")), [`b|${F}|unknown_function`]);
    assert.deepEqual(brief(chain("abs(1, 2)")), [`b|${F}|type_mismatch`]);
    assert.deepEqual(brief(chain("process.env")), [`b|${F}|unknown_identifier`]);
    assert.deepEqual(brief(def([start(), ai("w", "你好 {{ nodes.zz.v }} {{ 1 + }}")], ["start>w"])), ["w|config.prompt|syntax"]);
    assert.deepEqual(brief(def([start(), ai("w", "你好 {{ nodes.zz.v }}")], ["start>w"])), ["w|config.prompt|unknown_node"]);
  });

  it("__proto__ / constructor / prototype 与超长、超深", () => {
    for (const k of ["__proto__", "constructor", "prototype"]) {
      for (const v of [`nodes.a.${k}`, `nodes.${k}.v`, `nodes.a["${k}"]`]) assert.deepEqual(brief(chain(v)), [`b|${F}|forbidden`], v);
      assert.deepEqual(brief(def([start([{ key: k, type: num }])], [])), ["start|config.fields.0.key|invalid_schema"]);
      assert.deepEqual(brief(def([set(k)], [])), [`${k}|id|invalid_schema`]);
    }
    assert.deepEqual(brief(chain("1".padEnd(2001))), [`b|${F}|expression_limit`]);
    assert.deepEqual(brief(chain("(".repeat(40) + "1" + ")".repeat(40))), [`b|${F}|expression_limit`]);
  });

  it("一次报出多个节点的错误，各自定位", () => {
    assert.deepEqual(brief(def([start(), set("a", "nodes.zz.v"), set("b", "'x'"), end("nodes.a.q")], ["start>a", "a>b", "b>end"])), [`a|${F}|unknown_node`, `b|${F}|type_mismatch`, "end|config.outputs.0.value|unknown_field"]);
  });

  it("错误条数封顶", () => {
    assert.equal(issuesOf(def([ai("w", "{{ x }}".repeat(1000))], [])).length, limits.MAX_ISSUES);
    assert.equal(issuesOf({ schemaVersion: 1, nodes: Array(1000).fill(1), edges: [] }).length, limits.MAX_ISSUES);
  });

  it("没填完的草稿可以保存，空表达式不报错", () => {
    assert.deepEqual(brief(def([], [])), []);
    assert.deepEqual(brief(def([start(), ai("w", ""), set("x", ""), cond("c", ""), each("l", ""), action("q", "")], [])), []);
    assert.deepEqual(brief(def([start(), set("a", "nodes.start.count"), set("b")], ["start>a", "a>b", "b>a"])), [], "环在草稿期不拦");
  });
});

describe("结构", () => {
  it("未知节点类型、多余字段、不支持的版本", () => {
    assert.deepEqual(brief(def([raw("x", "shell", {})], [])), ["x|type|unknown_node_type"]);
    assert.deepEqual(brief(def([raw("x", "ai", { prompt: "", output: { mode: "text" }, extra: 1 })], [])), ["x|config|invalid_schema"]);
    assert.deepEqual(brief({ ...def([], []), schemaVersion: 2 }), ["|schemaVersion|unsupported_version"]);
    for (const bad of [null, 1, "x", [], {}]) assert.equal(validateDefinition(bad, { mode: "draft" }).ok, false);
  });

  it("重复 id、重复字段、坏连线、跨循环连线、坏的父节点", () => {
    assert.deepEqual(brief(def([set("a"), set("a")], [])), ["a|id|duplicate_id"]);
    assert.deepEqual(brief(def([start([{ key: "x", type: num }, { key: "x", type: num }])], [])), ["start|config.fields.1.key|duplicate_key"]);
    for (const e of ["a>zz", "zz>a", "a:yes>b", "c>b", "c:zz>b", "a>start", "end>a", "a>p", "p>a"]) {
      const [i, ...rest] = issuesOf(def([start(), set("a"), set("b"), cond("c"), end(), each("l", ""), set("p", "1", num, "l")], [e]));
      assert.deepEqual([i?.code, i?.edgeId, rest.length], ["invalid_edge", "e0", 0], e);
    }
    assert.deepEqual(brief(def([set("a"), set("b", "1", num, "a"), set("d", "1", num, "zz")], [])), ["b|parentId|invalid_parent", "d|parentId|invalid_parent"]);
    assert.deepEqual(brief(def([each("l", "", "", "k"), each("k", "", "", "l")], [])), ["l|parentId|invalid_parent", "k|parentId|invalid_parent"]);
  });

  it("定义超过 512 KB、嵌套过深直接拒绝，三种模式一样", () => {
    const big = def([start(), ai("w", "中".repeat(180_000))], ["start>w"]);
    let deep: unknown = num;
    for (let i = 0; i < 20_000; i++) deep = { type: "array", items: deep };
    for (const mode of ["draft", ...FULL] as const) {
      assert.deepEqual(brief(big, { mode }), ["||definition_too_large"]);
      assert.deepEqual(brief(def([start([{ key: "x", type: deep }])], []), { mode }), ["||invalid_schema"]);
    }
    assert.deepEqual(parseDefinitionJson(JSON.stringify(big)).issues.map((i) => i.code), ["definition_too_large"]);
    assert.deepEqual(parseDefinitionJson("{").issues.map((i) => i.code), ["invalid_schema"]);
    assert.equal(parseDefinitionJson(JSON.stringify(def([], []))).ok, true);
  });
});

describe("试运行与送审", () => {
  const both = (d: unknown, opts = {}) => {
    const [t, p] = FULL.map((mode) => brief(d, { mode, ...opts }));
    assert.deepEqual(t, p);
    return p;
  };

  it("草稿期的错误同样拦截", () => assert.deepEqual(both(chain("nodes.zz.v")), [`b|${F}|unknown_node`]));

  it("缺开始 / 结束、多个开始、开始或结束放进循环", () => {
    assert.deepEqual(both(def([], [])), ["||missing_start", "||missing_end"]);
    assert.deepEqual(both(def([start(), start([], "s2"), end()], ["start>end", "s2>end"])), ["s2||multiple_start"]);
    const d = def([start(), each("l", "nodes.start.xs"), { ...end("", "e2"), parentId: "l" }, end()], ["start>l", "l>end"]);
    d.nodes[0].config = { fields: [{ key: "xs", type: { type: "array", items: num }, required: true }] };
    assert.deepEqual(both(d), ["e2|parentId|invalid_parent"]);
  });

  it("孤立节点、走不到结束的节点", () => {
    assert.deepEqual(both(def([start(), set("a"), end()], ["start>end"])), ["a||unreachable"]);
    assert.deepEqual(both(def([start(), set("a"), end()], ["start>end", "start>a"])), ["a||dead_end"]);
  });

  it("环：顶层与循环体内都查，消息列出环上节点", () => {
    const d = def([start(), set("a"), set("b"), end()], ["start>a", "a>b", "b>a", "b>end"]);
    const hit = issuesOf(d, { mode: "publish" });
    assert.deepEqual(hit.map((i) => i.code), ["cycle"]);
    assert.ok(["a", "b"].includes(hit[0].nodeId!) && /a/.test(hit[0].message) && /b/.test(hit[0].message));
    const body = def([start(), until("l", "true"), set("p", "1", num, "l"), set("q", "1", num, "l"), end()], ["start>l", "l>end", "p>q", "q>p"]);
    assert.deepEqual(issuesOf(body, { mode: "publish" }).map((i) => i.code), ["cycle"]);
  });

  it("条件分支每个出口都要连线；循环体内的「否则」可以不连", () => {
    assert.deepEqual(both(def([start(), cond("c"), end()], ["start>c", "c:yes>end"])), ["c|config.else|branch_unconnected"]);
    assert.deepEqual(both(def([start(), cond("c"), end()], ["start>c", "c:else>end"])), ["c|config.branches.0|branch_unconnected"]);
    const d = (...e: string[]) => def([start(), until("l", "true"), cond("c", "true", "l"), set("p", "1", num, "l"), end()], ["start>l", "l>end", ...e]);
    assert.deepEqual(both(d("c:yes>p")), []);
    assert.deepEqual(both(d("c:else>p")), ["c|config.branches.0|branch_unconnected"]);
  });

  it("必填项逐个定位", () => {
    const d = def([start(), ai("w", " "), set("x", ""), cond("c", ""), each("l", ""), until("u", ""), action("q", ""), raw("e", "end", { outputs: [{ key: "o", value: "" }] })], ["start>w", "w>x", "x>c", "c:yes>l", "c:else>l", "l>u", "u>q", "q>e"]);
    delete d.nodes[1].config.agentId;
    assert.deepEqual(both(d), ["w|config.agentId|required", "w|config.prompt|required", `x|${F}|required`, "c|config.branches.0.when|required", "l|config.items|required", "l||empty_loop", "u|config.continueWhen|required", "u||empty_loop", "q|config.actionKey|required", "e|config.outputs.0.value|required"]);
  });

  it("阶段 A 不放行写动作与 B 阶段节点；默认（阶段 B）放行；草稿期都可摆放", () => {
    const write = def([start(), action("q", "task.create"), end()], ["start>q", "q>end"]);
    assert.deepEqual(brief(write), []);
    assert.deepEqual(both(write, { stage: "A" }), ["q|config.actionKey|write_not_allowed"]);
    assert.deepEqual(both(write), []);
    const http = def([start(), raw("h", "http", { connectionId: "c1", method: "GET", url: "/x/{{ nodes.start.topic }}", headers: [], body: "" }), end()], ["start>h", "h>end"]);
    assert.deepEqual(brief(http), []);
    assert.deepEqual(both(http, { stage: "A" }), ["h|type|node_not_available"]);
    assert.deepEqual(both(http), []);
  });

  it("动作目录：未知动作、没给目录时一律不放行；缺必填参数、多余参数", () => {
    const d = (key: string, args: { key: string; value: string }[] = []) => def([start(), action("q", key, args), end()], ["start>q", "q>end"]);
    assert.deepEqual(both(d("nope")), ["q|config.actionKey|unknown_action"]);
    assert.deepEqual(both(d("task.create"), { actions: undefined }), ["q|config.actionKey|unknown_action"]);
    assert.deepEqual(both(d("task.list", [{ key: "zz", value: "1" }])), ["q|config.args.0.key|unknown_field", "q|config.args|required"]);
  });

  it("规模：100 节点 / 200 连线通过，101 / 201 拦截；草稿期不拦", () => {
    const line = (n: number) => {
      const mid = Array.from({ length: n - 2 }, (_, i) => set(`n${i}`));
      const ids = ["start", ...mid.map((m) => m.id), "end"];
      return def([start(), ...mid, end()], ids.slice(1).map((id, i) => `${ids[i]}>${id}`));
    };
    assert.deepEqual(both(line(100)), []);
    assert.deepEqual(both(line(101)), ["||too_many_nodes"]);
    assert.deepEqual(brief(line(101)), []);
    // 开始 → 9 × 9 × 9 全连接三列 → 结束，共 180 条；再从第一列直连第三列补足
    const wide = (extra: number) => {
      const cols = [0, 1, 2].map((c) => Array.from({ length: 9 }, (_, i) => set(`c${c}_${i}`)));
      const cross = (a: typeof cols[0], b: typeof cols[0]) => a.flatMap((x) => b.map((y) => `${x.id}>${y.id}`));
      const base = [...cols[0].map((x) => `start>${x.id}`), ...cross(cols[0], cols[1]), ...cross(cols[1], cols[2]), ...cols[2].map((x) => `${x.id}>end`)];
      const more = [...cross(cols[0], cols[2])].slice(0, 200 + extra - base.length);
      return def([start(), ...cols.flat(), end()], [...base, ...more]);
    };
    assert.equal(wide(0).edges.length, 200);
    assert.deepEqual(both(wide(0)), []);
    assert.deepEqual(both(wide(1)), ["||too_many_edges"]);
  });

  it("循环嵌套 2 层通过、3 层拦截；条件循环最多 20 次", () => {
    const nest = (depth: number) => {
      const loops = Array.from({ length: depth }, (_, i) => until(`l${i}`, "true", 5, "", i ? `l${i - 1}` : undefined));
      return def([start(), ...loops, set("p", "loops.l0.index", num, `l${depth - 1}`), end()], ["start>l0", "l0>end"]);
    };
    assert.deepEqual(both(nest(2)), []);
    assert.deepEqual(both(nest(3)), ["l2||loop_too_deep"]);
    const w = (n: number) => def([start(), until("l", "true", n), set("p", "1", num, "l"), end()], ["start>l", "l>end"]);
    assert.deepEqual(both(w(20)), []);
    assert.deepEqual(both(w(21)), ["l|config.maxIterations|too_many_iterations"]);
  });
});

it("core 只依赖 zod，不引入 next/*、server-only 与 Node 内置模块（前后端共用）", async () => {
  const out = await build({ entryPoints: [path.resolve("src/lib/workflow/core/validate.ts")], bundle: true, write: false, metafile: true, platform: "browser", format: "esm", packages: "external", logLevel: "silent" });
  const external = new Set(Object.values(out.metafile.inputs).flatMap((i) => i.imports.filter((x) => x.external).map((x) => x.path)));
  assert.deepEqual([...external], ["zod"]);
  assert.doesNotMatch(out.outputFiles[0].text, /\beval\(|new Function|new RegExp\(/);
});
