// 面板宽度拖拽的纯计算：区间、取整夹紧、存储值解析与键盘步进，供 ContextPanel 的 resize 分隔条使用。
export type PanelResize = {
  storageKey: string;
  label: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  /** 右侧内容至少要留的宽度，用来在窄窗口里压低 max */
  minContentWidth: number;
};

/** 可用宽度未知（SSR / 首帧）时取 maxWidth；否则按「可用 - 内容最小宽」夹进 [minWidth, maxWidth] */
export function panelWidthRange(spec: PanelResize, available: number | null): { min: number; max: number } {
  const max = available == null ? spec.maxWidth : Math.min(spec.maxWidth, Math.max(spec.minWidth, available - spec.minContentWidth));
  return { min: spec.minWidth, max };
}

export function fitPanelWidth(width: number, range: { min: number; max: number }): number {
  return Math.min(range.max, Math.max(range.min, Math.round(width)));
}

/** 缺失 / 垃圾 / 非有限 / 非正数都视为没存过；否则取整并夹进规格本身的天地线 */
export function parsePanelWidth(raw: string | null, spec: PanelResize): number | null {
  if (raw == null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(spec.maxWidth, Math.max(spec.minWidth, Math.round(value)));
}

/** 方向键 ∓/±16（Shift ±48）、Home/End 到端点；其它键返回 null。结果始终夹进 range */
export function panelWidthForKey(key: string, shift: boolean, width: number, range: { min: number; max: number }): number | null {
  const step = shift ? 48 : 16;
  if (key === "ArrowLeft") return fitPanelWidth(width - step, range);
  if (key === "ArrowRight") return fitPanelWidth(width + step, range);
  if (key === "Home") return range.min;
  if (key === "End") return range.max;
  return null;
}
