// 「线性时间完成」的断言（防正则灾难性回溯、防平方级扫描），不比绝对毫秒数：同一函数在小、大两份输入上各跑几轮，
// 比较本线程 CPU 时间之比。机器慢、被其他进程抢占时两边一起变慢，比值不变；CPU 时间也不含等待调度的时间。
// 线性实现的比值约等于两份输入的长度比，平方级约为长度比的平方，指数级根本跑不完，由看门狗快速失败。
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";

/** 比值上限 = 长度比 × SLACK。长度比 8 时线性约 8、上限 24、平方级约 64。 */
const SLACK = 3;
const ROUNDS = 5;
/**
 * 单次采样至少累积这么多 CPU 微秒：Linux 上线程 CPU 时间按约 1ms 的调度节拍跳变，30 个节拍以上读数误差才在几个百分点内。
 * Windows 的节拍是 15.6ms，30ms 的采样可能读出 0（比值变成 Infinity 或 NaN）；6 个节拍以上误差约两成，远小于 SLACK。
 */
const MIN_SAMPLE_MICROS = process.platform === "win32" ? 100_000 : 30_000;
/** 只兜住跑不完的回溯：正常一次断言最多几秒 CPU 时间，慢机器上放大 10 倍也低于它；跑得完的平方级由比值上限抓住。 */
const WATCHDOG_MS = 60_000;

const threadCpuUsage = (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage;
const cpuMicros = () => {
  const usage = threadCpuUsage ? threadCpuUsage.call(process) : process.cpuUsage();
  return usage.user + usage.system;
};

/** 平均每次调用的 CPU 微秒数。 */
function sample(run: () => unknown, reps: number): number {
  const start = cpuMicros();
  for (let i = 0; i < reps; i++) run();
  return (cpuMicros() - start) / reps;
}

/** 每次采样的调用次数：从 1 起翻倍，直到一次采样的 CPU 时间够 MIN_SAMPLE_MICROS（读数为 0 的短调用会一直翻倍，不会被当成 0 耗时）。 */
function repsFor(run: () => unknown): number {
  let reps = 1;
  while (sample(run, reps) * reps < MIN_SAMPLE_MICROS) reps *= 2;
  return reps;
}

/** 让同步代码卡死时也能失败：另一个线程到点后写 stderr 并结束整个测试进程（主线程的定时器此时不会触发）。 */
async function armWatchdog(what: string): Promise<Worker> {
  const message = `\n[linear-time] ${what}：${WATCHDOG_MS / 1000} 秒仍未跑完，判定为灾难性回溯，结束测试进程。\n`;
  const watchdog = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     setTimeout(() => { require("node:fs").writeSync(2, workerData.message); process.kill(process.pid, "SIGKILL"); }, workerData.ms);
     parentPort.postMessage("armed");`,
    { eval: true, execArgv: [], workerData: { message, ms: WATCHDOG_MS } },
  );
  await once(watchdog, "message");
  return watchdog;
}

/**
 * 断言 run 的耗时随输入长度至多线性增长：比较 input(small) 与 input(n) 两份输入（small 默认 n / 8）。
 * 工作量有预算封顶的实现，可以让长度几乎不变、只加深嵌套：此时上限约为 SLACK 倍，而不封顶的实现随深度线性增长。
 */
export async function assertLinearTime(
  what: string,
  run: (input: string) => unknown,
  input: (n: number) => string,
  n: number,
  small = Math.max(1, Math.floor(n / 8)),
): Promise<void> {
  const smallInput = input(small);
  const largeInput = input(n);
  const watchdog = await armWatchdog(what);
  try {
    const runSmall = () => run(smallInput);
    const runLarge = () => run(largeInput);
    const smallReps = repsFor(runSmall);
    const largeReps = repsFor(runLarge);
    const smallRuns: number[] = [];
    const largeRuns: number[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      smallRuns.push(sample(runSmall, smallReps));
      largeRuns.push(sample(runLarge, largeReps));
    }
    const smallBest = Math.min(...smallRuns);
    const largeBest = Math.min(...largeRuns);
    const lengthRatio = largeInput.length / smallInput.length;
    const timeRatio = largeBest / smallBest;
    const limit = lengthRatio * SLACK;
    const readings = (runs: number[], reps: number) => `${runs.map((us) => Math.round(us)).join("/")}µs ×${reps} 次`;
    assert.ok(
      timeRatio <= limit,
      `${what}：输入长度 ×${lengthRatio.toFixed(1)}，CPU 时间 ×${timeRatio.toFixed(1)}，超过线性上限 ×${limit.toFixed(1)}（每轮每次调用：小 ${readings(smallRuns, smallReps)}，大 ${readings(largeRuns, largeReps)}）`,
    );
  } finally {
    await watchdog.terminate();
  }
}
