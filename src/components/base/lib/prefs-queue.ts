/** 个人偏好（视图页签、列表列设置）的写入队列：每个目标都是完整状态，因此最新操作直接覆盖未发送的旧操作。纯逻辑，不依赖 React。 */
import { cloneViewPrefs, emptyViewPrefs, type ViewPrefs } from "@/lib/base/core/view-prefs";

export interface PrefsWrite<T> {
  prefs: T;
  reset?: boolean;
}

export interface PrefsQueue<T> {
  enqueue: (target: PrefsWrite<T>) => void;
  busy: () => boolean;
  confirmed: () => T;
  /** 空闲时用服务端载荷替换确认基线；有写入在路上时返回 false。 */
  adoptConfirmed: (prefs: T) => boolean;
}

interface QueueHandlers<T> {
  writer: (target: PrefsWrite<T>) => Promise<T>;
  onConfirmed?: (saved: T, meta: { final: boolean }) => void;
  onFailure?: (error: unknown, confirmed: T) => void;
}

export type ViewPrefsWrite = PrefsWrite<ViewPrefs>;
export type ViewPrefsQueue = PrefsQueue<ViewPrefs>;

/**
 * 一个 in-flight + 一个 pending 的 latest-wins 队列。
 * 旧目标失败但已有新目标时不再回滚 / 报错，直接尝试新目标；只有最后一个目标也失败才回到确认态。
 */
export function createPrefsQueue<T>({ empty, clone, writer, onConfirmed, onFailure }: QueueHandlers<T> & { empty: () => T; clone: (prefs: T) => T }): PrefsQueue<T> {
  const cloneWrite = (target: PrefsWrite<T>): PrefsWrite<T> => ({ prefs: clone(target.prefs), reset: target.reset === true });
  let confirmed = empty();
  let inFlight = false;
  let pending: PrefsWrite<T> | null = null;

  const start = (target: PrefsWrite<T>) => {
    inFlight = true;
    void writer(cloneWrite(target)).then(
      (saved) => {
        confirmed = clone(saved);
        const next = pending;
        if (next) {
          pending = null;
          start(next);
        } else {
          inFlight = false;
        }
        onConfirmed?.(clone(saved), { final: !next });
      },
      (error: unknown) => {
        const next = pending;
        if (next) {
          pending = null;
          start(next);
        } else {
          inFlight = false;
          onFailure?.(error, clone(confirmed));
        }
      },
    );
  };

  return {
    enqueue(target) {
      const write = cloneWrite(target);
      if (inFlight) pending = write;
      else start(write);
    },
    busy: () => inFlight || pending !== null,
    confirmed: () => clone(confirmed),
    adoptConfirmed(prefs) {
      if (inFlight || pending) return false;
      confirmed = clone(prefs);
      return true;
    },
  };
}

export const createViewPrefsQueue = (handlers: QueueHandlers<ViewPrefs>): ViewPrefsQueue => createPrefsQueue({ ...handlers, empty: emptyViewPrefs, clone: cloneViewPrefs });
