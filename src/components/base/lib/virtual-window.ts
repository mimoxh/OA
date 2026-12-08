/**
 * 固定行高的垂直窗口化计算：只渲染可视区附近的行，上下各用一个垫片行撑出其余行的高度。
 * 纯函数，不依赖 DOM。
 */

/** 表格数据行的固定行高（px）：40px 锁定内容盒 + 1px 折合分隔线 / 显式 42px 行高，桌面与移动端严格 1:1 一致 */
export const VIRTUAL_ROW_HEIGHT = 42;
/** 行数超过这个值才启用窗口化；不超过时整表渲染，随页面一起滚动 */
export const VIRTUAL_THRESHOLD = 80;
/** 可视区上下各多渲染的缓冲行数 */
export const VIRTUAL_OVERSCAN = 8;
/** 滚动容器高度还没量到时，按这个高度估算 */
export const VIRTUAL_FALLBACK_VIEWPORT = 600;
/** 距离已加载的最后一行不足这么多行时，开始加载下一页 */
export const VIRTUAL_LOAD_AHEAD = 20;

export interface VirtualWindowInput {
  /** 总行数 */
  count: number;
  rowHeight: number;
  /** 滚动容器的 scrollTop */
  scrollTop: number;
  /** 滚动容器里留给数据行的高度（已减去吸顶表头与吸底汇总栏） */
  viewportHeight: number;
  overscan?: number;
}

export interface VirtualWindow {
  /** 渲染的第一行下标 */
  start: number;
  /** 渲染的最后一行下标 + 1 */
  end: number;
  /** 顶部垫片高度 */
  padTop: number;
  /** 底部垫片高度 */
  padBottom: number;
  /** 全部行的总高度 */
  totalHeight: number;
}

const finite = (n: number, fallback: number) => (Number.isFinite(n) ? n : fallback);

export function shouldVirtualize(count: number, threshold: number = VIRTUAL_THRESHOLD): boolean {
  return count > threshold;
}

export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const count = Math.max(0, Math.floor(finite(input.count, 0)));
  const rowHeight = finite(input.rowHeight, 0);
  if (count === 0 || rowHeight <= 0) {
    return { start: 0, end: count, padTop: 0, padBottom: 0, totalHeight: 0 };
  }
  const overscan = Math.max(0, Math.floor(finite(input.overscan ?? VIRTUAL_OVERSCAN, VIRTUAL_OVERSCAN)));
  const measured = finite(input.viewportHeight, 0);
  const viewport = measured > 0 ? measured : VIRTUAL_FALLBACK_VIEWPORT;
  const visible = Math.max(1, Math.ceil(viewport / rowHeight));
  const totalHeight = count * rowHeight;
  // 行被删掉或筛选后，scrollTop 可能暂时超出内容高度：按最后一屏处理
  const maxScroll = Math.max(0, totalHeight - viewport);
  const scrollTop = Math.min(Math.max(0, finite(input.scrollTop, 0)), maxScroll);

  const first = Math.min(count - 1, Math.floor(scrollTop / rowHeight));
  const start = Math.max(0, first - overscan);
  // 滚动位置不在行边界上时，可视区会多露出半行
  const end = Math.min(count, first + visible + 1 + overscan);
  return {
    start,
    end,
    padTop: start * rowHeight,
    padBottom: (count - end) * rowHeight,
    totalHeight,
  };
}

/** 窗口是否已经接近已加载数据的末尾（用于滚动到底部时加载下一页） */
export function isNearWindowEnd(win: Pick<VirtualWindow, "end">, count: number, ahead: number = VIRTUAL_LOAD_AHEAD): boolean {
  return win.end >= count - Math.max(0, ahead);
}

/** 让第 index 行完整出现在可视区内所需的 scrollTop；已经可见时返回 null */
export function scrollTopToReveal(index: number, rowHeight: number, scrollTop: number, viewportHeight: number): number | null {
  if (index < 0 || rowHeight <= 0 || viewportHeight <= 0) return null;
  const top = index * rowHeight;
  const bottom = top + rowHeight;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewportHeight) return bottom - viewportHeight;
  return null;
}
