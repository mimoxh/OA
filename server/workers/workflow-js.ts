/**
 * 沙箱子进程：在 QuickJS（WASM）里运行脚本，返回值须能转成 JSON。
 * - 默认：code 是函数体，变量 input 是输入。
 * - 给出 mainMs：code 是一个模块，调用其中的 main(input)，从加载模块起最多执行 mainMs 毫秒。JS 节点走这里。
 * 只有 ECMAScript 自带的对象，没有文件、网络、进程、定时器、模块与 WebAssembly；不支持异步。
 */
import { existsSync, readFileSync } from "node:fs";
import { RELEASE_SYNC, newQuickJSWASMModule, newVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten";
import path from "node:path";
import { TaskError, killAfter, serve } from "./io.mjs";

/** 打包后 WASM 在本文件旁边（scripts/sandbox-bundle.mjs）；开发时由 quickjs-emscripten 自己从 node_modules 加载 */
async function loadQuickJs() {
  const wasm = path.join(import.meta.dirname, "oa-quickjs.wasm");
  return newQuickJSWASMModule(existsSync(wasm) ? newVariant(RELEASE_SYNC, { wasmModule: await WebAssembly.compile(readFileSync(wasm)) }) : RELEASE_SYNC);
}

/** 在 QuickJS 里执行。先取出 JSON 的方法，用户代码改写全局对象不影响输入输出 */
const RUN = `(() => {
  const { parse, stringify } = JSON;
  const Fn = Function;
  return (source, input) => {
    const out = new Fn("input", '"use strict";' + source)(parse(input));
    if (out && typeof out.then === "function") throw new TypeError("不支持异步代码");
    return stringify(out) ?? "null";
  };
})()`;

/** 调用 main 并转成 JSON。JSON 会悄悄丢掉或改写的值一律报错。name 为空的错误只显示 message */
const CALL_MAIN = `(() => {
  const { parse, stringify } = JSON;
  const { isFinite } = Number;
  const [MapType, SetType, Str, Err] = [Map, Set, String, Error];
  const fail = (message) => {
    const e = new Err(message);
    e.name = "";
    throw e;
  };
  const check = (key, v) => {
    const at = key === "" ? "返回值" : "返回值里的「" + key + "」";
    if (typeof v === "number" && !isFinite(v)) fail(at + "是 " + Str(v) + "，JSON 不能表示");
    if (typeof v === "bigint") fail(at + "是 BigInt，请先转成数字或文本");
    if (typeof v === "function" || typeof v === "symbol") fail(at + "是函数或 Symbol，JSON 不能表示");
    if (v instanceof MapType || v instanceof SetType) fail(at + "是 Map 或 Set，请先转成对象或数组");
    return v;
  };
  return (main, input) => {
    if (typeof main !== "function") fail("脚本要有 main(input) 函数");
    const out = main(parse(input));
    if (out === undefined) fail("main 没有返回值，请用 return 返回结果；没有结果时返回 null");
    if (out && typeof out.then === "function") fail("不支持异步代码");
    try {
      return stringify(out, check);
    } catch (e) {
      if (e && e.name === "TypeError" && /circular/.test(e.message)) fail("返回值里有循环引用，JSON 不能表示");
      throw e;
    }
  };
})()`;

/** 加载模块并取出 main，写没写 export 都可以 */
function loadMain(vm: QuickJSContext, code: string): { value: QuickJSHandle } | { error: QuickJSHandle } {
  const loaded = vm.evalCode(`${code}\n;export { main as __oaMain };`, "main.js", { type: "module" });
  if (loaded.error) return { error: loaded.error };
  const main = vm.getProp(loaded.value, "__oaMain");
  // 顶层用了 await 时得到的是 Promise，不是模块
  if (vm.typeof(vm.getProp(loaded.value, "then")) === "function") throw new TaskError("不支持异步代码");
  return { value: main };
}

type Task = { code: string; input: unknown; mainMs?: number };

await serve(async ({ code, input, mainMs }: Task, { timeoutMs, memoryMb }) => {
  const runtime = (await loadQuickJs()).newRuntime();
  runtime.setMemoryLimit(memoryMb * 1024 * 1024);
  const vm = runtime.newContext();
  const run = vm.unwrapResult(vm.evalCode(mainMs === undefined ? RUN : CALL_MAIN));
  const json = vm.newString(JSON.stringify(input ?? null));
  // 多数情况由 QuickJS 自己中断；卡在内置方法里时由看门狗结束。没有 mainMs 时父进程会先到点
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + (mainMs ?? timeoutMs)));
  if (mainMs !== undefined) killAfter(mainMs + 200);
  let result: ReturnType<typeof vm.callFunction> | { error: QuickJSHandle };
  try {
    const first = mainMs === undefined ? { value: vm.newString(code) } : loadMain(vm, code);
    result = "error" in first ? first : vm.callFunction(run, vm.undefined, first.value, json);
  } catch (e) {
    // 递归太深时，执行 WASM 的 V8 栈可能比 QuickJS 自己的上限先用完
    if (e instanceof RangeError) throw new TaskError("RangeError: 递归或嵌套太深");
    throw e;
  }
  if (result.error) {
    const e: unknown = vm.dump(result.error);
    const { name = "Error", message = "", stack = "" } = (e && typeof e === "object" ? e : { message: String(e) }) as { name?: string; message?: string; stack?: string };
    // 内存耗尽时可能连错误对象都建不出来，抛出的是 null
    if (e === null || message === "out of memory") throw new TaskError("内存超过上限", "memory");
    if (name === "InternalError" && message === "interrupted") throw new TaskError("执行超过时间上限", "timeout");
    if (mainMs !== undefined && /'main' does not exist/.test(message)) throw new TaskError("脚本要有 main(input) 函数");
    const line = /\bmain\.js:(\d+)/.exec(String(stack))?.[1];
    throw new TaskError(`${name ? `${name}: ` : ""}${message}${name && line ? `（第 ${line} 行）` : ""}`);
  }
  return JSON.parse(vm.getString(result.value));
});
