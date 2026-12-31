import { RAIL_ORDER_MAX, isRailOrderId } from "@/lib/nav";

/** 「更多」按钮自己在导航里的 id */
export const RAIL_MORE_ID = "@more";
/** 从未设置过的人，默认收在「更多」里的入口 */
export const RAIL_DEFAULT_MORE: readonly string[] = ["@workflows"];

/** 固定在主栏、不能收进「更多」的入口：消息与「更多」自己 */
export const isRailFixed = (id: string) => id === "@messages" || id === RAIL_MORE_ID;

/** order：主栏与「更多」共用的顺序；more：收起的入口，null 为从未设置（取默认），[] 为全部移出 */
export type RailLayout = { order: string[]; more: string[] | null };
type RailInput<T> = { items: readonly T[]; order: readonly string[]; more: readonly string[] | null };

/** 解析 User.railMore。NULL 与读不懂的内容是「从未设置」，不能与空数组混用 */
export function parseRailMore(json: string | null): string[] | null {
  try {
    const v: unknown = JSON.parse(json ?? "null");
    return Array.isArray(v) ? [...new Set(v.filter(isRailOrderId))].slice(0, RAIL_ORDER_MAX) : null;
  } catch {
    return null;
  }
}

/** 按保存的顺序排列；顺序里没有的（新固定的、新启用的）保持默认相对顺序排在后面 */
function sortItems<T extends { id: string }>(items: readonly T[], order: readonly string[]): T[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  return [...new Set([...order, ...byId.keys()])].flatMap((id) => byId.get(id) ?? []);
}

/** 本人能看到的入口（items）里，哪些在主栏、哪些在「更多」 */
export function resolveRailLayout<T extends { id: string }>({ items, order, more }: RailInput<T>): { main: T[]; more: T[] } {
  const collapsed = new Set((more ?? RAIL_DEFAULT_MORE).filter((id) => !isRailFixed(id)));
  const sorted = sortItems(items, order);
  return { main: sorted.filter((i) => !collapsed.has(i.id)), more: sorted.filter((i) => collapsed.has(i.id)) };
}

/** 放到哪个区域；target 为相邻的入口，省略时主栏放在「更多」按钮前、「更多」里放在最后 */
export type RailPlace = { zone: "main" | "more"; target?: string; before?: boolean };

/** 移动一个入口后要保存的布局；不允许或没有这个入口时返回 null。当前看不到的入口保留原来的顺序与收纳状态 */
export function moveRailItem<T extends { id: string }>({ items, order, more }: RailInput<T>, id: string, { zone, target, before = false }: RailPlace): RailLayout | null {
  if ((zone === "more" && isRailFixed(id)) || !items.some((i) => i.id === id)) return null;
  const ids = sortItems(items, order).map((i) => i.id).filter((x) => x !== id);
  const anchor = ids.indexOf(target ?? (zone === "main" ? RAIL_MORE_ID : ""));
  ids.splice(anchor < 0 ? ids.length : anchor + (target && !before ? 1 : 0), 0, id);

  const collapsed = more ?? RAIL_DEFAULT_MORE;
  const wasCollapsed = collapsed.includes(id);
  // 只排序时不碰 more：从未设置的仍是从未设置
  const nextMore = wasCollapsed === (zone === "more") ? more : wasCollapsed ? collapsed.filter((x) => x !== id) : [...collapsed, id];
  return { order: [...new Set([...ids, ...order])], more: nextMore && [...nextMore] };
}

/** 在所在区域里前移或后移一格；已经到头时返回 null */
export function stepRailItem<T extends { id: string }>(input: RailInput<T>, id: string, by: 1 | -1): RailLayout | null {
  const layout = resolveRailLayout(input);
  const zone = layout.more.some((i) => i.id === id) ? "more" : "main";
  const ids = layout[zone].map((i) => i.id);
  const target = ids[ids.indexOf(id) + by];
  return ids.includes(id) && target ? moveRailItem(input, id, { zone, target, before: by < 0 }) : null;
}
