/**
 * 共享 / 个人视图的权限与持久化规则、会话内视图草稿：纯函数，不依赖 React。
 */
import type { ViewDefinition, ViewScope } from "@/lib/base/core/types";
import type { WorkspaceView } from "./table-client";
import type { TableMode } from "./table-client";

export interface ViewAccess {
  mode: TableMode;
  personalViews: boolean;
  canWrite: boolean;
  canManage: boolean;
  userId: string | null;
}

export function viewScopeOf(view: ViewDefinition): ViewScope {
  return view.scope ?? "shared";
}

export function isPresetView(view: ViewDefinition): boolean {
  return (view as WorkspaceView).preset === true;
}

export function isOwnPersonalView(view: ViewDefinition, userId: string | null): boolean {
  return viewScopeOf(view) === "personal" && (view.ownerId == null || view.ownerId === userId);
}

/** 其他人的个人视图不下发 / 不展示；保持输入顺序 */
export function partitionViews<V extends ViewDefinition>(views: V[], userId: string | null): { shared: V[]; personal: V[] } {
  const shared: V[] = [];
  const personal: V[] = [];
  for (const v of views) {
    if (viewScopeOf(v) === "personal") {
      if (isOwnPersonalView(v, userId)) personal.push(v);
    } else {
      shared.push(v);
    }
  }
  return { shared, personal };
}

/** 云文档（client 且无个人视图）里共享视图就是文档结构本身，可写即可管；否则按表级 canManage */
export function canManageSharedViews(access: ViewAccess): boolean {
  if (access.mode === "client" && !access.personalViews) return access.canWrite;
  return access.canManage;
}

export type ViewPersistMode = "auto" | "draft";

export function viewPersistMode(view: ViewDefinition, access: ViewAccess): ViewPersistMode {
  if (isOwnPersonalView(view, access.userId)) return "auto";
  // 共享视图：云文档维持今天的习惯（可写直接落库，只读用户在本地静默调整）
  if (access.mode === "client" && !access.personalViews) {
    return access.canWrite ? "auto" : "draft";
  }
  return "draft";
}

export function viewSaveTargets(view: ViewDefinition, access: ViewAccess): { personal: boolean; shared: boolean } {
  return {
    personal: access.personalViews,
    // 预置视图只读（服务端拒绝覆盖保存），调整只能另存
    shared: canManageSharedViews(access) && viewScopeOf(view) === "shared" && !isPresetView(view),
  };
}

export function viewTabActions(
  view: ViewDefinition,
  access: ViewAccess,
  sharedCount: number,
): { rename: boolean; duplicate: boolean; remove: boolean } {
  if (isOwnPersonalView(view, access.userId)) return { rename: true, duplicate: true, remove: true };
  const manage = canManageSharedViews(access);
  const preset = isPresetView(view);
  return {
    rename: manage && !preset,
    duplicate: manage || access.personalViews,
    remove: manage && !preset && sharedCount > 1,
  };
}

export function newViewScope(access: ViewAccess): ViewScope | null {
  if (canManageSharedViews(access)) return "shared";
  if (access.personalViews) return "personal";
  return null;
}

export type ViewDrafts = Readonly<Record<string, ViewDefinition>>;

/** 比较视图配置（忽略 id / name / scope / ownerId / sortOrder / preset） */
export function sameViewConfig(a: ViewDefinition, b: ViewDefinition): boolean {
  const strip = (v: ViewDefinition) => {
    const { id, name, scope, ownerId, sortOrder, ...rest } = v as ViewDefinition & { sortOrder?: number };
    void id;
    void name;
    void scope;
    void ownerId;
    void sortOrder;
    delete (rest as { preset?: boolean }).preset;
    return rest;
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

export function effectiveView<V extends ViewDefinition>(view: V, drafts: ViewDrafts): V {
  return (drafts[view.id] as V | undefined) ?? view;
}

export function isViewDirty(view: ViewDefinition, drafts: ViewDrafts): boolean {
  const draft = drafts[view.id];
  return !!draft && !sameViewConfig(draft, view);
}

export function setViewDraft(drafts: ViewDrafts, base: ViewDefinition, next: ViewDefinition): ViewDrafts {
  if (sameViewConfig(next, base)) {
    if (!(base.id in drafts)) return drafts;
    const out = { ...drafts };
    delete out[base.id];
    return out;
  }
  return { ...drafts, [base.id]: next };
}

export function clearViewDraft(drafts: ViewDrafts, viewId: string): ViewDrafts {
  if (!(viewId in drafts)) return drafts;
  const out = { ...drafts };
  delete out[viewId];
  return out;
}

/** 深拷贝一份视图（与 cloneDatabaseView 同语义，名称为「xx（副本）」） */
export function cloneView<V extends ViewDefinition>(view: V, newId: string): V {
  return {
    ...view,
    id: newId,
    name: `${view.name}（副本）`,
    filters: view.filters.map((entry) =>
      "any" in entry ? { any: entry.any.map((f) => ({ ...f })) } : { ...entry },
    ),
    sorts: view.sorts.map((s) => ({ ...s })),
    hiddenPropertyIds: [...view.hiddenPropertyIds],
    propertyOrder: [...view.propertyOrder],
    widths: { ...view.widths },
    ...(view.aggregates ? { aggregates: { ...view.aggregates } } : {}),
  };
}

/** 深拷贝一份视图作为个人视图 */
export function toPersonalView(
  view: ViewDefinition,
  opts: { id: string; userId: string | null; name?: string },
): WorkspaceView {
  const copy: WorkspaceView = {
    ...cloneView(view, opts.id),
    name: opts.name ?? `${view.name}（我的）`,
    scope: "personal",
    ownerId: opts.userId,
  };
  delete (copy as { preset?: boolean }).preset;
  delete (copy as { sortOrder?: number }).sortOrder;
  return copy;
}
