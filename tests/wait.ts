// 测试里的等待：等条件成立，不等固定毫秒数（oa/no-fixed-sleep 禁止后者：慢机器上会偶发失败，或让「没有再发生」的断言假通过）。
// 被测代码自带定时器时用 node:test 的 mock.timers 推进，不需要真的等。
import { setImmediate, setTimeout as sleep } from "node:timers/promises";

/** 等到 condition 为真。timeoutMs 只让永远等不到的情况带着原因失败，条件一成立就立刻返回。 */
export async function waitUntil(condition: () => unknown, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等待超时（${timeoutMs}ms）：${what}`);
    await sleep(5);
  }
}

/** 等到事件循环的下一轮：此前排队的 promise 回调都已跑完。配合 mock.timers 断言「定时器到点之前还没有返回」「叫醒之后立刻返回」。 */
export async function nextTurn(): Promise<void> {
  await setImmediate();
}

/** 等时钟走到下一毫秒：之后写入的 createdAt 严格晚于之前的记录。 */
export async function nextClockTick(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start) await nextTurn();
}
