/**
 * Orca v5 Phase 2 · Bot 接管作用域（零依赖）。
 * 仅承载转移记录机制本身，不引入 task-loop / pms service，
 * 使 pms/service.ts 可以记录转移而不把派单实现拉入自己的依赖图。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type TaskBotTransition = { taskId: string; botId: string; virtualUserId: string; role: "assignee" | "collaborator"; assignmentVersion: string | null };

export type TakeoverStore = { transitions: TaskBotTransition[] };

const takeoverStorage = new AsyncLocalStorage<TakeoverStore>();

/** 记录一次 Bot 转移（仅当前作用域内生效；无作用域 = 静默丢弃） */
export function noteTaskBotTransition(t: TaskBotTransition): void {
  takeoverStorage.getStore()?.transitions.push(t);
}

/** 在独立作用域内运行 fn；嵌套时返回 null（调用方应并入外层作用域） */
export function runInTakeoverScope<T>(store: TakeoverStore, fn: () => Promise<T>): Promise<T> {
  return takeoverStorage.run(store, fn);
}

/** 当前是否已处于某个接管作用域内（嵌套检测） */
export function currentTakeoverStore(): TakeoverStore | undefined {
  return takeoverStorage.getStore();
}

export function newTakeoverStore(): TakeoverStore {
  return { transitions: [] };
}
