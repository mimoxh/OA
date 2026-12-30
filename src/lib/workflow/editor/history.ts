/** 撤销 / 重做栈。内容是不可变值，每一步存一份引用 */
export const HISTORY_LIMIT = 100;
/** 同一个字段连续输入、同一批节点连续按方向键，间隔不超过它就并为一步 */
export const MERGE_WINDOW_MS = 1000;

export type History<T> = {
  past: readonly T[];
  present: T;
  future: readonly T[];
  /** 最近一步的合并键与时间；撤销、重做之后为 null */
  last: { key: string; at: number } | null;
};

export const createHistory = <T>(present: T, past: readonly T[] = []): History<T> => ({ past, present, future: [], last: null });

/** key 相同的连续修改并为一步。以 "drag:" 开头的键代表一次拖动，不受时间间隔限制 */
export function commit<T>(h: History<T>, next: T, at: number, key?: string): History<T> {
  if (next === h.present) return h;
  const last = key ? { key, at } : null;
  if (key && h.last?.key === key && (key.startsWith("drag:") || at - h.last.at <= MERGE_WINDOW_MS)) return { ...h, present: next, future: [], last };
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [], last };
}

export function undo<T>(h: History<T>): History<T> {
  if (!h.past.length) return h;
  return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future], last: null };
}

export function redo<T>(h: History<T>): History<T> {
  if (!h.future.length) return h;
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), last: null };
}
