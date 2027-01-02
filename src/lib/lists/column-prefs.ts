/** 业务列表的个人列设置：顺序与显隐。纯逻辑，客户端与服务端共用。 */

/**
 * order 记下保存时已知的全部列（含隐藏的）。不在 order 里的就是保存之后新增的列：
 * 排在默认顺序的前一列后面，显隐按该列默认值。只存 hidden 分不出这两种情况。
 */
export interface ColumnPrefs {
  order: string[];
  hidden: string[];
}

interface BareColumn {
  id: string;
  /** 主列：可以移动，不能隐藏 */
  locked?: boolean;
  defaultHidden?: boolean;
}

export const cloneColumnPrefs = (p: ColumnPrefs): ColumnPrefs => ({ order: [...p.order], hidden: [...p.hidden] });

/** 插到 natural 顺序里最近一个已经入序的前驱之后；没有这种前驱的放最前 */
function insertAfterPredecessor(order: string[], natural: readonly string[], id: string) {
  let at = 0;
  for (let i = natural.indexOf(id) - 1; i >= 0; i -= 1) {
    const k = order.indexOf(natural[i]);
    if (k >= 0) {
      at = k + 1;
      break;
    }
  }
  order.splice(at, 0, id);
}

export function applyColumnPrefs<C extends BareColumn>(columns: readonly C[], prefs: ColumnPrefs | null): (C & { visible: boolean })[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const saved = new Set(prefs?.order ?? []);
  const hidden = new Set(prefs?.hidden ?? []);
  const order = [...saved].filter((id) => byId.has(id));
  for (const c of columns) if (!saved.has(c.id)) insertAfterPredecessor(order, columns.map((x) => x.id), c.id);
  return order.map((id) => {
    const c = byId.get(id)!;
    return { ...c, visible: c.locked || (saved.has(id) ? !hidden.has(id) : !c.defaultHidden) };
  });
}

export const columnPrefsOf = (columns: readonly { id: string; visible: boolean }[]): ColumnPrefs => ({
  order: columns.map((c) => c.id),
  hidden: columns.filter((c) => !c.visible).map((c) => c.id),
});

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** 只看形状；读库里的内容用，不合格时返回 null，按没有设置过处理 */
export function readColumnPrefs(raw: unknown): ColumnPrefs | null {
  if (!raw || typeof raw !== "object") return null;
  const { order, hidden } = raw as Record<string, unknown>;
  return strings(order) && strings(hidden) ? { order: [...order], hidden: [...hidden] } : null;
}

/** 校验提交的内容。columns 是本人能看到的列，看不到的列等同不存在 */
export function parseColumnPrefs(raw: unknown, columns: readonly BareColumn[]): ColumnPrefs {
  const prefs = readColumnPrefs(raw);
  if (!prefs) throw new Error("列设置格式不正确");
  const byId = new Map(columns.map((c) => [c.id, c]));
  for (const list of [prefs.order, prefs.hidden]) {
    if (new Set(list).size !== list.length || !list.every((id) => byId.has(id))) throw new Error("列设置里有重复或不存在的列，请刷新页面后重试");
  }
  const locked = prefs.hidden.find((id) => byId.get(id)!.locked);
  if (locked) throw new Error("主列不能隐藏");
  return prefs;
}

/** 本人暂时看不到的列（缺权限）沿用旧设置里的位置与显隐，权限恢复后不丢 */
export function keepWithheldColumns(next: ColumnPrefs, old: ColumnPrefs | null, withheld: ReadonlySet<string>): ColumnPrefs {
  const out = cloneColumnPrefs(next);
  for (const id of old?.order ?? []) {
    if (!withheld.has(id) || out.order.includes(id)) continue;
    insertAfterPredecessor(out.order, old!.order, id);
    if (old!.hidden.includes(id)) out.hidden.push(id);
  }
  return out;
}
