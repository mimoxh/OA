// WF-V2-302：JS 节点在 QuickJS 沙箱里执行 main(input)，以及 JS 与 SQL 节点共用的代码编辑器
import "./setup-db";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeEditor, codeKeyEdit } from "@/components/workflow/code-editor";
import { DEFAULT_JS_CODE, JS_NODE_NOTES } from "@/lib/workflow/js-node-shared";
import { runningChildren } from "@/lib/workflow/sandbox/child";
import { NodeError } from "@/lib/workflow/server/engine";
import { jsNode, type JsNode } from "@/lib/workflow/server/nodes/js";

const nodeOf = (config: Partial<JsNode["config"]> = {}): JsNode => ({ id: "j", type: "js", config: { code: DEFAULT_JS_CODE, inputs: [], timeoutMs: 1_000, memoryMb: 32, ...config } });
async function run(code: string, input: unknown = {}, config: Partial<JsNode["config"]> = {}, signal = new AbortController().signal): Promise<unknown> {
  const result = await jsNode.execute({ node: nodeOf({ code, ...config }), input, signal });
  assert.equal(result.status, "done");
  return (result as { output: unknown }).output;
}
/** 函数体简写 */
const main = (body: string, input?: unknown, config?: Partial<JsNode["config"]>) => run(`function main(input) { ${body} }`, input, config);
const refuses = (p: Promise<unknown>, message: RegExp, code = "node_failed") =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof NodeError, String(e));
    assert.equal(e.code, code, e.message);
    assert.match(e.message, message);
    return true;
  });
const works = async () => assert.deepEqual(await main("return { n: input.n + 1, polluted: typeof globalThis.leak, proto: [].leak ?? null }", { n: 1 }), { n: 2, polluted: "undefined", proto: null });

afterEach(() => {
  delete process.env.WORKFLOW_JS;
  assert.deepEqual(runningChildren(), []);
});

describe("执行 main(input)", () => {
  it("聚合与转换数据", async () => {
    const code = `
      const round = (n) => Math.round(n * 100) / 100;
      export function main({ rows }) {
        const by = {};
        for (const r of rows) {
          const item = (by[r.customer] ??= { customer: r.customer, count: 0, unpaid: 0 });
          item.count += 1;
          item.unpaid = round(item.unpaid + r.unpaid);
        }
        const list = Object.values(by).sort((a, b) => b.unpaid - a.unpaid);
        return { list, total: round(list.reduce((s, x) => s + x.unpaid, 0)) };
      }`;
    const rows = [{ customer: "甲", unpaid: 0.1 }, { customer: "乙", unpaid: 5 }, { customer: "甲", unpaid: 0.2 }];
    assert.deepEqual(await run(code, { rows }), { list: [{ customer: "乙", count: 1, unpaid: 5 }, { customer: "甲", count: 2, unpaid: 0.3 }], total: 5.3 });
  });

  it("main 可以是函数声明、箭头函数或默认导出；没有 main 时说明", async () => {
    for (const code of ["function main() { return 1 }", "const main = () => 1", "export const main = () => 1;", "export default function main() { return 1 } // 结尾注释"]) assert.equal(await run(code), 1, code);
    assert.deepEqual(await run(DEFAULT_JS_CODE, { a: 1 }), { a: 1 });
    await refuses(run("const x = 1; // main"), /main\(input\)/);
    await refuses(run("const main = 1;"), /main\(input\)/);
    await refuses(run("async function main() { return 1 }"), /异步/);
    await refuses(run("await 1; function main() { return 1 }"), /异步/);
  });

  it("报错给出原因与行号", async () => {
    await refuses(run("function main(input) {\n  return input.a.b;\n}"), /TypeError.*第 2 行/);
    await refuses(run("function main() {\n  return (\n}"), /SyntaxError.*第 3 行/);
    await refuses(main("throw new Error('金额不对')"), /金额不对/);
    await refuses(main("throw 'plain'"), /plain/);
  });

  it("Date 与 Math.random 可用，界面文案说明重跑结果可能不同", async () => {
    const before = Date.now();
    const out = (await main("return { now: Date.now(), at: new Date(0), r: Math.random() }")) as { now: number; at: string; r: number };
    assert.ok(out.now >= before - 1 && out.now <= Date.now() + 1);
    assert.equal(out.at, "1970-01-01T00:00:00.000Z");
    assert.ok(out.r >= 0 && out.r < 1);
    assert.ok(JS_NODE_NOTES.some((n) => /Date.*Math\.random.*重跑.*不同/.test(n)));
  });
});

describe("隔离", () => {
  it("宿主的对象都不可达", async () => {
    const names = ["process", "require", "module", "exports", "global", "Buffer", "fetch", "XMLHttpRequest", "WebSocket", "WebAssembly", "setTimeout", "setInterval", "queueMicrotask", "console", "Deno", "Bun", "std", "os", "scriptArgs"];
    assert.deepEqual(await main(`return [${names.map((n) => `typeof ${n}`).join(", ")}]`), names.map(() => "undefined"));
    await refuses(run('import fs from "node:fs"; function main() { return 1 }'), /node:fs/);
    await refuses(main('return import("node:fs")'), /异步/);
    await refuses(main('return require("fs")'), /require/);
  });

  it("经由原型链与构造函数也到不了宿主", async () => {
    const probes = ["input", "input.list", "input.list.map", "main", "Math", "Error()", "JSON.parse", "(function () { return this })"];
    for (const p of probes) assert.equal(await main(`return ${p}.constructor.constructor("return typeof process + typeof require + typeof fetch")()`, { list: [1] }), "undefinedundefinedundefined", p);
    assert.equal(await main("try { null.x } catch (e) { return e.constructor.constructor('return typeof process')() }"), "undefined");
    assert.deepEqual(await main("input.__proto__.leak = 1; Object.prototype.leak = 2; return { a: 1 }"), { a: 1 });
    assert.equal(({} as { leak?: unknown }).leak, undefined);
  });

  it("改写内置对象不影响输出检查，也不影响下一次执行", async () => {
    await refuses(main("JSON.stringify = () => '\"x\"'; Number.isFinite = () => true; globalThis.leak = 1; Array.prototype.leak = 1; return { a: NaN }"), /NaN/);
    await works();
  });
});

describe("资源上限", () => {
  const HOGS: [name: string, body: string, message: RegExp][] = [
    ["死循环", "while (true) {}", /时间上限/],
    ["捕获不住的死循环", "for (;;) { try { while (true) {} } catch {} }", /时间上限/],
    ["灾难性正则", "return /^(a+)+$/.test('a'.repeat(40) + 'b')", /时间上限/],
    ["不检查中断的内置方法", "return 'a'.repeat(3e6).indexOf('a'.repeat(1e6) + 'b')", /时间上限/],
    ["无限递归", "const f = () => f() + 1; return f()", /太深|stack/],
    ["大数组", "const a = []; while (true) a.push(new Array(1000).fill(a.length))", /内存超过上限/],
    ["超长字符串", "let s = 'x'; while (true) s = (s + s).replace('x', 'y')", /内存超过上限|string/],
  ];
  for (const [name, body, message] of HOGS) {
    it(`${name}在限制内结束，下一次执行正常`, async () => {
      await refuses(main(body, {}, { timeoutMs: message.source === "时间上限" ? 300 : 10_000 }), message);
      await works();
    });
  }

  it("启动与排队的时间不算在脚本头上", async () => {
    const quick = Array.from({ length: 5 }, (_, i) => main("return input.i", { i }, { timeoutMs: 100, memoryMb: 8 }));
    assert.deepEqual(await Promise.all(quick), [0, 1, 2, 3, 4]);
  });

  it("运行停止时结束执行", async () => {
    await refuses(run(DEFAULT_JS_CODE, {}, {}, AbortSignal.abort()), /停止/);
  });
});

describe("JSON 边界", () => {
  it("undefined、NaN、循环引用与其他不能表示的值", async () => {
    await refuses(main("input.a = 1"), /没有返回值/);
    assert.equal(await main("return null"), null);
    assert.deepEqual(await main("return { a: undefined, b: [undefined, 1] }"), { b: [null, 1] });
    await refuses(main("return { total: 0 / 0 }"), /total.*NaN/);
    await refuses(main("return [1, 1 / 0]"), /Infinity/);
    await refuses(main("return -Infinity"), /Infinity/);
    await refuses(main("const a = {}; a.a = a; return a"), /循环引用/);
    await refuses(main("return { n: 1n }"), /BigInt/);
    await refuses(main("return { f() {} }"), /函数/);
    await refuses(main("return { m: new Map([[1, 2]]) }"), /Map/);
    await refuses(main("return new Set([1])"), /Set/);
  });

  it("输入同样只接受 JSON", async () => {
    const loop: Record<string, unknown> = {};
    loop.a = loop;
    for (const [bad, message] of [[{ n: NaN }, /NaN/], [loop, /循环引用/], [{ n: BigInt(1) }, /BigInt/]] as const) await refuses(run(DEFAULT_JS_CODE, bad), message);
    assert.deepEqual(await run(DEFAULT_JS_CODE, { a: undefined, b: "\u2028\ud800'\"`${x}" }), { b: "\u2028\ud800'\"`${x}" });
  });

  it("输出正好 64 KB 可以，多一个字节就报错；按 UTF-8 计算", async () => {
    const max = 64 * 1024 - 2;
    assert.equal(((await main(`return 'x'.repeat(${max})`)) as string).length, max);
    await refuses(main(`return 'x'.repeat(${max + 1})`), /64 KB/, "payload_too_large");
    await refuses(main("return '中'.repeat(30000)"), /64 KB/, "payload_too_large");
    await refuses(main("return 'x'.repeat(2e6)"), /64 KB/, "payload_too_large");
  });
});

describe("节点适配", () => {
  it("只读，按表达式求出 main 的输入", () => {
    assert.equal(jsNode.effect(), "read");
    const node = nodeOf({ inputs: [{ key: "rows", value: "nodes.q.rows" }, { key: "n", value: "1 + 1" }] });
    assert.deepEqual(jsNode.resolveInput(node, { nodes: { q: { rows: [1] } } } as never), { rows: [1], n: 2 });
  });

  it("运行前检查配置", () => {
    assert.equal(jsNode.validate(nodeOf()), null);
    assert.equal(jsNode.validate(nodeOf({ timeoutMs: 30_000, memoryMb: 64 })), null);
    const input = { key: "a", value: "1" };
    for (const bad of [{ code: " " }, { code: "return 1" }, { code: `function main() {}${" ".repeat(50_000)}` }, { timeoutMs: 99 }, { timeoutMs: 30_001 }, { timeoutMs: 1.5 }, { memoryMb: 7 }, { memoryMb: 65 }, { inputs: [input, input] }, { inputs: [{ key: "a b", value: "1" }] }, { inputs: [{ key: "a", value: " " }] }]) {
      assert.ok(jsNode.validate(nodeOf(bad)), JSON.stringify(bad).slice(0, 80));
    }
  });

  it("WORKFLOW_JS=off 时停用", async () => {
    process.env.WORKFLOW_JS = "off";
    assert.match(jsNode.validate(nodeOf())!, /JS 脚本节点已停用/);
    await refuses(main("return 1"), /JS 脚本节点已停用/, "node_not_available");
  });
});

describe("代码编辑器", () => {
  const html = (value: string, props = {}) => renderToStaticMarkup(createElement(CodeEditor, { value, onChange: () => {}, "aria-label": "脚本", ...props }));

  it("行号与行数一致，等宽字体，关闭拼写检查", () => {
    const out = html("a\nb\n");
    assert.match(out, />1\n2\n3</);
    assert.match(out, /font-mono/);
    assert.match(out, /tabular-nums/);
    assert.match(out, /<textarea[^>]*aria-label="脚本"/);
    assert.match(out, /spellCheck="false"/i);
    assert.match(html("a", { readOnly: true, invalid: true }), /<textarea[^>]*(readOnly=""[^>]*aria-invalid="true"|aria-invalid="true"[^>]*readOnly="")/i);
  });

  /** 用 | 标出光标，两个 | 之间是选区 */
  function press(marked: string, key: string, shiftKey = false) {
    const [a, b, c] = marked.split("|");
    const value = a + b + (c ?? "");
    const e = codeKeyEdit(value, a.length, c === undefined ? a.length : a.length + b.length, { key, shiftKey });
    if (!e) return null;
    const next = value.slice(0, e.from) + e.text + value.slice(e.to);
    return e.start === e.end ? `${next.slice(0, e.start)}|${next.slice(e.start)}` : `${next.slice(0, e.start)}|${next.slice(e.start, e.end)}|${next.slice(e.end)}`;
  }

  it("Tab 缩进，Shift+Tab 减少缩进，回车沿用缩进", () => {
    assert.equal(press("a|b", "Tab"), "a  |b");
    assert.equal(press("x\n|a\nb|\ny", "Tab"), "x\n|  a\n  b|\ny");
    assert.equal(press("|a\n|b", "Tab"), "|  a\n|b", "选区止于行首时不动那一行");
    assert.equal(press("  a|b", "Tab", true), "a|b");
    assert.equal(press("|  a\n b|", "Tab", true), "|a\nb|");
    assert.equal(press("\ta|", "Tab", true), "a|");
    assert.equal(press("a|", "Tab", true), null);
    assert.equal(press("  a|", "Enter"), "  a\n  |");
    assert.equal(press("  if (x) {|", "Enter"), "  if (x) {\n    |");
    assert.equal(press("a|", "Enter"), null);
    assert.equal(press("a|", "x"), null);
  });
});
