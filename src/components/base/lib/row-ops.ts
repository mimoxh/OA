/**
 * 行列表的纯操作：不依赖 React，方便单测。
 */
import type { RowDTO } from "@/lib/base/core/types";

/**
 * 把 row 插到 afterRowId 之后，返回重排后的行列表（每行 sortOrder = 下标，与拖拽重排一致）
 * 与完整的有序 id 列表；afterRowId 不存在时返回 null。输入数组不被修改。
 */
export function insertRowAfter(
  rows: readonly RowDTO[],
  row: RowDTO,
  afterRowId: string,
): { rows: RowDTO[]; orderedIds: string[] } | null {
  const idx = rows.findIndex((r) => r.id === afterRowId);
  if (idx < 0) return null;
  const next = [...rows];
  next.splice(idx + 1, 0, row);
  const renumbered = next.map((r, i) => (r.sortOrder === i ? r : { ...r, sortOrder: i }));
  return { rows: renumbered, orderedIds: renumbered.map((r) => r.id) };
}
