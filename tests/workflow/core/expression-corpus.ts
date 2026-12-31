/** 旧语料：工单 109 之前就能写的表达式。结果由当时的实现录在 fixtures/expression-corpus.json，之后不得变化 */
import { createHash } from "node:crypto";
import { ExpressionError, checkExpression, evaluateExpression, parseExpression, parseTemplate, renderTemplate, type ExpressionContext, type ExpressionScope } from "@/lib/workflow/core/expression";
import { ANY, BOOLEAN, NUMBER, STRING, arrayOf, nullable, objectOf, type ValueType } from "@/lib/workflow/core/expression/value-type";

const context: ExpressionContext = {
  nodes: { a: { n: 6, s: "你好", list: [1, 2, 3], words: ["b", "a"], obj: { k: "v", deep: { x: 1 } }, nil: null, any: { free: [true] }, ok: true, 标题: "周报", big: "x".repeat(40_000) } },
  loops: { l: { item: { id: 7 }, index: 2 } },
};
const A = objectOf([["n", NUMBER], ["s", STRING], ["list", arrayOf(NUMBER)], ["words", arrayOf(STRING)], ["obj", objectOf([["k", STRING], ["deep", objectOf([["x", NUMBER]])]])], ["nil", nullable(STRING)], ["any", ANY], ["ok", BOOLEAN], ["标题", STRING], ["big", STRING]]);
const scope: ExpressionScope = {
  node: (id) => (id === "a" ? { type: A, mayNotRun: false } : id === "gone" ? { type: objectOf([["x", NUMBER]]), mayNotRun: true } : { code: "unknown_node", message: `节点「${id}」不存在` }),
  loop: (id) => (id === "l" ? { type: objectOf([["item", objectOf([["id", NUMBER]])], ["index", NUMBER]]), mayNotRun: false } : { code: "loop_scope", message: "不在循环里" }),
};

const REFS = ["nodes.a.n", "nodes.a.s", "nodes.a.list", "nodes.a.words", "nodes.a.obj", "nodes.a.nil", "nodes.a.any", "nodes.a.ok", "nodes.gone.x", "loops.l.item.id", "null", "true", "1.5", "'x'"];
const ONE = ["len", "str", "num", "json", "lower", "upper", "trim", "round", "floor", "ceil", "abs", "min", "max"];
const TWO = ["startsWith", "endsWith", "contains", "join", "slice", "round", "min", "max", "default"];
const OPS = ["||", "&&", "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%"];

/** 每个函数、运算符与各种类型的组合，数量多，每组只记摘要 */
export const MATRIX: Readonly<Record<string, readonly string[]>> = Object.fromEntries([
  ["后缀与一元", REFS.flatMap((r) => [`!${r}`, `-${r}`, `${r}.k`, `${r}[0]`, `${r}["k"]`, `${r}[nodes.a.n - 5]`, `${r} ? 1 : 'a'`, `nodes.a.ok ? ${r} : null`])],
  ...ONE.map((f) => [`${f}(x)`, REFS.map((r) => `${f}(${r})`)]),
  ...TWO.map((f) => [`${f}(x, y)`, REFS.flatMap((l) => REFS.map((r) => `${f}(${l}, ${r})`))]),
  ...OPS.map((op) => [`x ${op} y`, REFS.flatMap((l) => REFS.map((r) => `${l} ${op} ${r}`))]),
]);

export const EXPRESSIONS: readonly string[] = [
  ...REFS,
  ...["1 + 2 * 3", "(1 + 2) * 3", "10 - 3 - 2", "-2 * -3", "false ? 1 : true ? 2 : 3", `"a" + 'b\\n"'`, `"\\u4f60"`, "nodes.a.标题", `nodes["a"]["obj"].k`, "nodes.a.obj.deep.x + 1", "nodes.a.any.free[0]", "default(nodes.a.gone + 1, 5)", "join(slice(nodes.a.list, 1), '、')", "slice(nodes.a.s, -1)", "slice(nodes.a.list, 0, 2)", "round(1.005, 2)", "round(-2.5)", "round(1, 11)", "max(1, nodes.a.n, 3) - min(2, 1)", "num('')", "1 / 0", "1 % 0", "nodes.a.big", "nodes.a.big + nodes.a.big", "len(nodes.a.big + nodes.a.big)"],
  ...["", "1 +", "(1", "1 2", "'abc", "a.b()", "1 = 2", "nodes.", "`x`", "1 ? 2", "1.2.3", "'\\q'", "'\\u12'", "1e999", "a;b", "1,2", "len(1,)", "len(,1)"],
  ...["process", "this", "nodes", "loops", "x.y", "x[0]", "nodes[nodes.a.n]", "nodes.zz.v", "loops.zz.item", "eval('1')", "constructor('x')", "toString()", "len()", "len(1, 2)", "slice('a')", "default(1)", "abs(1, 2)", "str(1)(2)"],
  ...["__proto__", "constructor", "prototype"].flatMap((k) => [`nodes.a.obj.${k}`, `nodes.a.obj["${k}"]`, `nodes.${k}`, `nodes.a.obj["${k.slice(0, 3)}" + "${k.slice(3)}"]`]),
  "(".repeat(31) + "1" + ")".repeat(31),
  "(".repeat(33) + "1" + ")".repeat(33),
  Array(900).fill("1").join("+"),
  "1".repeat(3) + " ".repeat(1998),
];
export const TEMPLATES: readonly string[] = ["纯文字", "", "共 {{ nodes.a.n }} 条：{{nodes.a.obj}}{{ nodes.a.nil }}{{ '}}' }} } {", "{{nodes.a.s}}}", "{ {{nodes.a.s}} }", "}} {{ '{' }}", "{{ '\\'}}' }}", "ab{{ 1 ", "ab{{ }}", "ab{{ 1 + }}", "{{nodes.a.big}}{{nodes.a.big}}"];

const shape = (t: ValueType): string => `${t.kind === "array" ? `[${shape(t.item)}]` : t.kind === "object" ? `{${[...t.fields].map(([k, v]) => `${k}:${shape(v)}`).join(",")}}` : t.kind}${t.nullable ? "?" : ""}`;
const attempt = (fn: () => unknown): string => {
  try {
    const v = JSON.stringify(fn());
    return v.length > 200 ? `${v.length} 字` : v;
  } catch (e) {
    if (!(e instanceof ExpressionError)) throw e;
    return `${e.code}@${e.pos} ${e.message}`;
  }
};
export const observe = (src: string): string[] => [
  attempt(() => {
    const { type, issues } = checkExpression(parseExpression(src), scope);
    return [shape(type), ...issues.map((i) => `${i.code}@${i.pos} ${i.message}`)];
  }),
  attempt(() => evaluateExpression(parseExpression(src), context)),
];
export const observeTemplate = (src: string): string => attempt(() => renderTemplate(parseTemplate(src), context));
export const digest = (sources: readonly string[]): string => createHash("sha256").update(JSON.stringify(sources.map(observe))).digest("hex");
