// PRJ001-31 A2：表达式的语法、受限求值与安全边界
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ExpressionError, evaluateExpression, parseExpression, parseTemplate, renderTemplate, type ExpressionContext } from "@/lib/workflow/core/expression";

const ctx: ExpressionContext = {
  nodes: { a: { n: 6, s: "你好", list: [1, 2, 3], obj: { k: "v" }, nil: null, 标题: "周报" } },
  loops: { l: { item: { id: 7 }, index: 2 } },
};
const run = (src: string, c: ExpressionContext = ctx) => evaluateExpression(parseExpression(src), c);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ExpressionError, String(e));
    return e.code;
  }
  return null;
};

describe("求值", () => {
  const cases: [string, unknown][] = [
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["10 - 3 - 2", 5],
    ["7 % 4", 3],
    ["-2 * -3", 6],
    ["1 + 1 == 2 && !false", true],
    ["true || false && false", true],
    ["1 < 2 == true", true],
    ["false ? 1 : true ? 2 : 3", 2],
    [`"a" + 'b\\n"'`, 'ab\n"'],
    [`"\\u4f60"`, "你"],
    ["nodes.a.n / 4", 1.5],
    ["nodes.a.标题", "周报"],
    [`nodes["a"]["obj"].k`, "v"],
    ["nodes.a.list[nodes.a.n - 5]", 2],
    ["loops.l.item.id + loops.l.index", 9],
    ["nodes.a.nil == null", true],
    ["nodes.a.n == nodes.a.s", false],
    ["false && nodes.gone.x", false],
    ["true || nodes.gone.x", true],
    ["default(nodes.gone.x, 5)", 5],
    ["default(nodes.a.gone + 1, 5)", 5],
    ["default(nodes.a.nil, 5)", 5],
    ["default(nodes.a.n, nodes.gone.x)", 6],
    ["default(nodes.a.list[9], 0)", 0],
    ["len(nodes.a.list) + len(nodes.a.s)", 5],
    ["contains(nodes.a.list, 2) && contains(nodes.a.s, '好')", true],
    ["join(slice(nodes.a.list, 1), '、')", "2、3"],
    ["round(1.005, 2)", 1.01],
    ["round(-2.5)", -3],
    ["max(1, nodes.a.n, 3) - min(2, 1)", 5],
    ["upper(trim(' ab '))", "AB"],
    ["str(1.5) + str(null) + str(true)", "1.5true"],
    ["num('12.5')", 12.5],
    ["json(nodes.a.obj)", '{"k":"v"}'],
  ];
  for (const [src, want] of cases) it(src, () => assert.deepEqual(run(src), want));

  it("运行期类型不符、除以零、无法转数字都报错", () => {
    for (const src of ["nodes.a.s * 2", "nodes.a.n + nodes.a.s", "!nodes.a.n", "nodes.a.n ? 1 : 2", "nodes.a.n < nodes.a.s", "len(nodes.a.n)", "nodes.a.obj == nodes.a.obj", "num('abc')", "num('')", "1 / 0", "1 % 0", "default(nodes.a.s * 2, 1)"]) assert.equal(code(() => run(src)), "type", src);
  });

  it("读不到的值不加 default() 报 missing", () => {
    for (const src of ["nodes.gone.x", "nodes.a.gone", "nodes.a.nil.x", "nodes.a.list[3]", "nodes.a.list[0.5]", "loops.gone.item"]) assert.equal(code(() => run(src)), "missing", src);
  });
});

describe("语法", () => {
  it("错误带位置", () => {
    for (const [src, pos] of [["1 +", 3], ["(1", 2], ["1 2", 2], ["'abc", 0], ["a.b()", 3], ["1 = 2", 2], ["nodes.", 6], ["`x`", 0], ["1 ? 2", 5], ["", 0], ["1.2.3", 3], ["x => 1", 2]] as const) {
      assert.throws(() => parseExpression(src), (e: ExpressionError) => e.code === "syntax" && e.pos === pos, `${src} @${pos}`);
    }
  });

  it("不支持的函数和裸变量在求值时也拒绝", () => {
    for (const src of ["eval('1')", "Function('1')", "constructor('x')", "toString()", "require('fs')"]) assert.ok(code(() => run(src)), src);
    for (const src of ["process", "globalThis", "this", "nodes", "window.x"]) assert.equal(code(() => run(src)), "unknown_identifier", src);
  });
});

describe("安全边界", () => {
  it("__proto__ / constructor / prototype：点、方括号、动态拼接三种写法都拒绝，default() 也压不住", () => {
    for (const k of ["__proto__", "constructor", "prototype"]) {
      for (const src of [`nodes.a.obj.${k}`, `nodes.a.obj["${k}"]`, `nodes.${k}`, `nodes.a.obj["${k.slice(0, 3)}" + "${k.slice(3)}"]`, `default(nodes.a.obj["${k.slice(0, 3)}" + "${k.slice(3)}"], 1)`]) assert.equal(code(() => run(src)), "forbidden", src);
    }
  });

  it("只读自有数据属性：继承成员、访问器、函数值、字符串与数组的内置属性都读不到", () => {
    const evil = { nodes: { a: Object.create({ inherited: 1 }) as Record<string, unknown> }, loops: {} };
    let touched = false;
    Object.defineProperty(evil.nodes.a, "getter", { enumerable: true, get: () => ((touched = true), 1) });
    evil.nodes.a.fn = () => 1;
    for (const k of ["inherited", "getter", "fn", "toString", "hasOwnProperty"]) assert.equal(code(() => run(`nodes.a.${k}`, evil as ExpressionContext)), "missing", k);
    assert.equal(touched, false);
    for (const src of ["nodes.a.s.length", "nodes.a.list.length", "nodes.a.list['map']", "nodes.a.s[0]"]) assert.ok(code(() => run(src)), src);
  });

  it("长度 2000、嵌套 32 为上限，超出报 limit", () => {
    const pad = (n: number) => "1" + " ".repeat(n - 1);
    assert.equal(run(pad(2000)), 1);
    assert.equal(code(() => parseExpression(pad(2001))), "limit");
    const nest = (n: number) => "(".repeat(n) + "1" + ")".repeat(n);
    assert.equal(run(nest(31)), 1);
    for (const src of [nest(33), "!".repeat(40) + "true", "-".repeat(40) + "1", "true ? 1 : ".repeat(40) + "1", "abs(".repeat(40) + "1" + ")".repeat(40), "nodes[".repeat(40) + "1" + "]".repeat(40)]) assert.equal(code(() => parseExpression(src)), "limit", src.slice(0, 20));
    assert.equal(run(Array(900).fill("1").join("+")), 900, "平铺的长算式不算嵌套");
  });

  it("求值步数超过 100000 报 limit，default() 不吞上限错误", () => {
    const c = { nodes: { a: { list: Array(400).fill(0) } }, loops: {} };
    assert.equal(run("contains(nodes.a.list, 1)", c), false);
    const nested = "len(map(nodes.a.list, x => len(map(nodes.a.list, y => 1))))";
    assert.throws(() => run(nested, c), (e: ExpressionError) => e.code === "limit" && e.message.includes("100000 步"));
    assert.equal(code(() => run(`default(${nested}, 1)`, c)), "limit");
    assert.equal(run("len(map(slice(nodes.a.list, 0, 90), x => len(map(nodes.a.list, y => 1))))", c), 90);
  });

  it("结果超过 64 KB 报 limit（按 UTF-8 字节，含中间结果）", () => {
    const c = { nodes: { a: { s: "x".repeat(40_000), zh: "中".repeat(30_000), list: Array(3000).fill("y".repeat(30)) } }, loops: {} };
    for (const src of ["nodes.a.s + nodes.a.s", "len(nodes.a.s + nodes.a.s)", "nodes.a.zh", "join(nodes.a.list, '')", "nodes.a.list"]) assert.equal(code(() => run(src, c)), "limit", src);
  });
});

describe("模板", () => {
  const render = (s: string) => renderTemplate(parseTemplate(s), ctx);
  it("混排文字与 {{ }}，字符串里的 }} 不提前结束", () => {
    assert.equal(render("共 {{ nodes.a.n }} 条：{{nodes.a.obj}}{{ nodes.a.nil }}{{ '}}' }} } {"), '共 6 条：{"k":"v"}}} } {');
    assert.equal(render("纯文字"), "纯文字");
  });
  it("未闭合、空表达式报语法错误，位置按整段模板计", () => {
    assert.throws(() => parseTemplate("ab{{ 1 "), (e: ExpressionError) => e.code === "syntax" && e.pos === 2);
    assert.throws(() => parseTemplate("ab{{ }}"), (e: ExpressionError) => e.code === "syntax");
    assert.throws(() => parseTemplate("ab{{ 1 + }}"), (e: ExpressionError) => e.code === "syntax" && e.pos === 9);
  });
  it("渲染结果同样限 64 KB", () => {
    const c = { nodes: { a: { s: "x".repeat(40_000) } }, loops: {} };
    assert.equal(code(() => renderTemplate(parseTemplate("{{nodes.a.s}}{{nodes.a.s}}"), c)), "limit");
  });
});
