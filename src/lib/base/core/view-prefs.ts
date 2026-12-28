/** 用户 × 表的视图偏好：顺序、默认视图与预置视图隐藏。纯逻辑，客户端与服务端共用。 */

export interface ViewPrefs {
  order: string[];
  hiddenPresetIds: string[];
  defaultViewId: string | null;
}

export const EMPTY_VIEW_PREFS: ViewPrefs = { order: [], hiddenPresetIds: [], defaultViewId: null };

export const VIEW_PREFS_ID_LIMIT = 200;

type BareView = { id: string; preset?: boolean };

export const cloneViewPrefs = (prefs: ViewPrefs): ViewPrefs => ({ order: [...prefs.order], hiddenPresetIds: [...prefs.hiddenPresetIds], defaultViewId: prefs.defaultViewId });
const unique = (ids: readonly string[]) => [...new Set(ids)];

function naturalIndex<T extends BareView>(views: readonly T[]) {
  return new Map(views.map((view, index) => [view.id, index]));
}

/**
 * 把缺席于 order 的视图补进去：跟在自然顺序里最近一个已经入序的前驱之后；
 * 没有这种前驱的放在最前。unknown id 在展示顺序里忽略。
 */
function completeOrder<T extends BareView>(views: readonly T[], order: readonly string[], keepUnknown = false): string[] {
  const known = new Set(views.map((view) => view.id));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id) || (!keepUnknown && !known.has(id))) continue;
    seen.add(id);
    result.push(id);
  }
  const positions = naturalIndex(views);
  for (const view of views) {
    if (seen.has(view.id)) continue;
    let anchor = -1;
    for (let i = (positions.get(view.id) ?? 0) - 1; i >= 0; i -= 1) {
      const idx = result.indexOf(views[i].id);
      if (idx >= 0) {
        anchor = idx;
        break;
      }
    }
    if (anchor < 0) result.unshift(view.id);
    else result.splice(anchor + 1, 0, view.id);
    seen.add(view.id);
  }
  return result;
}

export function orderViews<T extends BareView>(views: readonly T[], order: readonly string[]): T[] {
  const ids = completeOrder(views, order);
  const byId = new Map(views.map((view) => [view.id, view]));
  return ids.map((id) => byId.get(id)).filter((view): view is T => !!view);
}

export function resolveViews<T extends BareView>(views: readonly T[], prefs: ViewPrefs): { visible: T[]; hidden: T[]; defaultViewId: string | null; fellBack: boolean } {
  const ordered = orderViews(views, prefs.order);
  const hiddenIds = new Set(prefs.hiddenPresetIds);
  const hidden = ordered.filter((view) => view.preset === true && hiddenIds.has(view.id));
  const hiddenSet = new Set(hidden.map((view) => view.id));
  let visible = ordered.filter((view) => !hiddenSet.has(view.id));
  let fellBack = false;
  if (!visible.length) {
    const fallback = ordered.find((view) => view.id === "preset_all") ?? ordered.find((view) => view.preset === true) ?? ordered[0];
    visible = fallback ? [fallback] : [];
    fellBack = true;
  }
  const visibleIds = new Set(visible.map((view) => view.id));
  return {
    visible,
    hidden: hidden.filter((view) => !visibleIds.has(view.id)),
    defaultViewId: prefs.defaultViewId && visibleIds.has(prefs.defaultViewId) ? prefs.defaultViewId : (visible[0]?.id ?? null),
    fellBack,
  };
}

export function moveView(views: readonly BareView[], prefs: ViewPrefs, viewId: string, targetId: string, place: "before" | "after"): ViewPrefs {
  if (viewId === targetId) return cloneViewPrefs(prefs);
  const ids = completeOrder(views, prefs.order, true);
  if (!ids.includes(viewId) || !ids.includes(targetId)) return cloneViewPrefs(prefs);
  const without = ids.filter((id) => id !== viewId);
  const targetIndex = without.indexOf(targetId);
  without.splice(place === "before" ? targetIndex : targetIndex + 1, 0, viewId);
  return { ...cloneViewPrefs(prefs), order: without };
}

export function hidePreset(views: readonly BareView[], prefs: ViewPrefs, viewId: string): { prefs: ViewPrefs; fellBack: boolean } {
  const view = views.find((item) => item.id === viewId);
  if (!view || view.preset !== true) return { prefs: cloneViewPrefs(prefs), fellBack: false };
  if (prefs.hiddenPresetIds.includes(viewId)) {
    const resolved = resolveViews(views, prefs);
    return { prefs: cloneViewPrefs(prefs), fellBack: resolved.fellBack && resolved.visible.some((item) => item.id === viewId) };
  }
  const next = cloneViewPrefs(prefs);
  next.hiddenPresetIds.push(viewId);
  if (next.defaultViewId === viewId) next.defaultViewId = null;
  const visible = orderViews(views, next.order).filter((item) => !(item.preset === true && next.hiddenPresetIds.includes(item.id)));
  if (visible.length) return { prefs: next, fellBack: false };
  if (viewId === "preset_all") return { prefs: cloneViewPrefs(prefs), fellBack: true };
  next.hiddenPresetIds = next.hiddenPresetIds.filter((id) => id !== "preset_all");
  return { prefs: next, fellBack: true };
}

export function showPreset(prefs: ViewPrefs, viewId: string): ViewPrefs {
  return { ...cloneViewPrefs(prefs), hiddenPresetIds: prefs.hiddenPresetIds.filter((id) => id !== viewId) };
}

export function setDefaultView(prefs: ViewPrefs, viewId: string): ViewPrefs {
  return { ...cloneViewPrefs(prefs), defaultViewId: viewId };
}

function badShape(): never {
  throw new Error("视图偏好格式不正确");
}

/** 从未定制 / 已重置时的空偏好；每次返回新对象，调用方可安全修改。 */
export function emptyViewPrefs(): ViewPrefs {
  return cloneViewPrefs(EMPTY_VIEW_PREFS);
}

function emptyShape(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const input = raw as Record<string, unknown>;
  return Array.isArray(input.order) && input.order.length === 0 && Array.isArray(input.hiddenPresetIds) && input.hiddenPresetIds.length === 0 && input.defaultViewId === null;
}

/** 存储 / 服务端下发数据的宽松读取：形状坏了按未定制处理；合法的 EMPTY 不被补全成“手工排序”。 */
export function readViewPrefs(raw: unknown, views?: readonly BareView[]): ViewPrefs {
  if (raw === undefined || raw === null || emptyShape(raw)) return emptyViewPrefs();
  if (!views) {
    // 写入响应已经由服务端按完整视图集规范化；这里只校验形状，不能再拿局部视图丢 id
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyViewPrefs();
    const input = raw as Record<string, unknown>;
    const shaped = {
      order: Array.isArray(input.order) ? input.order : null,
      hiddenPresetIds: Array.isArray(input.hiddenPresetIds) ? input.hiddenPresetIds : null,
      defaultViewId: input.defaultViewId,
    };
    if (!shaped.order || !shaped.hiddenPresetIds || !(shaped.defaultViewId === null || typeof shaped.defaultViewId === "string")) return emptyViewPrefs();
    if (!shaped.order.every((id) => typeof id === "string") || !shaped.hiddenPresetIds.every((id) => typeof id === "string")) return emptyViewPrefs();
    return { order: unique(shaped.order as string[]), hiddenPresetIds: unique(shaped.hiddenPresetIds as string[]), defaultViewId: shaped.defaultViewId };
  }
  try {
    return normalizeViewPrefs(raw, views);
  } catch {
    return emptyViewPrefs();
  }
}

/** API 入参 / 存储 JSON 的严格规范化；顺序补全到当前全部视图，已删除视图的 stale id 被丢弃。 */
export function normalizeViewPrefs(raw: unknown, views: readonly BareView[]): ViewPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) badShape();
  const input = raw as Record<string, unknown>;
  if (!Array.isArray(input.order) || !Array.isArray(input.hiddenPresetIds) || !(input.defaultViewId === null || typeof input.defaultViewId === "string")) badShape();
  if (input.order.length > VIEW_PREFS_ID_LIMIT || input.hiddenPresetIds.length > VIEW_PREFS_ID_LIMIT) {
    throw new Error(`视图偏好每项最多 ${VIEW_PREFS_ID_LIMIT} 个 id`);
  }
  if (!input.order.every((id) => typeof id === "string") || !input.hiddenPresetIds.every((id) => typeof id === "string")) badShape();
  const known = new Set(views.map((view) => view.id));
  const orderKnown = unique(input.order as string[]).filter((id) => known.has(id));
  const order = completeOrder(views, orderKnown);
  const presetIds = new Set(views.filter((view) => view.preset === true).map((view) => view.id));
  let hiddenPresetIds = unique(input.hiddenPresetIds as string[]).filter((id) => presetIds.has(id));
  const visibleIds = new Set(order.filter((id) => !hiddenPresetIds.includes(id)));
  if (!visibleIds.size) {
    const fallback = order.includes("preset_all") ? "preset_all" : order.find((id) => presetIds.has(id));
    if (fallback) hiddenPresetIds = hiddenPresetIds.filter((id) => id !== fallback);
  }
  const visibleAfter = new Set(order.filter((id) => !hiddenPresetIds.includes(id)));
  const defaultViewId = typeof input.defaultViewId === "string" && visibleAfter.has(input.defaultViewId) ? input.defaultViewId : null;
  return { order, hiddenPresetIds, defaultViewId };
}
