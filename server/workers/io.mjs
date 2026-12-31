/**
 * 沙箱子进程的输入输出，约定见 src/lib/workflow/sandbox/child.ts。
 * 用 .mjs 而不是 .ts：开发时由 Node 直接运行，相对引用要写出真实的扩展名。
 */
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

/** 要告诉用户的错误 */
export class TaskError extends Error {
  /** @param {string} message @param {"failed" | "memory" | "timeout" | "output_limit" | "unknown"} [code] */
  constructor(message, code = "failed") {
    super(message);
    this.code = code;
  }
}

/** Node 与已加载的库自身占用的内存，不算在任务头上 */
const BASE_MB = 128;

/**
 * 单独的线程，主线程死循环时也在工作：
 * - 父进程一直开着 fd 3，它断开说明父进程没了，立即退出；
 * - 整个进程的内存超过上限就退出。V8 的堆上限管不到 WASM 与 SQLite，而 better-sqlite3 编译时关掉了 SQLite 自己的内存限制。
 *   child.ts 靠 stderr 里的 out of memory 识别；
 * - 收到 killAfter 的毫秒数后开始计时，到点就退出，child.ts 靠 stderr 里的 time limit exceeded 识别。
 */
const WATCHDOG = `
  const { parentPort, workerData } = require("node:worker_threads");
  const end = (why) => {
    if (typeof why === "string") require("node:fs").writeSync(2, why);
    process.kill(process.pid, "SIGKILL");
  };
  parentPort.on("message", (ms) => setTimeout(end, ms, "time limit exceeded"));
  new (require("node:net").Socket)({ fd: 3, readable: true, writable: false }).on("error", () => end()).on("close", () => end()).resume();
  setInterval(() => {
    if (process.memoryUsage.rss() >= workerData) end("out of memory");
  }, 25);
`;

/** @type {Worker | undefined} */
let watchdog;

/** 从现在起最多再执行 ms 毫秒。主线程卡在不能中断的内置方法里也会按时结束 @param {number} ms */
export const killAfter = (ms) => watchdog?.postMessage(ms);

/**
 * 读入一个任务，执行后写出结果并退出
 * @param {(payload: any, limits: { timeoutMs: number, memoryMb: number }) => unknown} handler
 */
export async function serve(handler) {
  const { payload, ...limits } = JSON.parse(readFileSync(0, "utf8"));
  watchdog = new Worker(WATCHDOG, { eval: true, workerData: (BASE_MB + limits.memoryMb) * 1024 * 1024 });
  let reply;
  try {
    reply = JSON.stringify({ ok: true, value: (await handler(payload, limits)) ?? null });
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
    reply = JSON.stringify({ ok: false, code: e.code, message: e.message });
  }
  process.stdout.write(reply, () => process.exit(0));
}
