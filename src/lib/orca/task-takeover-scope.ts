/**
 * Orca v5 Phase 2 · Bot 接管作用域（零依赖）。
 * 仅承载转移记录机制本身，不引入 task-loop / pms service，
 * 使 pms/service.ts 可以记录转移而不把派单实现拉入自己的依赖图。
 */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

export type TaskBotTransition = { taskId: string; botId: string; virtualUserId: string; role: "assignee" | "collaborator"; assignmentVersion: string | null };

/** Bot 从负责人 / 协作人里被移掉（v5 #8 移出即停） */
export type TaskBotRemoval = { taskId: string; botId: string; role: "assignee" | "collaborator" };

export type TakeoverStore = { transitions: TaskBotTransition[]; removals: TaskBotRemoval[] };

const takeoverStorage = new AsyncLocalStorage<TakeoverStore>();

/** 记录一次 Bot 转移（仅当前作用域内生效；无作用域 = 静默丢弃） */
export function noteTaskBotTransition(t: TaskBotTransition): void {
  takeoverStorage.getStore()?.transitions.push(t);
}

/** 记录一次 Bot 移出（仅当前作用域内生效；无作用域 = 静默丢弃） */
export function noteTaskBotRemoval(r: TaskBotRemoval): void {
  takeoverStorage.getStore()?.removals.push(r);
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
  return { transitions: [], removals: [] };
}
