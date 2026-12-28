/** 视图偏好写入队列：每个目标都是完整状态，因此最新操作直接覆盖未发送的旧操作。纯逻辑，不依赖 React。 */
import { cloneViewPrefs, emptyViewPrefs, type ViewPrefs } from "@/lib/base/core/view-prefs";

export interface ViewPrefsWrite {
  prefs: ViewPrefs;
  reset?: boolean;
}

type Writer = (target: ViewPrefsWrite) => Promise<ViewPrefs>;

const cloneWrite = (target: ViewPrefsWrite): ViewPrefsWrite => ({ prefs: cloneViewPrefs(target.prefs), reset: target.reset === true });

export interface ViewPrefsQueue {
  enqueue: (target: ViewPrefsWrite) => void;
  busy: () => boolean;
  confirmed: () => ViewPrefs;
  /** 空闲时用服务端载荷替换确认基线；有写入在路上时返回 false。 */
  adoptConfirmed: (prefs: ViewPrefs) => boolean;
}

/**
 * 一个 in-flight + 一个 pending 的 latest-wins 队列。
 * 旧目标失败但已有新目标时不再回滚 / 报错，直接尝试新目标；只有最后一个目标也失败才回到确认态。
 */
export function createViewPrefsQueue({
  writer,
  onConfirmed,
  onFailure,
}: {
  writer: Writer;
  onConfirmed?: (saved: ViewPrefs, meta: { final: boolean }) => void;
  onFailure?: (error: unknown, confirmed: ViewPrefs) => void;
}): ViewPrefsQueue {
  let confirmed = emptyViewPrefs();
  let inFlight = false;
  let pending: ViewPrefsWrite | null = null;

  const start = (target: ViewPrefsWrite) => {
    inFlight = true;
    void writer(cloneWrite(target)).then(
      (saved) => {
        confirmed = cloneViewPrefs(saved);
        const next = pending;
        if (next) {
          pending = null;
          start(next);
        } else {
          inFlight = false;
        }
        onConfirmed?.(cloneViewPrefs(saved), { final: !next });
      },
      (error: unknown) => {
        const next = pending;
        if (next) {
          pending = null;
          start(next);
        } else {
          inFlight = false;
          onFailure?.(error, cloneViewPrefs(confirmed));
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
    confirmed: () => cloneViewPrefs(confirmed),
    adoptConfirmed(prefs) {
      if (inFlight || pending) return false;
      confirmed = cloneViewPrefs(prefs);
      return true;
    },
  };
}
