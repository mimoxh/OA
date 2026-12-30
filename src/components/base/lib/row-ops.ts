/**
 * 行列表的纯操作：不依赖 React，方便单测。
 */
import { CROSS_PROJECT_ORDER_MESSAGE, type RowDTO, type RowPosition } from "@/lib/base/core/types";

/** 手动顺序：sortOrder、创建时间、id，与服务端默认排序一致 */
export function compareManualOrder(a: RowDTO, b: RowDTO): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 把一行挪到锚点紧前 / 紧后；行或锚点不在列表里时原样返回 */
export function moveRowTo(rows: RowDTO[], rowId: string, { anchorId, place }: RowPosition): RowDTO[] {
  const row = rows.find((r) => r.id === rowId);
  if (!row || rowId === anchorId) return rows;
  const next = rows.filter((r) => r !== row);
  const at = next.findIndex((r) => r.id === anchorId);
  if (at < 0) return rows;
  next.splice(place === "after" ? at + 1 : at, 0, row);
  return next;
}

/** 落点就是这一行现在的位置 */
export function isInPlace(rows: readonly RowDTO[], rowId: string, { anchorId, place }: RowPosition): boolean {
  if (rowId === anchorId) return true;
  const at = rows.findIndex((r) => r.id === anchorId);
  return at >= 0 && rows[at + (place === "after" ? 1 : -1)]?.id === rowId;
}

/** 按顺序值把一行放回该在的位置，其余行不动；inGroup 限定只和同一看板列的行比较 */
export function placeByManualOrder(rows: RowDTO[], rowId: string, inGroup: (row: RowDTO) => boolean = () => true): RowDTO[] {
  const row = rows.find((r) => r.id === rowId);
  if (!row) return rows;
  const next = rows.filter((r) => r !== row);
  let at = next.findIndex((r) => inGroup(r) && compareManualOrder(r, row) > 0);
  if (at < 0) at = next.findLastIndex(inGroup) + 1 || next.length;
  next.splice(at, 0, row);
  return next;
}

/** 手动顺序按项目共享：同一项目的行才能互相排；没有「所属项目」的表整表一组 */
const orderScope = (row: RowDTO): string | null => row.relations?.sys_project?.items[0]?.id ?? null;

/**
 * 服务端确认移动后的位置：通常按返回的顺序值归位（跨项目混排时别的项目的行可能夹在中间）；
 * 同组其他行刚被重编号、手上的顺序值已过期时，留在锚点旁等整表刷新。
 */
export function settleMove(rows: RowDTO[], rowId: string, position: RowPosition, inGroup: (row: RowDTO) => boolean = () => true): RowDTO[] {
  const row = rows.find((r) => r.id === rowId);
  if (!row) return rows;
  const placed = placeByManualOrder(rows, rowId, inGroup);
  const peers = placed.filter((r) => inGroup(r) && orderScope(r) === orderScope(row));
  return isInPlace(peers, rowId, position) ? placed : moveRowTo(rows, rowId, position);
}

const editable = (row: RowDTO) => row.perms?.canEdit ?? true;

/** 不能把 row 排到 anchor 旁边的原因；可以时为 null */
export function reorderBlocker(row: RowDTO, anchor: RowDTO): string | null {
  if (!editable(row)) return "你没有调整这条记录顺序的权限";
  if (orderScope(row) !== orderScope(anchor)) return CROSS_PROJECT_ORDER_MESSAGE;
  if (!orderScope(row) && !editable(anchor)) return "只能在自己可编辑的独立任务之间调整顺序";
  return null;
}

/** 上移 / 下移一位的落点：跳过不能互相排序的行；已经到头为 null */
export function stepPosition(rows: readonly RowDTO[], rowId: string, direction: -1 | 1): RowPosition | null {
  const at = rows.findIndex((r) => r.id === rowId);
  if (at < 0) return null;
  for (let i = at + direction; i >= 0 && i < rows.length; i += direction) {
    if (!reorderBlocker(rows[at], rows[i])) return { anchorId: rows[i].id, place: direction < 0 ? "before" : "after" };
  }
  return null;
}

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
