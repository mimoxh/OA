/**
 * 沙箱子进程：在 QuickJS（WASM）里运行一段函数体，变量 input 是输入，return 的值须能转成 JSON。
 * 只有 ECMAScript 自带的对象，没有文件、网络、进程、定时器、模块与 WebAssembly；不支持异步。
 */
import { existsSync, readFileSync } from "node:fs";
import { RELEASE_SYNC, newQuickJSWASMModule, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten";
import path from "node:path";
import { TaskError, serve } from "./io.mjs";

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

await serve(async ({ code, input }: { code: string; input: unknown }, { timeoutMs, memoryMb }) => {
  const runtime = (await loadQuickJs()).newRuntime();
  runtime.setMemoryLimit(memoryMb * 1024 * 1024);
  // 父进程会先到点强制结束，这里只是兜底
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
  const vm = runtime.newContext();
  const run = vm.unwrapResult(vm.evalCode(RUN));
  const args = [vm.newString(code), vm.newString(JSON.stringify(input ?? null))];
  let result: ReturnType<typeof vm.callFunction>;
  try {
    result = vm.callFunction(run, vm.undefined, ...args);
  } catch (e) {
    // 递归太深时，执行 WASM 的 V8 栈可能比 QuickJS 自己的上限先用完
    if (e instanceof RangeError) throw new TaskError("RangeError: 递归或嵌套太深");
    throw e;
  }
  if (result.error) {
    const e: unknown = vm.dump(result.error);
    const { name, message } = (e && typeof e === "object" ? e : { name: "Error", message: String(e) }) as { name?: string; message?: string };
    // 内存耗尽时可能连错误对象都建不出来，抛出的是 null
    if (e === null || message === "out of memory") throw new TaskError("内存超过上限", "memory");
    throw new TaskError(`${name ?? "Error"}: ${message ?? ""}`);
  }
  return JSON.parse(vm.getString(result.value));
});
