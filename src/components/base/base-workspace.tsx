"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  Columns3,
  Copy,
  Filter,
  EyeOff,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { useAnimatedPresence } from "@/components/ui/use-animated-presence";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { cn } from "@/lib/utils";
import { checkSystemFieldLocks, makeId } from "@/lib/base/core/fields";
import { resolveViews } from "@/lib/base/core/view-prefs";
import { describeTakeoverOutcome, type TakeoverContext } from "@/lib/orca/task-takeover-shared";
import {
  VIEW_TYPE_LABEL,
  flatFilters,
  type AggregateFunction,
  type PropertyValue,
  type ViewFilterEntry,
} from "@/lib/docs/database/types";
import type {
  FieldDefinition,
  RowDTO,
  RowPosition,
  RowWriteDTO,
  ViewDefinition,
  ViewType,
} from "@/lib/base/core/types";
import { RowDrawer } from "@/components/docs/database/row-drawer";
import { BaseCellHostProvider, type BaseCellHost } from "./cells/cell-host";
import { FieldEditorDialog } from "./field-dialog";
import { SearchBox } from "@/components/ui/search-box";
import { FieldsPanel, FilterPanel, SortPanel } from "./toolbar-panels";
import { BoardView } from "./views/board-view";
import { CalendarView } from "./views/calendar-view";
import { GalleryView } from "./views/gallery-view";
import { GanttView } from "./views/gantt-view";
import { TableView } from "./views/table-view";
import { useTableData } from "./use-table-data";
import { useViewPrefs } from "./use-view-prefs";
import { ViewManager } from "./view-manager";
import { ViewTypeIcon } from "./view-type-icon";
import { activeFields, isCalendarField, isGroupableField } from "./lib/engine-bridge";
import { fieldFilterOperators } from "./lib/field-rules";
import { compareManualOrder, moveRowTo, reorderBlocker } from "./lib/row-ops";
import {
  TableClientError,
  type WorkspaceClient,
  type WorkspacePayload,
  type WorkspaceView,
} from "./lib/table-client";
import {
  canManageSharedViews,
  clearViewDraft,
  cloneView,
  effectiveView,
  isPresetView,
  isViewDirty,
  newViewScope,
  partitionViews,
  setViewDraft,
  toPersonalView,
  viewPersistMode,
  viewSaveTargets,
  viewScopeOf,
  viewTabActions,
  type ViewAccess,
  type ViewDrafts,
} from "./lib/view-state";

function viewTypeLabel(type: ViewType): string {
  return type === "gantt" ? "甘特" : VIEW_TYPE_LABEL[type];
}

function initialWorkspaceViewId(initialPayload: WorkspacePayload | undefined, initialViewId?: string | null): string {
  if (initialViewId) return initialViewId;
  const views = initialPayload?.views ?? [];
  if (initialPayload?.viewPrefs) {
    const resolved = resolveViews(views, initialPayload.viewPrefs);
    if (resolved.defaultViewId) return resolved.defaultViewId;
  }
  return views[0]?.id ?? "";
}

export interface WorkspaceApi {
  payload: WorkspacePayload;
  visibleRows: RowDTO[];
  allRows: RowDTO[];
  reload: () => Promise<void>;
  saveFields: (fields: FieldDefinition[], views?: ViewDefinition[]) => Promise<FieldDefinition[] | null>;
  /** 按 id 回读已加载的行（别处改动后单行刷新；已不可见 / 已删除的行从当前列表移除） */
  refreshRows: (rowIds: string[]) => Promise<void>;
  /** 打开「添加字段 / 扩展列」对话框（需要表管理权限） */
  openFieldDialog: () => void;
}

export interface BaseWorkspaceProps {
  client: WorkspaceClient;
  initialPayload?: WorkspacePayload;
  initialViewId?: string | null;
  compact?: boolean;
  /** 缺省用 payload.currentUserId */
  currentUserId?: string | null;
  onActiveViewChange?: (viewId: string) => void;
  /** 行的整页链接；缺省时隐藏「在新标签页整页打开」「复制记录链接」与抽屉里的文档链接 */
  rowHref?: (row: RowDTO) => string | null;
  /** 宿主接管行详情时返回 true，跳过内置抽屉 */
  onOpenRow?: (row: RowDTO) => boolean | void;
  /** 渲染在右侧工具栏「历史 / 数据」的位置（刷新按钮之前） */
  toolbarExtra?: (api: WorkspaceApi) => ReactNode;
  /** 渲染在内置对话框之后 */
  extraDialogs?: (api: WorkspaceApi) => ReactNode;
  subscribeReload?: (reload: () => void) => () => void;
  /**
   * 行级实时刷新：宿主订阅实时事件后回调 onChange(rowIds)；已加载的行单行回读，
   * 出现未加载的行（别人新建 / 新指派给我）时整表重新查询；onChange(null) 直接整表重新查询。
   */
  subscribeRowChanges?: (onChange: (rowIds: string[] | null) => void) => () => void;
  /** 关联字段搜索可选目标时附带的范围（如按行所属项目限定里程碑 / 父任务） */
  relationScope?: (field: FieldDefinition, row: RowDTO) => Record<string, string> | undefined;
  /** 关联胶囊的跳转地址（缺省云文档关联打开文档、Base 内置实体打开业务页） */
  relationHref?: BaseCellHost["relationHref"];
  /** 关联为空时的占位文字 */
  relationEmptyLabel?: BaseCellHost["relationEmptyLabel"];
  /** 消息来源胶囊的自定义渲染 */
  renderImSource?: BaseCellHost["renderImSource"];
  /** 双击行标题打开行详情（配合 onOpenRow） */
  openRowOnTitleDoubleClick?: boolean;
  /** 宿主限定的行范围（如项目页的状态筛选）：与视图自带的筛选同时生效，不进视图草稿和筛选面板；返回空数组即不限定 */
  rowFilters?: (view: ViewDefinition) => readonly ViewFilterEntry[];
  /** 宿主已知限定的范围内没有行时的说明，代替加载提示和空表格 */
  emptyState?: ReactNode;
  /** 新建的行默认带上的值；入口自己给出的值（如看板列）优先 */
  newRowProperties?: Record<string, PropertyValue | null>;
  /** 新建记录的入口：缺省工具栏和视图里都有；inline 只留视图里的（宿主另有「新建」）；none 都不出现（本人在宿主限定的范围里不能新建） */
  createEntry?: "all" | "inline" | "none";
  /**
   * 一行有变化后回调，本人操作和实时事件都算：before / after 缺省分别是新建 / 删除，都缺省是还没加载到的行。
   * 返回 false 表示改动后的行已不在宿主限定的范围内，从列表移除。
   */
  onRowChange?: (before: RowDTO | undefined, after: RowDTO | undefined, view: ViewDefinition) => boolean | void;
  loadingText?: string;
  missingText?: string;
  /** 工具栏搜索框的占位文案；给了就用统一的 SearchBox（云文档数据库不传，保持旧输入框） */
  searchPlaceholder?: string;
  /** 关键词由宿主的搜索栏给出（如项目页的顶部搜索栏）：工具栏不再放搜索框 */
  search?: string;
}

export function BaseWorkspace({
  client,
  initialPayload,
  initialViewId,
  compact = false,
  currentUserId,
  onActiveViewChange,
  rowHref,
  onOpenRow,
  toolbarExtra,
  extraDialogs,
  subscribeReload,
  subscribeRowChanges,
  relationScope,
  relationHref,
  relationEmptyLabel,
  renderImSource,
  openRowOnTitleDoubleClick,
  rowFilters,
  emptyState,
  newRowProperties,
  createEntry = "all",
  onRowChange,
  loadingText = "正在加载多维表格…",
  missingText = "多维表格不存在或无访问权限",
  searchPlaceholder,
  search,
}: BaseWorkspaceProps) {
  const [activeViewId, setActiveViewId] = useState<string>(() => initialWorkspaceViewId(initialPayload, initialViewId));
  const [drafts, setDrafts] = useState<ViewDrafts>({});
  const [openPopover, setOpenPopover] = useState<"filter" | "sort" | "fields" | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [drawerRowId, setDrawerRowId] = useState<string | null>(null);
  const [propDialog, setPropDialog] = useState<{ open: boolean; editing: FieldDefinition | null }>({
    open: false,
    editing: null,
  });
  /** 键盘、菜单和拖拽调整顺序后的读屏播报 */
  const [announcement, setAnnouncement] = useState("");
  const [renamingView, setRenamingView] = useState<{ id: string; name: string } | null>(null);
  const [dragViewId, setDragViewId] = useState<string | null>(null);
  const [viewDrop, setViewDrop] = useState<{ id: string; before: boolean } | null>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const [tabPill, setTabPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // 当前用户 id：prop 优先，其次异步加载到的 payload.currentUserId（渲染期收敛同步），最后 initialPayload
  const [loadedUserId, setLoadedUserId] = useState<string | null>(initialPayload?.currentUserId ?? null);
  const userId = currentUserId ?? loadedUserId;

  // 视图列表是 workspace 的权威状态；重载 / 结构保存带来的新引用才被采用，
  // 行补丁（client 模式）保留 views 引用，不会冲掉乐观更新
  const [payloadViews, setPayloadViews] = useState<WorkspaceView[]>(initialPayload?.views ?? []);

  const naturalViews = useMemo(() => {
    const { shared, personal } = partitionViews(payloadViews, userId);
    return [...shared, ...personal];
  }, [payloadViews, userId]);

  const viewPrefsCtl = useViewPrefs({
    client,
    views: naturalViews,
    initialPrefs: initialPayload?.viewPrefs,
    initialViewId,
  });
  const visibleViews = viewPrefsCtl.visibleViews;

  const baseActiveView = useMemo(() => {
    return (
      visibleViews.find((v) => v.id === activeViewId) ??
      visibleViews.find((v) => v.id === viewPrefsCtl.defaultViewId) ??
      visibleViews[0] ??
      null
    );
  }, [visibleViews, activeViewId, viewPrefsCtl.defaultViewId]);

  const activeView = useMemo(
    () => (baseActiveView ? effectiveView(baseActiveView, drafts) : null),
    [baseActiveView, drafts],
  );

  // 过冲弹簧视图分段胶囊位置测量（兼容折行与容器缩放）
  const activeTabId = baseActiveView?.id ?? "";
  const measureTabPill = useCallback(() => {
    const bar = tabBarRef.current;
    if (!bar || !activeTabId) {
      setTabPill(null);
      return;
    }
    const target = bar.querySelector<HTMLElement>(`[data-view-tab="${CSS.escape(activeTabId)}"]`);
    if (!target) {
      setTabPill(null);
      return;
    }
    const barRect = bar.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    setTabPill({
      left: targetRect.left - barRect.left,
      top: targetRect.top - barRect.top,
      width: targetRect.width,
      height: targetRect.height,
    });
  }, [activeTabId]);

  useLayoutEffect(() => {
    measureTabPill();
    const bar = tabBarRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureTabPill);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [measureTabPill, visibleViews]);

  const activeRowFilters = useMemo(() => (activeView ? rowFilters?.(activeView) : undefined), [activeView, rowFilters]);
  // 经 ref 取最新的回调和视图：换视图、换筛选时不能重建实时订阅，否则会丢掉正等着的重新查询
  const latestRowChange = useRef<(before?: RowDTO, after?: RowDTO) => boolean | void>(undefined);
  useEffect(() => {
    latestRowChange.current = (before, after) => (activeView ? onRowChange?.(before, after, activeView) : undefined);
  }, [activeView, onRowChange]);
  const notifyRowChange = useCallback((before?: RowDTO, after?: RowDTO) => latestRowChange.current?.(before, after), []);
  const data = useTableData({
    client,
    initialPayload,
    view: activeView,
    userId,
    rowFilters: activeRowFilters,
    onRowChange: notifyRowChange,
    search,
  });
  const payload = data.payload;

  // 视图与用户 id 在渲染期同步（收敛于相等）：异步加载到达的当帧就有视图，不闪「多维表格不存在」
  const [syncedViews, setSyncedViews] = useState<readonly unknown[] | undefined>(initialPayload?.views);
  if (payload && payload.views !== syncedViews) {
    setSyncedViews(payload.views);
    setPayloadViews(payload.views);
  }
  if (payload) viewPrefsCtl.adoptPayloadPrefs(payload.viewPrefs, payload.views);
  if (payload?.currentUserId && payload.currentUserId !== loadedUserId) {
    setLoadedUserId(payload.currentUserId);
  }

  // 异步 payload 的 views 与 prefs 在同一帧被采纳后，把当前解析出的视图锁成显式活动视图。
  // 之后排序 / 设默认 / 恢复隐藏都不会带着已打开的视图跳走；只有它被隐藏或删除时才按下面的失效逻辑回落。
  if (payload && baseActiveView && !activeViewId) {
    setActiveViewId(baseActiveView.id);
  }
  if (baseActiveView && activeViewId && activeViewId !== baseActiveView.id) {
    setActiveViewId(baseActiveView.id);
  }

  const table = payload?.table ?? null;
  const canWrite = table?.canWrite ?? false;
  const canManage = table?.canManage ?? false;
  const access: ViewAccess = useMemo(
    () => ({
      mode: client.mode,
      personalViews: client.features.personalViews,
      canWrite,
      canManage,
      userId,
    }),
    [client.mode, client.features.personalViews, canWrite, canManage, userId],
  );
  const manageShared = canManageSharedViews(access);
  const canTweakView = canWrite || client.features.personalViews;

  const reload = data.reload;

  useEffect(() => {
    if (!subscribeReload) return;
    return subscribeReload(() => void reload());
  }, [subscribeReload, reload]);

  // ── 行级刷新：已加载的行单行回读，回读不到（已删除 / 已不可见）的从列表移除 ──
  const { applyUpdatedRow, applyRemovedRows, isLoaded } = data;

  const refreshRows = useCallback(
    async (rowIds: string[]) => {
      const ids = [...new Set(rowIds)];
      if (!ids.length) return;
      try {
        const rows = await client.getRows(ids);
        for (const row of rows) applyUpdatedRow(row);
        const got = new Set(rows.map((r) => r.id));
        const gone = ids.filter((id) => !got.has(id));
        if (gone.length) applyRemovedRows(gone);
      } catch {
        // 单行刷新失败忽略，下次操作或手动刷新时再同步
      }
    },
    [client, applyUpdatedRow, applyRemovedRows],
  );

  useEffect(() => {
    if (!subscribeRowChanges) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wholeTable = false;
    let missing: string[] = [];
    const reloadSoon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        // 本人新建的行，事件比接口返回先到；到点时已经在列表里就不用重查，免得翻过页的列表退回第一页
        if (wholeTable || !missing.every(isLoaded)) void reload();
        wholeTable = false;
        missing = [];
      }, 400);
    };
    const off = subscribeRowChanges((rowIds) => {
      if (!rowIds) {
        wholeTable = true;
        return reloadSoon();
      }
      const known = rowIds.filter(isLoaded);
      if (known.length < rowIds.length) {
        missing.push(...rowIds.filter((id) => !isLoaded(id)));
        reloadSoon();
        notifyRowChange();
      }
      if (known.length) void refreshRows(known);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [subscribeRowChanges, reload, refreshRows, isLoaded, notifyRowChange]);

  // 单元格宿主能力：Base 关联目标按需搜索（server 模式 relatedTables 为空）、关联跳转、消息来源渲染
  const cellHost = useMemo<BaseCellHost>(
    () => ({
      searchRelationTargets: client.searchRelationTargets
        ? (field, row, q) => client.searchRelationTargets!(field.id, q, relationScope?.(field, row))
        : undefined,
      relationHref,
      relationEmptyLabel,
      renderImSource,
      openRowOnTitleDoubleClick,
    }),
    [client, relationScope, relationHref, relationEmptyLabel, renderImSource, openRowOnTitleDoubleClick],
  );

  // ── 结构错误的统一处理：409 冲突提示并刷新 ──
  const handleSchemaError = useCallback(
    async (e: unknown) => {
      if (e instanceof TableClientError) {
        if (e.status === 409) {
          toast.error(e.message || "结构冲突，已自动刷新");
          await reload();
        } else {
          toast.error(e.message || "保存结构失败");
        }
      } else {
        toast.error(e instanceof Error ? e.message : "保存结构失败");
      }
      throw e;
    },
    [reload],
  );

  const saveFields = useCallback(
    async (fields: FieldDefinition[], views?: ViewDefinition[]) => {
      // 系统字段保护锁（core 的 checkSystemFieldLocks，与服务端校验同一套规则）：提交前先拦下，免得白跑一次请求
      const lockError = table ? checkSystemFieldLocks(table.fields, fields) : null;
      if (lockError) {
        toast.error(lockError);
        return null;
      }
      try {
        return await data.saveFields(fields, views);
      } catch (e) {
        await handleSchemaError(e);
        return null;
      }
    },
    [data, handleSchemaError, table],
  );

  // ── 视图更新：auto 直接落库；draft 只写会话草稿 ──
  const updateActiveView = useCallback(
    (updater: (v: ViewDefinition) => ViewDefinition) => {
      if (!baseActiveView || !activeView) return;
      const next = updater(activeView);
      const mode = viewPersistMode(baseActiveView, access);
      if (mode === "auto") {
        setPayloadViews((prev) => prev.map((v) => (v.id === next.id ? (next as WorkspaceView) : v)));
        void client.saveView(next).catch((e) => {
          void handleSchemaError(e).catch(() => {});
        });
      } else {
        setDrafts((prev) => setViewDraft(prev, baseActiveView, next));
      }
    },
    [baseActiveView, activeView, access, client, handleSchemaError],
  );

  const upsertViewLocal = useCallback((view: WorkspaceView, afterViewId?: string) => {
    setPayloadViews((prev) => {
      const idx = prev.findIndex((v) => v.id === view.id);
      if (idx >= 0) return prev.map((v) => (v.id === view.id ? view : v));
      const next = [...prev];
      const afterIdx = afterViewId ? next.findIndex((v) => v.id === afterViewId) : -1;
      next.splice(afterIdx >= 0 ? afterIdx + 1 : next.length, 0, view);
      return next;
    });
  }, []);

  const handleSelectView = (vid: string) => {
    setActiveViewId(vid);
    onActiveViewChange?.(vid);
  };

  const handleCreateView = async (type: ViewType) => {
    const scope = newViewScope(access);
    if (!table || !scope) return;
    const activeProps = activeFields(table.fields);
    const groupProp = activeProps.find((p) => isGroupableField(p));
    const dateProp = activeProps.find((p) => isCalendarField(p));
    const newView: WorkspaceView = {
      id: makeId("view"),
      name: `${viewTypeLabel(type)}视图`,
      type,
      scope,
      ownerId: scope === "personal" ? userId : undefined,
      ...(type === "board" && groupProp ? { groupPropertyId: groupProp.id } : {}),
      ...((type === "calendar" || type === "gantt") && dateProp ? { datePropertyId: dateProp.id } : {}),
      filters: [],
      sorts: [],
      hiddenPropertyIds: [],
      propertyOrder: activeProps.filter((p) => p.type !== "title").map((p) => p.id),
      widths: {},
    };
    try {
      // 服务端模式由服务端分配视图 id：本地列表与选中都以返回的视图为准
      const saved = { ...newView, ...(await client.saveView(newView, scope)) };
      upsertViewLocal(saved);
      handleSelectView(saved.id);
    } catch (e) {
      void handleSchemaError(e).catch(() => {});
    }
  };

  const handleRenameView = (v: ViewDefinition) => {
    setRenamingView({ id: v.id, name: v.name });
  };

  const submitRenameView = async () => {
    if (!renamingView) return;
    const next = renamingView.name.trim();
    const target = payloadViews.find((v) => v.id === renamingView.id);
    setRenamingView(null);
    if (!target || !next || next === target.name) return;
    const renamed = { ...target, name: next };
    try {
      const saved = await client.saveView(renamed, viewScopeOf(target));
      upsertViewLocal({ ...renamed, ...saved });
      toast.success("视图已重命名");
    } catch (e) {
      void handleSchemaError(e).catch(() => {});
    }
  };

  const handleDuplicateView = async (v: WorkspaceView) => {
    const actions = viewTabActions(v, access, partitionViews(payloadViews, userId).shared.length);
    if (!actions.duplicate) return;
    try {
      if (manageShared) {
        const copy: WorkspaceView = {
          ...cloneView(v, makeId("view")),
          scope: "shared",
        };
        delete copy.ownerId;
        delete copy.preset;
        const saved = { ...copy, ...(await client.saveView(copy, "shared", { afterViewId: v.id })) };
        upsertViewLocal(saved, v.id);
        handleSelectView(saved.id);
        toast.success(`已复制视图「${copy.name}」`);
      } else {
        // 非管理员：复制为自己的个人视图
        const copy = toPersonalView(v, { id: makeId("view"), userId, name: `${v.name}（副本）` });
        const saved = { ...copy, ...(await client.saveView(copy, "personal")) };
        upsertViewLocal(saved);
        handleSelectView(saved.id);
        toast.success(`已复制视图「${copy.name}」`);
      }
    } catch (e) {
      void handleSchemaError(e).catch(() => {});
    }
  };

  const handleDeleteView = async (viewId: string) => {
    const target = payloadViews.find((v) => v.id === viewId);
    if (!target) return;
    try {
      await client.removeView(viewId);
      setPayloadViews((prev) => prev.filter((v) => v.id !== viewId));
      setDrafts((prev) => clearViewDraft(prev, viewId));
      if (activeViewId === viewId) {
        const rest = visibleViews.filter((v) => v.id !== viewId);
        if (rest[0]) handleSelectView(rest[0].id);
      }
    } catch (e) {
      void handleSchemaError(e).catch(() => {});
    }
  };

  const handleFilterByProperty = (prop: FieldDefinition) => {
    if (!activeView) return;
    const ops = fieldFilterOperators(prop);
    const existing = flatFilters(activeView.filters);
    updateActiveView((v) => ({
      ...v,
      filters: [...existing, { propertyId: prop.id, operator: ops[0], value: "" }],
    }));
    setOpenPopover("filter");
  };

  // ── 行操作 ──
  // 任务行新增 Orca Bot 负责人 / 协作人：逐个提示接手或未接手的原因（与任务抽屉同一套文案）
  const toastTakeover = (outcomes: RowWriteDTO["orcaTakeover"], context: TakeoverContext) => {
    for (const o of outcomes ?? []) {
      const { tone, message } = describeTakeoverOutcome([o], { context });
      toast[tone](message);
    }
  };
  const handleCreateRow = async (
    initialProps?: Record<string, PropertyValue | null>,
    afterRowId?: string,
  ) => {
    if (!table || !canWrite) return;
    try {
      const { orcaTakeover, ...created } = await client.createRow({ title: "", properties: { ...newRowProperties, ...initialProps } });
      toastTakeover(orcaTakeover, "create");
      if (
        afterRowId &&
        activeView &&
        activeView.sorts.length === 0 &&
        client.mode === "client" &&
        client.reorderRows
      ) {
        const ids = data.insertRowAfter(created, afterRowId);
        if (ids) {
          await client.reorderRows(ids);
          return;
        }
      }
      data.applyCreatedRow(created);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "新建记录失败");
    }
  };

  const createRow = canWrite && createEntry !== "none" ? (...args: Parameters<typeof handleCreateRow>) => void handleCreateRow(...args) : undefined;

  const handleUpdateRow = async (
    rowId: string,
    patch: { title?: string; properties?: Record<string, PropertyValue | null>; relations?: Record<string, string[]> },
    opts?: { optimistic?: boolean },
  ) => {
    if (!table || !canWrite) return;
    try {
      const { orcaTakeover } = await data.writeRow(rowId, patch, opts);
      toastTakeover(orcaTakeover, "update");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "更新记录失败");
    }
  };

  const handleUpdateRelation = async (
    rowId: string,
    propertyId: string,
    add: string[],
    remove: string[],
  ) => {
    if (!table || !canWrite) return;
    try {
      if (client.updateRelation) {
        await client.updateRelation(rowId, propertyId, add, remove);
        // 有汇总 / 自关联时反向单元格也要更新：client 模式整表重取，server 模式单行刷新
        if (client.mode === "client") await reload();
        else await data.rowChanged(rowId);
      } else {
        const row = data.allRows.find((r) => r.id === rowId);
        if (!row) return;
        const current = row.relations?.[propertyId]?.items.map((item) => item.id) ?? [];
        const nextIds = [...current.filter((id) => !remove.includes(id))];
        for (const id of add) if (!nextIds.includes(id)) nextIds.push(id);
        const { orcaTakeover } = await data.writeRow(rowId, { relations: { [propertyId]: nextIds } });
        toastTakeover(orcaTakeover, "update");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "更新关联失败");
    }
  };

  const handleDeleteRows = async (rowIds: string[]) => {
    if (!table || !canWrite || rowIds.length === 0) return;
    try {
      const removed = await client.removeRows(rowIds);
      data.applyRemovedRows(removed.length ? removed : rowIds);
      setSelectedIds(new Set());
      const n = removed.length || rowIds.length;
      toast.success(client.features.trashRows ? `已将 ${n} 条记录移入回收站` : `已删除 ${n} 条记录`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "删除失败");
    }
  };

  const handleDuplicateRows = async (rowIds: string[]) => {
    if (!table || !canWrite || rowIds.length === 0 || !client.duplicateRows) return;
    try {
      const createdIds = await client.duplicateRows(rowIds);
      setSelectedIds(new Set());
      toast.success(`已复制 ${createdIds.length || rowIds.length} 条记录`);
      if (client.mode === "client") {
        await reload();
      } else {
        const rows = await client.getRows(createdIds);
        for (const row of rows) data.applyCreatedRow(row);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "复制失败");
    }
  };

  const canReorder = canWrite && !!(client.moveRow || client.reorderRows);
  const sortedBy = (activeView?.sorts ?? []).flatMap((s) => table?.fields.find((f) => f.id === s.propertyId && !f.deletedAt)?.name ?? []);
  const reorderHint = canReorder && activeView?.sorts.length ? `当前按「${sortedBy.join("、") || "已删除的字段"}」排序，清除排序后可手动调整` : null;
  const clearSorts = () => updateActiveView((v) => ({ ...v, sorts: [] }));

  /** 排到另一行前 / 后；properties 是看板跨列时同时改的分组字段，不能排序时仍照常改 */
  const handleMoveRow = async (rowId: string, position: RowPosition, properties?: Record<string, PropertyValue | null>) => {
    const row = data.allRows.find((r) => r.id === rowId);
    const anchor = data.allRows.find((r) => r.id === position.anchorId);
    if (!row || !anchor || !canReorder) return;
    const blocked = reorderHint ?? reorderBlocker(row, anchor);
    if (blocked) {
      if (properties) await handleUpdateRow(rowId, { properties });
      else toast.info(blocked);
      return;
    }
    const place = moveRowTo(data.visibleRows, rowId, position).findIndex((r) => r.id === rowId) + 1;
    try {
      if (client.moveRow) {
        const { orcaTakeover } = await data.moveRow(rowId, position, properties && { properties });
        toastTakeover(orcaTakeover, "update");
      } else if (client.reorderRows) {
        if (properties) await handleUpdateRow(rowId, { properties });
        // 从全部行算完整顺序：只提交筛选后的行，其余行会被排到最后
        const ids = moveRowTo([...data.allRows].sort(compareManualOrder), rowId, position).map((r) => r.id);
        data.applyReorderedRows(ids);
        await client.reorderRows(ids);
      }
      setAnnouncement(`已将「${row.title || "无标题"}」移到第 ${place} 位`);
    } catch (e) {
      const message = e instanceof Error ? e.message : "调整顺序失败";
      toast.error(message);
      setAnnouncement(`调整顺序失败：${message}`);
      // 整表重排的数据源没有单行回滚；409 是落点的行已被别人删除或移走，手上的列表是旧的
      if (!client.moveRow || (e instanceof TableClientError && e.status === 409)) await reload();
    }
  };
  const onMoveRow = canReorder ? (...args: Parameters<typeof handleMoveRow>) => void handleMoveRow(...args) : undefined;
  const handleChangeDates = (rowId: string, properties: Record<string, PropertyValue | null>) => void handleUpdateRow(rowId, { properties }, { optimistic: true });

  // ── 字段操作 ──
  const handleSaveProperty = async (prop: FieldDefinition, isNew: boolean) => {
    if (!table) return;
    const nextFields = isNew
      ? [...table.fields, prop]
      : table.fields.map((p) => (p.id === prop.id ? prop : p));
    const nextViews = isNew
      ? payloadViews.map((v) => ({ ...v, propertyOrder: [...v.propertyOrder, prop.id] }))
      : undefined;
    const saved = await saveFields(nextFields, nextViews);
    if (!saved) throw new Error("保存结构失败");
    if (nextViews) {
      setPayloadViews((prev) =>
        prev.map((v) =>
          v.propertyOrder.includes(prop.id) ? v : { ...v, propertyOrder: [...v.propertyOrder, prop.id] },
        ),
      );
    }
    toast.success(isNew ? `已添加字段「${prop.name}」` : `已更新字段「${prop.name}」`);
  };

  const handleCreateRelation = async (targetDatabaseId: string, name: string, pairedName: string) => {
    if (!client.createRelation) throw new Error("当前表格不支持关联字段");
    await client.createRelation(targetDatabaseId, name, pairedName);
    toast.success(`已建立双向关联「${name}」`);
    await reload();
  };

  const handleSoftDeleteProperty = async (propId: string) => {
    if (!table || !canManage) return;
    const now = new Date().toISOString();
    const nextFields = table.fields.map((p) => (p.id === propId ? { ...p, deletedAt: now } : p));
    const saved = await saveFields(nextFields);
    if (saved) toast.success("字段已移入已删除列表（可在「字段」面板恢复）");
  };

  const handleRestoreProperty = async (propId: string) => {
    if (!table || !canManage) return;
    const nextFields = table.fields.map((p) => (p.id === propId ? { ...p, deletedAt: null } : p));
    const saved = await saveFields(nextFields);
    if (saved) toast.success("已恢复字段");
  };

  const handleOpenRow = (rowId: string) => {
    if (onOpenRow) {
      const row = data.allRows.find((r) => r.id === rowId) ?? data.visibleRows.find((r) => r.id === rowId);
      if (row && onOpenRow(row) === true) return;
    }
    setDrawerRowId(rowId);
  };

  if (data.loading) {
    if (emptyState) return emptyState;
    return (
      <div className="rounded-lg border border-line bg-sidebar/30 p-8 text-center text-xs text-ink-3">
        {loadingText}
      </div>
    );
  }
  if (data.loadError || !payload || !table || !activeView || !baseActiveView) {
    return (
      <div className="rounded-lg border border-line bg-sidebar/30 p-6 text-center text-xs text-ink-3">
        {data.loadError ?? missingText}
      </div>
    );
  }

  const filterCount = flatFilters(activeView.filters).length;
  const sortCount = activeView.sorts.length;
  const groupableProps = table.fields.filter((p) => isGroupableField(p));
  const calendarProps = table.fields.filter((p) => isCalendarField(p));
  const dirty = isViewDirty(baseActiveView, drafts);
  const saveTargets = viewSaveTargets(baseActiveView, access);
  const sharedCount = partitionViews(payloadViews, userId).shared.length;
  const drawerRow = drawerRowId ? (data.allRows.find((r) => r.id === drawerRowId) ?? null) : null;
  const hasMore = client.mode === "server" && data.nextCursor != null;
  const showEmptyState = !!emptyState && !!activeRowFilters?.length && (data.querying || data.visibleRows.length === 0);
  const bodyType = showEmptyState ? null : activeView.type;

  const workspaceApi: WorkspaceApi = {
    payload: { ...payload, views: payloadViews },
    visibleRows: data.visibleRows,
    allRows: data.allRows,
    reload,
    saveFields: async (fields, views) => saveFields(fields, views),
    refreshRows,
    openFieldDialog: () => {
      if (canManage) setPropDialog({ open: true, editing: null });
    },
  };

  const viewBodyProps = {
    properties: table.fields,
    view: activeView,
    rows: data.visibleRows,
    members: payload.members,
    relatedDatabases: payload.relatedTables,
    canWrite,
    rowHref,
  };

  const body = (
    <div className="space-y-2.5">
      {/* View Tabs + Primary Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line pb-2.5">
        <div
          ref={tabBarRef}
          className="relative flex flex-wrap items-center gap-0.5 rounded-[9px] border border-line bg-sunken/85 p-0.5"
        >
          {tabPill && (
            <span
              aria-hidden
              className="oa-spring-indicator pointer-events-none absolute left-0 top-0 rounded-[7px] border border-line bg-canvas shadow-[var(--keycap-rim),var(--keycap-shadow)] transition-[transform,width,height] duration-medium ease-expressive motion-reduce:transition-none"
              style={{
                width: tabPill.width,
                height: tabPill.height,
                transform: `translate3d(${tabPill.left}px, ${tabPill.top}px, 0)`,
              }}
            />
          )}
          {visibleViews.map((v, idx) => {
            const active = v.id === baseActiveView.id;
            const personal = viewScopeOf(v) === "personal";
            const prevPersonal = idx > 0 && viewScopeOf(visibleViews[idx - 1]) === "personal";
            const firstPersonal = personal && (idx === 0 || !prevPersonal) && viewPrefsCtl.prefs.order.length === 0;
            const actions = viewTabActions(v, access, sharedCount);
            const preset = isPresetView(v);
            const tabMenuItems: ActionMenuItem[] = [
              { key: "rename-view", label: "重命名视图", icon: <Pencil />, hidden: !actions.rename, onSelect: () => handleRenameView(v) },
              {
                key: "duplicate-view",
                label: manageShared ? "复制视图" : "复制为我的个人视图",
                icon: <Copy />,
                hidden: !actions.duplicate,
                onSelect: () => void handleDuplicateView(v),
              },
              {
                key: "default-view",
                label: "设为默认视图",
                icon: <Star />,
                hidden: !viewPrefsCtl.supported,
                disabled: viewPrefsCtl.defaultViewId === v.id,
                onSelect: () => viewPrefsCtl.setDefault(v.id),
              },
              {
                key: "move-view-back",
                label: "前移",
                icon: <ArrowLeft />,
                hidden: !viewPrefsCtl.supported,
                disabled: idx === 0,
                onSelect: () => viewPrefsCtl.moveBy(v.id, -1),
              },
              {
                key: "move-view-forward",
                label: "后移",
                icon: <ArrowRight />,
                hidden: !viewPrefsCtl.supported,
                disabled: idx === visibleViews.length - 1,
                onSelect: () => viewPrefsCtl.moveBy(v.id, 1),
              },
              {
                key: "hide-preset-view",
                label: "隐藏此预置视图",
                icon: <EyeOff />,
                hidden: !viewPrefsCtl.supported || !preset,
                onSelect: () => viewPrefsCtl.hide(v.id, v.name),
              },
              { kind: "separator", key: "sep-del" },
              {
                key: "delete-view",
                label: "删除视图",
                icon: <Trash2 />,
                danger: true,
                hidden: !actions.remove,
                onSelect: () => void handleDeleteView(v.id),
              },
            ];
            const dropBefore = viewDrop?.id === v.id ? viewDrop.before : true;
            return (
              <div
                key={v.id}
                draggable={viewPrefsCtl.supported}
                onDragStart={(ev) => {
                  if (!viewPrefsCtl.supported) return;
                  ev.dataTransfer.setData("text/plain", v.id);
                  ev.dataTransfer.effectAllowed = "move";
                  setDragViewId(v.id);
                }}
                onDragEnter={(ev) => {
                  if (!viewPrefsCtl.supported || !dragViewId) return;
                  // dragover 在浏览器里按几百毫秒的间隔节流；enter 就声明可放置，快速拖放才不会丢
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = "move";
                }}
                onDragOver={(ev) => {
                  if (!viewPrefsCtl.supported || !dragViewId) return;
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = "move";
                  const rect = ev.currentTarget.getBoundingClientRect();
                  const before = ev.clientX < rect.left + rect.width / 2;
                  if (viewDrop?.id !== v.id || viewDrop.before !== before) setViewDrop({ id: v.id, before });
                }}
                onDrop={(ev) => {
                  if (!viewPrefsCtl.supported || !dragViewId) return;
                  ev.preventDefault();
                  if (dragViewId !== v.id) viewPrefsCtl.move(dragViewId, v.id, dropBefore ? "before" : "after");
                  setDragViewId(null);
                  setViewDrop(null);
                }}
                onDragEnd={() => {
                  setDragViewId(null);
                  setViewDrop(null);
                }}
                className={cn("group/tab relative z-10 flex items-center", dragViewId === v.id && "opacity-45")}
              >
                {viewDrop?.id === v.id && dragViewId && dragViewId !== v.id && (
                  <span
                    aria-hidden
                    data-view-drop-indicator=""
                    className={cn(
                      "absolute bottom-1 top-1 z-20 w-0.5 rounded-full bg-accent",
                      viewDrop.before ? "-left-px" : "-right-px",
                    )}
                  />
                )}
                {firstPersonal && <div className="mx-1 h-4 w-px bg-line-strong" aria-hidden />}
                <ContextMenuArea
                  asChild
                  options={{
                    disabled: !actions.rename && !actions.duplicate && !actions.remove && !viewPrefsCtl.supported,
                    contentClassName: "w-44",
                  }}
                  getItems={() => tabMenuItems}
                >
                  <button
                    type="button"
                    data-view-tab={v.id}
                    data-view-scope={personal ? "personal" : undefined}
                    title={personal ? "个人视图（仅自己可见）" : preset ? "预置视图" : undefined}
                    onClick={() => handleSelectView(v.id)}
                    onDoubleClick={() => actions.rename && handleRenameView(v)}
                    className={cn(
                      "inline-flex h-[30px] items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] font-medium transition-colors duration-instant",
                      active ? "text-ink" : "text-ink-3 hover:text-ink",
                    )}
                  >
                    <ViewTypeIcon type={v.type} className="size-3.5" />
                    {personal && (
                      <UserRound className="size-3 text-ink-3" aria-label="个人视图（仅自己可见）" />
                    )}
                    {preset && <Lock className="size-3 text-ink-4" aria-label="预置视图" />}
                    <span>{v.name}</span>
                  </button>
                </ContextMenuArea>
                {actions.remove && active && (
                  <button
                    type="button"
                    onClick={() => void handleDeleteView(v.id)}
                    className="ml-0.5 flex size-5 items-center justify-center rounded text-ink-3 hover:bg-hover hover:text-danger"
                    title="删除此视图"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
          {newViewScope(access) !== null && (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  className="relative z-10 inline-flex h-[30px] items-center gap-1 rounded-[7px] px-2 text-[12.5px] font-medium text-ink-3 transition-colors duration-instant hover:text-ink"
                  title="新建视图"
                >
                  <Plus className="size-3.5" />
                  视图
                </button>
              </MenuTrigger>
              <MenuContent className="w-36">
                {client.features.viewTypes.map((vt) => (
                  <MenuItem key={vt} icon={<ViewTypeIcon type={vt} />} onSelect={() => void handleCreateView(vt)}>
                    {viewTypeLabel(vt)}视图
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          )}
          <ViewManager controller={viewPrefsCtl} />
        </div>

        {/* Right Toolbar */}
        <div className={cn("flex flex-wrap items-center gap-1.5", searchPlaceholder && "max-md:w-full")}>
          {/* Board group selector */}
          {activeView.type === "board" && groupableProps.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-ink-3">
              <span>分组：</span>
              <select
                disabled={!canTweakView}
                value={activeView.groupPropertyId ?? groupableProps[0].id}
                onChange={(e) => updateActiveView((v) => ({ ...v, groupPropertyId: e.target.value }))}
                className="h-7 rounded border border-line bg-canvas px-1.5 text-xs text-ink"
              >
                {groupableProps.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Calendar date field selector */}
          {activeView.type === "calendar" && calendarProps.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-ink-3">
              <span>日期：</span>
              <select
                disabled={!canTweakView}
                value={activeView.datePropertyId ?? calendarProps[0].id}
                onChange={(e) => updateActiveView((v) => ({ ...v, datePropertyId: e.target.value }))}
                className="h-7 rounded border border-line bg-canvas px-1.5 text-xs text-ink"
              >
                {calendarProps.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Gantt start / end field selectors */}
          {activeView.type === "gantt" && calendarProps.length > 0 && (
            <>
              <label className="flex items-center gap-1 text-xs text-ink-3">
                <span>开始：</span>
                <select
                  disabled={!canTweakView}
                  value={activeView.datePropertyId ?? calendarProps[0].id}
                  onChange={(e) => updateActiveView((v) => ({ ...v, datePropertyId: e.target.value }))}
                  className="h-7 rounded border border-line bg-canvas px-1.5 text-xs text-ink"
                >
                  {calendarProps.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1 text-xs text-ink-3">
                <span>结束：</span>
                <select
                  disabled={!canTweakView}
                  value={activeView.endDatePropertyId ?? ""}
                  onChange={(e) =>
                    updateActiveView((v) => ({ ...v, endDatePropertyId: e.target.value || undefined }))
                  }
                  className="h-7 rounded border border-line bg-canvas px-1.5 text-xs text-ink"
                >
                  <option value="">无</option>
                  {calendarProps.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          {/* Search box */}
          {search !== undefined ? null : searchPlaceholder ? (
            <SearchBox
              value={data.search}
              onChange={data.setSearch}
              placeholder={searchPlaceholder}
              className="h-[30px] w-60 max-md:h-9 max-md:w-full max-md:order-first"
            />
          ) : (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-4" />
              <input
                value={data.search}
                onChange={(e) => data.setSearch(e.target.value)}
                placeholder="搜索记录..."
                className="h-[30px] w-36 rounded-[7px] border border-line-strong bg-canvas pl-8 pr-2.5 text-[12.5px] text-ink placeholder:text-ink-4 outline-none transition-[width,border-color,box-shadow] duration-fast focus:w-48 focus:border-ink focus:ring-[3px] focus:ring-ink/8"
              />
            </div>
          )}

          {/* Filter popover */}
          <ToolbarPopover
            open={openPopover === "filter"}
            onToggle={() => setOpenPopover((p) => (p === "filter" ? null : "filter"))}
            active={filterCount > 0}
            icon={<Filter className="size-3.5" />}
            label={filterCount > 0 ? `筛选 (${filterCount})` : "筛选"}
          >
            <FilterPanel
              properties={table.fields}
              view={activeView}
              members={payload.members}
              offerMeToken={client.mode === "server" || userId != null}
              onChange={(filters) => updateActiveView((v) => ({ ...v, filters }))}
            />
          </ToolbarPopover>

          {/* Sort popover */}
          <ToolbarPopover
            open={openPopover === "sort"}
            onToggle={() => setOpenPopover((p) => (p === "sort" ? null : "sort"))}
            active={sortCount > 0}
            icon={<ArrowUpDown className="size-3.5" />}
            label={sortCount > 0 ? `排序 (${sortCount})` : "排序"}
          >
            <SortPanel
              properties={table.fields}
              view={activeView}
              onChange={(sorts) => updateActiveView((v) => ({ ...v, sorts }))}
            />
          </ToolbarPopover>

          {/* Fields popover */}
          <ToolbarPopover
            open={openPopover === "fields"}
            onToggle={() => setOpenPopover((p) => (p === "fields" ? null : "fields"))}
            active={activeView.hiddenPropertyIds.length > 0}
            icon={<Columns3 className="size-3.5" />}
            label="字段"
          >
            <FieldsPanel
              properties={table.fields}
              view={activeView}
              canWrite={canTweakView}
              canManage={canManage}
              onToggleHidden={(propId) =>
                updateActiveView((v) => ({
                  ...v,
                  hiddenPropertyIds: v.hiddenPropertyIds.includes(propId)
                    ? v.hiddenPropertyIds.filter((id) => id !== propId)
                    : [...v.hiddenPropertyIds, propId],
                }))
              }
              onMoveOrder={(propId, dir) => {
                const activeNonTitle = activeFields(table.fields)
                  .filter((p) => p.type !== "title")
                  .map((p) => p.id);
                const curOrder = [
                  ...activeView.propertyOrder.filter((id) => activeNonTitle.includes(id)),
                  ...activeNonTitle.filter((id) => !activeView.propertyOrder.includes(id)),
                ];
                const idx = curOrder.indexOf(propId);
                const swapIdx = idx + dir;
                if (idx < 0 || swapIdx < 0 || swapIdx >= curOrder.length) return;
                [curOrder[idx], curOrder[swapIdx]] = [curOrder[swapIdx], curOrder[idx]];
                updateActiveView((v) => ({ ...v, propertyOrder: curOrder }));
              }}
              onRestoreProperty={(propId) => void handleRestoreProperty(propId)}
              onAddProperty={() => {
                setOpenPopover(null);
                setPropDialog({ open: true, editing: null });
              }}
            />
          </ToolbarPopover>

          {toolbarExtra?.(workspaceApi)}

          <button
            type="button"
            onClick={() => void reload()}
            className="oa-btn-keycap flex size-[30px] items-center justify-center rounded-[7px] text-ink-3 hover:text-ink"
            title="刷新数据"
          >
            <RefreshCw className="size-3.5" />
          </button>

          {createRow && createEntry === "all" && (
            <Button size="sm" variant="primary" className="h-[30px] md:h-[30px] text-[12.5px] md:text-[12.5px]" onClick={() => createRow()}>
              <Plus className="size-3.5" />
              新建
            </Button>
          )}
        </div>
      </div>

      {/* 未保存的视图调整（草稿）提示条 */}
      {dirty && (saveTargets.personal || saveTargets.shared) && (
        <div
          data-view-draft-bar
          className="flex flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent-soft/50 px-3 py-1.5 text-xs text-ink-2"
        >
          <span>视图有未保存的调整（仅本次会话生效）</span>
          <button
            type="button"
            className="font-medium text-ink-2 hover:text-ink hover:underline"
            onClick={() => setDrafts((prev) => clearViewDraft(prev, baseActiveView.id))}
          >
            重置
          </button>
          {saveTargets.personal && (
            <button
              type="button"
              className="font-medium text-accent hover:underline"
              onClick={() => {
                void (async () => {
                  const personal = toPersonalView(activeView, { id: makeId("view"), userId });
                  try {
                    const saved = { ...personal, ...(await client.saveView(personal, "personal")) };
                    upsertViewLocal(saved);
                    setDrafts((prev) => clearViewDraft(prev, baseActiveView.id));
                    handleSelectView(saved.id);
                    toast.success("已另存为个人视图");
                  } catch (e) {
                    void handleSchemaError(e).catch(() => {});
                  }
                })();
              }}
            >
              另存为我的个人视图
            </button>
          )}
          {saveTargets.shared && (
            <button
              type="button"
              className="font-medium text-accent hover:underline"
              onClick={() => {
                void (async () => {
                  try {
                    const saved = await client.saveView(activeView, "shared");
                    upsertViewLocal({ ...(baseActiveView as WorkspaceView), ...activeView, ...saved });
                    setDrafts((prev) => clearViewDraft(prev, baseActiveView.id));
                  } catch (e) {
                    void handleSchemaError(e).catch(() => {});
                  }
                })();
              }}
            >
              保存到共享视图
            </button>
          )}
        </div>
      )}

      {(bodyType === "table" || bodyType === "board") && reorderHint && (
        <div data-reorder-hint className="flex items-center gap-2 px-1 text-xs text-ink-3 max-md:hidden">
          <span>{reorderHint}</span>
          <button type="button" onClick={clearSorts} className="font-medium text-ink-2 hover:text-ink hover:underline">
            清除排序
          </button>
        </div>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>

      {/* Bulk Selection Dock：底部过冲弹簧升起的黑曜石镜面内高光悬浮批量操作舱 */}
      {canWrite && selectedIds.size > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-3 max-md:bottom-[calc(var(--tabbar-h)+12px)]">
          <div
            role="region"
            aria-label="批量操作"
            data-bulk-dock
            className="oa-dock pointer-events-auto flex max-w-full items-center gap-2 overflow-x-auto rounded-[12px] px-3 py-2 text-[13px] [scrollbar-width:none] sm:gap-2.5 sm:px-3.5"
          >
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-ink">
              <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-ink/15 px-1.5 font-mono text-[11.5px] font-semibold tabular-nums text-ink">
                {selectedIds.size}
              </span>
              <span className="whitespace-nowrap">项已选</span>
            </span>
            <span className="h-4 w-px shrink-0 bg-ink/15" aria-hidden />
            <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
              {client.duplicateRows && (
                <button
                  type="button"
                  onClick={() => void handleDuplicateRows([...selectedIds])}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] bg-ink/10 px-2 text-[12px] font-medium text-ink transition-colors duration-instant hover:bg-ink/18 active:scale-[0.96] sm:px-2.5 sm:text-[12.5px]"
                >
                  <Copy className="size-3.5 shrink-0" />
                  复制所选
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleDeleteRows([...selectedIds])}
                className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] bg-dot-red/22 px-2 text-[12px] font-medium text-danger transition-colors duration-instant hover:bg-dot-red/35 hover:text-ink active:scale-[0.96] sm:px-2.5 sm:text-[12.5px]"
              >
                <Trash2 className="size-3.5 shrink-0" />
                删除所选
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[7px] px-2 text-[12px] text-ink-2 transition-colors duration-instant hover:bg-ink/10 hover:text-ink sm:text-[12.5px]"
              >
                取消选择
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Active View Body */}
      {showEmptyState && emptyState}
      {bodyType === "table" && (
        <TableView
          {...viewBodyProps}
          table={table}
          compact={compact}
          canManage={canManage}
          canTweakView={client.features.personalViews}
          selectedIds={selectedIds}
          total={client.mode === "server" ? data.total : undefined}
          hasMore={hasMore}
          loadingMore={data.loadingMore}
          loading={data.querying}
          onLoadMore={data.loadMore}
          onToggleSelect={(id) =>
            setSelectedIds((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
          onToggleSelectAll={() =>
            setSelectedIds((prev) =>
              data.visibleRows.length > 0 && data.visibleRows.every((r) => prev.has(r.id))
                ? new Set()
                : new Set(data.visibleRows.map((r) => r.id)),
            )
          }
          onOpenRow={handleOpenRow}
          onCreateRow={createRow && (() => createRow())}
          onCreateRowAfter={createRow && ((afterId) => createRow(undefined, afterId))}
          onDuplicateRows={client.duplicateRows ? (ids) => void handleDuplicateRows(ids) : undefined}
          onDeleteRows={(ids) => void handleDeleteRows(ids)}
          onUpdateTitle={(id, title) => void handleUpdateRow(id, { title })}
          onUpdateProperty={(id, propId, val) => void handleUpdateRow(id, { properties: { [propId]: val } })}
          onUpdateRelation={(id, propId, add, rem) => void handleUpdateRelation(id, propId, add, rem)}
          onMoveRow={onMoveRow}
          reorderHint={reorderHint}
          onAddProperty={() => setPropDialog({ open: true, editing: null })}
          onEditProperty={(p) => setPropDialog({ open: true, editing: p })}
          onDeleteProperty={(propId) => void handleSoftDeleteProperty(propId)}
          onHideProperty={(propId) =>
            updateActiveView((v) => ({
              ...v,
              hiddenPropertyIds: v.hiddenPropertyIds.includes(propId)
                ? v.hiddenPropertyIds
                : [...v.hiddenPropertyIds, propId],
            }))
          }
          onSortProperty={(propId, direction) =>
            updateActiveView((v) => ({
              ...v,
              sorts: [{ propertyId: propId, direction }, ...v.sorts.filter((s) => s.propertyId !== propId)],
            }))
          }
          onFilterProperty={handleFilterByProperty}
          onResizeColumn={(propId, width) =>
            updateActiveView((v) => ({ ...v, widths: { ...v.widths, [propId]: width } }))
          }
          onChangeAggregate={(propId, fn: AggregateFunction | null) =>
            updateActiveView((v) => {
              const next = { ...(v.aggregates ?? {}) };
              if (fn) next[propId] = fn;
              else delete next[propId];
              return { ...v, aggregates: next };
            })
          }
          onRowChanged={(id) => void data.rowChanged(id)}
        />
      )}

      {bodyType === "board" && (
        <BoardView
          {...viewBodyProps}
          table={table}
          serverGroups={data.serverGroups}
          onLoadMoreGroup={data.loadMoreGroup}
          onMoveRow={onMoveRow}
          onOpenRow={handleOpenRow}
          onCreateRowWithProps={createRow}
          onDuplicateRows={client.duplicateRows ? (ids) => void handleDuplicateRows(ids) : undefined}
          onDeleteRows={(ids) => void handleDeleteRows(ids)}
          onUpdateProperty={(id, propId, val) => void handleUpdateRow(id, { properties: { [propId]: val } })}
          onUpdateRelation={(id, propId, add, rem) => void handleUpdateRelation(id, propId, add, rem)}
          onRowChanged={(id) => void data.rowChanged(id)}
        />
      )}

      {bodyType === "calendar" && (
        <CalendarView
          properties={table.fields}
          view={activeView}
          rows={data.visibleRows}
          canWrite={canWrite}
          rowHref={rowHref}
          onRangeChange={client.mode === "server" ? data.setCalendarRange : undefined}
          onOpenRow={handleOpenRow}
          onCreateRowWithProps={createRow}
          onDuplicateRows={client.duplicateRows ? (ids) => void handleDuplicateRows(ids) : undefined}
          onDeleteRows={(ids) => void handleDeleteRows(ids)}
          onChangeDates={handleChangeDates}
        />
      )}

      {bodyType === "gallery" && (
        <GalleryView
          {...viewBodyProps}
          table={table}
          total={client.mode === "server" ? data.total : undefined}
          hasMore={hasMore}
          loadingMore={data.loadingMore}
          onLoadMore={data.loadMore}
          onOpenRow={handleOpenRow}
          onCreateRow={createRow && (() => createRow())}
          onDuplicateRows={client.duplicateRows ? (ids) => void handleDuplicateRows(ids) : undefined}
          onDeleteRows={(ids) => void handleDeleteRows(ids)}
          onUpdateProperty={(id, propId, val) => void handleUpdateRow(id, { properties: { [propId]: val } })}
          onUpdateRelation={(id, propId, add, rem) => void handleUpdateRelation(id, propId, add, rem)}
          onRowChanged={(id) => void data.rowChanged(id)}
        />
      )}

      {bodyType === "gantt" && (
        <GanttView
          properties={table.fields}
          view={activeView}
          rows={data.visibleRows}
          canWrite={canWrite}
          rowHref={rowHref}
          total={client.mode === "server" ? data.total : undefined}
          hasMore={hasMore}
          loadingMore={data.loadingMore}
          onLoadMore={data.loadMore}
          onOpenRow={handleOpenRow}
          onDuplicateRows={client.duplicateRows ? (ids) => void handleDuplicateRows(ids) : undefined}
          onDeleteRows={(ids) => void handleDeleteRows(ids)}
          onCreateRowAfter={createRow && ((afterId) => createRow(undefined, afterId))}
          onChangeDates={handleChangeDates}
        />
      )}

      {/* Slide-over Row Detail Drawer */}
      <RowDrawer
        row={drawerRow}
        properties={table.fields}
        members={payload.members}
        relatedDatabases={payload.relatedTables}
        table={table}
        canWrite={canWrite}
        rowHref={drawerRow ? (rowHref ? rowHref(drawerRow) : null) : null}
        onClose={() => setDrawerRowId(null)}
        onUpdateTitle={(id, title) => void handleUpdateRow(id, { title })}
        onUpdateProperty={(id, propId, val) => void handleUpdateRow(id, { properties: { [propId]: val } })}
        onUpdateRelation={(id, propId, add, rem) => void handleUpdateRelation(id, propId, add, rem)}
        onDeleteRow={(id) => void handleDeleteRows([id])}
        onRowChanged={(id) => void data.rowChanged(id)}
      />

      {/* Field Add / Edit Dialog */}
      {propDialog.open && (
        <FieldEditorDialog
          key={propDialog.editing?.id ?? "__new"}
          open={propDialog.open}
          onOpenChange={(v) => !v && setPropDialog({ open: false, editing: null })}
          tableId={table.tableRef}
          properties={table.fields}
          editingProperty={propDialog.editing}
          relatedDatabases={payload.relatedTables}
          fieldTypes={client.features.fieldTypes}
          multiPerson={client.features.multiPerson}
          listRelationTargets={client.listRelationTargets?.bind(client)}
          onSaveProperty={handleSaveProperty}
          onCreateRelation={client.createRelation ? handleCreateRelation : undefined}
        />
      )}

      {extraDialogs?.(workspaceApi)}

      {/* Rename View Dialog */}
      <Dialog open={!!renamingView} onOpenChange={(o) => !o && setRenamingView(null)}>
        {renamingView && (
          <DialogContent
            size="sm"
            title="重命名视图"
            footer={
              <>
                <Button onClick={() => setRenamingView(null)}>取消</Button>
                <Button
                  variant="primary"
                  disabled={!renamingView.name.trim()}
                  onClick={() => void submitRenameView()}
                >
                  保存
                </Button>
              </>
            }
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitRenameView();
              }}
            >
              <input
                autoFocus
                value={renamingView.name}
                onChange={(e) => setRenamingView({ ...renamingView, name: e.target.value })}
                placeholder="输入视图名称"
                className="h-9 w-full rounded-md border border-line-strong px-2.5 text-sm text-ink outline-none focus:border-accent"
              />
            </form>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );

  return <BaseCellHostProvider value={cellHost}>{body}</BaseCellHostProvider>;
}

function ToolbarPopover({
  open,
  onToggle,
  active,
  icon,
  label,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  active: boolean;
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  const presence = useAnimatedPresence(open);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={onToggle}
        className={cn(
          "inline-flex h-[30px] items-center gap-1.5 rounded-[7px] px-2.5 text-[12.5px] font-medium transition-[background-color,color,border-color] duration-instant",
          active
            ? "oa-btn-frosted"
            : "oa-btn-keycap text-ink-2 hover:text-ink",
        )}
      >
        {icon}
        <span>{label}</span>
      </button>
      {presence.mounted && (
        <>
          {open && <div className="fixed inset-0 z-30" onClick={onToggle} />}
          <div
            data-toolbar-popover
            data-state={presence.state}
            onAnimationEnd={presence.onAnimationEnd}
            className={cn(
              "oa-pop-panel absolute right-0 top-full z-40 mt-1.5 rounded-[10px] border border-line shadow-pop",
              !open && "pointer-events-none",
            )}
          >
            {children}
          </div>
        </>
      )}
    </div>
  );
}
