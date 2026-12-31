// 工单 109：数组与对象字面量、map / filter / split / replace / date / parseJson、资源上限；旧表达式的结果不变
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { SKILL_INPUTS, toCallNode } from "@/lib/workflow/connect/skills";
import type { SkillContent } from "@/lib/workflow/connect/skills-shared";
import { ExpressionError, checkExpression, evaluateExpression, parseExpression, parseTemplate, renderTemplate, type ExpressionContext, type ExpressionScope } from "@/lib/workflow/core/expression";
import { FUNCTIONS, SPECIAL_FUNCTIONS } from "@/lib/workflow/core/expression/functions";
import { ANY, NUMBER, STRING, arrayOf, nullable, objectOf, typeName, type ValueType } from "@/lib/workflow/core/expression/value-type";
import { untrustedSystemIssues } from "@/lib/workflow/core/untrusted";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import { renameInTemplate } from "@/lib/workflow/editor/references";
import { EXPRESSIONS, MATRIX, TEMPLATES, digest, observe, observeTemplate } from "./expression-corpus";
import { ai, def, end, raw, set, start } from "./helpers";

const ctx: ExpressionContext = {
  nodes: { a: { n: 6, s: "a.b.c", nums: [1, 2, 3], people: [{ name: "甲", age: 20, tags: ["x"] }, { name: "乙", age: 40, tags: [] }], mixed: [1, "x"], nil: null } },
  loops: { l: { index: 2 } },
};
const PERSON = objectOf([["name", STRING], ["age", NUMBER], ["tags", arrayOf(STRING)]]);
const A = objectOf([["n", NUMBER], ["s", STRING], ["nums", arrayOf(NUMBER)], ["people", arrayOf(PERSON)], ["mixed", ANY], ["nil", nullable(STRING)]]);
const scope: ExpressionScope = {
  node: (id) => (id === "a" ? { type: A, mayNotRun: false } : { type: objectOf([["x", NUMBER]]), mayNotRun: true }),
  loop: () => ({ type: objectOf([["index", NUMBER]]), mayNotRun: false }),
};
const run = (src: string, nodes?: Record<string, unknown>) => evaluateExpression(parseExpression(src), nodes ? { nodes: { a: nodes }, loops: {} } : ctx);
const check = (src: string) => checkExpression(parseExpression(src), scope);
const shape = (t: ValueType): string => (t.kind === "array" ? `[${shape(t.item)}]` : t.kind === "object" ? `{${[...t.fields].map(([k, v]) => `${k}:${shape(v)}`).join(",")}}` : t.kind) + (t.nullable ? "?" : "");
const typeOf = (src: string) => {
  const { type, issues } = check(src);
  assert.deepEqual(issues, [], src);
  return shape(type);
};
const issues = (src: string) => check(src).issues.map((i) => i.code);
const failure = (fn: () => unknown): ExpressionError => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ExpressionError, String(e));
    return e;
  }
  return assert.fail("应当报错");
};
const code = (src: string, nodes?: Record<string, unknown>) => failure(() => run(src, nodes)).code;

describe("旧语料", () => {
  const recorded = JSON.parse(readFileSync(new URL("../fixtures/expression-corpus.json", import.meta.url), "utf8")) as Record<"expressions" | "matrix" | "templates", Record<string, unknown>>;
  it("类型、检查结果、求值结果与报错文字逐条不变", () => {
    assert.deepEqual(Object.fromEntries(EXPRESSIONS.map((s) => [s, observe(s)])), recorded.expressions);
    assert.deepEqual(Object.fromEntries(TEMPLATES.map((s) => [s, observeTemplate(s)])), recorded.templates);
  });
  it("函数、运算符与各类型的组合不变", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(MATRIX).map(([k, list]) => [k, digest(list)])), recorded.matrix);
  });
});

describe("字面量", () => {
  it("求值，可直接下标与取字段", () => {
    assert.deepEqual(run("[1, nodes.a.n + 1, [], {}]"), [1, 7, [], {}]);
    assert.deepEqual(run(`{ a: 1, "b c": [nodes.a.s], 标题: { nil: null, true: false } }`), { a: 1, "b c": ["a.b.c"], 标题: { nil: null, true: false } });
    assert.equal(run("[1, 2][1]"), 2);
    assert.equal(run(`{ a: { b: "x" } }.a.b + { c: "y" }["c"]`), "xy");
    assert.equal(run("default([1][3], 9)"), 9);
    assert.equal(run("default({ a: nodes.gone.x }.a, 9)"), 9);
  });
  it("类型推断", () => {
    assert.equal(typeOf("[1, 2]"), "[number]");
    assert.equal(typeOf("[1, 'a']"), "[any]");
    assert.equal(typeOf("[1, null]"), "[number?]");
    assert.equal(typeOf("[]"), "[any]");
    assert.equal(typeOf("{ a: 1, b: [nodes.a.s], c: nodes.a.nil }"), "{a:number,b:[string],c:string?}");
    assert.equal(typeOf("{ a: { b: nodes.a.people } }.a.b[0].name"), "string");
    assert.deepEqual(issues("{ a: 1 }.b"), ["unknown_field"]);
    assert.deepEqual(issues("{ a: 'x' }.a * 2"), ["type_mismatch"]);
    assert.deepEqual(issues("[nodes.gone.x]"), ["needs_default"]);
    assert.deepEqual(issues("{ a: x }"), ["unknown_identifier"]);
  });
  it("语法错误带位置；重复的键与超深嵌套拒绝", () => {
    for (const [src, pos] of [["[1", 2], ["[1,]", 3], ["{a}", 2], ["{a: 1", 5], ["{1: 2}", 1], ["{a: 1, a: 2}", 7], ["{a: 1,}", 6]] as const) {
      const e = failure(() => parseExpression(src));
      assert.deepEqual([e.code, e.pos], ["syntax", pos], src);
    }
    for (const src of ["[".repeat(40) + "]".repeat(40), "{a:".repeat(40) + "1" + "}".repeat(40)]) assert.equal(failure(() => parseExpression(src)).code, "limit");
  });
  it("模板里的对象字面量不会被 }} 提前截断，改写引用也认得", () => {
    const src = "{{ {a: {b: nodes.a.n}} }}/{{{x: 1}}}/{{ nodes.a.n }}";
    assert.equal(renderTemplate(parseTemplate(src), ctx), '{"a":{"b":6}}/{"x":1}/6');
    assert.equal(renameInTemplate("{{ [{a: {b: 1}}, nodes.a.n] }} nodes.a {{ '}}' + nodes.a.s }} {{ nodes.a", new Map([["a", "z"]])), "{{ [{a: {b: 1}}, nodes.z.n] }} nodes.a {{ '}}' + nodes.z.s }} {{ nodes.a");
  });
});

describe("map 与 filter", () => {
  it("求值：可嵌套、可引用外层变量与上游节点，内层同名参数遮住外层", () => {
    assert.deepEqual(run("map(nodes.a.nums, x => x * nodes.a.n)"), [6, 12, 18]);
    assert.deepEqual(run("map(nodes.a.people, p => { name: p.name, n: len(p.tags) })"), [{ name: "甲", n: 1 }, { name: "乙", n: 0 }]);
    assert.deepEqual(run("filter(nodes.a.people, p => p.age > 30)[0].name"), "乙");
    assert.deepEqual(run("map([1, 2], x => map([10], y => x + y))"), [[11], [12]]);
    assert.deepEqual(run("map([1, 2], x => len(map([1], x => x)) + x)"), [2, 3]);
    assert.deepEqual(run("map([null, 1], x => default(x, 0))"), [0, 1]);
    assert.deepEqual(run("map([[1], []], x => default(map(x, x => [][x])[0], 7) + len(x))"), [8, 7], "取不到值时参数恢复为外层的");
  });
  it("元素类型：map 按表达式推断，filter 保持不变", () => {
    assert.equal(typeOf("map(nodes.a.nums, x => str(x))"), "[string]");
    assert.equal(typeOf("map(nodes.a.people, p => p.age)"), "[number]");
    assert.equal(typeOf("map(nodes.a.people, p => { n: p.name })[0].n"), "string");
    assert.equal(typeOf("map(nodes.a.people, p => p.tags)"), "[[string]]");
    assert.equal(typeOf("filter(nodes.a.people, p => p.age > 30)[0].name"), "string");
    assert.equal(typeOf("filter(nodes.a.nums, x => x > 1)"), "[number]");
    assert.equal(typeOf("map(nodes.a.mixed, x => x)"), "[any]");
    assert.equal(typeName(check("map(nodes.a.nums, x => str(x))").type), "文本列表");
  });
  it("检查：非列表、可空、非布尔条件、参数只在自己的表达式里可用", () => {
    assert.deepEqual(issues("map(nodes.a.s, x => x)"), ["type_mismatch"]);
    assert.deepEqual(issues("map(nodes.a.nil, x => x)"), ["nullable"]);
    assert.deepEqual(issues("filter(nodes.a.nums, x => x)"), ["type_mismatch"]);
    assert.deepEqual(issues("filter(nodes.a.nums, x => nodes.a.nil)"), ["nullable"]);
    assert.deepEqual(issues("map(nodes.a.people, p => p.zz)"), ["unknown_field"]);
    assert.deepEqual(issues("map(nodes.a.nums, x => x)[x]"), ["unknown_identifier"]);
    assert.deepEqual(issues("map(x, x => x)"), ["unknown_identifier"]);
    assert.equal(code("filter(nodes.a.nums, x => x)"), "type");
    assert.equal(code("map(nodes.a.s, x => x)"), "type");
    assert.equal(code("len(map(nodes.a.nums, x => x)) + x"), "unknown_identifier");
  });
  it("写错地方的 => 有明确提示", () => assert.match(failure(() => parseExpression("len(x => 1)")).message, /只能写在 map\(\) 与 filter\(\) 里/));
  it("不是通用的高阶函数：别处不能写 =>，参数名不能占用保留字", () => {
    for (const src of ["x => 1", "len(x => 1)", "[x => 1]", "map(nodes.a.nums)", "map(nodes.a.nums, 1)", "map(nodes.a.nums, str)", "map(nodes.a.nums, x => x, 1)", "map(nodes.a.nums, (x, y) => x)", "map(x => x, nodes.a.nums)", "map(nodes.a.nums, x => y => x)", "map(nodes.a.nums, nodes => 1)", "map(nodes.a.nums, loops => 1)", "map(nodes.a.nums, null => 1)"]) assert.equal(code(src), "syntax", src);
  });
});

describe("文本、日期与 JSON 函数", () => {
  it("split / replace 只按字面量处理，不解析正则与 $ 占位", () => {
    assert.deepEqual(run("split(nodes.a.s, '.')"), ["a", "b", "c"]);
    assert.deepEqual(run("split('a|b', '|')"), ["a", "b"]);
    assert.deepEqual(run("split('', ',')"), [""]);
    assert.equal(run("replace(nodes.a.s, '.', '$&-')"), "a$&-b$&-c");
    assert.equal(run("replace('a.*b', '.*', '')"), "ab");
    assert.equal(run("replace('aaa', '[a]', 'x')"), "aaa");
    assert.equal(typeOf("split(nodes.a.s, '.')"), "[string]");
    assert.equal(typeOf("replace(nodes.a.s, '.', '')"), "string");
    for (const src of ["split('a', '')", "replace('a', '', 'x')"]) assert.equal(code(src), "type", src);
    assert.deepEqual(issues("split(nodes.a.n, ',')"), ["type_mismatch"]);
  });
  const DATES: [string, string][] = [
    ["date('2026-05-01T01:02:03Z')", "2026-05-01 09:02"],
    ["date(0)", "1970-01-01 08:00"],
    ["date('2026-05-01')", "2026-05-01 00:00"],
    ["date('2026-05-01 09:30', 'YYYY年M月D日 H:mm:ss')", "2026年5月1日 9:30:00"],
    ["date('2026-05-01T09:30:15.250', 'YYYYMMDDTHHmmss')", "20260501T093015"],
    ["date('2026-05-01T09:30:00+09:00', 'HH:mm')", "08:30"],
    ["date('2026-05-01 09:30', 'YYYY-MM-DD HH:mm', 'America/New_York')", "2026-04-30 21:30"],
    ["date('2026-12-31T16:00:00Z', 'YYYY-MM-DD')", "2027-01-01"],
  ];
  it("date 固定按 Asia/Shanghai，可另给时区", () => {
    for (const [src, want] of DATES) assert.equal(run(src), want, src);
    assert.equal(typeOf("date(nodes.a.n)"), "string");
    assert.deepEqual(issues("date(true)"), ["type_mismatch"]);
    for (const src of ["date('昨天')", "date('2026-02-30')", "date('2026-13-01')", "date('2026-05-01 24:00')", "date('05/01/2026')", "date(1e20)", "date(0, 'YYYY-qq')", "date(0, 'HH:mm', 'Mars/Base')", "date(0, 'HH:mm', '')"]) assert.equal(code(src), "type", src);
  });
  it("date 不随机器时区变化", () => {
    const script = `import { evaluateExpression, parseExpression } from "./src/lib/workflow/core/expression"; console.log(JSON.stringify([new Date(0).getHours(), ...${JSON.stringify(DATES.map(([s]) => s))}.map((s) => evaluateExpression(parseExpression(s), { nodes: {}, loops: {} }))]))`;
    const hours = ["America/Los_Angeles", "UTC"].map((TZ) => {
      const out = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env: { ...process.env, TZ, NODE_OPTIONS: "" }, encoding: "utf8" })) as unknown[];
      assert.deepEqual(out.slice(1), DATES.map(([, want]) => want), TZ);
      return out[0];
    });
    assert.deepEqual(hours, [16, 0], "子进程确实换了时区");
  });
  const parse = (s: string) => run("parseJson(nodes.a.s)", { s });
  it("parseJson 与 JSON.parse 结果一致", () => {
    for (const s of ['{"a":[1,-2.5e3,true,false,null,"\\u4f60\\n\\"/"],"b":{}}', " [ ] ", '"x"', "0", "null", '{"a":1,"a":2}', "\t{\r\n}", '"\u2028"', "-0.0"]) assert.deepEqual(parse(s), JSON.parse(s), s);
    assert.equal(typeOf("parseJson(nodes.a.s).x"), "any");
  });
  it("parseJson 报错写明行列", () => {
    for (const [s, at] of [["", "第 1 行第 1 个字符"], ['{"a": }', "第 1 行第 7 个字符"], ['{\n  "a": 1,\n  b: 2\n}', "第 3 行第 3 个字符"], ["[1,]", "第 1 行第 4 个字符"], ["[1 2]", "第 1 行第 4 个字符"], ['"abc', "第 1 行第 5 个字符"], ["01", "第 1 行第 2 个字符"], ["{} x", "第 1 行第 4 个字符"], ['"a\nb"', "第 1 行第 3 个字符"], ['"\\x"', "第 1 行第 3 个字符"], ["nul", "第 1 行第 1 个字符"], ["1.", "第 1 行第 2 个字符"], ["1e999", "第 1 行第 1 个字符"]]) {
      if (s !== "1e999") assert.throws(() => JSON.parse(s));
      const e = failure(() => parse(s));
      assert.deepEqual([e.code, e.message.includes(at)], ["type", true], `${JSON.stringify(s)}：${e.message}`);
    }
    const deep = failure(() => parse("[".repeat(30_000)));
    assert.equal(deep.code, "limit");
  });
});

describe("安全与上限", () => {
  it("__proto__ / constructor / prototype：字面量的键、参数名、参数取值、parseJson 的键都拒绝", () => {
    for (const k of ["__proto__", "constructor", "prototype"]) {
      for (const src of [`{ ${k}: 1 }`, `{ "${k}": 1 }`, `{ a: 1 }.${k}`, `[1].${k}`, `[1]["${k}"]`, `map([{}], x => x.${k})`, `map(["${k}"], x => {}[x])`, `map([1], ${k} => 1)`, `parseJson('{"${k}": 1}')`, `default(parseJson('{"a": {"${k}": 1}}'), 1)`]) assert.equal(code(src), "forbidden", src);
    }
    assert.equal(code(`parseJson('{"__pro\\\\u0074o__": 1}')`), "forbidden", "转义写法");
    for (const src of ["{}.toString", "[].length", "{}.hasOwnProperty", "[1]['map']"]) assert.ok(code(src), src);
  });
  it("列表最多 10000 项", () => {
    const list = (n: number) => ({ list: Array(n).fill(0), s: Array(n).fill("0").join(","), json: `[${Array(n).fill("0").join(",")}]` });
    for (const src of ["len(map(nodes.a.list, x => x))", "len(filter(nodes.a.list, x => true))", "len(split(nodes.a.s, ','))", "len(parseJson(nodes.a.json))"]) {
      assert.equal(run(src, list(10_000)), 10_000, src);
      const e = failure(() => run(src, list(10_001)));
      assert.deepEqual([e.code, e.message.includes("10000 项")], ["limit", true], src);
    }
    assert.equal(run("len(nodes.a.list)", list(10_001)), 10_001, "旧函数照旧");
  });
  it("结果与中间结果最多 64 KB，且在展开之前拦下", () => {
    const big = { s: "x".repeat(40_000), list: Array(2000).fill("y".repeat(20)) };
    for (const src of ["[nodes.a.s, nodes.a.s]", "{ a: nodes.a.s, b: nodes.a.s }", "json([nodes.a.s, nodes.a.s])", "len(map(nodes.a.list, x => nodes.a.s))", "len(map(nodes.a.list, x => x + x))", "replace(nodes.a.s, 'x', nodes.a.s)", "replace(nodes.a.s, 'x', 'yy')"]) assert.equal(code(src, big), "limit", src);
    // 每层翻倍、共 2^25 个元素，只有引用没有拷贝
    let bomb = "[1]";
    for (let i = 0; i < 25; i++) bomb = `map(${bomb}, x => [x, x])`;
    for (const src of [bomb, `json(${bomb})`]) assert.equal(code(src), "limit");
  });
  it("长文本也计入步数，不能借 map 反复处理", () => {
    const c = { s: "x".repeat(60_000), list: Array(10_000).fill(0) };
    assert.equal(code("len(map(nodes.a.list, x => len(replace(nodes.a.s, 'y', ''))))", c), "limit");
    assert.equal(code("len(map(nodes.a.list, x => nodes.a.s == nodes.a.s + ''))", c), "limit");
  });
});

describe("引用到新语法里也认得", () => {
  it("MCP 内容经字面量、map 与 filter 转手仍不能进系统提示词", () => {
    const issuesWith = (value: string) => {
      const system = { ...ai("w"), config: { agentId: "helper", system: "{{ nodes.t.v }}", prompt: "x", output: { mode: "text" } } };
      const d = def([start(), raw("m", "mcp", { serverId: "s", toolName: "t", args: [] }), set("t", value, { type: "any" }), system, end()], ["start>m", "m>t", "t>w", "w>end"]);
      return untrustedSystemIssues(d as unknown as WorkflowDefinition).length;
    };
    for (const v of ["[nodes.m.x]", "{ a: 1, b: nodes.m.x }", "{ a: nodes.m.x }.a", "map(nodes.m.x, x => 1)", "map([1], x => nodes.m.x)", "filter(nodes.start.xs, x => x == nodes.m.x)"]) assert.equal(issuesWith(v), 1, v);
    assert.equal(issuesWith("map([1], m => { nodes: m })"), 0);
  });
  it("Skill 的 inputs 在新语法里换算正确，不动键名与同名参数", () => {
    const convert = (value: string) => {
      const node = toCallNode({ kind: "mcp", config: { serverId: "s", toolName: "t", args: [{ key: "a", value }] }, params: [], outputs: [] } as unknown as SkillContent);
      return node.type === "mcp" && node.config.args[0].value;
    };
    assert.equal(SKILL_INPUTS, "inputs");
    assert.equal(convert("[inputs.a, { inputs: inputs.b }]"), "[nodes.inputs.a, { inputs: nodes.inputs.b }]");
    assert.equal(convert("map(inputs.xs, x => x + inputs.a)"), "map(nodes.inputs.xs, x => x + nodes.inputs.a)");
    assert.equal(convert("map(inputs.xs, inputs => inputs.a)"), "map(nodes.inputs.xs, inputs => inputs.a)");
  });
});

it("每个函数的用法说明以自己的名字开头，且求值器认得", () => {
  for (const [name, { usage }] of [...FUNCTIONS, ...SPECIAL_FUNCTIONS]) {
    assert.ok(usage.startsWith(`${name}(`), name);
    assert.notEqual(failure(() => run(`${name}()`)).code, "unknown_function", name);
  }
});
